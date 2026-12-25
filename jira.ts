// The Jira Cloud boundary: wire schemas, normalization into the plugin's own
// types, the write-permission policy, and a small REST v3 client.
//
// Kept out of server.ts so everything here is testable with a fake `fetch`
// and no plugin host. The only type imported by app.tsx is erased at build.
import { z } from "zod";
import { adfToMarkdown, markdownToAdf } from "./adf.js";
import { editAdf } from "./adf-edit.js";

export const API_TIMEOUT_MS = 20_000;
export const SEARCH_PAGE_SIZE = 50;
export const COMMENT_PAGE_SIZE = 50;

// ---------------------------------------------------------------------------
// Plugin-owned types. Every field is present; the Jira wire shape is parsed
// leniently and defaults are filled exactly once, in `normalize*`.
// ---------------------------------------------------------------------------

/** Jira's three workflow buckets, which is what colors a status everywhere. */
export type StatusCategory = "todo" | "inprogress" | "done";

export interface JiraUser {
  accountId: string;
  displayName: string;
  email: string;
}

export interface JiraIssueSummary {
  id: string;
  key: string;
  projectKey: string;
  summary: string;
  status: string;
  statusCategory: StatusCategory;
  issueType: string;
  subtask: boolean;
  /** The parent's key: a sub-task's parent, or the epic above a standard issue. */
  parentKey: string | null;
  priority: string;
  assignee: JiraUser | null;
  reporter: JiraUser | null;
  labels: string[];
  created: string;
  updated: string;
}

export interface JiraIssue extends JiraIssueSummary {
  /** Markdown, converted from ADF. */
  description: string;
  parent: { key: string; summary: string } | null;
  /** In Jira's order. */
  subtasks: JiraSubtask[];
  url: string;
}

export interface JiraSubtask {
  key: string;
  summary: string;
  status: string;
  statusCategory: StatusCategory;
}

export interface JiraDependency {
  id: string;
  key: string;
  projectKey: string;
  title: string;
  url: string;
  status: string;
  /** Native Jira category; done does not distinguish a cancelled status. */
  statusCategory: StatusCategory;
}

export interface JiraDependencies {
  key: string;
  /** Items this issue is blocked by (inward end of a Blocks link). */
  blockedBy: JiraDependency[];
  /** Items this issue blocks (outward end of a Blocks link). */
  blocking: JiraDependency[];
}

export const DEPENDENCY_MAX = 100;
const dependencyLinksSchema = z.object({
  key: z.string().min(1),
  fields: z.object({
    issuelinks: z.array(z.object({
      id: z.string().optional(),
      type: z.object({ name: z.string(), inward: z.string(), outward: z.string() }).loose(),
      inwardIssue: z.object({ key: z.string().min(1) }).loose().optional(),
      outwardIssue: z.object({ key: z.string().min(1) }).loose().optional(),
    }).loose().refine((link) => Boolean(link.inwardIssue) !== Boolean(link.outwardIssue), "Expected one linked end")),
  }).loose(),
}).loose();
const linkTypesSchema = z.object({
  issueLinkTypes: z.array(z.object({ id: z.string(), name: z.string(), inward: z.string(), outward: z.string() }).loose()),
}).loose();

/** Jira's own "Blocks" type, matched as dependency reads match it (the name may be localized). */
function isBlocksType(type: { name: string; inward: string; outward: string }): boolean {
  return type.name.trim().toLowerCase() === "blocks" ||
    (type.inward.trim().toLowerCase() === "is blocked by" && type.outward.trim().toLowerCase() === "blocks");
}

/** One Blocks link on an issue, seen from that issue. */
export interface BlockLink {
  id: string;
  /** The issue on the other end. */
  key: string;
  /** blockedBy: the other issue blocks this one. */
  direction: "blockedBy" | "blocking";
}

/**
 * Which create-link field names the blocker. Jira's docs and reports disagree,
 * so the first write checks the result and flips this when Jira read it the
 * other way.
 */
let blockerField: "inwardIssue" | "outwardIssue" = "inwardIssue";

const dependencyItemSchema = z.object({
  id: z.string().min(1), key: z.string().min(1),
  fields: z.object({
    summary: z.string(), project: z.object({ key: z.string().min(1) }).loose(),
    status: z.object({ name: z.string(), statusCategory: z.object({ key: z.enum(["new", "indeterminate", "done"]) }).loose() }).loose(),
  }).loose(),
}).loose();

export interface JiraComment {
  id: string;
  author: JiraUser | null;
  body: string;
  created: string;
  updated: string;
}

export interface JiraTransition {
  id: string;
  name: string;
  toStatus: string;
  toCategory: StatusCategory;
}

export interface JiraProject {
  id: string;
  key: string;
  name: string;
}

export interface JiraBoard {
  id: number;
  name: string;
  type: string;
}

export type SprintState = "active" | "future" | "closed";

export interface JiraSprint {
  id: number;
  name: string;
  state: SprintState;
  boardId: number | null;
  startDate: string | null;
  endDate: string | null;
  goal: string | null;
}

export interface JiraStatusOption {
  name: string;
  category: StatusCategory;
}

