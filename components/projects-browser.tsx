"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { userGet, userSet } from "@/lib/user-storage";

type Project = { id: string; name: string; icon: string | null; description?: string | null };
type Agent = { id: string; name: string; emoji?: string; accentColor?: string };
type ThreadSummary = {
  id: string;
  title: string;
  updatedAt: string;
  projectId: string | null;
  agentId?: string | null;
};

type ProjectsBrowserProps = {
  projects: Project[];
  threads: ThreadSummary[];
  agents: Agent[];
  onOpenProject: (projectId: string) => void;
  onOpenThread: (threadId: string) => void;
  onNewChatInProject: (projectId: string) => void;
  onCreateProject: () => void;
  onRenameProject: (projectId: string, name: string) => void;
  /** Set a project's one-line description; omitted when the feature that uses it is off. */
  onDescribeProject?: (projectId: string, description: string) => void;
  onDeleteProject: (projectId: string) => void;
};

type ProjectStats = {
  chatCount: number;
  lastThread: ThreadSummary | null;
  topAgent: Agent | null;
  topAgentCount: number;
};

type SortKey = "activity" | "name" | "chats";
type SortDir = "asc" | "desc";
const SORT_KEY = "agents-projects-sort";

const FolderIcon = (
  <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24">
    <path d="M2.25 12.75V12A2.25 2.25 0 014.5 9.75h15A2.25 2.25 0 0121.75 12v.75m-8.69-6.44l-2.12-2.12a1.5 1.5 0 00-1.061-.44H4.5A2.25 2.25 0 002.25 6v12a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9a2.25 2.25 0 00-2.25-2.25h-5.379a1.5 1.5 0 01-1.06-.44z" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const PlusIcon = (
  <svg aria-hidden="true" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
    <path d="M12 5v14m-7-7h14" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const DotsIcon = (
  <svg aria-hidden="true" className="h-4 w-4" fill="currentColor" viewBox="0 0 24 24">
    <circle cx="5" cy="12" r="1.75" /><circle cx="12" cy="12" r="1.75" /><circle cx="19" cy="12" r="1.75" />
  </svg>
);

const DAY = 86_400_000;

export function formatActivity(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  const delta = now - d.getTime();
  if (delta < 60_000) return "just now";
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)} min ago`;
  if (delta < DAY) { const h = Math.floor(delta / 3_600_000); return `${h} ${h === 1 ? "hour" : "hours"} ago`; }
  if (delta < 2 * DAY) return "yesterday";
  if (delta < 7 * DAY) return `${Math.floor(delta / DAY)} days ago`;
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

function stripLeadingEmoji(name: string): string {
  return name.replace(/^\p{Extended_Pictographic}+\s+/u, "");
}

function computeStats(projectId: string, threads: ThreadSummary[], agents: Agent[]): ProjectStats {
  const own = threads.filter((t) => t.projectId === projectId);
  let lastThread: ThreadSummary | null = null;
  const agentCounts = new Map<string, number>();
  for (const t of own) {
    if (!lastThread || t.updatedAt > lastThread.updatedAt) lastThread = t;
    if (t.agentId) agentCounts.set(t.agentId, (agentCounts.get(t.agentId) || 0) + 1);
  }
  let topAgent: Agent | null = null;
  let topAgentCount = 0;
  for (const [agentId, count] of agentCounts) {
    if (count <= topAgentCount) continue;
    const agent = agents.find((a) => a.id === agentId);
    if (agent) { topAgent = agent; topAgentCount = count; }
  }
  return { chatCount: own.length, lastThread, topAgent, topAgentCount };
}

function loadSort(): { key: SortKey; dir: SortDir } {
  try {
    const raw = userGet(SORT_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (["activity", "name", "chats"].includes(parsed.key) && ["asc", "desc"].includes(parsed.dir)) return parsed;
    }
  } catch { /* ignore */ }
  return { key: "activity", dir: "desc" };
}

export function ProjectsBrowser({
  projects,
  threads,
  agents,
  onOpenProject,
  onOpenThread,
  onNewChatInProject,
  onCreateProject,
  onRenameProject,
  onDescribeProject,
  onDeleteProject,
}: ProjectsBrowserProps) {
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>(() => loadSort());

  function toggleSort(key: SortKey) {
    setSort((prev) => {
      const next = prev.key === key
        ? { key, dir: prev.dir === "asc" ? "desc" as SortDir : "asc" as SortDir }
        : { key, dir: key === "name" ? "asc" as SortDir : "desc" as SortDir };
      userSet(SORT_KEY, JSON.stringify(next));
      return next;
    });
  }

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = projects
      .map((project) => ({ project, stats: computeStats(project.id, threads, agents) }))
      .filter(({ project }) => !q || project.name.toLowerCase().includes(q));
    const sign = sort.dir === "asc" ? 1 : -1;
    list.sort((a, b) => {
      let cmp = 0;
      if (sort.key === "name") cmp = a.project.name.localeCompare(b.project.name);
      else if (sort.key === "chats") cmp = a.stats.chatCount - b.stats.chatCount;
      else {
        const la = a.stats.lastThread?.updatedAt ?? "";
        const lb = b.stats.lastThread?.updatedAt ?? "";
        cmp = la < lb ? -1 : la > lb ? 1 : 0;
      }
      if (cmp === 0) cmp = a.project.name.localeCompare(b.project.name) * (sort.key === "name" ? 1 : sign);
      return cmp * sign;
    });
    return list;
  }, [projects, threads, agents, search, sort]);

  const totalChats = useMemo(() => threads.filter((t) => t.projectId).length, [threads]);

  const sortLabel = (key: SortKey, label: string, align: "left" | "right" = "left", extraClass = "") => {
    const active = sort.key === key;
    const ariaSort = active ? (sort.dir === "asc" ? "ascending" : "descending") : "none";
    return (
      <th aria-sort={ariaSort} className={`px-3 py-2 font-medium ${align === "right" ? "text-right" : "text-left"} ${extraClass}`} scope="col">
        <button
          className="inline-flex items-center gap-1 rounded hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--fg-accent)]"
          onClick={() => toggleSort(key)}
          style={{ color: active ? "var(--fg-text)" : "var(--fg-text-dim)" }}
          type="button"
        >
          {label}
          <span aria-hidden="true" className="text-[10px]">{active ? (sort.dir === "asc" ? "▲" : "▼") : ""}</span>
        </button>
      </th>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-col border-b px-4 pb-3 pt-4" style={{ borderColor: "var(--fg-elevated-border)" }}>
        <div className="mx-auto flex w-full max-w-5xl items-center gap-2">
          <input
            aria-label="Search projects"
            className="h-11 min-w-0 flex-1 rounded-lg border bg-transparent px-3 py-2 text-sm outline-none md:h-9"
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search projects..."
            style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
            type="text"
            value={search}
          />
          <button
            className="flex h-11 shrink-0 items-center gap-1.5 rounded-lg px-3.5 text-sm font-medium transition hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--fg-accent)] md:h-9 md:px-3"
            onClick={onCreateProject}
            style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}
            type="button"
          >
            {PlusIcon} New project
          </button>
        </div>
        {projects.length > 0 && (
          <div className="mx-auto mt-2 w-full max-w-5xl text-xs" style={{ color: "var(--fg-text-dim)" }}>
            {projects.length} {projects.length === 1 ? "project" : "projects"} · {totalChats} {totalChats === 1 ? "chat" : "chats"} in projects
          </div>
        )}
      </div>

      <div className="@container min-h-0 flex-1 overflow-y-auto p-4">
        <div className="mx-auto max-w-5xl">
          {projects.length === 0 && (
            <div className="rounded-xl border px-6 py-10 text-center" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
              <div className="text-sm font-medium" style={{ color: "var(--fg-text)" }}>No projects yet</div>
              <p className="mx-auto mt-1 max-w-sm text-xs leading-5" style={{ color: "var(--fg-text-muted)" }}>
                Projects group related chats. New chats started in a project keep the same agent and workspace.
              </p>
              <button
                className="mt-4 inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium transition hover:opacity-90"
                onClick={onCreateProject}
                style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}
                type="button"
              >
                {PlusIcon} New project
              </button>
            </div>
          )}
          {projects.length > 0 && rows.length === 0 && (
            <div className="text-sm" style={{ color: "var(--fg-text-muted)" }}>No projects match “{search}”.</div>
          )}
          {rows.length > 0 && (
            <div className="overflow-x-auto rounded-xl border" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
              <table className="w-full table-fixed border-collapse text-sm md:min-w-[640px]">
                <thead>
                  <tr className="border-b text-xs" style={{ borderColor: "var(--fg-elevated-border)" }}>
                    {sortLabel("name", "Project")}
                    {sortLabel("chats", "Chats", "right", "hidden w-20 sm:table-cell")}
                    {sortLabel("activity", "Last activity", "left", "hidden w-32 sm:table-cell")}
                    <th className="hidden w-48 px-3 py-2 text-left font-medium md:table-cell" scope="col" style={{ color: "var(--fg-text-dim)" }}>Usual agent</th>
                    <th className="w-[162px] px-3 py-2 md:w-[144px]" scope="col"><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(({ project, stats }) => (
                    <ProjectRow
                      key={project.id}
                      project={project}
                      stats={stats}
                      onOpen={() => onOpenProject(project.id)}
                      onOpenThread={onOpenThread}
                      onNewChat={() => onNewChatInProject(project.id)}
                      onRename={(name) => onRenameProject(project.id, name)}
                      onDescribe={onDescribeProject ? (description) => onDescribeProject(project.id, description) : undefined}
                      onDelete={() => onDeleteProject(project.id)}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function ProjectRow({
  project,
  stats,
  onOpen,
  onOpenThread,
  onNewChat,
  onRename,
  onDescribe,
  onDelete,
}: {
  project: Project;
  stats: ProjectStats;
  onOpen: () => void;
  onOpenThread: (threadId: string) => void;
  onNewChat: () => void;
  onRename: (name: string) => void;
  onDescribe?: (description: string) => void;
  onDelete: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [describing, setDescribing] = useState(false);
  const [draftDescription, setDraftDescription] = useState(project.description ?? "");
  const [draftName, setDraftName] = useState(project.name);
  const [menuPos, setMenuPos] = useState<{ top?: number; bottom?: number; right: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuPopRef = useRef<HTMLDivElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const renameRef = useRef<HTMLInputElement>(null);

  // Viewport clearance below the trigger before flipping the portaled menu upward.
  const MENU_FLIP_THRESHOLD_PX = 140;

  useEffect(() => {
    if (!menuOpen || !menuPos) return;
    menuPopRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
  }, [menuOpen, menuPos]);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target) || menuPopRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === "Tab") {
        if (e.key === "Tab") e.preventDefault();
        setMenuOpen(false);
        menuButtonRef.current?.focus();
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
      const items = Array.from(menuPopRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
      if (!items.length) return;
      e.preventDefault();
      const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement);
      const nextIdx =
        e.key === "Home" ? 0
        : e.key === "End" ? items.length - 1
        : e.key === "ArrowDown" ? (currentIdx + 1) % items.length
        : (currentIdx <= 0 ? items.length - 1 : currentIdx - 1);
      items[nextIdx]?.focus();
    };
    const close = () => setMenuOpen(false);
    const onScroll = (e: Event) => {
      const target = e.target;
      if (target === document || (target instanceof Node && target.contains(menuButtonRef.current))) close();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [menuOpen]);

  // The table wrapper scrolls horizontally, which clips an absolute menu; anchor a fixed one to the button instead.
  function toggleMenu() {
    if (menuOpen) { setMenuOpen(false); return; }
    const rect = menuButtonRef.current?.getBoundingClientRect();
    if (!rect) return;
    const right = window.innerWidth - rect.right;
    const flipUp = window.innerHeight - rect.bottom < MENU_FLIP_THRESHOLD_PX;
    setMenuPos(flipUp ? { bottom: window.innerHeight - rect.top + 4, right } : { top: rect.bottom + 4, right });
    setMenuOpen(true);
  }

  function startRename() {
    setDraftName(project.name);
    setRenaming(true);
  }

  function commitRename() {
    const next = draftName.trim();
    setRenaming(false);
    if (next && next !== project.name) onRename(next);
  }

  function startDescribe() {
    setDraftDescription(project.description ?? "");
    setDescribing(true);
  }

  function commitDescribe() {
    const next = draftDescription.replace(/\s+/g, " ").trim();
    setDescribing(false);
    if (next !== (project.description ?? "")) onDescribe?.(next);
  }

  const { chatCount, lastThread, topAgent, topAgentCount } = stats;

  return (
    <tr className="group border-b last:border-b-0 transition hover:bg-[var(--fg-accent-subtle-bg)]" style={{ borderColor: "var(--fg-elevated-border)" }}>
      <td className="px-3 py-2.5 align-top">
        <div className="flex min-w-0 items-start gap-2.5">
          <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded text-sm" style={{ background: "var(--fg-page-bg)", color: "var(--fg-text-dim)" }}>{project.icon || FolderIcon}</span>
          <div className="min-w-0 flex-1">
            {renaming ? (
              <input
                ref={renameRef}
                autoFocus
                aria-label="Project name"
                onFocus={(e) => e.currentTarget.select()}
                className="w-full rounded border bg-transparent px-1.5 py-0.5 text-sm font-medium outline-none"
                onBlur={commitRename}
                onChange={(e) => setDraftName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") commitRename();
                  if (e.key === "Escape") { setRenaming(false); setDraftName(project.name); }
                }}
                style={{ borderColor: "var(--fg-accent)", color: "var(--fg-text)" }}
                value={draftName}
              />
            ) : (
              <a
                className="block truncate font-medium hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--fg-accent)]"
                href={`#chats/${encodeURIComponent(`[project:${project.name}]`)}`}
                onClick={(e) => { e.preventDefault(); onOpen(); }}
                style={{ color: "var(--fg-text)" }}
              >
                {project.name}
              </a>
            )}
            {onDescribe && (describing ? (
              <input
                autoFocus
                aria-label="Project description"
                className="mt-0.5 w-full rounded border bg-transparent px-1.5 py-0.5 text-xs outline-none"
                maxLength={200}
                onBlur={commitDescribe}
                onChange={(e) => setDraftDescription(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") commitDescribe();
                  if (e.key === "Escape") { setDescribing(false); setDraftDescription(project.description ?? ""); }
                }}
                placeholder="One line about what goes in this project"
                style={{ borderColor: "var(--fg-accent)", color: "var(--fg-text)" }}
                value={draftDescription}
              />
            ) : project.description ? (
              <div className="mt-0.5 truncate text-xs" style={{ color: "var(--fg-text-secondary)" }} title={project.description}>{project.description}</div>
            ) : null)}
            {lastThread ? (
              <button
                className="mt-0.5 block max-w-full truncate text-left text-xs hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--fg-accent)]"
                onClick={() => onOpenThread(lastThread.id)}
                style={{ color: "var(--fg-text-muted)" }}
                title={`Open last chat: ${lastThread.title}`}
                type="button"
              >
                {lastThread.title}
              </button>
            ) : (
              <div className="mt-0.5 text-xs" style={{ color: "var(--fg-text-dim)" }}>No chats yet</div>
            )}
          </div>
        </div>
      </td>
      <td className="hidden px-3 py-2.5 text-right align-top tabular-nums sm:table-cell" style={{ color: chatCount ? "var(--fg-text)" : "var(--fg-text-dim)" }}>
        {chatCount || "—"}
      </td>
      <td className="hidden whitespace-nowrap px-3 py-2.5 align-top sm:table-cell" style={{ color: lastThread ? "var(--fg-text-secondary)" : "var(--fg-text-dim)" }} title={lastThread ? new Date(lastThread.updatedAt).toLocaleString() : undefined}>
        {lastThread ? formatActivity(lastThread.updatedAt) : "—"}
      </td>
      <td className="hidden px-3 py-2.5 align-top md:table-cell">
        {topAgent ? (
          <span className="inline-flex max-w-[14rem] items-center gap-1.5 truncate" style={{ color: topAgent.accentColor || "var(--fg-text-secondary)" }} title={`${topAgent.name}: ${topAgentCount} of ${chatCount} chats`}>
            <span>{topAgent.emoji || "👤"}</span>
            <span className="truncate">{stripLeadingEmoji(topAgent.name)}</span>
            {topAgentCount < chatCount && <span className="shrink-0 text-xs" style={{ color: "var(--fg-text-dim)" }}>({topAgentCount} of {chatCount})</span>}
          </span>
        ) : (
          <span style={{ color: "var(--fg-text-dim)" }}>—</span>
        )}
      </td>
      <td className="px-3 py-2.5 align-top">
        <div className="flex items-center justify-end gap-1">
          <button
            className="inline-flex h-9 items-center gap-1 whitespace-nowrap rounded-lg border px-2.5 text-xs font-medium transition hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--fg-accent)] md:h-auto md:py-1"
            onClick={onNewChat}
            style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)", background: "var(--fg-page-bg)" }}
            title={`Start a new chat in ${project.name}`}
            type="button"
          >
            {PlusIcon} New chat
          </button>
          <div className="relative" ref={menuRef}>
            <button
              aria-expanded={menuOpen}
              aria-haspopup="menu"
              aria-label={`More options for ${project.name}`}
              className="flex h-9 w-9 items-center justify-center rounded transition hover:opacity-70 focus-visible:outline-2 focus-visible:outline-[var(--fg-accent)] md:h-auto md:w-auto md:p-1"
              onClick={toggleMenu}
              ref={menuButtonRef}
              style={{ color: "var(--fg-text-muted)" }}
              type="button"
            >
              {DotsIcon}
            </button>
            {menuOpen && menuPos && createPortal(
              <div
                className="fixed z-50 w-40 rounded-lg border py-1 shadow-lg"
                ref={menuPopRef}
                role="menu"
                style={{ ...menuPos, background: "var(--fg-panel)", borderColor: "var(--fg-panel-border)" }}
              >
                <button className="flex w-full items-center px-3 py-1.5 text-xs hover:opacity-70" onClick={() => { setMenuOpen(false); startRename(); }} role="menuitem" style={{ color: "var(--fg-text)" }} type="button">Rename</button>
                {onDescribe && <button className="flex w-full items-center px-3 py-1.5 text-xs hover:opacity-70" onClick={() => { setMenuOpen(false); startDescribe(); }} role="menuitem" style={{ color: "var(--fg-text)" }} type="button">{project.description ? "Edit description" : "Add description"}</button>}
                <button className="flex w-full items-center px-3 py-1.5 text-xs hover:opacity-70" onClick={() => { setMenuOpen(false); onDelete(); }} role="menuitem" style={{ color: "var(--fg-error-text)" }} type="button">Delete project…</button>
              </div>,
              document.body,
            )}
          </div>
        </div>
      </td>
    </tr>
  );
}
