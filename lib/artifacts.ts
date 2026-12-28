/**
 * Artifact data model and storage.
 *
 * Multi-file: each thread can have multiple artifacts (files).
 * DB is source of truth; localStorage is a write-through cache.
 * All mutations go through API calls + update localStorage.
 */

export type ArtifactVersion = {
  content: string;
  createdAt: string;
  label?: string;
  source?: "agent" | "user" | "external";
};

export type ArtifactRenderMode = "markdown" | "html" | "plain-text";

export type Artifact = {
  id: string;
  threadId: string;
  path: string; // virtual path e.g. "blog-post.md" or "Slides/intro.md"
  title: string;
  content: string;
  contentType: string; // "markdown" | "code" | "html"
  renderMode?: ArtifactRenderMode;
  versions: ArtifactVersion[];
  primary?: boolean; // true = main deliverable for this thread
  createdAt: string;
  updatedAt: string;
  skillId?: string;
};

const AUDIO_EXTS = new Set(["mp3", "wav", "m4a", "ogg", "flac", "aac", "opus"]);
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif"]);
const OTHER_BINARY_EXTS = new Set([
  "pdf", "zip", "tar", "gz", "bz2", "xz", "7z", "rar",
  "mp4", "mov", "webm", "mkv", "avi",
  "woff", "woff2", "ttf", "otf", "eot",
  "wasm", "sqlite", "db", "exe", "dmg", "bin",
]);

function pathExt(path: string): string {
  const dot = path.lastIndexOf(".");
  const slash = path.lastIndexOf("/");
  if (dot <= slash + 1 || dot === -1) return "";
  return path.slice(dot + 1).toLowerCase();
}

/** Audio files preview via an inline player over a raw-bytes endpoint, never as text. */
export function isAudioPath(path: string): boolean {
  return AUDIO_EXTS.has(pathExt(path));
}

/** Raster image files preview via <img> over a raw-bytes endpoint, never as UTF-8 text. */
export function isImagePath(path: string): boolean {
  return IMAGE_EXTS.has(pathExt(path));
}

/** Binary/media files that must never be fetched via the UTF-8 `?read=` text endpoint. */
export function isBinaryArtifactPath(path: string): boolean {
  const ext = pathExt(path);
  return AUDIO_EXTS.has(ext) || IMAGE_EXTS.has(ext) || OTHER_BINARY_EXTS.has(ext);
}

/** Whether a workspace artifact file is eligible for text `?read=` loading. */
export function shouldReadWorkspaceArtifactText(path: string, size: number, maxBytes: number): boolean {
  return !isBinaryArtifactPath(path) && size <= maxBytes;
}

/** Only mount raw-bytes <img>/<audio> previews when the ArtifactPane is actually visible. */
export function shouldRenderWorkspaceMedia(contentType: string, visible: boolean): boolean {
  return visible && (contentType === "image" || contentType === "audio");
}

import { userGet, userSet } from "./user-storage";

const ARTIFACTS_KEY = "agents-artifacts";

function createId() {
  return Math.random().toString(36).slice(2, 10);
}

function artifactKey(artifact: Pick<Artifact, "threadId" | "path">): string {
  return `${artifact.threadId}::${artifact.path}`;
}

function artifactTimestamp(artifact: Partial<Artifact>): number {
  const raw = artifact.updatedAt || artifact.createdAt || "";
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function normalizeArtifacts(artifacts: Artifact[]): Artifact[] {
  const deduped = new Map<string, Artifact>();
  for (const artifact of artifacts) {
    const normalized: Artifact = {
      ...artifact,
      path:
        artifact.path ||
        (artifact.title
          ? artifact.title
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, "-")
              .replace(/^-|-$/g, "") + ".md"
          : "document.md"),
      contentType: artifact.contentType || "markdown",
      renderMode: artifact.renderMode,
      versions: Array.isArray(artifact.versions) ? artifact.versions : [],
    };
    const key = artifactKey(normalized);
    const existing = deduped.get(key);
    if (!existing || artifactTimestamp(normalized) >= artifactTimestamp(existing)) {
      deduped.set(key, normalized);
    }
  }
  return Array.from(deduped.values());
}

