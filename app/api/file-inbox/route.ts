/**
 * File inbox API (admin only).
 *
 * GET  /api/file-inbox — list files currently in the inbox directory
 * POST /api/file-inbox — upload a file (multipart form field "file")
 *
 * Enabled only when STRANGER_AGENTS_FILE_INBOX_DIR is configured. Files land on
 * disk in that directory for external processing or manual pickup.
 */

import { NextRequest } from "next/server";
import { mkdir, writeFile } from "node:fs/promises";
import { getApiSession } from "@/lib/api-auth";
import { requireAdminResponse } from "@/lib/admin";
import {
  isFileInboxEnabled,
  getFileInboxDir,
  listFileInboxFiles,
  sanitizeFilename,
  resolveFileInboxTarget,
  FILE_INBOX_MAX_FILE_SIZE,
  FILE_INBOX_OVERSIZED_MESSAGE,
} from "@/lib/file-inbox";

export async function GET(request: NextRequest) {
  const session = await getApiSession(request);
  const denied = requireAdminResponse(session);
  if (denied) return denied;

  if (!isFileInboxEnabled()) {
    return Response.json({ enabled: false, path: null, files: [] });
  }

  return Response.json({
    enabled: true,
    path: getFileInboxDir(),
    files: listFileInboxFiles(),
  });
}

export async function POST(request: NextRequest) {
  const session = await getApiSession(request);
  const denied = requireAdminResponse(session);
  if (denied) return denied;

  const dir = getFileInboxDir();
  if (!dir) {
    return Response.json({ error: "File inbox is not configured." }, { status: 404 });
  }

  const formData = await request.formData();
  const file = formData.get("file") as File | null;
  if (!file) {
    return Response.json({ error: "No file provided" }, { status: 400 });
  }

  if (file.size > FILE_INBOX_MAX_FILE_SIZE) {
    return Response.json({ error: FILE_INBOX_OVERSIZED_MESSAGE }, { status: 413 });
  }

  const safeName = sanitizeFilename(file.name);

  let target: { path: string; name: string };
  try {
    await mkdir(dir, { recursive: true });
    target = resolveFileInboxTarget(dir, safeName);
  } catch {
    return Response.json({ error: "Could not write to the file inbox directory." }, { status: 500 });
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  await writeFile(target.path, buffer);

  return Response.json(
    { name: target.name, size: file.size, modified: new Date().toISOString() },
    { status: 201 },
  );
}