export interface JiraIssueType {
  id: string;
  name: string;
  subtask: boolean;
}

// ---------------------------------------------------------------------------
// Wire schemas.
// ---------------------------------------------------------------------------

const rawUserSchema = z
  .object({
    accountId: z.string().optional(),
    displayName: z.string().optional(),
    emailAddress: z.string().optional(),
    accountType: z.string().optional(),
  })
  .loose();

const rawStatusSchema = z
  .object({
    name: z.string().optional(),
    statusCategory: z.object({ key: z.string().optional() }).loose().optional(),
  })
  .loose();

const rawFieldsSchema = z
  .object({
    summary: z.string().nullable().optional(),
    status: rawStatusSchema.nullable().optional(),
    issuetype: z
      .object({ id: z.string().optional(), name: z.string().optional(), subtask: z.boolean().optional() })
      .loose()
      .nullable()
      .optional(),
    priority: z.object({ name: z.string().optional() }).loose().nullable().optional(),
    assignee: rawUserSchema.nullable().optional(),
    reporter: rawUserSchema.nullable().optional(),
    labels: z.array(z.string()).nullable().optional(),
    created: z.string().nullable().optional(),
    updated: z.string().nullable().optional(),
    project: z.object({ key: z.string().optional() }).loose().nullable().optional(),
    description: z.unknown().optional(),
    parent: z
      .object({
        key: z.string().optional(),
        fields: z.object({ summary: z.string().optional() }).loose().optional(),
      })
      .loose()
      .nullable()
      .optional(),
    subtasks: z
      .array(
        z
          .object({
            key: z.string(),
            fields: z
              .object({ summary: z.string().optional(), status: rawStatusSchema.nullable().optional() })
              .loose()
              .optional(),
          })
          .loose(),
      )
      .nullable()
      .optional(),
  })
  .loose();

export const rawIssueSchema = z
  .object({
    id: z.string().optional(),
    key: z.string(),
    fields: rawFieldsSchema.optional(),
  })
  .loose();

const rawSearchSchema = z
  .object({
    issues: z.array(rawIssueSchema).optional(),
    nextPageToken: z.string().nullable().optional(),
    isLast: z.boolean().optional(),
  })
  .loose();

const rawCommentSchema = z
  .object({
    id: z.string(),
    author: rawUserSchema.nullable().optional(),
    body: z.unknown().optional(),
    created: z.string().optional(),
    updated: z.string().optional(),
  })
  .loose();

const rawTransitionsSchema = z
  .object({
    transitions: z
      .array(
        z
          .object({
            id: z.string(),
            name: z.string().optional(),
            to: rawStatusSchema.optional(),
          })
          .loose(),
      )
      .optional(),
  })
  .loose();

const rawProjectSchema = z
  .object({ id: z.string(), key: z.string(), name: z.string().optional() })
  .loose();

const rawIssueTypeSchema = z
  .object({
    id: z.string(),
    name: z.string().optional(),
    subtask: z.boolean().optional(),
    hierarchyLevel: z.number().optional(),
  })
  .loose();

const rawBoardPageSchema = z
  .object({
    values: z.array(
      z.object({ id: z.number(), name: z.string(), type: z.string().default("") }).passthrough(),
    ),
    isLast: z.boolean().optional(),
  })
  .passthrough();

const rawSprintSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    state: z.enum(["active", "future", "closed"]),
    originBoardId: z.number().nullish(),
    startDate: z.string().nullish(),
    endDate: z.string().nullish(),
    goal: z.string().nullish(),
  })
  .passthrough();

const rawSprintPageSchema = z
  .object({ values: z.array(rawSprintSchema), isLast: z.boolean().optional() })
  .passthrough();

function normalizeSprint(raw: z.infer<typeof rawSprintSchema>): JiraSprint {
  return {
    id: raw.id,
    name: raw.name,
    state: raw.state,
    boardId: raw.originBoardId ?? null,
    startDate: raw.startDate ?? null,
    endDate: raw.endDate ?? null,
    goal: raw.goal ? raw.goal : null,
  };
}

/** Jira Software caps one sprint/backlog move at 50 issues. */
export const SPRINT_MOVE_LIMIT = 50;

const rawErrorSchema = z
  .object({
    errorMessages: z.array(z.string()).optional(),
    errors: z.record(z.string(), z.string()).optional(),
  })
  .loose();

// ---------------------------------------------------------------------------
// Pure helpers.
// ---------------------------------------------------------------------------

export function needsConfiguration(message: string): Error {
  return Object.assign(new Error(message), { name: "NeedsConfigurationError" });
}

/**
 * Accepts "acme", "acme.atlassian.net", or a full https URL and returns the
 * site origin. Jira Cloud is HTTPS-only, so an http URL is refused rather than
 * silently upgraded.
 */
export function normalizeSiteUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (trimmed.length === 0) return null;
  let candidate = trimmed;
  if (/^[a-z0-9][a-z0-9-]*$/i.test(candidate)) {
    candidate = `${candidate}.atlassian.net`;
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) candidate = `https://${candidate}`;
  try {
    const url = new URL(candidate);
    if (url.protocol !== "https:") return null;
    return `https://${url.host}`;
  } catch {
    return null;
  }
}

