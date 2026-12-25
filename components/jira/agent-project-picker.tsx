// Choosing where "Send to agent" starts: a searchable list of BB projects, and
// a folder picker that turns an existing folder into a new one. The folder
// picker sits inside the dialog instead of opening another, so the
// instructions and model already chosen stay in view.
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { AddedProject, AgentProject, AgentTargets, FolderListing } from "../../server";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { useJiraRpc } from "./hooks";
import { InlineError, errorText } from "./primitives";

const ROW_CLASS =
  "flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-state-hover max-md:pointer-coarse:py-2.5";

const TOUCH_CLASS = "max-md:pointer-coarse:h-10";

export function ProjectPicker({
  targets,
  value,
  disabled,
  onChange,
  onAddProject,
}: {
  targets: AgentTargets;
  value: string;
  disabled: boolean;
  onChange: (bbProjectId: string) => void;
  onAddProject: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();

  const wanted = query.trim().toLowerCase();
  const matches = (project: AgentProject) => project.name.toLowerCase().includes(wanted);
  const linkedIds = new Set(targets.linked.map((project) => project.bbProjectId));
  const linked = targets.linked.filter(matches);
  const others = targets.all.filter((project) => !linkedIds.has(project.bbProjectId) && matches(project));
  const shown = [...linked, ...others];
  const chosen = targets.all.find((project) => project.bbProjectId === value);
  const optionId = (index: number) => `${listId}-${index}`;

  const changeOpen = (next: boolean) => {
    setOpen(next);
    setQuery("");
    setActive(0);
  };
  const choose = (project: AgentProject) => {
    changeOpen(false);
    onChange(project.bbProjectId);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (shown.length === 0) return;
      const next = (active + (event.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length;
      setActive(next);
      document.getElementById(optionId(next))?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter") {
      event.preventDefault();
      const project = shown[active];
      if (project !== undefined) choose(project);
    }
  };

  const option = (project: AgentProject, index: number) => (
    <div
      key={project.bbProjectId}
      id={optionId(index)}
      role="option"
      aria-selected={project.bbProjectId === value}
      className={cn(ROW_CLASS, "cursor-pointer", index === active && "bg-state-hover")}
      onClick={() => choose(project)}
    >
      <span className="min-w-0 flex-1 truncate">{project.name}</span>
      {project.bbProjectId === value ? <Icon name="Check" className="size-4 shrink-0" /> : null}
    </div>
  );
  const heading = "px-3 pb-0.5 pt-2 text-[11px] font-medium text-muted-foreground";

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          disabled={disabled}
          aria-label={chosen === undefined ? "BB project" : `BB project: ${chosen.name}`}
          className="h-9 w-full justify-between px-3 font-normal max-md:pointer-coarse:h-10"
        >
          <span className={cn("min-w-0 truncate", chosen === undefined && "text-muted-foreground")}>
            {chosen?.name ??
              (targets.linked.length > 1
                ? `${targets.linked.length} projects are linked to ${targets.jiraProjectKey} — pick one`
                : "Choose a BB project")}
          </span>
          <Icon name="ChevronDown" className="size-4 shrink-0 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        mobileTitle="BB project"
        autoFocusRef={inputRef}
        className="p-0 md:w-[var(--radix-popover-trigger-width)]"
      >
        <div className="border-b border-border p-2">
          <Input
            ref={inputRef}
            role="combobox"
            aria-expanded
            aria-controls={listId}
            aria-activedescendant={shown.length > 0 ? optionId(active) : undefined}
            aria-label="Search BB projects"
            placeholder="Search projects"
            value={query}
            className="h-8 text-sm"
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
          />
        </div>
        <div id={listId} role="listbox" aria-label="BB projects" className="max-h-60 overflow-y-auto py-1">
          {linked.length > 0 ? <div className={heading}>Linked to {targets.jiraProjectKey}</div> : null}
          {linked.map(option)}
          {linked.length > 0 && others.length > 0 ? <div className={heading}>Other projects</div> : null}
          {others.map((project, index) => option(project, linked.length + index))}
        </div>
        {shown.length === 0 ? (
          <p role="status" className="px-3 pb-3 text-xs text-muted-foreground">
            {wanted.length > 0 ? `No project matches “${query.trim()}”.` : "There are no BB projects yet."}
          </p>
        ) : null}
        <div className="border-t border-border py-1">
          <button
            type="button"
            className={ROW_CLASS}
            onClick={() => {
              changeOpen(false);
              onAddProject();
            }}
          >
            <Icon name="Plus" className="size-4 shrink-0 text-muted-foreground" />
            Add project
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** Picks an existing folder on a machine and makes it a BB project. */
export function AddProjectPanel({
  issueKey,
  machines,
  onAdded,
  onCancel,
}: {
  issueKey: string;
  machines: AgentTargets["machines"];
  onAdded: (added: AddedProject) => void;
  onCancel: () => void;
}) {
  const rpc = useJiraRpc();
  const [hostId, setHostId] = useState(machines.find((machine) => machine.connected)?.hostId ?? "");
  const [path, setPath] = useState("");
  const [listing, setListing] = useState<FolderListing | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  const pathRef = useRef<HTMLInputElement>(null);
  // Drop answers for a folder the user has already moved past.
  const generation = useRef(0);

  const browse = useCallback(
    (machine: string, target: string | null) => {
      const current = ++generation.current;
      setLoading(true);
      setError(null);
      rpc.call("listFolders", { hostId: machine, path: target }).then(
        (next) => {
          if (current !== generation.current) return;
          setListing(next);
          setPath(next.directory);
          setLoading(false);
        },
        (reason: unknown) => {
          if (current !== generation.current) return;
          setError(errorText(reason));
          setLoading(false);
        },
      );
    },
    [rpc],
  );

  useEffect(() => {
    if (hostId.length > 0) browse(hostId, null);
    return () => {
      generation.current += 1;
    };
  }, [browse, hostId]);

  // A long path is cut on a narrow screen; its end is the folder being shown.
  useEffect(() => {
    if (pathRef.current !== null) pathRef.current.scrollLeft = pathRef.current.scrollWidth;
  }, [listing]);

  const add = () => {
    if (busy || path.trim().length === 0) return;
    generation.current += 1;
    setLoading(false);
    setBusy(true);
    setError(null);
    rpc
      .call("addProject", { key: issueKey, hostId, path })
      .then(onAdded, (reason: unknown) => {
        setError(errorText(reason));
        setBusy(false);
      });
  };

  if (hostId.length === 0) {
    return (
      <div className="grid gap-2 rounded-md border border-border p-3">
        <p className="text-sm text-muted-foreground">
          No machine is online. Start bb on one, then try again.
        </p>
        <Button type="button" size="sm" variant="ghost" className={cn("justify-self-end", TOUCH_CLASS)} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    );
  }

  return (
    <div role="group" aria-label="Add project" className="grid gap-2 rounded-md border border-border p-3">
      {machines.length > 1 ? (
        <Select
          value={hostId}
          disabled={busy}
          onValueChange={(next) => {
            setListing(null);
            setPath("");
            setHostId(next);
          }}
        >
          <SelectTrigger aria-label="Machine with the folder">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {machines.map((machine) => (
              <SelectItem key={machine.hostId} value={machine.hostId} disabled={!machine.connected}>
                {machine.connected ? machine.name : `${machine.name} — offline`}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}
      <div className="flex items-center gap-1.5">
        <Button
          type="button"
          size="icon"
          variant="outline"
          className="size-9 shrink-0 max-md:pointer-coarse:size-10"
          aria-label="Go to parent folder"
          disabled={busy || loading || listing === null || listing.parent === null}
          onClick={() => browse(hostId, listing?.parent ?? null)}
        >
          <Icon name="ArrowUp" className="size-4" />
        </Button>
        <Input
          ref={pathRef}
          aria-label="Project folder"
          aria-invalid={error !== null}
          aria-describedby={error === null ? undefined : errorId}
          placeholder="/path/to/project"
          value={path}
          disabled={busy}
          className="font-mono text-xs"
          onChange={(event) => {
            setPath(event.target.value);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            browse(hostId, path.trim() || null);
          }}
        />
      </div>
      {error === null ? null : (
        <div id={errorId}>
          <InlineError message={error} />
        </div>
      )}
      <ul aria-label="Folders" aria-busy={loading} className="h-40 overflow-y-auto rounded-md border border-border py-1">
        {listing === null ? (
          <li className="px-3 py-2 text-xs text-muted-foreground">{loading ? "Loading…" : "No folder to show."}</li>
        ) : listing.folders.length === 0 ? (
          <li className="px-3 py-2 text-xs text-muted-foreground">No folders inside this one.</li>
        ) : (
          listing.folders.map((folder) => (
            <li key={folder.path}>
              <button
                type="button"
                disabled={busy}
                className={ROW_CLASS}
                onClick={() => browse(hostId, folder.path)}
              >
                <Icon name="Folder" className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{folder.name}</span>
                {folder.projectName === null ? null : (
                  <span className="max-w-[45%] shrink-0 truncate text-xs text-muted-foreground">
                    {folder.projectName === folder.name ? "BB project" : `Project: ${folder.projectName}`}
                  </span>
                )}
              </button>
            </li>
          ))
        )}
      </ul>
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" className={TOUCH_CLASS} disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className={TOUCH_CLASS}
          disabled={busy || path.trim().length === 0}
          onClick={add}
        >
          {busy ? "Adding…" : "Add this folder"}
        </Button>
      </div>
    </div>
  );
}
