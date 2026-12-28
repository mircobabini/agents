// Worker loop: claim within per-capability concurrency, run, and shut down gracefully.
import { JobsClient } from "./client.mjs";
import { runJob } from "./run-job.mjs";

export class Worker {
  constructor(config, { log = (m) => console.log(`[worker] ${m}`) } = {}) {
    this.config = config;
    this.log = log;
    this.client = new JobsClient(config);
    this.running = new Map(); // id → { requires, promise, controller }
    this.stopping = false;
    this.timer = null;
    this.polling = false;
    this.wake = null;
  }

  inUse(cap) {
    let n = 0;
    for (const r of this.running.values()) if (r.requires.includes(cap)) n++;
    return n;
  }

  availableCapabilities() {
    if (this.running.size >= this.config.maxTotal) return [];
    return this.config.capabilities.filter((cap) => this.inUse(cap) < (this.config.concurrency[cap] ?? 1));
  }

  async pollOnce() {
    if (this.polling || this.stopping) return 0;
    this.polling = true;
    let started = 0;
    try {
      // Claim one at a time so each job's requirements count against the right slots.
      for (;;) {
        const caps = this.availableCapabilities();
        if (!caps.length || this.stopping) break;
        const [job] = await this.client.claim(caps, 1);
        if (!job) break;
        this.start(job);
        started++;
      }
    } catch (e) {
      this.log(`claim failed: ${e.message}`);
    } finally {
      this.polling = false;
    }
    return started;
  }

  start(job) {
    const controller = new AbortController();
    const requires = job.run?.requires || [job.executor];
    const promise = runJob(job, { client: this.client, config: this.config, log: this.log, signal: controller.signal })
      .catch((e) => this.log(`run ${job.id} crashed: ${e.stack || e.message}`))
      .finally(() => {
        this.running.delete(job.id);
        if (!this.stopping) void this.pollOnce();
      });
    this.running.set(job.id, { requires, promise, controller });
  }

  async run() {
    this.log(`${this.config.workerId} → ${this.config.url} capabilities=${this.config.capabilities.join(",")} concurrency=${JSON.stringify(this.config.concurrency)} jail=${this.config.jailRun}`);
    if (this.config.jailRun === "passthrough") this.log("WARNING: JAIL_RUN=passthrough runs jailed job types without the jail");
    if (this.config.once) {
      await this.pollOnce();
      await Promise.all([...this.running.values()].map((r) => r.promise));
      return;
    }
    await this.pollOnce();
    this.timer = setInterval(() => void this.pollOnce(), this.config.pollMs);
    await new Promise((resolve) => { this.wake = resolve; });
  }

  /** Stop claiming; let running jobs finish within graceMs, then stop them (reported orphaned → requeued). */
  async shutdown(signalName = "SIGTERM") {
    if (this.stopping) {
      this.log(`${signalName} again: stopping running jobs now`);
      for (const r of this.running.values()) r.controller.abort();
      return;
    }
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    const pending = [...this.running.values()];
    if (pending.length) {
      this.log(`${signalName}: waiting up to ${Math.round(this.config.graceMs / 1000)}s for ${pending.length} job(s)`);
      const graceTimer = setTimeout(() => {
        for (const r of this.running.values()) r.controller.abort();
      }, this.config.graceMs);
      await Promise.all(pending.map((r) => r.promise));
      clearTimeout(graceTimer);
    }
    this.log("stopped");
    this.wake?.();
  }
}
