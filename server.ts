// bb-plugin-jira — the backend.
//
// Jira Cloud issues in BB: search, read, create, edit, transition, comment,
// assign, and delete — from the panel and from agents.
//
// Writes are split by who is acting:
//   - In the panel, the user's own click is the intent. Only delete confirms.
//   - An agent's write goes through `authorizeAgentWrite`, which honors the
//     per-action policy in settings ("Ask every time" / "Always allow"). Asking
//     blocks on `bb.ui.requestInput`; the approval card can also flip that
//     action to "Always allow" for next time.
// Every agent write tool must call `authorizeAgentWrite` before touching Jira.
//
// Project links: a BB project can be linked to Jira projects. In that
// project's threads, jira_search_issues, @-mentions, and the side panel only
// show the linked projects' issues; jira_search_all_issues searches everything.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  ACTION_LABELS,
  JiraClient,
  PERMISSION_ALWAYS,
  PERMISSION_ASK,
  PERMISSION_OPTIONS,
  WRITE_ACTIONS,
  buildViewJql,
  describeUser,
  isIssueKey,
  isProjectKey,
  needsConfiguration,
  normalizeIssueKey,
  normalizeSiteUrl,
  requiresApproval,
  scopeJql,
  SPRINT_MOVE_LIMIT,
  type JiraBoard,
  type JiraComment,
  type JiraSprint,
  type JiraIssue,
  type JiraDependencies,
  type JiraDependency,
  type JiraIssueSummary,
  type JiraUser,
  type StatusCategory,
  type WriteAction,
} from "./jira.js";

const APPROVAL_RENDERER_ID = "jira-approve-write";
const ISSUE_CHANGED = "issue-changed";
const SETTINGS_CHANGED = "settings-changed";
const LINKS_CHANGED = "links-changed";
/** kv: Record<bbProjectId, jiraProjectKey[]> */
const LINKS_KEY = "project-links";
const AGENT_SEARCH_MAX = 50;
/** Issues one dependency edit may name per list. */
const DEPENDENCY_CHANGE_MAX = 20;
/**
 * The BB Sidebar plugin, whose `settle` rpc files a thread away on its settled
 * shelf as an explicit user choice. Optional: an install without it, or with it
 * disabled, just never settles anything.
 */
const SIDEBAR_PLUGIN_ID = "bb-sidebar";
const sidebarSettleResult = z.object({ ok: z.boolean() });

const CONFIG_HINT =
  "Set your Jira site, account email, and an API token (id.atlassian.com → Security → API tokens) in the Jira plugin settings.";

export type {
  JiraComment,
  JiraIssue,
  JiraIssueSummary,
  JiraIssueType,
  JiraProject,
  JiraSprint,
  JiraStatusOption,
  JiraTransition,
  JiraUser,
  StatusCategory,
  WriteAction,
} from "./jira.js";

// ---------------------------------------------------------------------------
// rpc contract. Outputs are passed through as-is: they are built by the
// normalizers in jira.ts, which already fix their shape.
// ---------------------------------------------------------------------------

const issueKeyInput = z
  .string()
  .transform(normalizeIssueKey)
  .refine(isIssueKey, "Expected an issue key such as PROJ-123");

const projectKeyInput = z
  .string()
  .transform((value) => value.trim().toUpperCase())
  .refine(isProjectKey, "Expected a project key such as PROJ");

const folderPathInput = z.string().trim().min(1, "Enter a folder path.").max(4096);

const anyOutput = <T>() => z.custom<T>(() => true);

const permissionsSchema = z.record(z.string(), z.enum(["ask", "always"]));

/**
 * The agent the thread runs on, as bb's provider/model picker resolves it.
 * Only the shape is checked here; bb itself refuses a provider or model that
 * does not exist when the thread is spawned.
 */
const executionInput = z
  .object({
    providerId: z.string().min(1).max(200),
    model: z.string().min(1).max(200),
    reasoningLevel: z.enum(["none", "low", "medium", "high", "xhigh", "max", "ultra", "ultracode"]),
    serviceTier: z.enum(["default", "fast"]).optional(),
  })
  .strict();

export type AgentExecution = z.infer<typeof executionInput>;

export interface JiraStatus {
  configured: boolean;
  ready: boolean;
  siteUrl: string;
  user: JiraUser | null;
  error: string | null;
  permissions: Record<WriteAction, "ask" | "always">;
}

export interface IssueSprints {
  current: JiraSprint | null;
  /** Active and future sprints of the issue's project scrum boards. */
  options: JiraSprint[];
}

export interface JiraIssueDetail {
  issue: JiraIssue;
  comments: JiraComment[];
  commentTotal: number;
  transitions: import("./jira.js").JiraTransition[];
  threads: ThreadLink[];
}

export interface ProjectLinkRow {
  bbProjectId: string;
  name: string;
  jiraProjectKeys: string[];
}

/** A machine (bb daemon) holding a checkout of one BB project. */
export interface AgentHost {
  hostId: string;
  name: string;
  /** The daemon is online now. A disconnected one cannot start the thread. */
  connected: boolean;
  /** The project's default checkout, which the thread uses when none is picked. */
  isDefault: boolean;
}

/** One BB project the thread can start in, with the machines that have it. */
export interface AgentProject {
  bbProjectId: string;
  name: string;
  /** Machines with a checkout of this project; a picker only for two or more. */
  hosts: AgentHost[];
}

/** An enrolled machine a project folder can be picked on. */
export interface AgentMachine {
  hostId: string;
  name: string;
  connected: boolean;
}

/** One folder on a machine, for picking a project folder. */
export interface FolderListing {
  directory: string;
  /** Null at the top of the disk, which cannot be a project. */
  parent: string | null;
  folders: Array<{
    name: string;
    path: string;
    /** The BB project already using this folder, if any. */
    projectName: string | null;
  }>;
}

export interface AddedProject {
  bbProjectId: string;
  name: string;
  /** The folder already was a BB project, so nothing was created. */
  existed: boolean;
  targets: AgentTargets;
}

/** Where "Send to agent" can start a thread for one issue. */
export interface AgentTargets {
  jiraProjectKey: string;
  /** BB projects linked to the issue's Jira project, by name. */
  linked: AgentProject[];
  /** Every BB project, by name, for when none (or another) is wanted. */
  all: AgentProject[];
  /** Machines a new project's folder can be on, online ones first. */
  machines: AgentMachine[];
}

export interface ThreadLink {
  threadId: string;
  createdAt: string;
  /**
   * When the issue reaching a done status settled this thread in BB Sidebar.
   * Set once and never cleared: a user who un-settles the thread afterwards
   * has overruled the issue, and a later transition must not overrule them
   * back. Absent on links written before this existed.
   */
  settledAt?: string;
}