/** PROJ-123 — uppercase project key, a dash, a number. */
export function isIssueKey(value: string): boolean {
  return /^[A-Z][A-Z0-9_]{0,254}-[1-9][0-9]*$/.test(value);
}

export function isProjectKey(value: string): boolean {
  return /^[A-Z][A-Z0-9_]{0,254}$/.test(value);
}

export function normalizeIssueKey(value: string): string {
  return value.trim().toUpperCase();
}

export function statusCategory(key: string | undefined): StatusCategory {
  if (key === "done") return "done";
  if (key === "indeterminate") return "inprogress";
  return "todo";
}

function normalizeUser(raw: z.infer<typeof rawUserSchema> | null | undefined): JiraUser | null {
  if (raw === null || raw === undefined || raw.accountId === undefined) return null;
  return {
    accountId: raw.accountId,
    displayName: raw.displayName ?? raw.accountId,
    email: raw.emailAddress ?? "",
  };
}

export function normalizeIssueSummary(raw: z.infer<typeof rawIssueSchema>): JiraIssueSummary {
  const fields = raw.fields ?? {};
  return {
    id: raw.id ?? "",
    key: raw.key,
    projectKey: fields.project?.key ?? raw.key.slice(0, raw.key.lastIndexOf("-")),
    summary: fields.summary ?? "",
    status: fields.status?.name ?? "",
    statusCategory: statusCategory(fields.status?.statusCategory?.key),
    issueType: fields.issuetype?.name ?? "",
    subtask: fields.issuetype?.subtask ?? false,
    parentKey: fields.parent?.key ?? null,
    priority: fields.priority?.name ?? "",
    assignee: normalizeUser(fields.assignee),
    reporter: normalizeUser(fields.reporter),
    labels: fields.labels ?? [],
    created: fields.created ?? "",
    updated: fields.updated ?? "",
  };
}

export function normalizeIssue(
  raw: z.infer<typeof rawIssueSchema>,
  siteUrl: string,
): JiraIssue {
  const fields = raw.fields ?? {};
  const parent = fields.parent;
  return {
    ...normalizeIssueSummary(raw),
    description: adfToMarkdown(fields.description),
    parent:
      parent?.key === undefined
        ? null
        : { key: parent.key, summary: parent.fields?.summary ?? "" },
    subtasks: (fields.subtasks ?? []).map((subtask) => ({
      key: subtask.key,
      summary: subtask.fields?.summary ?? "",
      status: subtask.fields?.status?.name ?? "",
      statusCategory: statusCategory(subtask.fields?.status?.statusCategory?.key),
    })),
    url: `${siteUrl}/browse/${raw.key}`,
  };
}

/** Quotes a value for use inside JQL. */
export function jqlString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** `project = "A"` or `project in ("A", "B")`; "" for no keys. */
export function projectClause(keys: readonly string[]): string {
  const unique = [...new Set(keys)];
  if (unique.length === 0) return "";
  if (unique.length === 1) return `project = ${jqlString(unique[0] ?? "")}`;
  return `project in (${unique.map(jqlString).join(", ")})`;
}

/**
 * Restricts arbitrary JQL to the given projects, keeping its ORDER BY last:
 * `status = Done ORDER BY rank` → `project = "WEB" AND (status = Done) ORDER BY rank`.
 * The ORDER BY is found outside quoted strings, so `text ~ "order by"` is safe.
 */
export function scopeJql(jql: string, keys: readonly string[]): string {
  const clause = projectClause(keys);
  const trimmed = jql.trim();
  if (clause.length === 0) return trimmed;
  let orderAt = -1;
  let quote: string | null = null;
  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index];
    if (quote !== null) {
      if (char === "\\") index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/^order\s+by\b/i.test(trimmed.slice(index)) && (index === 0 || /\s/.test(trimmed[index - 1] ?? ""))) {
      orderAt = index;
      break;
    }
  }
  const where = (orderAt === -1 ? trimmed : trimmed.slice(0, orderAt)).trim();
  const order = orderAt === -1 ? "" : ` ${trimmed.slice(orderAt).trim()}`;
  return `${where.length > 0 ? `${clause} AND (${where})` : clause}${order}`;
}

export type IssueView = "assigned" | "reported" | "recent" | "all";

/**
 * The JQL behind the panel's saved views. A free-text query narrows any view
 * by summary/description text or, when it looks like an issue key, by key.
 */
