const VISION_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function privateDownloadUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.hostname !== 'files.slack.com' || (url.port && url.port !== '443') || url.username || url.password) {
    throw new Error('Native attachment download is not on the approved Slack origin');
  }
  return url.href;
}

export function originalMetadata(file) {
  const filename = file.name || 'attachment';
  const mime = file.mimetype || 'application/octet-stream';
  if (typeof filename !== 'string' || !filename || Buffer.byteLength(filename) > 1024 || /[\x00-\x1f\x7f]/.test(filename)) {
    throw new Error('Invalid Slack original filename');
  }
  if (typeof mime !== 'string' || mime.length > 255 || !/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(mime)) {
    throw new Error('Invalid Slack original MIME type');
  }
  return { filename, mime: mime.toLowerCase() };
}

async function boundedDownload(url, token, limit, fetchImpl, timeoutMs) {
  const response = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok || !response.body) throw new Error('Slack attachment download failed');
  const declared = response.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit)) {
    try { await response.body.cancel(); } catch {}
    throw new Error('Slack attachment exceeds the configured size limit');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        try { await reader.cancel('size limit exceeded'); } catch {}
        throw new Error('Slack attachment exceeds the configured size limit');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

async function withTimeout(operation, timeoutMs) {
  // WebClient exposes transport timeout at construction, not per files.info
  // call. This deadline bounds bridge handling even when that client is shared.
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Slack attachment metadata request timed out')), timeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve().then(operation), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Slack-only callback invoked AFTER authorization/claim. Keep bot credentials
 * in this closure; never pass them to a native adapter or persist them. Files
 * retain their original bytes, stable native ownership, and provider identity.
 * Redirected/external downloads fail explicitly instead of forwarding tokens.
 */
export function createSessionAttachmentIntake({ client, botToken, workspaceId, store, maxFileBytes = 25 * 1024 * 1024, maxBatchBytes = 50 * 1024 * 1024, timeoutMs = 30000, fetchImpl = fetch }) {
  if (!client?.files?.info || !botToken || !store || !workspaceId) throw new Error('Slack attachment intake requires scoped credentials and a native file store');
  if (![maxFileBytes, maxBatchBytes, timeoutMs].every((n) => Number.isSafeInteger(n) && n > 0)) throw new Error('Invalid attachment limits');
  return async ({ native, workspaceId: requestedWorkspace, files }) => {
    if (requestedWorkspace !== workspaceId) throw new Error('Attachment workspace mismatch');
    if (!Array.isArray(files) || files.length > 20) throw new Error('Invalid native attachment batch');
    const providerFileIds = new Set();
    for (const file of files) {
      if (!/^F[A-Z0-9]{1,63}$/.test(file?.providerFileId ?? '')) throw new Error('Invalid Slack file identity');
      if (providerFileIds.has(file.providerFileId)) throw new Error('Duplicate Slack file identity');
      providerFileIds.add(file.providerFileId);
    }
    const attachments = [];
    let total = 0;
    for (const descriptor of files) {
      // Hydrate via the authenticated API, never trust a URL in message text.
      const response = await withTimeout(
        () => client.files.info({ file: descriptor.providerFileId }),
        timeoutMs,
      );
      const file = response?.file;
      if (response?.ok !== true || file?.id !== descriptor.providerFileId || file.is_external) throw new Error('Slack original file is unavailable');
      if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > maxFileBytes || total + file.size > maxBatchBytes) throw new Error('Native attachment size limit exceeded');
      const metadata = originalMetadata(file);
      const remaining = Math.min(maxFileBytes, maxBatchBytes - total);
      const buffer = await boundedDownload(privateDownloadUrl(file.url_private_download ?? file.url_private), botToken, remaining, fetchImpl, timeoutMs);
      if (buffer.length !== file.size) throw new Error('Slack original size does not match its metadata');
      total += buffer.length;
      attachments.push({ providerFileId: file.id, ...metadata, buffer });
    }
    const result = await store.saveBatch({ session: native, workspaceId, attachments });
    if (!result.ok) throw new Error('Native attachment batch could not be stored');
    const output = [];
    for (const file of result.files) {
      const resolved = await store.resolveInput({ session: native, handle: file.handle });
      output.push({ type: VISION_MIMES.has(resolved.mime) ? 'image' : 'file', path: resolved.path, mime: resolved.mime, name: resolved.filename, handle: resolved.handle });
    }
    return output;
  };
}