export const jiraRpcContract = defineRpcContract({
  status: { input: z.null(), output: anyOutput<JiraStatus>() },
  search: {
    input: z
      .object({
        view: z.enum(["assigned", "reported", "recent", "all"]),
        projectKey: z.string().default(""),
        /**
         * Restrict to these Jira projects (a linked BB project's scope). Applies
         * to both the view query and custom JQL; `projectKey` narrows further.
         */
        scopeKeys: z.array(projectKeyInput).max(50).default([]),
        text: z.string().max(500).default(""),
        includeDone: z.boolean().default(false),
        assignees: z.array(z.string().min(1).max(128)).max(50).default([]),
        unassigned: z.boolean().default(false),
        /** When set, replaces the view-built query entirely. */
        jql: z.string().max(4000).default(""),
        nextPageToken: z.string().optional(),
      })
      .strict(),
    output: anyOutput<{
      issues: JiraIssueSummary[];
      nextPageToken: string | null;
      jql: string;
    }>(),
  },
  getIssue: {
    input: z.object({ key: issueKeyInput }).strict(),
    output: anyOutput<JiraIssueDetail>(),
  },
  getDependencies: {
    input: z.object({ key: z.string().min(1).max(64) }).strict(),
    output: anyOutput<JiraDependencies>(),
  },
  updateDependencies: {
    input: z
      .object({
        key: issueKeyInput,
        addBlockedBy: z.array(z.string().min(1).max(64)).max(DEPENDENCY_CHANGE_MAX).default([]),
        addBlocking: z.array(z.string().min(1).max(64)).max(DEPENDENCY_CHANGE_MAX).default([]),
        remove: z.array(z.string().min(1).max(64)).max(DEPENDENCY_CHANGE_MAX).default([]),
      })
      .strict(),
    output: anyOutput<JiraDependencies>(),
  },
  listProjects: {
    input: z.null(),
    output: anyOutput<import("./jira.js").JiraProject[]>(),
  },
  createOptions: {
    input: z.object({ projectKey: projectKeyInput }).strict(),
    output: anyOutput<{
      issueTypes: import("./jira.js").JiraIssueType[];
      priorities: string[];
    }>(),
  },
  listProjectLinks: {
    input: z.null(),
    output: anyOutput<ProjectLinkRow[]>(),
  },
  /** The Jira projects one BB project is linked to; [] when unlinked. */
  projectLink: {
    input: z.object({ bbProjectId: z.string().min(1) }).strict(),
    output: z.object({ jiraProjectKeys: z.array(z.string()) }),
  },
  setProjectLink: {
    input: z
      .object({ bbProjectId: z.string().min(1), jiraProjectKeys: z.array(projectKeyInput).max(50) })
      .strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  projectStatuses: {
    input: z.object({ projectKey: projectKeyInput }).strict(),
    output: anyOutput<import("./jira.js").JiraStatusOption[]>(),
  },
  findUsers: {
    input: z
      .object({
        issueKey: z.string().default(""),
        projectKey: z.string().default(""),
        query: z.string().max(200).default(""),
      })
      .strict(),
    output: anyOutput<JiraUser[]>(),
  },
  createIssue: {
    input: z
      .object({
        projectKey: projectKeyInput,
        issueType: z.string().min(1),
        summary: z.string().trim().min(1).max(255),
        description: z.string().max(32_000).default(""),
        priority: z.string().default(""),
        assigneeAccountId: z.string().default(""),
      })
      .strict(),
    output: z.object({ key: z.string() }),
  },
  updateIssue: {
    input: z
      .object({
        key: issueKeyInput,
        summary: z.string().trim().min(1).max(255).optional(),
        description: z.string().max(32_000).optional(),
        descriptionBase: z.string().optional(),
        priority: z.string().min(1).optional(),
        labels: z.array(z.string().min(1)).optional(),
        issueType: z.string().trim().min(1).optional(),
      })
      .strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  transitionIssue: {
    input: z.object({ key: issueKeyInput, transitionId: z.string().min(1) }).strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  /** The board's drop: find the transition into a status by name and take it. */
  moveIssue: {
    input: z.object({ key: issueKeyInput, toStatus: z.string().min(1) }).strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  addComment: {
    input: z.object({ key: issueKeyInput, body: z.string().trim().min(1).max(32_000) }).strict(),
    output: anyOutput<JiraComment>(),
  },
  assignIssue: {
    input: z.object({ key: issueKeyInput, accountId: z.string().min(1).nullable() }).strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  /** The issue's current sprint and the open sprints it can move to. */
  issueSprints: {
    input: z.object({ key: issueKeyInput }).strict(),
    output: anyOutput<IssueSprints>(),
  },
  /** sprintId null moves the issue back to the backlog. */
  moveToSprint: {
    input: z.object({ key: issueKeyInput, sprintId: z.number().int().positive().nullable() }).strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  deleteIssue: {
    input: z.object({ key: issueKeyInput, deleteSubtasks: z.boolean().default(false) }).strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  setPermissions: {
    input: z.object({ permissions: permissionsSchema }).strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  agentTargets: {
    input: z.object({ key: issueKeyInput }).strict(),
    output: anyOutput<AgentTargets>(),
  },
  /** The folders in one folder of a machine; path null starts at its home folder. */
  listFolders: {
    input: z.object({ hostId: z.string().min(1), path: folderPathInput.nullable() }).strict(),
    output: anyOutput<FolderListing>(),
  },
  /** Make an existing folder a BB project, or find the project already using it. */
  addProject: {
    input: z.object({ key: issueKeyInput, hostId: z.string().min(1), path: folderPathInput }).strict(),
    output: anyOutput<AddedProject>(),
  },
  /** The agent a new thread in this project gets when none is picked. */
  executionDefaults: {
    input: z.object({ bbProjectId: z.string().min(1) }).strict(),
    output: anyOutput<AgentExecution | null>(),
  },
  sendToAgent: {
    input: z
      .object({
        key: issueKeyInput,
        /** The BB project whose chat the thread starts in. */
        bbProjectId: z.string().min(1),
        note: z.string().max(4000).default(""),
        /** Also link the issue's Jira project to that BB project. */
        linkProject: z.boolean().default(false),
        /** Work in a fresh worktree instead of the project's checkout. */
        worktree: z.boolean().default(false),
        /** The machine to run on; empty means the project's default checkout. */
        hostId: z.string().default(""),
        /** The agent to run; null leaves it to the project's defaults. */
        execution: executionInput.nullable().default(null),
      })
      .strict(),
    output: z.object({ threadId: z.string() }),
  },
});

// ---------------------------------------------------------------------------
// Pure helpers — exported for tests.
// ---------------------------------------------------------------------------

type ThreadEnvironment = Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0]["environment"];

/**
 * Where the thread runs. Two independent choices: which machine holds the
 * checkout, and whether to work in it or in a fresh worktree branched from its
 * default base. No machine picked means the one the dialog shows as "Runs
 * on" — never bb's project default, which is a fresh worktree for Git
 * checkouts even when the worktree box is unticked.
 */
export function threadEnvironment(
  project: AgentProject,
  hostId: string,
  worktree: boolean,
): ThreadEnvironment {
  const workspace = worktree
    ? ({ type: "managed-worktree", baseBranch: { kind: "default" } } as const)
    : ({ type: "unmanaged", path: null } as const);
  if (hostId.length === 0) {
    const fallback = project.hosts[0];
    if (fallback === undefined) throw new Error(`${project.name} is not checked out on any machine.`);
    return { type: "host", hostId: fallback.hostId, workspace };
  }
  if (!project.hosts.some((host) => host.hostId === hostId)) {
    throw new Error(`${project.name} is not checked out on that machine.`);
  }
  return { type: "host", hostId, workspace };
}

/** What went wrong reading a folder; bb passes on the machine's own file error. */
export function folderErrorText(error: unknown, path: string | null): string {
  const message = error instanceof Error ? error.message : String(error);
  const folder = path ?? "the home folder";
  if (/ENOENT|no such file/i.test(message)) return `There is no folder at ${folder}.`;
  if (/EACCES|EPERM|permission denied|not permitted/i.test(message)) {
    return `bb does not have permission to read ${folder}.`;
  }
  if (/ENOTDIR|not a directory/i.test(message)) return `${folder} is not a folder.`;
  if (/must be absolute/i.test(message)) return "Enter the full path, starting from the top of the disk.";
  return message;
}

export function formatIssueRow(issue: JiraIssueSummary): string {
  return [
    issue.key,
    issue.issueType,
    issue.parentKey ?? "-",
    issue.status,
    issue.priority || "-",
    describeUser(issue.assignee),
    issue.summary,
  ].join("\t");
}

export function formatIssue(
  issue: JiraIssue,
  comments: JiraComment[],
  commentTotal: number,
): string {
  const lines = [
    `${issue.key}: ${issue.summary}`,
    `URL: ${issue.url}`,
    `Type: ${issue.issueType}`,
    `Status: ${issue.status}`,
    `Priority: ${issue.priority || "-"}`,
    `Assignee: ${describeUser(issue.assignee)}`,
    `Reporter: ${describeUser(issue.reporter)}`,
    issue.labels.length > 0 ? `Labels: ${issue.labels.join(", ")}` : "",
    issue.parent === null ? "" : `Parent: ${issue.parent.key} ${issue.parent.summary}`,
    `Created: ${issue.created}`,
    `Updated: ${issue.updated}`,
    ...(issue.subtasks.length === 0
      ? []
      : [
          "",
          `Sub-tasks (${issue.subtasks.length}):`,
          ...issue.subtasks.map((subtask) => `- ${subtask.key} [${subtask.status}] ${subtask.summary}`),
        ]),
    "",
    "Description:",
    issue.description.length > 0 ? issue.description : "(empty)",
  ];
  if (comments.length > 0) {
    lines.push(
      "",
      commentTotal > comments.length
        ? `Comments (latest ${comments.length} of ${commentTotal}):`
        : `Comments (${comments.length}):`,
    );
    for (const comment of comments) {
      lines.push(
        `--- [comment ${comment.id}] ${describeUser(comment.author)} at ${comment.created}${comment.updated && comment.updated !== comment.created ? ` (edited ${comment.updated})` : ""}`,
        comment.body,
      );
    }
  }
  return lines.filter((line, index) => line !== "" || lines[index - 1] !== "").join("\n");
}

/** Picks one user for a free-form assignee reference, or explains why not. */
export function matchUser(
  candidates: JiraUser[],
  reference: string,
): { user: JiraUser } | { error: string } {
  const needle = reference.trim().toLowerCase();
  const exact = candidates.filter(
    (user) =>
      user.accountId === reference.trim() ||
      user.email.toLowerCase() === needle ||
      user.displayName.toLowerCase() === needle,
  );
  const pool = exact.length > 0 ? exact : candidates;
  const [first] = pool;
  if (pool.length === 1 && first !== undefined) return { user: first };
  if (pool.length === 0) {
    return { error: `No assignable Jira user matches "${reference}".` };
  }
  return {
    error: `"${reference}" matches several users: ${pool
      .slice(0, 10)
      .map((user) => `${user.displayName}${user.email ? ` <${user.email}>` : ""}`)
      .join(", ")}. Use a more specific name or the email address.`,
  };
}

export function matchTransition<T extends { id: string; name: string; toStatus: string }>(
  transitions: T[],
  target: string,
): { transition: T } | { error: string } {
  const needle = target.trim().toLowerCase();
  const found =
    transitions.find((transition) => transition.id === target.trim()) ??
    transitions.find((transition) => transition.name.toLowerCase() === needle) ??
    transitions.find((transition) => transition.toStatus.toLowerCase() === needle);
  if (found !== undefined) return { transition: found };
  return {
    error:
      transitions.length === 0
        ? "This issue has no transitions available to the current user."
        : `No transition matches "${target}". Available: ${transitions
            .map((transition) => `${transition.name} → ${transition.toStatus}`)
            .join(", ")}.`,
  };
}

type ToolResult = string | { content: Array<{ type: "text"; text: string }>; isError: true };

function toolError(error: unknown): ToolResult {
  return {
    content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
    isError: true,
  };
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    siteUrl: {
      type: "string",
      label: "Jira site",
      description: "Your Jira Cloud site, e.g. acme.atlassian.net.",
      default: "",
    },
    email: {
      type: "string",
      label: "Account email",
      description: "The Atlassian account the API token belongs to.",
      default: "",
    },
    apiToken: {
      type: "string",
      label: "API token",
      description: "Create one at id.atlassian.com → Security → API tokens.",
      secret: true,
    },
    allow_create: {
      type: "select",
      label: "Agents: create issues",
      options: PERMISSION_OPTIONS,
      default: PERMISSION_ASK,
    },
    allow_update: {
      type: "select",
      label: "Agents: edit issue fields",
      options: PERMISSION_OPTIONS,
      default: PERMISSION_ASK,
    },
    allow_transition: {
      type: "select",
      label: "Agents: change status",
      options: PERMISSION_OPTIONS,
      default: PERMISSION_ASK,
    },
    allow_comment: {
      type: "select",
      label: "Agents: add or edit comments",
      options: PERMISSION_OPTIONS,
      default: PERMISSION_ASK,
    },
    allow_assign: {
      type: "select",
      label: "Agents: change assignee",
      options: PERMISSION_OPTIONS,
      default: PERMISSION_ASK,
    },
    allow_sprint: {
      type: "select",
      label: "Agents: move issues between sprints",
      options: PERMISSION_OPTIONS,
      default: PERMISSION_ASK,
    },
    allow_delete: {
      type: "select",
      label: "Agents: delete issues or comments",
      options: PERMISSION_OPTIONS,
      default: PERMISSION_ASK,
    },
    settle_on_done: {
      type: "boolean",
      label: "Settle threads when an issue is done",
      description:
        "When an issue moves to a done status here, settle the agent threads Send to agent started for it. Needs the BB Sidebar plugin; without it nothing happens.",
      default: true,
    },
  });

  async function client(): Promise<JiraClient> {
    const values = await settings.get();
    const siteUrl = normalizeSiteUrl(values.siteUrl);
    const email = values.email.trim();
    const apiToken = values.apiToken?.trim() ?? "";
    if (siteUrl === null) throw needsConfiguration(`No Jira site is set. ${CONFIG_HINT}`);
    if (email.length === 0 || apiToken.length === 0) {
      throw needsConfiguration(`No Jira email or API token is set. ${CONFIG_HINT}`);
    }
    return new JiraClient({ siteUrl, email, apiToken });
  }

  async function permissions(): Promise<Record<WriteAction, "ask" | "always">> {
    const values = await settings.get();
    const result = {} as Record<WriteAction, "ask" | "always">;
    for (const action of WRITE_ACTIONS) {
      result[action] = requiresApproval(values[`allow_${action}`]) ? "ask" : "always";
    }
    return result;
  }

  async function setPermission(action: WriteAction, policy: "ask" | "always"): Promise<void> {
    await settings.experimental_set({
      [`allow_${action}`]: policy === "always" ? PERMISSION_ALWAYS : PERMISSION_ASK,
    });
  }

  settings.onChange(() => {
    bb.realtime.publish(SETTINGS_CHANGED, {});
  });

  // ------------------------------------------------------------------
  // BB project ↔ Jira project links. Mirrored in memory because
  // contributeInstructions must answer synchronously.
  // ------------------------------------------------------------------

  const links = new Map<string, string[]>(
    Object.entries((await bb.storage.kv.get<Record<string, string[]>>(LINKS_KEY)) ?? {}),
  );

  async function saveLink(bbProjectId: string, jiraProjectKeys: string[]): Promise<void> {
    const keys = [...new Set(jiraProjectKeys)];
    if (keys.length === 0) links.delete(bbProjectId);
    else links.set(bbProjectId, keys);
    await bb.storage.kv.set(LINKS_KEY, Object.fromEntries(links));
    bb.realtime.publish(LINKS_CHANGED, { bbProjectId, jiraProjectKeys: keys });
  }

  function linkedKeys(bbProjectId: string | null | undefined): string[] {
    return bbProjectId ? (links.get(bbProjectId) ?? []) : [];
  }

  function published(key: string, deleted = false): void {
    bb.realtime.publish(ISSUE_CHANGED, { key, deleted });
  }

  interface WriteRequest {
    action: WriteAction;
    /** One line naming exactly what will change. */
    summary: string;
    issueKey: string;
    details: Array<{ label: string; value: string }>;
  }

  /** Returns null when the write may proceed, or a refusal for the model. */
  async function authorizeAgentWrite(
    request: WriteRequest,
    ctx: { threadId: string; signal: AbortSignal },
  ): Promise<string | null> {
    if (!requiresApproval((await settings.get())[`allow_${request.action}`])) return null;
    let result;
    try {
      result = await bb.ui.requestInput(
        {
          threadId: ctx.threadId,
          rendererId: APPROVAL_RENDERER_ID,
          title: `Allow the agent to ${ACTION_LABELS[request.action].toLowerCase()}?`,
          payload: {
            action: request.action,
            actionLabel: ACTION_LABELS[request.action],
            summary: request.summary,
            issueKey: request.issueKey,
            details: request.details,
          },
        },
        { signal: ctx.signal },
      );
    } catch (error) {
      return `The approval prompt could not be shown (${
        error instanceof Error ? error.message : String(error)
      }). Nothing was sent to Jira. Retry after any other pending prompt resolves.`;
    }
    if (result.outcome === "cancelled") {
      return result.reason === "timeout"
        ? "The approval timed out, so nothing was sent to Jira."
        : "The user declined, so nothing was sent to Jira.";
    }
    if (result.value === "always") {
      await setPermission(request.action, "always");
      bb.log.info(`agent writes of kind "${request.action}" set to always allow`);
      return null;
    }
    return result.value === "once" ? null : "The user declined, so nothing was sent to Jira.";
  }

  interface DependencyChanges {
    addBlockedBy: readonly string[];
    addBlocking: readonly string[];
    remove: readonly string[];
  }

  /**
   * Adds and removes Blocks links on one issue. Everything is resolved and
   * checked before the prompt (`ctx` null is the user's own action, with no
   * prompt); afterwards the dependencies are read back so a change Jira did
   * not record is an error, not a success.
   */
  async function updateDependencies(
    rawKey: string,
    changes: DependencyChanges,
    ctx: { threadId: string; signal: AbortSignal } | null,
  ): Promise<JiraDependencies> {
    const jira = await client();
    const current = await jira.getBlockLinks(parseKey(rawKey));
    const key = current.key;
    type Target = { key: string; summary: string };
    const seen = new Map<string, string>();
    const resolveTargets = async (refs: readonly string[], list: string): Promise<Target[]> => {
      const targets: Target[] = [];
      for (const ref of refs) {
        const issue = await jira.getIssue(parseKey(ref));
        if (issue.key === key) throw new Error(`${key} cannot depend on itself.`);
        const earlier = seen.get(issue.key);
        if (earlier === list) continue;
        if (earlier !== undefined) throw new Error(`${issue.key} is in both ${earlier} and ${list}; name it once.`);
        seen.set(issue.key, list);
        targets.push({ key: issue.key, summary: issue.summary });
      }
      return targets;
    };
    const blockedBy = await resolveTargets(changes.addBlockedBy, "addBlockedBy");
    const blocking = await resolveTargets(changes.addBlocking, "addBlocking");
    const removing = await resolveTargets(changes.remove, "remove");
    if (blockedBy.length + blocking.length + removing.length === 0) {
      throw new Error("Nothing to change: pass addBlockedBy, addBlocking, or remove.");
    }

    const linksTo = (target: Target) => current.links.filter((link) => link.key === target.key);
    const addable = (target: Target, wanted: "blockedBy" | "blocking") => {
      const links = linksTo(target);
      if (links.some((link) => link.direction === wanted)) return false;
      if (links.length > 0) {
        throw new Error(
          wanted === "blockedBy"
            ? `${key} already blocks ${target.key}; making it also wait for ${target.key} would deadlock them. Remove the existing dependency first.`
            : `${key} is already blocked by ${target.key}; making ${target.key} also wait for ${key} would deadlock them. Remove the existing dependency first.`,
        );
      }
      return true;
    };
    const newBlockedBy = blockedBy.filter((target) => addable(target, "blockedBy"));
    const newBlocking = blocking.filter((target) => addable(target, "blocking"));
    for (const target of removing) {
      if (linksTo(target).length === 0) throw new Error(`${target.key} neither blocks nor is blocked by ${key}; nothing to remove.`);
    }
    if (newBlockedBy.length + newBlocking.length + removing.length === 0) return jira.getDependencies(key);

    const describe = (targets: Target[]) => targets.map((target) => `${target.key} ${target.summary}`).join("\n");
    if (ctx !== null) {
      const refusal = await authorizeAgentWrite(
        {
          action: "update",
          issueKey: key,
          summary: `Edit ${key}: dependencies`,
          details: [
            { label: "Issue", value: key },
            ...(newBlockedBy.length > 0 ? [{ label: "Blocked by +", value: describe(newBlockedBy) }] : []),
            ...(newBlocking.length > 0 ? [{ label: "Blocking +", value: describe(newBlocking) }] : []),
            ...(removing.length > 0
              ? [{
                  label: "Remove",
                  value: removing
                    .map((target) => `${target.key} ${target.summary} (${linksTo(target)[0]?.direction === "blockedBy" ? "blocked by" : "blocking"})`)
                    .join("\n"),
                }]
              : []),
          ],
        },
        ctx,
      );
      if (refusal !== null) throw new Error(refusal);
    }

    try {
      for (const target of newBlockedBy) await jira.addBlocksLink(target.key, key);
      for (const target of newBlocking) await jira.addBlocksLink(key, target.key);
      for (const target of removing) {
        for (const link of linksTo(target)) await jira.deleteIssueLink(link.id);
      }
    } finally {
      // Both ends' dependency lists change, even when a later write failed.
      published(key);
      for (const target of [...newBlockedBy, ...newBlocking, ...removing]) published(target.key);
    }

    const result = await jira.getDependencies(key);
    const keys = (items: JiraDependency[]) => new Set(items.map((item) => item.key));
    const [nowBlockedBy, nowBlocking] = [keys(result.blockedBy), keys(result.blocking)];
    const missed = [
      ...newBlockedBy.filter((target) => !nowBlockedBy.has(target.key)).map((target) => `${key} blocked by ${target.key}`),
      ...newBlocking.filter((target) => !nowBlocking.has(target.key)).map((target) => `${key} blocking ${target.key}`),
      ...removing
        .filter((target) => nowBlockedBy.has(target.key) || nowBlocking.has(target.key))
        .map((target) => `removal of ${target.key}`),
    ];
    if (missed.length > 0) {
      throw new Error(`Jira accepted the request but did not record: ${missed.join("; ")}. Check ${key} in Jira.`);
    }
    return result;
  }

  async function resolveAssignee(
    jira: JiraClient,
    issueKey: string,
    reference: string,
  ): Promise<{ user: JiraUser | null } | { error: string }> {
    const value = reference.trim();
    const lower = value.toLowerCase();
    if (lower === "" || lower === "none" || lower === "unassigned") return { user: null };
    if (lower === "me") return { user: await jira.myself() };
    return matchUser(await jira.findAssignableUsers({ issueKey }, value), value);
  }

  async function loadIssueDetail(key: string): Promise<JiraIssueDetail> {
    const jira = await client();
    const [issue, comments, transitions] = await Promise.all([
      jira.getIssue(key),
      jira.listComments(key),
      jira.listTransitions(key),
    ]);
    return {
      issue,
      comments: comments.comments,
      commentTotal: comments.total,
      transitions,
      threads: (await bb.storage.kv.get<ThreadLink[]>(`threads:${key}`)) ?? [],
    };
  }

  /**
   * The machines a thread can run on. One bb install can have several daemons
   * enrolled, and a project is only checked out on some of them, so the
   * machines on offer are the project's own sources — named, and marked with
   * whether the daemon is online right now.
   */
  async function listHosts(): Promise<Map<string, { name: string; connected: boolean }>> {
    const hosts = new Map<string, { name: string; connected: boolean }>();
    try {
      for (const host of await bb.sdk.hosts.list()) {
        hosts.set(host.id, { name: host.name, connected: host.status === "connected" });
      }
    } catch (error) {
      bb.log.warn(`could not list machines: ${error instanceof Error ? error.message : String(error)}`);
    }
    return hosts;
  }

  async function listBbProjects(hosts?: Awaited<ReturnType<typeof listHosts>>): Promise<AgentProject[]> {
    const projects = await bb.sdk.projects.list();
    hosts ??= await listHosts();
    return projects
      .map((project) => ({
        bbProjectId: project.id,
        name: project.name,
        hosts: (project.sources ?? [])
          .flatMap(({ hostId, isDefault }) => {
            const host = hosts.get(hostId);
            return host === undefined ? [] : [{ hostId, ...host, isDefault }];
          })
          // The default checkout first, then online machines, then by name.
          .sort(
            (left, right) =>
              Number(right.isDefault) - Number(left.isDefault) ||
              Number(right.connected) - Number(left.connected) ||
              left.name.localeCompare(right.name),
          ),
      }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  async function agentTargets(key: string): Promise<AgentTargets> {
    const jiraProjectKey = key.slice(0, key.lastIndexOf("-"));
    const hosts = await listHosts();
    const all = await listBbProjects(hosts);
    return {
      jiraProjectKey,
      linked: all.filter((project) => linkedKeys(project.bbProjectId).includes(jiraProjectKey)),
      all,
      machines: [...hosts]
        .map(([hostId, host]) => ({ hostId, ...host }))
        .sort(
          (left, right) =>
            Number(right.connected) - Number(left.connected) || left.name.localeCompare(right.name),
        ),
    };
  }

  /** Reads a folder on a machine, turning its errors into what the user can fix. */
  async function readFolder(hostId: string, path: string | null) {
    try {
      return await bb.sdk.hosts.directory({ hostId, ...(path === null ? {} : { path }) });
    } catch (error) {
      throw new Error(folderErrorText(error, path));
    }
  }

  async function projectsByFolder(hostId: string): Promise<Map<string, { id: string; name: string }>> {
    const projects = await bb.sdk.projects.list();
    return new Map(
      projects.flatMap(({ id, name, sources }) =>
        (sources ?? [])
          .filter((source) => source.hostId === hostId)
          .map((source) => [source.path, { id, name }] as const),
      ),
    );
  }

  async function listFolders(hostId: string, path: string | null): Promise<FolderListing> {
    const [{ directory, parent, entries }, projects] = await Promise.all([
      readFolder(hostId, path),
      projectsByFolder(hostId),
    ]);
    return {
      directory,
      parent,
      folders: entries
        .filter((entry) => entry.kind === "directory")
        .map((entry) => ({
          name: entry.name,
          path: entry.path,
          projectName: projects.get(entry.path)?.name ?? null,
        })),
    };
  }

  /**
   * bb registers any path without checking it, so the folder is read first: a
   * mistyped or unreadable one fails here instead of when the thread starts.
   */
  async function addProject(key: string, hostId: string, path: string): Promise<AddedProject> {
    const { directory, parent } = await readFolder(hostId, path);
    if (parent === null) throw new Error("Choose a project folder, not the top of the disk.");
    const projects = await projectsByFolder(hostId);
    // A project added through a symlink keeps that path; bb reads back the real one.
    const existing = projects.get(directory) ?? projects.get(path);
    const project =
      existing ??
      (await bb.sdk.projects.create({
        name: directory.split(/[\\/]/).filter(Boolean).at(-1) ?? directory,
        source: { type: "local_path", hostId, path: directory },
      }));
    return {
      bbProjectId: project.id,
      name: project.name,
      existed: existing !== undefined,
      targets: await agentTargets(key),
    };
  }

  /**
   * What the model picker starts on: the agent bb would give a new thread in
   * this project anyway, so leaving the picker alone changes nothing. Null
   * lets the picker fall back to bb's own default.
   */
  async function executionDefaults(projectId: string): Promise<AgentExecution | null> {
    try {
      const defaults = await bb.sdk.projects.defaultExecutionOptions({ projectId });
      if (defaults === null) return null;
      return {
        providerId: defaults.providerId,
        model: defaults.model,
        reasoningLevel: defaults.reasoningLevel,
        serviceTier: defaults.serviceTier,
      };
    } catch (error) {
      bb.log.warn(`could not read ${projectId}'s agent defaults: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  async function sendToAgent(args: {
    key: string;
    bbProjectId: string;
    note: string;
    linkProject: boolean;
    worktree: boolean;
    hostId: string;
    execution: AgentExecution | null;
  }): Promise<string> {
    const { key, note } = args;
    const projectId = args.bbProjectId;
    // The panel only offers real projects, but the id still crosses the wire.
    const target = (await listBbProjects()).find((project) => project.bbProjectId === projectId);
    if (target === undefined) {
      throw new Error("That BB project no longer exists.");
    }
    const environment = threadEnvironment(target, args.hostId, args.worktree);
    const jira = await client();
    const [issue, comments] = await Promise.all([jira.getIssue(key), jira.listComments(key)]);
    if (args.linkProject && !linkedKeys(projectId).includes(issue.projectKey)) {
      await saveLink(projectId, [...linkedKeys(projectId), issue.projectKey]);
    }
    const prompt = [
      `Work on Jira issue ${issue.key}.`,
      note.trim().length > 0 ? `\nInstructions from the user:\n${note.trim()}\n` : "",
      "```text",
      formatIssue(issue, comments.comments, comments.total),
      "```",
      "Use the jira_* tools to read or update this issue as the work progresses.",
    ]
      .filter((line) => line !== "")
      .join("\n");
    const { execution } = args;
    const thread = await bb.sdk.threads.spawn({
      projectId,
      environment,
      title: `${issue.key}: ${issue.summary}`.slice(0, 120),
      prompt,
      // Marked explicit so bb keeps the pick instead of re-deriving it from
      // the project's defaults.
      ...(execution === null
        ? {}
        : {
            providerId: execution.providerId,
            model: execution.model,
            reasoningLevel: execution.reasoningLevel,
            ...(execution.serviceTier === undefined ? {} : { serviceTier: execution.serviceTier }),
            executionInputSources: {
              providerId: "explicit",
              model: "explicit",
              reasoningLevel: "explicit",
              ...(execution.serviceTier === undefined ? {} : { serviceTier: "explicit" }),
            },
          }),
    });
    const links = (await bb.storage.kv.get<ThreadLink[]>(`threads:${key}`)) ?? [];
    await bb.storage.kv.set(`threads:${key}`, [
      ...links,
      { threadId: thread.id, createdAt: new Date().toISOString() },
    ]);
    published(key);
    return thread.id;
  }

  /**
   * File this issue's agent threads away once the issue is done.
   *
   * Called from every path that transitions an issue inside BB. `toCategory`
   * is what the chosen transition lands in when the caller knows it; the rpc
   * that takes a bare transition id does not, so the issue is re-read — but
   * only after the cheap checks, so an issue nobody sent to an agent costs no
   * Jira request at all.
   *
   * A settle is best-effort by design: BB Sidebar is optional, and a thread
   * that cannot be settled must not turn a completed transition into an error.
   */
  async function settleDoneIssueThreads(
    key: string,
    toCategory?: StatusCategory,
  ): Promise<void> {
    const links = (await bb.storage.kv.get<ThreadLink[]>(`threads:${key}`)) ?? [];
    const pending = links.filter((link) => link.settledAt === undefined);
    if (pending.length === 0) return;
    if ((await settings.get()).settle_on_done !== true) return;
    const category =
      toCategory ?? (await (await client()).getIssue(key)).statusCategory;
    if (category !== "done") return;

    const settled = new Set<string>();
    for (const link of pending) {
      try {
        await bb.sdk.plugins.callRpc({
          pluginId: SIDEBAR_PLUGIN_ID,
          method: "settle",
          input: { threadId: link.threadId },
          outputSchema: sidebarSettleResult,
        });
        settled.add(link.threadId);
      } catch (error) {
        bb.log.warn(
          `Could not settle ${link.threadId} for ${key}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (settled.size === 0) return;

    // Re-read: a Send to agent during the calls above appends to the same key.
    const current = (await bb.storage.kv.get<ThreadLink[]>(`threads:${key}`)) ?? [];
    const settledAt = new Date().toISOString();
    await bb.storage.kv.set(
      `threads:${key}`,
      current.map((link) =>
        settled.has(link.threadId) ? { ...link, settledAt } : link,
      ),
    );
  }

  // Report an unconfigured install up front instead of on first use.
  try {
    await (await client()).myself();
  } catch (error) {
    if (error instanceof Error && error.name === "NeedsConfigurationError") {
      bb.status.needsConfiguration(error.message);
    } else {
      bb.log.warn(`Jira check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // ------------------------------------------------------------------
  // rpc — the panel. These are the user's own actions, so they do not pass
  // through the agent gate; the panel confirms delete itself.
  // ------------------------------------------------------------------

  bb.rpc.register(jiraRpcContract, {
    async status() {
      const values = await settings.get();
      const siteUrl = normalizeSiteUrl(values.siteUrl) ?? "";
      const base = { siteUrl, permissions: await permissions() };
      try {
        const user = await (await client()).myself();
        return { ...base, configured: true, ready: true, user, error: null };
      } catch (error) {
        return {
          ...base,
          configured: !(error instanceof Error && error.name === "NeedsConfigurationError"),
          ready: false,
          user: null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async search({ view, projectKey, scopeKeys, text, includeDone, assignees, unassigned, jql, nextPageToken }) {
      const narrowed = projectKey.trim().toUpperCase();
      // A project picked inside a linked scope must stay inside it.
      const keys = narrowed.length > 0 && (scopeKeys.length === 0 || scopeKeys.includes(narrowed)) ? [narrowed] : scopeKeys;
      const query =
        jql.trim().length > 0
          ? scopeJql(jql, keys)
          : buildViewJql({ view, projectKey: "", projectKeys: keys, text, includeDone, assignees, unassigned });
      const page = await (await client()).search(query, {
        ...(nextPageToken === undefined ? {} : { nextPageToken }),
      });
      return { ...page, jql: query };
    },

    getIssue: ({ key }) => loadIssueDetail(key),
    getDependencies: async ({ key }) => (await client()).getDependencies(parseKey(key)),
    updateDependencies: ({ key, addBlockedBy, addBlocking, remove }) =>
      updateDependencies(key, { addBlockedBy, addBlocking, remove }, null),

    listProjects: async () => (await client()).listProjects(),

    async createOptions({ projectKey }) {
      const jira = await client();
      const [issueTypes, priorities] = await Promise.all([
        jira.listIssueTypes(projectKey),
        jira.listPriorities().catch(() => []),
      ]);
      return { issueTypes, priorities };
    },

    async listProjectLinks() {
      const projects = await bb.sdk.projects.list();
      const rows = projects.map((project) => ({
        bbProjectId: project.id,
        name: project.name,
        jiraProjectKeys: links.get(project.id) ?? [],
      }));
      // Linked projects first, so the ones in use are not buried.
      return rows.sort(
        (left, right) =>
          Number(right.jiraProjectKeys.length > 0) - Number(left.jiraProjectKeys.length > 0) ||
          left.name.localeCompare(right.name),
      );
    },

    projectLink: async ({ bbProjectId }) => ({ jiraProjectKeys: links.get(bbProjectId) ?? [] }),

    async setProjectLink({ bbProjectId, jiraProjectKeys }) {
      await saveLink(bbProjectId, jiraProjectKeys);
      return { ok: true as const };
    },

    projectStatuses: async ({ projectKey }) => (await client()).listProjectStatuses(projectKey),

    async findUsers({ issueKey, projectKey, query }) {
      const jira = await client();
      const key = normalizeIssueKey(issueKey);
      if (isIssueKey(key)) return jira.findAssignableUsers({ issueKey: key }, query);
      const project = projectKey.trim().toUpperCase();
      if (isProjectKey(project)) return jira.findAssignableUsers({ projectKey: project }, query);
      return jira.searchUsers(query);
    },

    async createIssue(input) {
      const created = await (await client()).createIssue({
        projectKey: input.projectKey,
        issueType: input.issueType,
        summary: input.summary,
        ...(input.description.trim().length > 0 ? { description: input.description } : {}),
        ...(input.priority.length > 0 ? { priority: input.priority } : {}),
        ...(input.assigneeAccountId.length > 0
          ? { assigneeAccountId: input.assigneeAccountId }
          : {}),
      });
      published(created.key);
      return created;
    },

    async updateIssue({ key, ...fields }) {
      await (await client()).updateIssue(key, fields);
      published(key);
      return { ok: true as const };
    },

    async transitionIssue({ key, transitionId }) {
      await (await client()).transitionIssue(key, transitionId);
      published(key);
      await settleDoneIssueThreads(key);
      return { ok: true as const };
    },

    async moveIssue({ key, toStatus }) {
      const jira = await client();
      const matched = matchTransition(
        (await jira.listTransitions(key)).filter(
          (transition) => transition.toStatus.toLowerCase() === toStatus.toLowerCase(),
        ),
        toStatus,
      );
      if ("error" in matched) {
        throw new Error(`${key} can't move to ${toStatus} from its current status in this workflow.`);
      }
      await jira.transitionIssue(key, matched.transition.id);
      published(key);
      await settleDoneIssueThreads(key, matched.transition.toCategory);
      return { ok: true as const };
    },

    async addComment({ key, body }) {
      const comment = await (await client()).addComment(key, body);
      published(key);
      return comment;
    },

    async assignIssue({ key, accountId }) {
      await (await client()).assignIssue(key, accountId);
      published(key);
      return { ok: true as const };
    },

    async issueSprints({ key }) {
      const jira = await client();
      const projectKey = key.split("-")[0]!;
      const [current, options] = await Promise.all([
        jira.getIssueSprint(key),
        sprintsFor(jira, projectKey, ["active", "future"]),
      ]);
      return { current, options };
    },

    async moveToSprint({ key, sprintId }) {
      const jira = await client();
      if (sprintId === null) await jira.moveIssuesToBacklog([key]);
      else await jira.moveIssuesToSprint(sprintId, [key]);
      published(key);
      return { ok: true as const };
    },

    async deleteIssue({ key, deleteSubtasks }) {
      await (await client()).deleteIssue(key, deleteSubtasks);
      await bb.storage.kv.delete(`threads:${key}`);
      published(key, true);
      return { ok: true as const };
    },

    async setPermissions({ permissions: next }) {
      for (const action of WRITE_ACTIONS) {
        const policy = next[action];
        if (policy !== undefined) await setPermission(action, policy);
      }
      return { ok: true as const };
    },

    agentTargets: ({ key }) => agentTargets(key),

    listFolders: ({ hostId, path }) => listFolders(hostId, path),

    addProject: ({ key, hostId, path }) => addProject(key, hostId, path),

    executionDefaults: ({ bbProjectId }) => executionDefaults(bbProjectId),

    sendToAgent: async (input) => ({ threadId: await sendToAgent(input) }),
  });

  const keyParam = z.string().min(1).describe("Issue key, e.g. PROJ-123.");

  const searchParameters = z.object({
    jql: z
      .string()
      .min(1)
      .describe('JQL, e.g. assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC.'),
    maxResults: z.number().int().min(1).max(AGENT_SEARCH_MAX).default(20),
  });

  async function runSearch(jql: string, maxResults: number, scope: string): Promise<ToolResult> {
    try {
      const { issues, nextPageToken } = await (await client()).search(jql, { maxResults });
      return [
        scope,
        issues.length === 0 ? "No issues matched." : "KEY\tTYPE\tPARENT\tSTATUS\tPRIORITY\tASSIGNEE\tSUMMARY",
        ...issues.map(formatIssueRow),
        nextPageToken === null ? "" : "(more results exist; narrow the JQL or raise maxResults)",
      ]
        .filter((line) => line !== "")
        .join("\n");
    } catch (error) {
      return toolError(error);
    }
  }

  function parseKey(raw: string): string {
    const key = normalizeIssueKey(raw);
    if (!isIssueKey(key)) throw new Error(`"${raw}" is not a Jira issue key such as PROJ-123.`);
    return key;
  }

  bb.agents.registerTool({
    name: "jira_search_issues",
    description:
      "Search Jira issues with JQL, limited to the Jira projects linked to this thread's BB project (unlimited when none are linked). Returns key, type, status, priority, assignee, and summary per issue. Read-only.",
    instructions:
      "Use jira_search_issues to find issues before asking the user for keys; use jira_get_issue for the description and comments. It only searches the Jira projects linked to this BB project — use jira_search_all_issues only when the user asks about issues outside them. Jira writes may pause for the user's approval.",
    presentation: { label: { pending: "Searching Jira", completed: "Searched Jira" } },
    parameters: searchParameters,
    async execute({ jql, maxResults }, ctx) {
      const keys = linkedKeys(ctx.projectId);
      return runSearch(scopeJql(jql, keys), maxResults, keys.length > 0 ? `Scope: linked Jira project(s) ${keys.join(", ")}.` : "Scope: all Jira projects (this BB project is not linked to any).");
    },
  });

  bb.agents.registerTool({
    name: "jira_search_all_issues",
    description:
      "Search Jira issues with JQL across every Jira project, ignoring this BB project's linked Jira projects. Read-only.",
    presentation: { label: { pending: "Searching all of Jira", completed: "Searched all of Jira" } },
    parameters: searchParameters,
    async execute({ jql, maxResults }) {
      return runSearch(jql.trim(), maxResults, "Scope: all Jira projects.");
    },
  });

  bb.agents.registerTool({
    name: "jira_get_issue",
    description:
      "Read one Jira issue: fields, description (Markdown), the latest comments, and the status transitions available now. Read-only.",
    presentation: { label: { pending: "Reading Jira issue", completed: "Read Jira issue" } },
    parameters: z.object({ key: keyParam }),
    async execute({ key }) {
      try {
        const detail = await loadIssueDetail(parseKey(key));
        return [
          formatIssue(detail.issue, detail.comments, detail.commentTotal),
          "",
          `Available transitions: ${
            detail.transitions.length === 0
              ? "none"
              : detail.transitions.map((t) => `${t.name} → ${t.toStatus}`).join(", ")
          }`,
        ].join("\n");
      } catch (error) {
        return toolError(error);
      }
    },
  });

  bb.agents.registerTool({
    name: "jira_get_dependencies",
    description: "Read a Jira issue's blockedBy (prerequisites) and blocking (dependents) from Blocks links, with keys, titles, URLs, and current status/category. Read-only; a failed lookup never means no dependencies.",
    parameters: z.object({ key: keyParam }),
    async execute({ key }) {
      try {
        return JSON.stringify(await (await client()).getDependencies(parseKey(key)));
      } catch (error) {
        return toolError(error);
      }
    },
  });

  const dependencyKeys = (meaning: string) =>
    z.array(z.string().min(1)).max(DEPENDENCY_CHANGE_MAX).default([]).describe(`${meaning} Issue keys such as PROJ-123.`);

  bb.agents.registerTool({
    name: "jira_update_dependencies",
    description:
      "Add or remove Blocks links (dependencies) on a Jira issue, then return the resulting {key, blockedBy, blocking} JSON as jira_get_dependencies does. Adding one that already exists is a no-op. May pause for approval (the Edit issue fields policy).",
    instructions:
      "Use jira_update_dependencies only for the Blocks dependencies the user asked for; relates, duplicates, clones and parents are not dependencies. Read jira_get_dependencies first when unsure which way a dependency points.",
    presentation: { label: { pending: "Editing Jira dependencies", completed: "Edited Jira dependencies" } },
    parameters: z.object({
      key: keyParam,
      addBlockedBy: dependencyKeys("Issues key must wait for (its prerequisites)."),
      addBlocking: dependencyKeys("Issues that must wait for key (its dependents)."),
      remove: dependencyKeys("Issues whose Blocks link with key is removed, whichever way it points."),
    }),
    async execute({ key, ...changes }, ctx) {
      try {
        return JSON.stringify(await updateDependencies(key, changes, ctx));
      } catch (error) {
        return toolError(error);
      }
    },
  });

  bb.agents.registerTool({
    name: "jira_create_issue",
    description:
      "Create a Jira issue. Description is Markdown. May pause for the user's approval depending on the plugin's permission settings.",
    presentation: { label: { pending: "Creating Jira issue", completed: "Created Jira issue" } },
    parameters: z.object({
      projectKey: z
        .string()
        .default("")
        .describe("Project key, e.g. PROJ. Blank uses the Jira project linked to this BB project."),
      issueType: z.string().min(1).describe("Issue type name, e.g. Task, Bug, Story."),
      summary: z.string().min(1).max(255),
      description: z.string().default("").describe("Markdown body."),
      priority: z.string().default("").describe("Priority name, e.g. High. Blank keeps the default."),
      assignee: z
        .string()
        .default("")
        .describe('"me", a display name, or an email. Blank leaves it unassigned.'),
      parentKey: z.string().default("").describe("Parent issue key for a sub-task or child issue."),
    }),
    async execute(input, ctx) {
      try {
        const linked = linkedKeys(ctx.projectId);
        let projectKey = input.projectKey.trim().toUpperCase();
        if (projectKey.length === 0) {
          if (linked.length !== 1) {
            return toolError(
              linked.length === 0
                ? "Pass projectKey: this BB project is not linked to a Jira project."
                : `Pass projectKey: this BB project is linked to several Jira projects (${linked.join(", ")}).`,
            );
          }
          projectKey = linked[0] ?? "";
        }
        if (!isProjectKey(projectKey)) throw new Error(`"${input.projectKey}" is not a project key.`);
        const parentKey = input.parentKey.trim().length > 0 ? parseKey(input.parentKey) : "";
        const jira = await client();
        let assignee: JiraUser | null = null;
        if (input.assignee.trim().length > 0) {
          const lower = input.assignee.trim().toLowerCase();
          const resolved =
            lower === "me"
              ? { user: await jira.myself() }
              : matchUser(
                  await jira.findAssignableUsers({ projectKey }, input.assignee.trim()),
                  input.assignee,
                );
          if ("error" in resolved) return toolError(resolved.error);
          assignee = resolved.user;
        }
        const refusal = await authorizeAgentWrite(
          {
            action: "create",
            issueKey: projectKey,
            summary: `Create a ${input.issueType} in ${projectKey}: "${input.summary}"`,
            details: [
              { label: "Project", value: projectKey },
              { label: "Type", value: input.issueType },
              { label: "Summary", value: input.summary },
              ...(input.priority ? [{ label: "Priority", value: input.priority }] : []),
              ...(assignee ? [{ label: "Assignee", value: assignee.displayName }] : []),
              ...(parentKey ? [{ label: "Parent", value: parentKey }] : []),
              ...(input.description ? [{ label: "Description", value: input.description }] : []),
            ],
          },
          ctx,
        );
        if (refusal !== null) return toolError(refusal);
        const created = await jira.createIssue({
          projectKey,
          issueType: input.issueType,
          summary: input.summary,
          ...(input.description.trim() ? { description: input.description } : {}),
          ...(input.priority ? { priority: input.priority } : {}),
          ...(assignee ? { assigneeAccountId: assignee.accountId } : {}),
          ...(parentKey ? { parentKey } : {}),
        });
        published(created.key);
        return `Created ${created.key}: ${jira.siteUrl}/browse/${created.key}`;
      } catch (error) {
        return toolError(error);
      }
    },
  });

  bb.agents.registerTool({
    name: "jira_update_issue",
    description:
      "Edit a Jira issue's summary, description (Markdown, replaces the whole description; an image, mention, or macro stays only where its stand-in from jira_get_issue, such as (attachment) or @name, is in the new text), priority, labels (replaces the whole set), or issue type (e.g. Task to Story). Use jira_transition_issue for status and jira_assign_issue for assignee. May pause for approval.",
    presentation: { label: { pending: "Editing Jira issue", completed: "Edited Jira issue" } },
    parameters: z.object({
      key: keyParam,
      summary: z.string().min(1).max(255).optional(),
      description: z.string().optional(),
      priority: z.string().min(1).optional(),
      labels: z.array(z.string().min(1)).optional(),
      issueType: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "New issue type name or id, e.g. Story. Jira refuses sub-task to standard (or back) and types with a different workflow; the error says why.",
        ),
    }),
    async execute({ key: rawKey, ...fields }, ctx) {
      try {
        const key = parseKey(rawKey);
        const details = [
          ...(fields.issueType !== undefined ? [{ label: "Type", value: fields.issueType }] : []),
          ...(fields.summary !== undefined ? [{ label: "Summary", value: fields.summary }] : []),
          ...(fields.priority !== undefined ? [{ label: "Priority", value: fields.priority }] : []),
          ...(fields.labels !== undefined
            ? [{ label: "Labels", value: fields.labels.join(", ") || "(none)" }]
            : []),
          ...(fields.description !== undefined
            ? [{ label: "Description", value: fields.description || "(cleared)" }]
            : []),
        ];
        if (details.length === 0) return toolError("Nothing to change: pass at least one field.");
        const refusal = await authorizeAgentWrite(
          {
            action: "update",
            issueKey: key,
            summary: `Edit ${key}: ${details.map((detail) => detail.label.toLowerCase()).join(", ")}`,
            details,
          },
          ctx,
        );
        if (refusal !== null) return toolError(refusal);
        await (await client()).updateIssue(key, fields);
        published(key);
        return `Updated ${key}.`;
      } catch (error) {
        return toolError(error);
      }
    },
  });

  bb.agents.registerTool({
    name: "jira_transition_issue",
    description:
      "Move a Jira issue through its workflow, by transition name or target status name (e.g. \"In Progress\", \"Done\"). May pause for approval.",
    presentation: {
      label: { pending: "Changing Jira issue status", completed: "Changed Jira issue status" },
    },
    parameters: z.object({
      key: keyParam,
      to: z.string().min(1).describe("Transition name or target status name."),
    }),
    async execute({ key: rawKey, to }, ctx) {
      try {
        const key = parseKey(rawKey);
        const jira = await client();
        const [issue, transitions] = await Promise.all([
          jira.getIssue(key),
          jira.listTransitions(key),
        ]);
        const matched = matchTransition(transitions, to);
        if ("error" in matched) return toolError(matched.error);
        const refusal = await authorizeAgentWrite(
          {
            action: "transition",
            issueKey: key,
            summary: `Move ${key} from ${issue.status} to ${matched.transition.toStatus}`,
            details: [
              { label: "Issue", value: `${key} ${issue.summary}` },
              { label: "From", value: issue.status },
              { label: "To", value: matched.transition.toStatus },
            ],
          },
          ctx,
        );
        if (refusal !== null) return toolError(refusal);
        await jira.transitionIssue(key, matched.transition.id);
        published(key);
        await settleDoneIssueThreads(key, matched.transition.toCategory);
        return `Moved ${key} to ${matched.transition.toStatus}.`;
      } catch (error) {
        return toolError(error);
      }
    },
  });

  bb.agents.registerTool({
    name: "jira_add_comment",
    description: "Add a Markdown comment to a Jira issue. May pause for approval.",
    presentation: { label: { pending: "Commenting on Jira issue", completed: "Commented on Jira issue" } },
    parameters: z.object({ key: keyParam, body: z.string().min(1).describe("Markdown body.") }),
    async execute({ key: rawKey, body }, ctx) {
      try {
        const key = parseKey(rawKey);
        const refusal = await authorizeAgentWrite(
          {
            action: "comment",
            issueKey: key,
            summary: `Comment on ${key}`,
            details: [{ label: "Comment", value: body }],
          },
          ctx,
        );
        if (refusal !== null) return toolError(refusal);
        const comment = await (await client()).addComment(key, body);
        published(key);
        return `Commented on ${key} (comment ${comment.id}).`;
      } catch (error) {
        return toolError(error);
      }
    },
  });

  const commentIdParam = z
    .string()
    .regex(/^\d+$/, "A numeric Jira comment id, as shown by jira_get_issue.")
    .describe("Comment id from jira_get_issue's `[comment <id>]` line or jira_add_comment's result.");

  bb.agents.registerTool({
    name: "jira_update_comment",
    description:
      "Replace the body of an existing Jira comment with new Markdown. Get the comment id from jira_get_issue. May pause for approval.",
    instructions:
      "Use jira_update_comment to fix or complete a comment already posted instead of adding a correction comment. Send the full new body; it replaces the old one. Keep stand-ins such as (attachment) and @name where that node should stay.",
    presentation: { label: { pending: "Editing Jira comment", completed: "Edited Jira comment" } },
    parameters: z.object({
      key: keyParam,
      commentId: commentIdParam,
      body: z.string().min(1).describe("Full replacement Markdown body."),
    }),
    async execute({ key: rawKey, commentId, body }, ctx) {
      try {
        const key = parseKey(rawKey);
        const jira = await client();
        const current = await jira.getComment(key, commentId);
        const refusal = await authorizeAgentWrite(
          {
            action: "comment",
            issueKey: key,
            summary: `Edit comment ${commentId} on ${key}`,
            details: [
              { label: "Author", value: describeUser(current.author) },
              { label: "Current", value: current.body },
              { label: "New", value: body },
            ],
          },
          ctx,
        );
        if (refusal !== null) return toolError(refusal);
        await jira.updateComment(key, commentId, body);
        published(key);
        return `Edited comment ${commentId} on ${key}.`;
      } catch (error) {
        return toolError(error);
      }
    },
  });

  bb.agents.registerTool({
    name: "jira_delete_comment",
    description:
      "Permanently delete one Jira comment. This cannot be undone. May pause for approval.",
    instructions:
      "Only call jira_delete_comment when the user asked for that comment to be removed, or to fold a split or test comment into another one they asked you to merge.",
    presentation: { label: { pending: "Deleting Jira comment", completed: "Deleted Jira comment" } },
    parameters: z.object({ key: keyParam, commentId: commentIdParam }),
    async execute({ key: rawKey, commentId }, ctx) {
      try {
        const key = parseKey(rawKey);
        const jira = await client();
        const current = await jira.getComment(key, commentId);
        const refusal = await authorizeAgentWrite(
          {
            action: "delete",
            issueKey: key,
            summary: `Permanently delete comment ${commentId} on ${key}`,
            details: [
              { label: "Author", value: describeUser(current.author) },
              { label: "Created", value: current.created },
              { label: "Comment", value: current.body },
            ],
          },
          ctx,
        );
        if (refusal !== null) return toolError(refusal);
        await jira.deleteComment(key, commentId);
        published(key);
        return `Deleted comment ${commentId} on ${key}.`;
      } catch (error) {
        return toolError(error);
      }
    },
  });

  bb.agents.registerTool({
    name: "jira_assign_issue",
    description:
      'Assign a Jira issue to "me", a display name, or an email — or "unassigned" to clear it. May pause for approval.',
    presentation: { label: { pending: "Assigning Jira issue", completed: "Assigned Jira issue" } },
    parameters: z.object({
      key: keyParam,
      assignee: z.string().min(1).describe('"me", "unassigned", a display name, or an email.'),
    }),
    async execute({ key: rawKey, assignee }, ctx) {
      try {
        const key = parseKey(rawKey);
        const jira = await client();
        const resolved = await resolveAssignee(jira, key, assignee);
        if ("error" in resolved) return toolError(resolved.error);
        const issue = await jira.getIssue(key);
        const refusal = await authorizeAgentWrite(
          {
            action: "assign",
            issueKey: key,
            summary: `Assign ${key} to ${describeUser(resolved.user)}`,
            details: [
              { label: "Issue", value: `${key} ${issue.summary}` },
              { label: "From", value: describeUser(issue.assignee) },
              { label: "To", value: describeUser(resolved.user) },
            ],
          },
          ctx,
        );
        if (refusal !== null) return toolError(refusal);
        await jira.assignIssue(key, resolved.user?.accountId ?? null);
        published(key);
        return `Assigned ${key} to ${describeUser(resolved.user)}.`;
      } catch (error) {
        return toolError(error);
      }
    },
  });

  const sprintStateParam = z.enum(["active", "future", "closed"]);

  function describeSprint(sprint: JiraSprint): string {
    const dates = [sprint.startDate?.slice(0, 10), sprint.endDate?.slice(0, 10)].filter(Boolean).join(" → ");
    return `${sprint.id}\t${sprint.state}\t${sprint.boardId ?? ""}\t${sprint.name}${dates ? `\t${dates}` : ""}`;
  }

  /** Boards to search: the given one, or every board of the project. */
  async function boardsFor(jira: JiraClient, projectKey: string, boardId?: number): Promise<JiraBoard[]> {
    if (boardId !== undefined) return [{ id: boardId, type: "" }];
    const boards = await jira.listBoards(projectKey);
    // Kanban boards have no sprints; asking them for sprints is a 400.
    return boards.filter((board) => board.type !== "kanban");
  }

  async function sprintsFor(
    jira: JiraClient,
    projectKey: string,
    states: readonly ("active" | "future" | "closed")[],
    boardId?: number,
  ): Promise<JiraSprint[]> {
    const seen = new Map<number, JiraSprint>();
    for (const board of await boardsFor(jira, projectKey, boardId)) {
      for (const sprint of await jira.listSprints(board.id, states)) seen.set(sprint.id, sprint);
    }
    return [...seen.values()];
  }

  bb.agents.registerTool({
    name: "jira_list_sprints",
    description:
      "List the sprints of a Jira project's scrum boards (id, state, board, name, dates). Defaults to active and future sprints. Read-only.",
    presentation: { label: { pending: "Listing Jira sprints", completed: "Listed Jira sprints" } },
    parameters: z.object({
      projectKey: z
        .string()
        .default("")
        .describe("Project key, e.g. PROJ. Blank uses the Jira project linked to this BB project."),
      states: z.array(sprintStateParam).min(1).default(["active", "future"]),
      boardId: z.number().int().positive().optional().describe("Limit to one board."),
    }),
    async execute({ projectKey: rawProject, states, boardId }, ctx) {
      try {
        const projectKey = rawProject.trim().toUpperCase() || linkedKeys(ctx.projectId)[0] || "";
        if (!isProjectKey(projectKey)) return toolError("Give a projectKey; this BB project is not linked to one.");
        const jira = await client();
        const sprints = await sprintsFor(jira, projectKey, states, boardId);
        if (sprints.length === 0) return `No ${states.join("/")} sprints on ${projectKey}'s scrum boards.`;
        return ["ID\tSTATE\tBOARD\tNAME\tDATES", ...sprints.slice(0, 50).map(describeSprint)].join("\n");
      } catch (error) {
        return toolError(error);
      }
    },
  });

  bb.agents.registerTool({
    name: "jira_move_to_sprint",
    description:
      'Move Jira issues into a sprint, or back to the backlog. sprint is a sprint id, an exact sprint name, "active" (the one active sprint), or "backlog". May pause for approval.',
    instructions:
      "Use jira_list_sprints when the target sprint is ambiguous. jira_move_to_sprint only moves issues into active or future sprints; closed sprints are refused by Jira.",
    presentation: { label: { pending: "Moving Jira issues to sprint", completed: "Moved Jira issues to sprint" } },
    parameters: z.object({
      keys: z.array(z.string().min(1)).min(1).max(SPRINT_MOVE_LIMIT).describe("Issue keys, e.g. [PROJ-1, PROJ-2]."),
      sprint: z
        .string()
        .min(1)
        .describe('Sprint id, exact sprint name, "active", or "backlog".'),
      boardId: z.number().int().positive().optional().describe("Board to resolve \"active\" or a name on."),
    }),
    async execute({ keys: rawKeys, sprint: rawSprint, boardId }, ctx) {
      try {
        const keys = [...new Set(rawKeys.map(parseKey))];
        const projectKey = keys[0]!.split("-")[0]!;
        const jira = await client();
        const target = rawSprint.trim();
        let sprint: JiraSprint | null = null;
        if (target.toLowerCase() !== "backlog") {
          if (/^\d+$/.test(target)) {
            sprint = await jira.getSprint(Number(target));
          } else {
            const open = await sprintsFor(jira, projectKey, ["active", "future"], boardId);
            const matches =
              target.toLowerCase() === "active"
                ? open.filter((s) => s.state === "active")
                : open.filter((s) => s.name.trim().toLowerCase() === target.toLowerCase());
            if (matches.length !== 1) {
              const list = open.map(describeSprint).join("\n") || "(none)";
              return toolError(
                `${matches.length === 0 ? "No" : "More than one"} open sprint matches "${target}" on ${projectKey}. Pass a sprint id or boardId. Open sprints:\nID\tSTATE\tBOARD\tNAME\tDATES\n${list}`,
              );
            }
            sprint = matches[0]!;
          }
          if (sprint.state === "closed") return toolError(`Sprint ${sprint.id} "${sprint.name}" is closed; Jira cannot move issues into it.`);
        }
        const issues = await Promise.all(keys.map((key) => jira.getIssue(key)));
        const destination = sprint ? `sprint ${sprint.id} "${sprint.name}" (${sprint.state})` : "the backlog";
        const refusal = await authorizeAgentWrite(
          {
            action: "sprint",
            issueKey: keys[0]!,
            summary: `Move ${keys.length === 1 ? keys[0] : `${keys.length} issues`} to ${destination}`,
            details: [
              { label: "To", value: destination },
              ...issues.map((issue) => ({ label: issue.key, value: issue.summary })),
            ],
          },
          ctx,
        );
        if (refusal !== null) return toolError(refusal);
        if (sprint) await jira.moveIssuesToSprint(sprint.id, keys);
        else await jira.moveIssuesToBacklog(keys);
        for (const key of keys) published(key);
        return `Moved ${keys.join(", ")} to ${destination}.`;
      } catch (error) {
        return toolError(error);
      }
    },
  });

  bb.agents.registerTool({
    name: "jira_delete_issue",
    description:
      "Permanently delete a Jira issue. This cannot be undone. May pause for approval.",
    instructions:
      "Only call jira_delete_issue when the user explicitly asked for the issue to be deleted; prefer a transition such as Done or Won't Do otherwise.",
    presentation: { label: { pending: "Deleting Jira issue", completed: "Deleted Jira issue" } },
    parameters: z.object({
      key: keyParam,
      deleteSubtasks: z.boolean().default(false).describe("Also delete its sub-tasks."),
    }),
    async execute({ key: rawKey, deleteSubtasks }, ctx) {
      try {
        const key = parseKey(rawKey);
        const jira = await client();
        const issue = await jira.getIssue(key);
        const refusal = await authorizeAgentWrite(
          {
            action: "delete",
            issueKey: key,
            summary: `Permanently delete ${key}${deleteSubtasks ? " and its sub-tasks" : ""}`,
            details: [
              { label: "Issue", value: `${key} ${issue.summary}` },
              { label: "Type", value: issue.issueType },
              { label: "Status", value: issue.status },
            ],
          },
          ctx,
        );
        if (refusal !== null) return toolError(refusal);
        await jira.deleteIssue(key, deleteSubtasks);
        await bb.storage.kv.delete(`threads:${key}`);
        published(key, true);
        return `Deleted ${key}.`;
      } catch (error) {
        return toolError(error);
      }
    },
  });

  bb.agents.contributeInstructions(({ projectId }) => {
    const keys = linkedKeys(projectId);
    if (keys.length === 0) return null;
    return `This BB project is linked to Jira project${keys.length === 1 ? "" : "s"} ${keys.join(", ")}. jira_search_issues and new issues default to ${keys.length === 1 ? "it" : "them"}; use jira_search_all_issues only when the user asks about other Jira projects.`;
  });

  // ------------------------------------------------------------------
  // @-mentions: attach an issue's current state to a message.
  // ------------------------------------------------------------------

  bb.ui.registerMentionProvider({
    id: "jira-issue",
    label: "Jira issues",
    async search({ query, projectId }) {
      try {
        const jira = await client();
        const keys = linkedKeys(projectId);
        if (keys.length > 0) {
          const { issues } = await jira.search(
            buildViewJql({ view: "all", projectKey: "", projectKeys: keys, text: query, includeDone: true }),
            { maxResults: 20 },
          );
          return issues.map((issue) => ({ id: issue.key, title: issue.key, subtitle: issue.summary }));
        }
        const picked = await jira.pickIssues(query);
        return picked.slice(0, 20).map((issue) => ({
          id: issue.key,
          title: issue.key,
          subtitle: issue.summary,
        }));
      } catch {
        return [];
      }
    },
    async resolve(itemId) {
      const jira = await client();
      const key = parseKey(itemId);
      const [issue, comments] = await Promise.all([jira.getIssue(key), jira.listComments(key)]);
      return { context: formatIssue(issue, comments.comments, comments.total) };
    },
  });
}