export function buildViewJql(args: {
  view: IssueView;
  projectKey: string;
  /** A linked BB project's Jira projects; used when `projectKey` is empty. */
  projectKeys?: readonly string[];
  text: string;
  includeDone: boolean;
  /** Account ids to narrow to. Ignored by the "assigned" view, which is already narrowed. */
  assignees?: string[];
  /** Include unassigned issues in the assignee filter. */
  unassigned?: boolean;
}): string {
  const clauses: string[] = [];
  const projects = projectClause(args.projectKey.length > 0 ? [args.projectKey] : (args.projectKeys ?? []));
  if (projects.length > 0) clauses.push(projects);
  if (args.view === "assigned") {
    clauses.push("assignee = currentUser()");
  } else {
    const people = [...new Set(args.assignees ?? [])];
    const parts: string[] = [];
    if (people.length > 0) parts.push(`assignee in (${people.map(jqlString).join(", ")})`);
    if (args.unassigned === true) parts.push("assignee is EMPTY");
    if (parts.length === 1) clauses.push(parts[0] ?? "");
    if (parts.length > 1) clauses.push(`(${parts.join(" OR ")})`);
  }
  if (args.view === "reported") clauses.push("reporter = currentUser()");
  if (args.view === "recent") clauses.push("updated >= -14d");
  if (!args.includeDone) clauses.push("statusCategory != Done");
  const text = args.text.trim();
  if (text.length > 0) {
    const key = normalizeIssueKey(text);
    clauses.push(
      isIssueKey(key)
        ? `(key = ${jqlString(key)} OR text ~ ${jqlString(text)})`
        : `text ~ ${jqlString(text)}`,
    );
  }
  // Jira's enhanced search rejects an unbounded query, so an empty filter
  // still carries a restriction.
  if (clauses.length === 0) clauses.push("created >= -365d");
  return `${clauses.join(" AND ")} ORDER BY updated DESC`;
}

export function describeUser(user: JiraUser | null): string {
  return user === null ? "Unassigned" : user.displayName;
}

// ---------------------------------------------------------------------------
// Write permissions.
// ---------------------------------------------------------------------------

export const WRITE_ACTIONS = [
  "create",
  "update",
  "transition",
  "comment",
  "assign",
  "sprint",
  "delete",
] as const;
export type WriteAction = (typeof WRITE_ACTIONS)[number];

export const PERMISSION_ASK = "Ask every time";
export const PERMISSION_ALWAYS = "Always allow";
export const PERMISSION_OPTIONS = [PERMISSION_ASK, PERMISSION_ALWAYS];

/** The settings key that holds one action's policy. */
export function permissionSettingKey(action: WriteAction) {
  return `allow_${action}` as const;
}

export const ACTION_LABELS: Record<WriteAction, string> = {
  create: "Create issues",
  update: "Edit issue fields",
  transition: "Change status",
  comment: "Add or edit comments",
  assign: "Change assignee",
  sprint: "Move issues between sprints",
  delete: "Delete issues or comments",
};

/**
 * Anything other than an explicit "Always allow" asks. An unknown or missing
 * stored value therefore fails closed.
 */
export function requiresApproval(policy: unknown): boolean {
  return policy !== PERMISSION_ALWAYS;
}

// ---------------------------------------------------------------------------
// Client.
// ---------------------------------------------------------------------------

export interface JiraAccess {
  siteUrl: string;
  email: string;
  apiToken: string;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export class JiraError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "JiraError";
  }
}

export function describeJiraError(status: number, body: string): string {
  let detail = "";
  try {
    const parsed = rawErrorSchema.parse(JSON.parse(body));
    detail = [
      ...(parsed.errorMessages ?? []),
      ...Object.entries(parsed.errors ?? {}).map(([field, message]) => `${field}: ${message}`),
    ].join("; ");
  } catch {
    detail = body.slice(0, 300);
  }
  return `Jira responded ${status}${detail.length > 0 ? `: ${detail}` : ""}`;
}

export interface IssueFieldsInput {
  summary?: string;
  description?: string;
  priority?: string;
  labels?: string[];
}

export interface UpdateIssueInput extends IssueFieldsInput {
  /** Issue type name or id. */
  issueType?: string;
  /** The Markdown the edited description started from; saving is refused if Jira has another one by now. */
  descriptionBase?: string;
}

export interface CreateIssueInput extends IssueFieldsInput {
  projectKey: string;
  issueType: string;
  summary: string;
  assigneeAccountId?: string;
  parentKey?: string;
}

/** Maps plugin-level field edits onto a Jira `fields` object. */
export function toJiraFields(input: IssueFieldsInput): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (input.summary !== undefined) fields.summary = input.summary;
  if (input.description !== undefined) {
    fields.description =
      input.description.trim().length === 0 ? null : markdownToAdf(input.description);
  }
  if (input.priority !== undefined) fields.priority = { name: input.priority };
  if (input.labels !== undefined) fields.labels = input.labels;
  return fields;
}

function toComment(raw: z.infer<typeof rawCommentSchema>): JiraComment {
  return {
    id: raw.id,
    author: normalizeUser(raw.author),
    body: adfToMarkdown(raw.body),
    created: raw.created ?? "",
    updated: raw.updated ?? "",
  };
}

function commentPath(key: string, commentId: string): string {
  return `/rest/api/3/issue/${encodeURIComponent(key)}/comment/${encodeURIComponent(commentId)}`;
}

const ISSUE_FIELDS =
  "summary,status,issuetype,priority,assignee,reporter,labels,created,updated,project,description,parent,subtasks";
/** Search rows leave out the heavy fields only the issue view needs. */
const SEARCH_FIELDS = ISSUE_FIELDS.split(",").filter(
  (field) => field !== "description" && field !== "subtasks",
);

