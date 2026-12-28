export type BoundedSerializeOptions = {
  maxDepth?: number;
  maxEntries?: number;
  maxStringLength?: number;
  maxLength?: number;
};

const DEFAULT_OPTIONS = {
  maxDepth: 4,
  maxEntries: 50,
  maxStringLength: 2000,
  maxLength: 8000,
};

function payloadSizeLabel(size: number): string {
  return `~${Math.max(1, Math.round(size / 1024))} KB payload — bounded preview:\n`;
}

export function boundedSerialize(value: unknown, options: BoundedSerializeOptions = {}): string {
  const limits = { ...DEFAULT_OPTIONS, ...options };
  let remaining = limits.maxLength;
  let knownSize = 0;
  let truncated = false;
  const chunks: string[] = [];
  const seen = new WeakSet<object>();

  function append(text: string) {
    if (remaining <= 0) {
      truncated = true;
      return;
    }
    const chunk = text.slice(0, remaining);
    chunks.push(chunk);
    remaining -= chunk.length;
    if (chunk.length < text.length) truncated = true;
  }

  function stringValue(text: string) {
    knownSize += text.length;
    const clipped = text.slice(0, limits.maxStringLength);
    append(JSON.stringify(clipped));
    if (clipped.length < text.length) {
      truncated = true;
      append(`… [${text.length - clipped.length} chars truncated]`);
    }
  }

  function walk(current: unknown, depth: number) {
    if (remaining <= 0) {
      truncated = true;
      return;
    }
    if (current === null) {
      append("null");
      return;
    }
    if (typeof current === "string") {
      stringValue(current);
      return;
    }
    if (typeof current === "number" || typeof current === "boolean") {
      append(String(current));
      return;
    }
    if (typeof current === "bigint") {
      append(`${current}n`);
      return;
    }
    if (typeof current === "undefined") {
      append("undefined");
      return;
    }
    if (typeof current === "function" || typeof current === "symbol") {
      append(`[${typeof current}]`);
      return;
    }
    if (depth >= limits.maxDepth) {
      truncated = true;
      append(Array.isArray(current) ? "[… depth limit]" : "{… depth limit}");
      return;
    }
    if (seen.has(current)) {
      append("[Circular]");
      return;
    }
    seen.add(current);

    if (Array.isArray(current)) {
      append("[");
      const count = Math.min(current.length, limits.maxEntries);
      for (let index = 0; index < count && remaining > 0; index++) {
        if (index > 0) append(", ");
        walk(current[index], depth + 1);
      }
      if (count < current.length) {
        truncated = true;
        append(`, … [${current.length - count} entries truncated]`);
      }
      append("]");
      return;
    }

    const keys: string[] = [];
    for (const key in current) {
      if (!Object.prototype.hasOwnProperty.call(current, key)) continue;
      keys.push(key);
      if (keys.length > limits.maxEntries) break;
    }
    append("{");
    const count = Math.min(keys.length, limits.maxEntries);
    for (let index = 0; index < count && remaining > 0; index++) {
      if (index > 0) append(", ");
      const key = keys[index];
      knownSize += key.length;
      const clippedKey = key.slice(0, limits.maxStringLength);
      append(`${JSON.stringify(clippedKey)}${clippedKey.length < key.length ? "…" : ""}: `);
      try {
        walk((current as Record<string, unknown>)[key], depth + 1);
      } catch {
        truncated = true;
        append("[Unreadable]");
      }
    }
    if (keys.length > limits.maxEntries) {
      truncated = true;
      append(", … [entries truncated]");
    }
    append("}");
  }

  walk(value, 0);
  let preview = chunks.join("");
  if (truncated && preview.length < limits.maxLength) preview += "\n… bounded preview truncated";
  if (knownSize > limits.maxLength) {
    const prefix = payloadSizeLabel(knownSize);
    preview = prefix + preview.slice(0, Math.max(0, limits.maxLength - prefix.length));
  }
  return preview.slice(0, limits.maxLength);
}
