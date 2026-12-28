/**
 * Code sanitizer — strips "smart" characters from code before it hits a PHP
 * parser, gist, Slack message, or anywhere else a strict tokenizer reads it.
 *
 * Ported from an upstream code-sanitize.js. lintPhp() is best-effort here
 * since this host may not have a `php` binary; missing-binary errors
 * resolve to ok=true with a "skipped" note rather than failing the gist.
 */

import { spawn } from "child_process";

const CODE_REPLACEMENTS = [
  // Smart single quotes → straight apostrophe
  [/[‘’‚′]/g, "'"],
  // Smart double quotes → straight quote
  [/[“”„‟″‶]/g, '"'],
  // Angle quotes (guillemets, single-angle)
  [/[‹«]/g, "<"],
  [/[›»]/g, ">"],
  // Non-breaking / narrow spaces → regular space
  [/[      ]/g, " "],
  // Zero-width and invisible characters → remove
  [/[​‌‍⁠﻿]/g, ""],
  // Em-dash, en-dash, minus sign → hyphen
  [/[–—―−]/g, "-"],
  // Horizontal ellipsis → three dots
  [/…/g, "..."],
  // Bullet and middle-dot
  [/[•·]/g, "*"],
];

export function sanitizeCode(code) {
  if (typeof code !== "string" || code.length === 0) return code;
  let out = code;
  for (const [pattern, replacement] of CODE_REPLACEMENTS) {
    out = out.replace(pattern, replacement);
  }
  return out.replace(/\r\n?/g, "\n");
}

export function lintPhp(code, { timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn("php", ["-l"], { timeout: timeoutMs });
    } catch (err) {
      resolve({ ok: true, error: null, skipped: true, reason: `php -l unavailable: ${err.message}` });
      return;
    }
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => { stdout += d; });
    proc.stderr.on("data", (d) => { stderr += d; });
    proc.on("error", (err) => {
      if (err.code === "ENOENT") {
        resolve({ ok: true, error: null, skipped: true, reason: "php binary not installed; lint skipped" });
        return;
      }
      resolve({ ok: false, error: `php lint process error: ${err.message}` });
    });
    proc.on("close", (exitCode) => {
      if (exitCode === 0) {
        resolve({ ok: true, error: null });
        return;
      }
      const msg = (stdout + stderr).trim() || `php -l exited ${exitCode}`;
      resolve({ ok: false, error: msg });
    });
    proc.stdin.end(code);
  });
}
