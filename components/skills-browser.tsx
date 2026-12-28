"use client";

import { useState, useEffect, useCallback, useMemo } from "react";
import { userGet, userSet } from "@/lib/user-storage";

type SkillMeta = {
  id: string;
  name: string;
  description: string;
  category?: string;
  mode?: "new" | "current";
  modelTier?: "top" | "mid" | "base";
};

/** Chat-bubble icon — used on skills that launch a new chat (default). Matches the sidebar Chats icon. */
const IconChat = (
  <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24">
    <path
      d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/** Wand+sparkles icon — used on skills that transform the current chat. */
const IconWandSparkles = (
  <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24">
    <path
      d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09zM18.259 8.715L18 9.75l-.259-1.035a3.375 3.375 0 00-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 002.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 002.456 2.456L21.75 6l-1.035.259a3.375 3.375 0 00-2.456 2.456zM16.894 20.567L16.5 21.75l-.394-1.183a2.25 2.25 0 00-1.423-1.423L13.5 18.75l1.183-.394a2.25 2.25 0 001.423-1.423l.394-1.183.394 1.183a2.25 2.25 0 001.423 1.423l1.183.394-1.183.394a2.25 2.25 0 00-1.423 1.423z"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

type SkillsBrowserProps = {
  onApply: (skillId: string, skillName: string, mode: "current" | "new") => void;
  onEdit?: (skillId: string, skillName: string) => void;
  adminMode?: boolean;
  refreshTrigger?: number;
};

const FAVORITES_KEY = "agents-skill-favorites";
const CATEGORY_ALL = "All";

/**
 * Approximate non-breaking-space counts for skeleton pills while the
 * category list loads. 8 ghosts + the real "All" pill ≈ 9 total, matching
 * the live category count and producing the same 1- or 2-row wrap as the
 * loaded state.
 */
const SKELETON_PILL_WIDTHS = [8, 6, 4, 5, 10, 9, 6, 8];

const TIER_LABELS: Record<string, { label: string; color: string }> = {
  top: { label: "Top model", color: "var(--fg-accent)" },
  mid: { label: "Mid model", color: "var(--fg-text-muted)" },
  base: { label: "Base model", color: "var(--fg-text-dim)" },
};

function loadFavorites(): Set<string> {
  try {
    const raw = userGet(FAVORITES_KEY);
    if (!raw) return new Set();
    return new Set(JSON.parse(raw) as string[]);
  } catch { return new Set(); }
}

function saveFavorites(favs: Set<string>) {
  userSet(FAVORITES_KEY, JSON.stringify([...favs]));
}

export function SkillsBrowser({ onApply, onEdit, adminMode, refreshTrigger }: SkillsBrowserProps) {
  const [skills, setSkills] = useState<SkillMeta[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [activeCategory, setActiveCategory] = useState<string>(CATEGORY_ALL);
  const [favorites, setFavorites] = useState<Set<string>>(() => loadFavorites());

  const refresh = () => {
    fetch("/api/skills")
      .then((r) => r.json())
      .then((data) => { setSkills(Array.isArray(data) ? data : []); setLoading(false); })
      .catch(() => setLoading(false));
  };

  useEffect(() => { refresh(); }, []);
  useEffect(() => { if (refreshTrigger) refresh(); }, [refreshTrigger]);

  const toggleFavorite = useCallback((skillId: string) => {
    setFavorites((prev) => {
      const next = new Set(prev);
      if (next.has(skillId)) next.delete(skillId);
      else next.add(skillId);
      saveFavorites(next);
      return next;
    });
  }, []);

  // Derive category list from skills (alphabetical, with "All" pinned first)
  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const s of skills) if (s.category) set.add(s.category);
    return [CATEGORY_ALL, ...[...set].sort((a, b) => a.localeCompare(b))];
  }, [skills]);

  // Drop any active category that no longer exists (after a skill refresh)
  useEffect(() => {
    if (activeCategory !== CATEGORY_ALL && !categories.includes(activeCategory)) {
      setActiveCategory(CATEGORY_ALL);
    }
  }, [categories, activeCategory]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return skills.filter((s) => {
      if (activeCategory !== CATEGORY_ALL && s.category !== activeCategory) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        (s.category ? s.category.toLowerCase().includes(q) : false)
      );
    });
  }, [skills, search, activeCategory]);

  // Favorites bubble to the top of the grid
  const sorted = useMemo(() => {
    const favs = filtered.filter((s) => favorites.has(s.id));
    const others = filtered.filter((s) => !favorites.has(s.id));
    return [...favs, ...others];
  }, [filtered, favorites]);

  function renderSkillCard(skill: SkillMeta) {
    const isFav = favorites.has(skill.id);
    const tier = skill.modelTier ? TIER_LABELS[skill.modelTier] : null;
    const isCurrentMode = skill.mode === "current";
    const primaryMode: "current" | "new" = isCurrentMode ? "current" : "new";
    const primaryIcon = isCurrentMode ? IconWandSparkles : IconChat;
    const primaryTitle = isCurrentMode
      ? "Apply this skill to the current chat"
      : "Start a new chat with this skill";

    return (
      <div
        key={skill.id}
        className="group flex flex-col rounded-xl border p-5 transition"
        style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-panel)" }}
      >
        {/* Header: category label + favorite / edit actions */}
        <div className="mb-3 flex items-start justify-between gap-2">
          <span
            className="text-[10px] font-semibold uppercase tracking-[0.16em]"
            style={{ color: "var(--fg-text-muted)" }}
          >
            {skill.category || "General"}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            {adminMode && onEdit && (
              <button
                className="rounded p-1 text-xs transition hover:opacity-70"
                onClick={() => onEdit(skill.id, skill.name)}
                style={{ color: "var(--fg-text-dim)" }}
                title="Edit skill prompt"
                type="button"
              >
                Edit
              </button>
            )}
            <button
              className="rounded p-1 text-base leading-none transition hover:opacity-70"
              onClick={() => toggleFavorite(skill.id)}
              style={{ color: isFav ? "var(--fg-accent)" : "var(--fg-text-dim)" }}
              title={isFav ? "Remove from favorites" : "Add to favorites"}
              type="button"
            >
              {isFav ? "\u2605" : "\u2606"}
            </button>
          </div>
        </div>

        {/* Title */}
        <h3
          className="mb-3 text-lg font-semibold leading-snug"
          style={{ color: "var(--fg-text)" }}
        >
          {skill.name}
        </h3>

        {/* Description */}
        <p
          className="mb-5 flex-1 text-sm leading-6"
          style={{ color: "var(--fg-text-secondary)" }}
        >
          {skill.description}
        </p>

        {/* Primary CTA */}
        <button
          className="flex w-full items-center justify-center gap-2 rounded-lg px-4 py-3 text-sm font-semibold transition hover:opacity-90"
          onClick={() => onApply(skill.id, skill.name, primaryMode)}
          style={{ background: "var(--fg-text)", color: "var(--fg-panel)" }}
          title={primaryTitle}
          type="button"
        >
          {primaryIcon}
          <span>Use This Skill</span>
        </button>

        {/* Secondary row: tier badge always; current-chat-instead only for new-mode skills */}
        <div className="mt-2 flex min-h-[16px] items-center justify-between text-[11px]">
          {!isCurrentMode ? (
            <button
              className="underline decoration-dotted underline-offset-2 transition hover:opacity-80"
              onClick={() => onApply(skill.id, skill.name, "current")}
              style={{ color: "var(--fg-text-muted)" }}
              title="Apply to the current chat instead of starting a new one"
              type="button"
            >
              Use in current chat instead?
            </button>
          ) : (
            <span />
          )}
          {tier && <span style={{ color: tier.color }}>{tier.label}</span>}
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      {/*
        Strip 1: search input. Keep this compact, then let strip 2 reserve the
        extra depth that Skills needs so the whole header block aligns with the
        richer Context/Debug views.
      */}
      <div
        className="flex min-h-[68px] shrink-0 flex-col border-b px-4 pb-3 pt-4"
        style={{ borderColor: "var(--fg-elevated-border)" }}
      >
        <div className="mx-auto w-full max-w-5xl">
          <input
            className="w-full rounded-lg border bg-transparent px-3 py-2 text-sm outline-none"
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search skills..."
            style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
            type="text"
            value={search}
          />
        </div>
      </div>

      {/*
        Strip 2: category pill row. Reserve enough height for a stable two-row
        wrap so the header doesn't shrink once categories finish loading.
      */}
      <div
        className="shrink-0 border-b px-4 pb-4 pt-3"
        style={{ borderColor: "var(--fg-elevated-border)" }}
      >
        <div className="mx-auto max-w-5xl">
          <div className="flex min-h-[76px] flex-wrap content-start gap-2">
            {categories.map((cat) => {
              const isActive = activeCategory === cat;
              return (
                <button
                  key={cat}
                  className="rounded-full border px-3 py-1 text-xs font-medium transition"
                  onClick={() => setActiveCategory(cat)}
                  style={{
                    background: isActive ? "var(--fg-text)" : "transparent",
                    color: isActive ? "var(--fg-panel)" : "var(--fg-text-secondary)",
                    borderColor: isActive ? "var(--fg-text)" : "var(--fg-elevated-border)",
                  }}
                  type="button"
                >
                  {cat}
                </button>
              );
            })}
            {loading && SKELETON_PILL_WIDTHS.map((ch, i) => (
              <span
                key={`skel-${i}`}
                aria-hidden="true"
                className="select-none rounded-full border px-3 py-1 text-xs opacity-30"
                style={{
                  borderColor: "var(--fg-elevated-border)",
                  color: "transparent",
                }}
              >
                {"\u00A0".repeat(ch)}
              </span>
            ))}
          </div>
        </div>
      </div>

      {/* Card grid (container-query responsive so it adapts to center-column width) */}
      <div className="@container min-h-0 flex-1 overflow-y-auto p-4">
        <div className="mx-auto max-w-5xl">
          {/*
            The grid anchors the card area to the top. While loading, keep it
            empty so the layout doesn't shift down-then-up when data arrives.
            An empty-state message sits in the flow of the grid (no py-12
            jump) once we're sure there's nothing to show.
          */}
          {!loading && sorted.length === 0 && (
            <div className="text-sm" style={{ color: "var(--fg-text-muted)" }}>
              {search || activeCategory !== CATEGORY_ALL
                ? "No skills match your filters."
                : "No skills available."}
            </div>
          )}
          {sorted.length > 0 && (
            <div className="grid grid-cols-1 gap-4 @lg:grid-cols-2 @4xl:grid-cols-3">
              {sorted.map(renderSkillCard)}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Skill Editor (renders in artifact pane) ───

export function SkillEditor({
  skillId,
  skillName,
  onClose,
  onSave,
}: {
  skillId: string;
  skillName: string;
  onClose: () => void;
  onSave?: () => void;
}) {
  const [content, setContent] = useState("");
  const [originalContent, setOriginalContent] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);
  const [breadcrumbFlash, setBreadcrumbFlash] = useState(true);

  useEffect(() => {
    setBreadcrumbFlash(true);
    const t = setTimeout(() => setBreadcrumbFlash(false), 1500);
    return () => clearTimeout(t);
  }, [skillId]);

  useEffect(() => {
    setLoading(true);
    fetch(`/api/skills?id=${encodeURIComponent(skillId)}`)
      .then((r) => r.json())
      .then((data) => {
        setContent(data.content || "");
        setOriginalContent(data.content || "");
        setDirty(false);
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, [skillId]);

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await fetch(`/api/skills?id=${encodeURIComponent(skillId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content }),
      });
      if (res.ok) {
        setOriginalContent(content);
        setDirty(false);
        setSavedFlash(true);
        setTimeout(() => setSavedFlash(false), 1200);
        onSave?.();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleCancel = () => {
    setContent(originalContent);
    setDirty(false);
  };

  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <div className="text-xs" style={{ color: "var(--fg-text-dim)" }}>Loading...</div>
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {/* Breadcrumb */}
      <div
        className="border-b px-4 py-2 transition-colors duration-700"
        style={{
          borderColor: "var(--fg-elevated-border)",
          background: breadcrumbFlash ? "var(--fg-accent-subtle-bg)" : "transparent",
        }}
      >
        <div className="flex items-center gap-1 text-xs" style={{ color: "var(--fg-text-muted)" }}>
          <button className="shrink-0 hover:underline" onClick={onClose} type="button">Skills</button>
          <span style={{ color: "var(--fg-text-dim)" }}>/</span>
          <span className="truncate" style={{ color: "var(--fg-text)" }}>{skillName}</span>
        </div>
      </div>

      {/* Toolbar */}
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
          <span className="ml-1 text-xs" style={{ color: "var(--fg-accent-subtle-text)" }}>Saved</span>
        )}
        {!dirty && !savedFlash && (
          <span className="px-1 text-xs" style={{ color: "var(--fg-text-dim)" }}>Editing skill prompt</span>
        )}
      </div>

      {/* Editor */}
      <textarea
        className="flex-1 resize-none bg-transparent p-4 leading-7 outline-none"
        value={content}
        onChange={(e) => { setContent(e.target.value); setDirty(true); }}
        onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "s") { e.preventDefault(); handleSave(); } }}
        style={{
          color: "var(--fg-text)",
          fontFamily: "var(--fg-editor-font)",
          fontSize: "var(--fg-editor-font-size)",
        }}
        spellCheck={false}
      />
    </div>
  );
}