export class JiraClient {
  constructor(
    private readonly access: JiraAccess,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  get siteUrl(): string {
    return this.access.siteUrl;
  }

  private async request(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const auth = Buffer.from(`${this.access.email}:${this.access.apiToken}`).toString("base64");
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.access.siteUrl}${path}`, {
        method,
        headers: {
          authorization: `Basic ${auth}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
    } catch (error) {
      throw new Error(
        `Could not reach Jira at ${this.access.siteUrl} (${
          error instanceof Error ? error.message : String(error)
        })`,
      );
    }
    const text = await response.text();
    if (response.status === 401) {
      throw needsConfiguration(
        "Jira rejected the email or API token (HTTP 401). Check the Jira plugin settings.",
      );
    }
    if (!response.ok) {
      throw new JiraError(describeJiraError(response.status, text), response.status);
    }
    if (text.length === 0) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("Jira returned a non-JSON response");
    }
  }

  async myself(): Promise<JiraUser> {
    const user = normalizeUser(rawUserSchema.parse(await this.request("GET", "/rest/api/3/myself")));
    if (user === null) throw new Error("Jira did not identify the current user");
    return user;
  }

  async search(
    jql: string,
    options: { maxResults?: number; nextPageToken?: string } = {},
  ): Promise<{ issues: JiraIssueSummary[]; nextPageToken: string | null }> {
    const raw = rawSearchSchema.parse(
      await this.request("POST", "/rest/api/3/search/jql", {
        jql,
        maxResults: options.maxResults ?? SEARCH_PAGE_SIZE,
        fields: SEARCH_FIELDS,
        ...(options.nextPageToken === undefined ? {} : { nextPageToken: options.nextPageToken }),
      }),
    );
    return {
      issues: (raw.issues ?? []).map(normalizeIssueSummary),
      nextPageToken: raw.isLast === true ? null : (raw.nextPageToken ?? null),
    };
  }

  async getIssue(key: string): Promise<JiraIssue> {
    const raw = rawIssueSchema.parse(
      await this.request(
        "GET",
        `/rest/api/3/issue/${encodeURIComponent(key)}?fields=${ISSUE_FIELDS}`,
      ),
    );
    return normalizeIssue(raw, this.access.siteUrl);
  }

  async getDependencies(key: string): Promise<JiraDependencies> {
    const raw = dependencyLinksSchema.parse(await this.request(
      "GET", `/rest/api/3/issue/${encodeURIComponent(key)}?fields=issuelinks`,
    ));
    const links = raw.fields.issuelinks.filter(({ type }) => isBlocksType(type));
    if (links.length > DEPENDENCY_MAX) {
      throw new Error(`Too many Jira dependencies (maximum ${DEPENDENCY_MAX}); no partial result was returned.`);
    }
    const blockedBy = [...new Set(links.flatMap((link) => link.inwardIssue ? [link.inwardIssue.key] : []))];
    const blocking = [...new Set(links.flatMap((link) => link.outwardIssue ? [link.outwardIssue.key] : []))];
    const keys = [...new Set([...blockedBy, ...blocking])];
    const items = new Map<string, JiraDependency>();
    // Link snapshots can omit statusCategory. Fetch each distinct issue's current state.
    for (let offset = 0; offset < keys.length; offset += 5) {
      await Promise.all(keys.slice(offset, offset + 5).map(async (key) => {
        const issue = dependencyItemSchema.parse(await this.request(
          "GET", `/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary,project,status`,
        ));
        items.set(key, {
          id: issue.id, key: issue.key, projectKey: issue.fields.project.key, title: issue.fields.summary,
          url: `${this.access.siteUrl}/browse/${issue.key}`, status: issue.fields.status.name,
          statusCategory: statusCategory(issue.fields.status.statusCategory.key),
        });
      }));
    }
    return { key: raw.key, blockedBy: blockedBy.map((key) => items.get(key)!), blocking: blocking.map((key) => items.get(key)!) };
  }

  /** The issue's Blocks links with their ids, for writes. `key` is Jira's canonical key. */
  async getBlockLinks(key: string): Promise<{ key: string; links: BlockLink[] }> {
    const raw = dependencyLinksSchema.parse(await this.request(
      "GET", `/rest/api/3/issue/${encodeURIComponent(key)}?fields=issuelinks`,
    ));
    const links = raw.fields.issuelinks.filter(({ type }) => isBlocksType(type)).map((link) => {
      if (link.id === undefined) throw new Error(`Jira returned a link on ${raw.key} without an id.`);
      return link.inwardIssue
        ? { id: link.id, key: link.inwardIssue.key, direction: "blockedBy" as const }
        : { id: link.id, key: link.outwardIssue!.key, direction: "blocking" as const };
    });
    return { key: raw.key, links };
  }

  private async blocksTypeId(): Promise<string> {
    const types = linkTypesSchema.parse(await this.request("GET", "/rest/api/3/issueLinkType")).issueLinkTypes;
    const blocks = types.find(isBlocksType);
    if (blocks === undefined) throw new Error("This Jira site has no Blocks issue link type, so dependencies cannot be set.");
    return blocks.id;
  }

  /**
   * Links `blocker` blocks `blocked`, and confirms it from `blocked`'s side. If
   * Jira recorded it the other way round, that link is deleted and recreated
   * with the ends swapped, so a wrong-way link never stays.
   */
  async addBlocksLink(blocker: string, blocked: string): Promise<void> {
    const typeId = await this.blocksTypeId();
    const create = (field: typeof blockerField) =>
      this.request("POST", "/rest/api/3/issueLink", {
        type: { id: typeId },
        [field]: { key: blocker },
        [field === "inwardIssue" ? "outwardIssue" : "inwardIssue"]: { key: blocked },
      });
    const before = new Set((await this.getBlockLinks(blocked)).links.map((link) => link.id));
    await create(blockerField);
    const added = (await this.getBlockLinks(blocked)).links.filter((link) => !before.has(link.id) && link.key === blocker);
    if (added.some((link) => link.direction === "blockedBy")) return;
    const reversed = added.find((link) => link.direction === "blocking");
    if (reversed === undefined) throw new Error(`Jira accepted the link but ${blocked} does not show it. Check ${blocked} in Jira.`);
    await this.deleteIssueLink(reversed.id);
    blockerField = blockerField === "inwardIssue" ? "outwardIssue" : "inwardIssue";
    await create(blockerField);
    const fixed = (await this.getBlockLinks(blocked)).links.some((link) => link.key === blocker && link.direction === "blockedBy");
    if (!fixed) throw new Error(`Jira did not record ${blocker} blocking ${blocked}. Check ${blocked} in Jira.`);
  }

  async deleteIssueLink(linkId: string): Promise<void> {
    await this.request("DELETE", `/rest/api/3/issueLink/${encodeURIComponent(linkId)}`);
  }

  async createIssue(input: CreateIssueInput): Promise<{ key: string }> {
    const fields: Record<string, unknown> = {
      project: { key: input.projectKey },
      issuetype: /^\d+$/.test(input.issueType) ? { id: input.issueType } : { name: input.issueType },
      ...toJiraFields(input),
    };
    if (input.assigneeAccountId !== undefined) {
      fields.assignee = { accountId: input.assigneeAccountId };
    }
    if (input.parentKey !== undefined) fields.parent = { key: input.parentKey };
    const raw = z
      .object({ key: z.string() })
      .loose()
      .parse(await this.request("POST", "/rest/api/3/issue", { fields }));
    return { key: raw.key };
  }

  async updateIssue(
    key: string,
    { issueType, description, descriptionBase, ...input }: UpdateIssueInput,
  ): Promise<void> {
    // Read and merged before any write, so a refused description writes nothing.
    const edited = description === undefined ? {} : await this.editDescription(key, description, descriptionBase);
    // The type goes first and alone, so a refused type change writes nothing else.
    if (issueType !== undefined) await this.changeIssueType(key, issueType);
    const fields = { ...toJiraFields(input), ...edited };
    if (Object.keys(fields).length === 0) return;
    await this.request("PUT", `/rest/api/3/issue/${encodeURIComponent(key)}`, { fields });
  }

  /** The `description` field to write, without the nodes Markdown cannot show being lost; {} when nothing changed. */
  private async editDescription(key: string, markdown: string, base?: string): Promise<{ description?: unknown }> {
    const raw = rawIssueSchema.parse(
      await this.request("GET", `/rest/api/3/issue/${encodeURIComponent(key)}?fields=description`),
    );
    const current = raw.fields?.description ?? null;
    if (base !== undefined && base.trim() !== adfToMarkdown(current).trim()) {
      throw new Error(
        `Nothing was saved: the description of ${key} changed in Jira after you started editing. Copy your text, reload the issue, and edit it again.`,
      );
    }
    const next = editAdf(current, markdown, { edit: base !== undefined });
    if (next === current) return {};
    return { description: markdown.trim().length === 0 ? null : next };
  }

  /**
   * Changes the issue type with a plain edit and confirms Jira kept it. REST
   * cannot move an issue between a sub-task and a standard type, or between
   * types whose workflow or fields differ; those need Jira's Move issue.
   */
  private async changeIssueType(key: string, issueType: string): Promise<void> {
    const issuePath = `/rest/api/3/issue/${encodeURIComponent(key)}`;
    const readType = async () => {
      const fields = rawIssueSchema.parse(await this.request("GET", `${issuePath}?fields=issuetype,project`)).fields;
      return { type: fields?.issuetype ?? null, projectKey: fields?.project?.key ?? key.slice(0, key.lastIndexOf("-")) };
    };
    const current = await readType();
    const types = await this.listIssueTypes(current.projectKey);
    const wanted = issueType.trim().toLowerCase();
    const target = types.find((type) => type.id === issueType.trim() || type.name.toLowerCase() === wanted);
    if (target === undefined) {
      throw new Error(
        `${current.projectKey} has no issue type "${issueType}". Available: ${types.map((type) => type.name).join(", ") || "(none)"}.`,
      );
    }
    if (current.type?.id === target.id) return;
    if ((current.type?.subtask ?? false) !== target.subtask) {
      throw new Error(
        `Jira cannot change ${key} from ${current.type?.name ?? "its type"} to ${target.name} with an edit: one is a sub-task type and the other is not. Use Move issue in Jira.`,
      );
    }
    try {
      await this.request("PUT", issuePath, { fields: { issuetype: { id: target.id } } });
    } catch (error) {
      if (!(error instanceof JiraError)) throw error;
      throw new JiraError(
        `Jira refused to change ${key} to ${target.name} (${error.message}). Types with a different workflow or field configuration need Move issue in Jira.`,
        error.status,
      );
    }
    const after = await readType();
    if (after.type?.id !== target.id) {
      throw new Error(
        `Jira accepted the edit but ${key} is still ${after.type?.name ?? "unchanged"}, not ${target.name}. Types with a different workflow or field configuration need Move issue in Jira.`,
      );
    }
  }

  async deleteIssue(key: string, deleteSubtasks: boolean): Promise<void> {
    await this.request(
      "DELETE",
      `/rest/api/3/issue/${encodeURIComponent(key)}?deleteSubtasks=${deleteSubtasks}`,
    );
  }

  async listTransitions(key: string): Promise<JiraTransition[]> {
    const raw = rawTransitionsSchema.parse(
      await this.request("GET", `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`),
    );
    return (raw.transitions ?? []).map((transition) => ({
      id: transition.id,
      name: transition.name ?? transition.id,
      toStatus: transition.to?.name ?? transition.name ?? "",
      toCategory: statusCategory(transition.to?.statusCategory?.key),
    }));
  }

  async transitionIssue(key: string, transitionId: string): Promise<void> {
    await this.request("POST", `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, {
      transition: { id: transitionId },
    });
  }

  async listComments(key: string): Promise<{ comments: JiraComment[]; total: number }> {
    const raw = z
      .object({
        comments: z.array(rawCommentSchema).optional(),
        total: z.number().optional(),
      })
      .loose()
      .parse(
        await this.request(
          "GET",
          `/rest/api/3/issue/${encodeURIComponent(key)}/comment?orderBy=-created&maxResults=${COMMENT_PAGE_SIZE}`,
        ),
      );
    const comments = (raw.comments ?? []).map((comment) => ({
      id: comment.id,
      author: normalizeUser(comment.author),
      body: adfToMarkdown(comment.body),
      created: comment.created ?? "",
      updated: comment.updated ?? "",
    }));
    // Fetched newest-first so the page holds the latest; shown oldest-first.
    return { comments: comments.reverse(), total: raw.total ?? comments.length };
  }

  async addComment(key: string, markdown: string): Promise<JiraComment> {
    const raw = rawCommentSchema.parse(
      await this.request("POST", `/rest/api/3/issue/${encodeURIComponent(key)}/comment`, {
        body: markdownToAdf(markdown),
      }),
    );
    return toComment(raw);
  }

  async getComment(key: string, commentId: string): Promise<JiraComment> {
    return toComment(
      rawCommentSchema.parse(await this.request("GET", commentPath(key, commentId))),
    );
  }

  async updateComment(key: string, commentId: string, markdown: string): Promise<JiraComment> {
    const path = commentPath(key, commentId);
    const current = rawCommentSchema.parse(await this.request("GET", path));
    const body = editAdf(current.body, markdown);
    if (body === current.body) return toComment(current);
    return toComment(rawCommentSchema.parse(await this.request("PUT", path, { body })));
  }

  async deleteComment(key: string, commentId: string): Promise<void> {
    await this.request("DELETE", commentPath(key, commentId));
  }

  async assignIssue(key: string, accountId: string | null): Promise<void> {
    await this.request("PUT", `/rest/api/3/issue/${encodeURIComponent(key)}/assignee`, {
      accountId,
    });
  }

  /** Scrum and kanban boards of one project (Jira Software agile API). */
  async listBoards(projectKey: string): Promise<JiraBoard[]> {
    const params = new URLSearchParams({ projectKeyOrId: projectKey, maxResults: "50" });
    const page = rawBoardPageSchema.parse(
      await this.request("GET", `/rest/agile/1.0/board?${params}`),
    );
    return page.values.map((board) => ({ id: board.id, name: board.name, type: board.type }));
  }

  /** Sprints of one board in the given states, oldest first as Jira returns them. */
  async listSprints(boardId: number, states: readonly SprintState[]): Promise<JiraSprint[]> {
    const sprints: JiraSprint[] = [];
    for (let startAt = 0; startAt < 1000; startAt += 50) {
      const params = new URLSearchParams({
        state: states.join(","),
        startAt: String(startAt),
        maxResults: "50",
      });
      const page = rawSprintPageSchema.parse(
        await this.request("GET", `/rest/agile/1.0/board/${boardId}/sprint?${params}`),
      );
      sprints.push(...page.values.map(normalizeSprint));
      if (page.isLast !== false || page.values.length === 0) break;
    }
    return sprints;
  }

  async getSprint(sprintId: number): Promise<JiraSprint> {
    return normalizeSprint(
      rawSprintSchema.parse(await this.request("GET", `/rest/agile/1.0/sprint/${sprintId}`)),
    );
  }

  /** The issue's current (active or future) sprint, or null when it sits in the backlog. */
  async getIssueSprint(key: string): Promise<JiraSprint | null> {
    const raw = z
      .object({ fields: z.object({ sprint: rawSprintSchema.nullish() }).passthrough() })
      .passthrough()
      .parse(
        await this.request("GET", `/rest/agile/1.0/issue/${encodeURIComponent(key)}?fields=sprint`),
      );
    return raw.fields.sprint ? normalizeSprint(raw.fields.sprint) : null;
  }

  /** Move up to 50 issues into a sprint (it must be active or future). */
  async moveIssuesToSprint(sprintId: number, keys: readonly string[]): Promise<void> {
    await this.request("POST", `/rest/agile/1.0/sprint/${sprintId}/issue`, { issues: keys });
  }

  /** Move up to 50 issues out of any sprint, back to the backlog. */
  async moveIssuesToBacklog(keys: readonly string[]): Promise<void> {
    await this.request("POST", "/rest/agile/1.0/backlog/issue", { issues: keys });
  }

  async findAssignableUsers(
    target: { issueKey: string } | { projectKey: string },
    query: string,
  ): Promise<JiraUser[]> {
    const params = new URLSearchParams({ query, maxResults: "20" });
    if ("issueKey" in target) params.set("issueKey", target.issueKey);
    else params.set("project", target.projectKey);
    const raw = z
      .array(rawUserSchema)
      .parse(await this.request("GET", `/rest/api/3/user/assignable/search?${params}`));
    return raw.map(normalizeUser).filter((user): user is JiraUser => user !== null);
  }

  /** Anyone on the site, for filters that are not tied to one project or issue. */
  async searchUsers(query: string): Promise<JiraUser[]> {
    const params = new URLSearchParams({ query, maxResults: "20" });
    const raw = z
      .array(rawUserSchema)
      .parse(await this.request("GET", `/rest/api/3/user/search?${params}`));
    return raw
      // App and customer accounts cannot be assignees.
      .filter((user) => user.accountType === undefined || user.accountType === "atlassian")
      .map(normalizeUser)
      .filter((user): user is JiraUser => user !== null);
  }

  async listProjects(): Promise<JiraProject[]> {
    const raw = z
      .object({ values: z.array(rawProjectSchema).optional() })
      .loose()
      .parse(await this.request("GET", "/rest/api/3/project/search?maxResults=100&orderBy=name"));
    return (raw.values ?? []).map((project) => ({
      id: project.id,
      key: project.key,
      name: project.name ?? project.key,
    }));
  }

  async listIssueTypes(projectKey: string): Promise<JiraIssueType[]> {
    const raw = z
      .object({ issueTypes: z.array(rawIssueTypeSchema).optional() })
      .loose()
      .parse(await this.request("GET", `/rest/api/3/project/${encodeURIComponent(projectKey)}`));
    return (raw.issueTypes ?? []).map((type) => ({
      id: type.id,
      name: type.name ?? type.id,
      subtask: type.subtask ?? false,
    }));
  }

  /** Every status any of the project's issue types can be in, deduplicated by name. */
  async listProjectStatuses(projectKey: string): Promise<JiraStatusOption[]> {
    const raw = z
      .array(z.object({ statuses: z.array(rawStatusSchema).optional() }).loose())
      .parse(
        await this.request("GET", `/rest/api/3/project/${encodeURIComponent(projectKey)}/statuses`),
      );
    const byName = new Map<string, JiraStatusOption>();
    for (const type of raw) {
      for (const status of type.statuses ?? []) {
        if (status.name === undefined || byName.has(status.name)) continue;
        byName.set(status.name, {
          name: status.name,
          category: statusCategory(status.statusCategory?.key),
        });
      }
    }
    return [...byName.values()];
  }

  async listPriorities(): Promise<string[]> {
    const raw = z
      .object({ values: z.array(z.object({ name: z.string() }).loose()).optional() })
      .loose()
      .parse(await this.request("GET", "/rest/api/3/priority/search?maxResults=50"));
    return (raw.values ?? []).map((priority) => priority.name);
  }

  async pickIssues(query: string): Promise<Array<{ key: string; summary: string }>> {
    const params = new URLSearchParams({ query, currentJQL: "" });
    const raw = z
      .object({
        sections: z
          .array(
            z
              .object({
                issues: z
                  .array(z.object({ key: z.string(), summaryText: z.string().optional() }).loose())
                  .optional(),
              })
              .loose(),
          )
          .optional(),
      })
      .loose()
      .parse(await this.request("GET", `/rest/api/3/issue/picker?${params}`));
    const seen = new Set<string>();
    const picked: Array<{ key: string; summary: string }> = [];
    for (const section of raw.sections ?? []) {
      for (const issue of section.issues ?? []) {
        if (seen.has(issue.key)) continue;
        seen.add(issue.key);
        picked.push({ key: issue.key, summary: issue.summaryText ?? "" });
      }
    }
    return picked;
  }
}