// ─── localStorage cache (user-scoped) ───

export function loadArtifacts(): Artifact[] {
  try {
    const raw = userGet(ARTIFACTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return normalizeArtifacts(parsed.map((a: Record<string, unknown>) => ({
      ...a,
      path: a.path || (a.title ? String(a.title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") + ".md" : "document.md"),
      contentType: a.contentType || "markdown",
      renderMode: (a.renderMode as ArtifactRenderMode | undefined) || undefined,
      versions: Array.isArray(a.versions) ? a.versions : [],
    })) as Artifact[]);
  } catch {
    return [];
  }
}

export function saveArtifacts(artifacts: Artifact[]) {
  userSet(ARTIFACTS_KEY, JSON.stringify(normalizeArtifacts(artifacts)));
}

// ─── Get artifacts for a thread (from cache) ───

export function getArtifactsForThread(threadId: string): Artifact[] {
  return loadArtifacts().filter((a) => a.threadId === threadId);
}

// ─── Upsert by path (called by the artifact tools) ───

export function upsertArtifact(
  threadId: string,
  path: string,
  title: string,
  content: string,
  contentType: string = "markdown",
  renderMode?: ArtifactRenderMode
): Artifact {
  const all = loadArtifacts();
  const idx = all.findIndex(
    (a) => a.threadId === threadId && a.path === path
  );
  const now = new Date().toISOString();

  if (idx >= 0) {
    const existing = all[idx];
    const agentCount = existing.versions.filter(
      (v) => v.source !== "user"
    ).length;
    const version: ArtifactVersion = {
      content,
      createdAt: now,
      label: `v${agentCount + 1}`,
      source: "agent",
    };
    existing.title = title;
    existing.content = content;
    existing.contentType = contentType;
    existing.renderMode = renderMode;
    existing.versions.push(version);
    existing.updatedAt = now;
    all[idx] = existing;
    saveArtifacts(all);

    // Persist to DB (fire and forget)
    persistArtifactToDb(threadId, existing);

    return existing;
  } else {
    // First artifact in a thread becomes primary
    const isFirst = !all.some((a) => a.threadId === threadId);
    const artifact: Artifact = {
      id: createId(),
      threadId,
      path,
      title,
      content,
      contentType,
      renderMode,
      versions: [{ content, createdAt: now, label: "v1", source: "agent" }],
      primary: isFirst,
      createdAt: now,
      updatedAt: now,
    };
    all.push(artifact);
    saveArtifacts(all);

    // Persist to DB (fire and forget)
    persistArtifactToDb(threadId, artifact);

    return artifact;
  }
}

/**
 * Save a user edit as a version.
 * If the last version is a user edit, overwrite it (consolidate).
 * Otherwise append a new user version.
 */
export function saveUserVersion(
  threadId: string,
  artifactId: string,
  content: string
): Artifact | null {
  const all = loadArtifacts();
  const idx = all.findIndex((a) => a.id === artifactId);
  if (idx < 0) return null;
  const artifact = all[idx];
  const now = new Date().toISOString();
  const last = artifact.versions[artifact.versions.length - 1];

  if (last && last.source === "user") {
    last.content = content;
    last.createdAt = now;
  } else {
    artifact.versions.push({
      content,
      createdAt: now,
      label: "Your edit",
      source: "user",
    });
  }

  artifact.content = content;
  artifact.updatedAt = now;
  all[idx] = artifact;
  saveArtifacts(all);

  // Persist to DB
  persistArtifactToDb(threadId, artifact);

  return artifact;
}

/** Delete all artifacts for a thread */
export function deleteArtifactsForThread(threadId: string) {
  const all = loadArtifacts();
  saveArtifacts(all.filter((a) => a.threadId !== threadId));
}

/** Delete a single artifact by id */
export function deleteArtifactById(artifactId: string) {
  const all = loadArtifacts();
  saveArtifacts(all.filter((a) => a.id !== artifactId));
}

// ─── DB persistence (fire-and-forget from client) ───

function persistArtifactToDb(threadId: string, artifact: Artifact) {
  fetch(`/api/threads/${threadId}/artifacts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      path: artifact.path,
      title: artifact.title,
      content: artifact.content,
      contentType: artifact.contentType,
      renderMode: artifact.renderMode,
      versions: artifact.versions,
      skillId: artifact.skillId,
    }),
  }).catch(() => {
    // DB persist failed — localStorage still has it
  });
}

export function resolveArtifactRenderMode(
  artifact: Pick<Artifact, "contentType" | "renderMode">
): ArtifactRenderMode {
  if (artifact.renderMode) return artifact.renderMode;
  if (artifact.contentType === "html") return "html";
  if (artifact.contentType === "code") return "plain-text";
  return "markdown";
}

/** Convert markdown to WordPress block HTML. */
export function markdownToWPBlocks(md: string): string {
  const lines = md.split("\n");
  const blocks: string[] = [];
  let i = 0;
  let inCodeBlock = false;
  let codeContent = "";
  let codeLang = "";

  function escapeHtml(s: string) {
    return s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function processInline(text: string) {
    return text
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, "<em>$1</em>")
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');
  }

  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith("```")) {
      if (!inCodeBlock) {
        inCodeBlock = true;
        codeLang = line.slice(3).trim();
        codeContent = "";
      } else {
        inCodeBlock = false;
        blocks.push(
          `<!-- wp:code -->\n<pre class="wp-block-code"><code${codeLang ? ` class="language-${codeLang}"` : ""}>${escapeHtml(codeContent.trim())}</code></pre>\n<!-- /wp:code -->`
        );
      }
      i++;
      continue;
    }
    if (inCodeBlock) {
      codeContent += line + "\n";
      i++;
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const hMatch = line.match(/^(#{1,6}) (.+)$/);
    if (hMatch) {
      const level = hMatch[1].length;
      blocks.push(
        `<!-- wp:heading {"level":${level}} -->\n<h${level} class="wp-block-heading">${processInline(hMatch[2])}</h${level}>\n<!-- /wp:heading -->`
      );
      i++;
      continue;
    }
    if (line.match(/^---+$/)) {
      blocks.push(
        `<!-- wp:separator -->\n<hr class="wp-block-separator has-alpha-channel-opacity"/>\n<!-- /wp:separator -->`
      );
      i++;
      continue;
    }
    if (line.startsWith("> ")) {
      const q: string[] = [];
      while (i < lines.length && lines[i].startsWith("> ")) {
        q.push(processInline(lines[i].slice(2)));
        i++;
      }
      blocks.push(
        `<!-- wp:quote -->\n<blockquote class="wp-block-quote"><p>${q.join("<br>")}</p></blockquote>\n<!-- /wp:quote -->`
      );
      continue;
    }
    if (line.match(/^[-*] /)) {
      const items: string[] = [];
      while (i < lines.length && lines[i].match(/^[-*] /)) {
        items.push(
          `<li>${processInline(lines[i].replace(/^[-*] /, ""))}</li>`
        );
        i++;
      }
      blocks.push(
        `<!-- wp:list -->\n<ul class="wp-block-list">${items.join("")}</ul>\n<!-- /wp:list -->`
      );
      continue;
    }
    if (line.match(/^\d+\. /)) {
      const items: string[] = [];
      while (i < lines.length && lines[i].match(/^\d+\. /)) {
        items.push(
          `<li>${processInline(lines[i].replace(/^\d+\. /, ""))}</li>`
        );
        i++;
      }
      blocks.push(
        `<!-- wp:list {"ordered":true} -->\n<ol class="wp-block-list">${items.join("")}</ol>\n<!-- /wp:list -->`
      );
      continue;
    }
    // Paragraph
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].match(/^(#{1,6} |[-*] |\d+\. |> |```|---+$|!\[)/)
    ) {
      paraLines.push(processInline(lines[i]));
      i++;
    }
    if (paraLines.length > 0) {
      blocks.push(
        `<!-- wp:paragraph -->\n<p>${paraLines.join("<br>")}</p>\n<!-- /wp:paragraph -->`
      );
    } else {
      i++;
    }
  }
  return blocks.join("\n\n");
}
