import { test } from "node:test";
import assert from "node:assert/strict";

// Real-class tests for the echo-dedup ordering: the wire echo of our own send
// can arrive on the watch stream before `walkie send` exits, so the pending
// echo must be registered synchronously before the send is awaited.
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { WalkieChannelClient } from "../src/platforms/walkie/channel-client.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

function makeClient({ bin = join(FIXTURES, "fake-walkie-ok.sh") } = {}) {
  return new WalkieChannelClient({
    deployment: { identity: { assistant_name: "Botley" } },
    bin,
    channel: { id: "botley-test", secret: "s3cret", kind: "peer", peer: "test" },
    logger: { log() {}, warn() {}, error() {} },
  });
}

test("self-echo dedup: pending echo is registered before the send resolves", () => {
  const client = makeClient();
  const pending = client.sendChunked("Standing by. 🫡");
  // Echo arriving mid-send (before the CLI exits) must already be consumable.
  assert.equal(client.consumeSelfSendEcho("Standing by. 🫡"), true);
  assert.equal(client.consumeSelfSendEcho("Standing by. 🫡"), false);
  return pending;
});

test("self-echo dedup: failed send forgets the pending echo", async () => {
  const client = makeClient({ bin: join(FIXTURES, "fake-walkie-fail.sh") });
  await client.sendChunked("never made it");
  assert.equal(client.consumeSelfSendEcho("never made it"), false);
});

test("self-echo dedup: echo consumed at most once per send", async () => {
  const client = makeClient();
  await client.sendChunked("🫡");
  await client.sendChunked("🫡");
  assert.equal(client.consumeSelfSendEcho("🫡"), true);
  assert.equal(client.consumeSelfSendEcho("🫡"), true);
  assert.equal(client.consumeSelfSendEcho("🫡"), false);
});
