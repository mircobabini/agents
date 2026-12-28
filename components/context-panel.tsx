"use client";

/**
 * Agent file editor used from the Agents view.
 */

import { useState, useEffect, useRef } from "react";
import { EditVariantToggle, MarkdownEditorBody, useStoredEditVariant, type EditVariant } from "./markdown-editor";
import { MarkdownContent } from "./markdown-content";
import { plainHeadingText } from "@/lib/heading-text";

/**
 * Edit mode for the context file editor.
 *   - "rich" — Notion-style WYSIWYG via TipTap (default for new sessions).
 *   - "code" — Raw markdown in a plaintext textarea (the original editor).
 *
 * Per-user preference is persisted in localStorage so a contributor who lives
 * in raw markdown doesn't have to flip the toggle every session.
 */
const EDIT_MODE_STORAGE_KEY = "agents-context-edit-mode";

type LoadPolicy = "always" | "sometimes" | "never";

type ContextFileMeta = {
  id: string;
  sectionId: string;
  name: string;
  loadPolicy: LoadPolicy;
  selected: boolean;
  tokens: number;
  modes: string[];
  folderId?: string;
};

type ContextFile = ContextFileMeta & { content: string };
// ─── Agent File Editor (renders in workspace pane, matches artifact UI exactly) ───

function copyToClipboard(text: string) {
  navigator.clipboard.writeText(text).catch(() => {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
  });
}

