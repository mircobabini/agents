import { loadEnv } from "./env.js";

loadEnv();

const { createGatewayApp } = await import("./core/app.js");
const deploymentId = process.env.STRANGER_AGENTS_GATEWAY_DEPLOYMENT || "example";

const app = await createGatewayApp({ deploymentId });
await app.start();
let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    if (stopping) return;
    stopping = true;
    const timeout = setTimeout(() => process.exit(1), 25000);
    timeout.unref();
    try { await app.stop(); process.exit(0); } catch { process.exit(1); }
  });
}
