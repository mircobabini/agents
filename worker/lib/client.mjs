// HTTP client for the app's /api/jobs worker endpoints.
export class JobsClient {
  constructor({ url, key, workerId, timeoutMs = 20000 }) {
    this.url = url;
    this.key = key;
    this.workerId = workerId;
    this.timeoutMs = timeoutMs;
  }

  async post(path, body) {
    const res = await fetch(`${this.url}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.key}` },
      body: JSON.stringify({ workerId: this.workerId, ...body }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { error: text.slice(0, 500) }; }
    if (!res.ok) {
      const err = new Error(`${path} → ${res.status}: ${data?.error || text.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  claim(capabilities, max) { return this.post("/api/jobs/claim", { capabilities, max }).then((d) => d.jobs || []); }
  heartbeat(id, progress) { return this.post(`/api/jobs/${id}/heartbeat`, progress?.length ? { progress } : {}); }
  progress(id, lines) { return this.post(`/api/jobs/${id}/progress`, { lines }); }
  complete(id, body) { return this.post(`/api/jobs/${id}/complete`, body); }
}