export function ContextFileEditor({
  sectionId,
  sectionName,
  fileId,
  folderId,
  onClose,
  onSave,
}: {
  sectionId: string;
  sectionName: string;
  fileId: string;
  folderId?: string;
  onClose: () => void;
  onSave?: () => void;
}) {
  const [file, setFile] = useState<ContextFile | null>(null);
  const [content, setContent] = useState("");
  const [name, setName] = useState("");
  const [emoji, setEmoji] = useState("");
  const [accentColor, setAccentColor] = useState("");
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const savingRef = useRef(false);
  const latestContentRef = useRef("");
  const apiPathRef = useRef("");
  const [savedFlash, setSavedFlash] = useState(false);
  const [copied, setCopied] = useState(false);
  const [showToc, setShowToc] = useState(false);
  const [breadcrumbFlash, setBreadcrumbFlash] = useState(true);
  const [fileModes, setFileModes] = useState<string[]>([]);
  const [availableModes, setAvailableModes] = useState<Array<{ id: string; name: string; icon: string }>>([]);
  // Rich vs raw-markdown view mode. Default = rich; user preference persists.
  const [editMode, setEditMode] = useStoredEditVariant(EDIT_MODE_STORAGE_KEY);
  // Local active file inside a folder, lets us swap between identity.md and soul.md
  // without round-tripping through the parent.
  const [activeFileId, setActiveFileId] = useState(fileId);
  // List of files in the current folder (for the tab strip on agent edits)
  const [folderFiles, setFolderFiles] = useState<Array<{ id: string; name: string }>>([]);
  // Display name for the folder (e.g. "🎧 Botley" instead of "botley")
  const [folderDisplayName, setFolderDisplayName] = useState<string>(folderId || "");
  // Split view: read-only preview of a different context file alongside the editor.
  // Pick list is built from the same /api/context payload we already fetch elsewhere.
  type SplitPickItem = {
    key: string;          // unique key for <option>
    label: string;        // dropdown label (Section / Folder / File)
    sectionId: string;
    fileId: string;
    folderId?: string;
  };
  const [splitOpen, setSplitOpen] = useState(false);
  const [splitPickList, setSplitPickList] = useState<SplitPickItem[]>([]);
  const [splitTarget, setSplitTarget] = useState<SplitPickItem | null>(null);
  const [splitContent, setSplitContent] = useState<string>("");
  const [splitLoading, setSplitLoading] = useState(false);
  const isRefSection = sectionId.startsWith("ref-");
  const isAgentSection = sectionId === "agents";

  // Reset active file id whenever a new edit target opens
  useEffect(() => { setActiveFileId(fileId); }, [fileId, folderId]);

  // Build the API path — folder files use /folders/<folderId>/<fileId>
  const apiPath = folderId
    ? `/api/context/${sectionId}/folders/${folderId}/${activeFileId}`
    : `/api/context/${sectionId}/${activeFileId}`;

  useEffect(() => {
    // Flash breadcrumb on open to draw attention to the editor
    setBreadcrumbFlash(true);
    const t = setTimeout(() => setBreadcrumbFlash(false), 1500);
    return () => clearTimeout(t);
  }, [sectionId, fileId, folderId]);

  // Fetch folder file list + display name for the tab strip + breadcrumb label
  useEffect(() => {
    if (!folderId) {
      setFolderFiles([]);
      setFolderDisplayName(folderId || "");
      return;
    }
    fetch("/api/context")
      .then((r) => r.json())
      .then((data) => {
        const folders = (data.folders?.[sectionId] || []) as Array<{
          id: string;
          name: string;
          files: Array<{ id: string; name: string }>;
        }>;
        const folder = folders.find((f) => f.id === folderId);
        if (folder) {
          setFolderFiles(folder.files.map((f) => ({ id: f.id, name: f.name })));
          setFolderDisplayName(folder.name);
        }
      })
      .catch(() => {});
  }, [sectionId, folderId]);

  useEffect(() => {
    apiPathRef.current = apiPath;
    fetch(apiPath)
      .then((r) => r.json())
      .then((data) => {
        setFile(data);
        setContent(data.content || "");
        latestContentRef.current = data.content || "";
        setName(data.name || "");
        setFileModes(data.modes || []);
        setEmoji(data.emoji || "");
        setAccentColor(data.accentColor || "");
        setDirty(false);
      })
      .catch(() => {});
  }, [apiPath]);

  useEffect(() => {
    if (isRefSection) {
      fetch("/api/modes").then((r) => r.json()).then((d) => setAvailableModes(d.modes || [])).catch(() => {});
    }
  }, [isRefSection]);

  // Build the split-view pick list (all editable context files across sections).
  // Refresh when the split opens or the underlying file/folder changes, so the
  // "different file" selector always reflects the current right-pane file.
  useEffect(() => {
    if (!splitOpen) return;
    fetch("/api/context")
      .then((r) => r.json())
      .then((data) => {
        const sectionList = (data.sections || []) as Array<{ id: string; name: string; structure: string }>;
        const flatFiles = (data.files || {}) as Record<string, Array<{ id: string; name: string }>>;
        const folderMap = (data.folders || {}) as Record<string, Array<{ id: string; name: string; files: Array<{ id: string; name: string }> }>>;
        const items: SplitPickItem[] = [];
        for (const section of sectionList) {
          // Flat files
          for (const f of flatFiles[section.id] || []) {
            items.push({
              key: `${section.id}/${f.id}`,
              label: `${section.name} / ${f.name || f.id}`,
              sectionId: section.id,
              fileId: f.id,
            });
          }
          // Folder files
          for (const folder of folderMap[section.id] || []) {
            for (const f of folder.files || []) {
              items.push({
                key: `${section.id}/${folder.id}/${f.id}`,
                label: `${section.name} / ${folder.name} / ${f.name || f.id}`,
                sectionId: section.id,
                fileId: f.id,
                folderId: folder.id,
              });
            }
          }
        }
        setSplitPickList(items);
        // If nothing selected yet, pick the first file that isn't the current right-pane file.
        if (!splitTarget) {
          const initial = items.find((it) => !(
            it.sectionId === sectionId &&
            it.fileId === activeFileId &&
            (it.folderId || undefined) === (folderId || undefined)
          )) || items[0] || null;
          setSplitTarget(initial);
        }
      })
      .catch(() => {});
  }, [splitOpen, sectionId, activeFileId, folderId, splitTarget]);

  // Load content for the currently picked split-view target.
  useEffect(() => {
    if (!splitOpen || !splitTarget) return;
    const path = splitTarget.folderId
      ? `/api/context/${splitTarget.sectionId}/folders/${splitTarget.folderId}/${splitTarget.fileId}`
      : `/api/context/${splitTarget.sectionId}/${splitTarget.fileId}`;
    setSplitLoading(true);
    fetch(path)
      .then((r) => r.json())
      .then((data) => { setSplitContent(data.content || ""); })
      .catch(() => { setSplitContent(""); })
      .finally(() => setSplitLoading(false));
  }, [splitOpen, splitTarget]);

  /** Extract name from first # heading in content */
  function extractName(text: string, fallback: string): string {
    const m = text.match(/^#\s+(.+)/m);
    if (!m) return fallback;
    return plainHeadingText(m[1])
      .replace(/'s Writing Style$/, "")
      .replace(/'s Voice Profile$/, "")
      .replace(/'s Voice$/, "")
      .trim();
  }

  const handleToggleMode = async (modeId: string) => {
    const next = fileModes.includes(modeId) ? fileModes.filter((m) => m !== modeId) : [...fileModes, modeId];
    setFileModes(next);
    await fetch(apiPath, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ modes: next }),
    });
    onSave?.();
  };

  const handleSave = async () => {
    if (!file || savingRef.current) return;
    const savePath = apiPath;
    const savedText = content;
    savingRef.current = true;
    setSaving(true);
    // Agent names come from the Name field, never the H1.
    const isIdentity = isAgentSection && activeFileId === "identity";
    const fallbackName = file.name || (folderId ? folderId.charAt(0).toUpperCase() + folderId.slice(1) : "");
    const detectedName = isIdentity ? name.trim() || fallbackName : extractName(content, name);
    if (detectedName !== name) setName(detectedName);
    const saveName = detectedName;
    try {
      const body: Record<string, unknown> = { name: saveName, content };
      // For agent identity files, also persist emoji + accentColor frontmatter.
      if (isAgentSection && activeFileId === "identity") {
        body.emoji = emoji;
        body.accentColor = accentColor;
      }
      const res = await fetch(apiPath, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        alert(`Save failed (${res.status})`);
        return;
      }
      const saved = await res.json().catch(() => null);
      // Another file was opened while this save was in flight.
      if (apiPathRef.current !== savePath) return;
      setFile(saved && typeof saved.name === "string" ? saved : { ...file, name: saveName, content: savedText });
      if (saved?.name && saved.name !== saveName) setName(saved.name);
      // Typing that landed while the save was in flight stays dirty.
      setDirty(latestContentRef.current !== savedText);
      setSavedFlash(true);
      setTimeout(() => setSavedFlash(false), 1200);
      onSave?.();
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleCancel = () => {
    if (file) {
      setContent(file.content);
      latestContentRef.current = file.content;
      setName(file.name);
      setDirty(false);
    }
  };

  const handleCopy = () => {
    copyToClipboard(content);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };

  const handleDelete = async () => {
    if (!confirm(`Delete "${name}"?`)) return;
    await fetch(apiPath, { method: "DELETE" });
    onClose();
  };

  const setMode = (next: EditVariant) => {
    if (next === editMode) return;
    setEditMode(next);
  };

  // Parse headings from content
  const headings = content.split("\n")
    .map((line, i) => {
      const m = line.match(/^(#{1,4})\s+(.+)/);
      return m ? { level: m[1].length, text: m[2], line: i } : null;
    })
    .filter(Boolean) as { level: number; text: string; line: number }[];

  if (!file) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <div className="text-xs" style={{ color: "var(--fg-text-dim)" }}>Loading...</div>
      </div>
    );
  }

  // Build breadcrumb segments. For the agents section, the Agents tab IS the
  // landing — drop the leading "Context" segment and show the folder's display
  // name instead of its raw slug.
  const breadcrumbs: { label: string; onClick?: () => void }[] = isAgentSection
    ? [{ label: "Agents", onClick: onClose }]
    : [{ label: "Context", onClick: onClose }, { label: sectionName }];
  if (folderId) {
    breadcrumbs.push({ label: isAgentSection ? folderDisplayName : folderId });
  }
  // For agent files, the file tabs below the breadcrumb make this segment redundant.
  if (!isAgentSection) breadcrumbs.push({ label: name });

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {/* Bar 2: Breadcrumb */}
      <div
        className="border-b px-4 py-2 transition-colors duration-700"
        style={{
          borderColor: "var(--fg-elevated-border)",
          background: breadcrumbFlash ? "var(--fg-accent-subtle-bg)" : "transparent",
        }}
      >
        <div className="flex items-center gap-1 text-xs" style={{ color: "var(--fg-text-muted)" }}>
          {breadcrumbs.map((crumb, i) => (
            <span key={i} className="flex items-center gap-1">
              {i > 0 && <span style={{ color: "var(--fg-text-dim)" }}>/</span>}
              {crumb.onClick ? (
                <button className="shrink-0 hover:underline" onClick={crumb.onClick} type="button">{crumb.label}</button>
              ) : i === breadcrumbs.length - 1 ? (
                <span className="truncate" style={{ color: "var(--fg-text)" }}>{crumb.label}</span>
              ) : (
                <span className="shrink-0">{crumb.label}</span>
              )}
            </span>
          ))}
        </div>
      </div>

      {/* Agent file tab strip: identity / soul (or any siblings) */}
      {isAgentSection && folderFiles.length > 0 && (
        <div className="flex items-center gap-1 border-b px-3 py-1.5" style={{ borderColor: "var(--fg-elevated-border)" }}>
          {folderFiles.map((f) => {
            const active = f.id === activeFileId;
            return (
              <button
                key={f.id}
                className="rounded px-2.5 py-1 text-xs font-medium transition"
                onClick={() => {
                  if (dirty && !confirm("Discard unsaved changes?")) return;
                  setActiveFileId(f.id);
                }}
                style={{
                  background: active ? "var(--fg-accent-subtle-bg)" : "transparent",
                  color: active ? "var(--fg-accent-subtle-text)" : "var(--fg-text-muted)",
                }}
                type="button"
              >
                {f.id}.md
              </button>
            );
          })}
        </div>
      )}

      {/* Identity-card fields: emoji + accent color (agent identity.md only) */}
      {isAgentSection && activeFileId === "identity" && (
        <div className="flex flex-wrap items-center gap-4 border-b px-4 py-2" style={{ borderColor: "var(--fg-elevated-border)" }}>
          <label className="flex items-center gap-2 text-xs" style={{ color: "var(--fg-text-muted)" }}>
            <span>Name</span>
            <input
              className="w-36 rounded border bg-transparent px-2 py-1 text-sm outline-none"
              maxLength={60}
              onChange={(e) => { setName(e.target.value); setDirty(true); }}
              placeholder={folderId}
              style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
              value={name}
            />
          </label>
          <label className="flex items-center gap-2 text-xs" style={{ color: "var(--fg-text-muted)" }}>
            <span>Emoji</span>
            <input
              className="w-12 rounded border bg-transparent px-2 py-1 text-center text-base outline-none"
              maxLength={4}
              onChange={(e) => { setEmoji(e.target.value); setDirty(true); }}
              placeholder="🤖"
              style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
              value={emoji}
            />
          </label>
          <label className="flex items-center gap-2 text-xs" style={{ color: "var(--fg-text-muted)" }}>
            <span>Accent</span>
            <input
              className="h-6 w-9 cursor-pointer rounded border bg-transparent p-0"
              onChange={(e) => { setAccentColor(e.target.value); setDirty(true); }}
              style={{ borderColor: "var(--fg-elevated-border)" }}
              type="color"
              value={accentColor || "#6366f1"}
            />
            <input
              className="w-20 rounded border bg-transparent px-2 py-1 text-xs outline-none"
              onChange={(e) => { setAccentColor(e.target.value); setDirty(true); }}
              placeholder="#6366f1"
              style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
              value={accentColor}
            />
            {accentColor && (
              <button
                className="text-[10px] hover:opacity-70"
                onClick={() => { setAccentColor(""); setDirty(true); }}
                style={{ color: "var(--fg-text-dim)" }}
                title="Clear"
                type="button"
              >
                clear
              </button>
            )}
          </label>
        </div>
      )}

      {/* Bar 3: Toolbar */}
      <div className="flex items-center gap-1 border-b px-3 py-1.5" style={{ borderColor: "var(--fg-elevated-border)" }}>
        {dirty && (
          <button
            className="rounded px-2 py-1 text-xs transition"
            onClick={handleCancel}
            style={{ color: "var(--fg-text-muted)" }}
            type="button"
          >
            Cancel
          </button>
        )}

        {dirty && (
          <button
            className="rounded px-2.5 py-1 text-xs font-medium transition"
            onClick={handleSave}
            style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}
            type="button"
          >
            {saving ? "Saving..." : "Save"}
          </button>
        )}
        {savedFlash && (
          <span className="ml-1 text-xs" style={{ color: "var(--fg-accent-subtle-text)" }}>
            Saved
          </span>
        )}

        {!dirty && !savedFlash && (
          <span className="px-1 text-xs" style={{ color: "var(--fg-text-dim)" }}>Editing</span>
        )}

        <div className="mx-1 h-4 w-px" style={{ background: "var(--fg-elevated-border)" }} />

        {/* Copy */}
        <button
          className="flex items-center gap-1 rounded px-2 py-1 text-xs transition hover:opacity-70"
          onClick={handleCopy}
          style={{ color: copied ? "var(--fg-accent)" : "var(--fg-text-muted)" }}
          type="button"
        >
          <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
            {copied
              ? <path d="M5 13l4 4L19 7" strokeLinecap="round" strokeLinejoin="round" />
              : <><rect height="13" rx="2" width="13" x="9" y="9" /><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" strokeLinecap="round" strokeLinejoin="round" /></>
            }
          </svg>
          <span>Copy</span>
        </button>

        {/* TOC */}
        {headings.length > 0 && (
          <div className="relative">
            <button
              className="flex items-center gap-1 rounded px-2 py-1 text-xs transition hover:opacity-70"
              onClick={(e) => { e.stopPropagation(); setShowToc(!showToc); }}
              style={{ color: "var(--fg-text-muted)" }}
              title="Table of contents"
              type="button"
            >
              <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24">
                <path d="M8.25 6.75h12M8.25 12h12M8.25 17.25h12M3.75 6.75h.007v.008H3.75V6.75zm0 5.25h.007v.008H3.75V12zm0 5.25h.007v.008H3.75v-.008z" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            {showToc && (
              <div
                className="absolute left-0 top-full z-30 mt-1 max-h-64 w-56 overflow-y-auto rounded-lg border py-1 shadow-lg"
                style={{ background: "var(--fg-panel)", borderColor: "var(--fg-panel-border)" }}
              >
                {headings.map((h, i) => (
                  <button
                    className="block w-full truncate px-3 py-1.5 text-left text-xs hover:opacity-70"
                    key={i}
                    onClick={() => setShowToc(false)}
                    style={{ color: "var(--fg-text-secondary)", paddingLeft: `${(h.level - 1) * 12 + 12}px`, fontWeight: h.level <= 2 ? 600 : 400 }}
                    type="button"
                  >
                    {h.text}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Rich / Code toggle — shared component, see components/markdown-editor.tsx */}
        <div className="mx-1 h-4 w-px" style={{ background: "var(--fg-elevated-border)" }} />
        <EditVariantToggle onChange={setMode} value={editMode} />

        {/* Delete — only for non-folder files (folder files are managed at folder level) */}
        {!folderId && (
          <button
            className="rounded px-2 py-1 text-xs transition hover:opacity-70"
            onClick={handleDelete}
            style={{ color: "var(--fg-text-dim)" }}
            title="Delete file"
            type="button"
          >
            <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24">
              <path d="M14.74 9l-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 01-2.244 2.077H8.084a2.25 2.25 0 01-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 00-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 013.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 00-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 00-7.5 0" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        )}
        {/* Split View — read-only preview of a different context file alongside the editor */}
        <button
          className="flex items-center gap-1 rounded px-2 py-1 text-xs transition hover:opacity-70"
          onClick={() => setSplitOpen((v) => !v)}
          style={{
            background: splitOpen ? "var(--fg-accent-subtle-bg)" : "transparent",
            color: splitOpen ? "var(--fg-accent)" : "var(--fg-text-muted)",
          }}
          title={splitOpen ? "Close split view" : "Open split view"}
          type="button"
        >
          <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24">
            <rect height="16" rx="1.5" width="16" x="4" y="4" />
            <path d="M12 4v16" strokeLinecap="round" />
          </svg>
          <span>Split</span>
        </button>
        {/* Mode tags — reference files only */}
        {isRefSection && availableModes.length > 0 && (
          <>
            <div className="mx-1 h-4 w-px" style={{ background: "var(--fg-elevated-border)" }} />
            <span className="text-[10px]" style={{ color: "var(--fg-text-dim)" }}>Modes</span>
            {availableModes.map((m) => {
              const active = fileModes.includes(m.id);
              return (
                <button
                  key={m.id}
                  className="rounded px-1.5 py-0.5 text-[11px] transition"
                  onClick={() => handleToggleMode(m.id)}
                  style={{
                    background: active ? "var(--fg-accent-subtle-bg)" : "transparent",
                    color: active ? "var(--fg-accent)" : "var(--fg-text-dim)",
                    opacity: active ? 1 : 0.5,
                  }}
                  title={`${active ? "Remove from" : "Add to"} ${m.name} mode`}
                  type="button"
                >
                  {m.icon}
                </button>
              );
            })}
          </>
        )}
      </div>

      {/* Editor body: optional left preview (split view) + the editor (rich or code) */}
      <div className="flex min-h-0 flex-1">
        {splitOpen && (
          <div
            className="flex min-h-0 flex-1 flex-col border-r"
            style={{
              borderColor: "var(--fg-elevated-border)",
              background: "var(--fg-elevated)",
            }}
          >
            {/* Split preview header: file picker + close */}
            <div
              className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5"
              style={{ borderColor: "var(--fg-elevated-border)" }}
            >
              <span className="text-[10px] uppercase tracking-wider" style={{ color: "var(--fg-text-dim)" }}>
                Preview
              </span>
              <select
                className="min-w-0 flex-1 truncate rounded border bg-transparent px-2 py-1 text-xs outline-none"
                onChange={(e) => {
                  const next = splitPickList.find((it) => it.key === e.target.value) || null;
                  setSplitTarget(next);
                }}
                style={{
                  borderColor: "var(--fg-elevated-border)",
                  color: "var(--fg-text)",
                  background: "var(--fg-panel)",
                }}
                value={splitTarget?.key || ""}
              >
                {splitPickList.length === 0 && (
                  <option value="">No files available</option>
                )}
                {splitPickList.map((it) => (
                  <option key={it.key} value={it.key}>{it.label}</option>
                ))}
              </select>
              <button
                aria-label="Close split view"
                className="shrink-0 rounded p-1 transition hover:opacity-70"
                onClick={() => setSplitOpen(false)}
                style={{ color: "var(--fg-text-muted)" }}
                title="Close split view"
                type="button"
              >
                <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                  <path d="M6 18L18 6M6 6l12 12" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
            </div>
            {/* Split preview body (read-only rendered markdown) */}
            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3" style={{ color: "var(--fg-text)" }}>
              {splitLoading ? (
                <div className="text-xs" style={{ color: "var(--fg-text-dim)" }}>Loading...</div>
              ) : splitTarget ? (
                <MarkdownContent content={splitContent} />
              ) : (
                <div className="text-xs" style={{ color: "var(--fg-text-dim)" }}>Select a file to preview.</div>
              )}
            </div>
          </div>
        )}
        {/* Editor: rich mode renders TipTap, code mode keeps the plaintext baseline */}
        <MarkdownEditorBody
          onChange={(md) => { latestContentRef.current = md; setContent(md); setDirty(true); }}
          onSave={() => { if (dirty) void handleSave(); }}
          value={content}
          variant={editMode}
        />
      </div>
    </div>
  );
}
