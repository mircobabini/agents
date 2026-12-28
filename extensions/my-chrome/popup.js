const $ = (id) => document.getElementById(id);
const LABELS = { unpaired: "Not connected", connecting: "Connecting…", connected: "Connected", offline: "Can't reach the app", denied: "Pairing code revoked" };

const ask = (msg) => chrome.runtime.sendMessage(msg).then((r) => { if (r?.error) throw new Error(r.error); return r; });

function showError(err) {
  $("error").textContent = err ? String(err.message || err) : "";
  $("error").hidden = !err;
}

async function render() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const s = await ask({ type: "get-status" });
  $("status").innerHTML = `<span class="dot ${s.status}"></span>${LABELS[s.status] || s.status}`;
  const paired = !!s.server && s.status !== "denied";
  $("pair").hidden = paired;
  $("share").hidden = !paired;
  if (!paired) return;
  $("server").textContent = new URL(s.server).host;
  const isShared = !!tab && s.shared.includes(tab.id);
  const shareable = !!tab && /^https?:|^about:blank/.test(tab.url || "");
  $("shareText").textContent = isShared
    ? "This tab is shared. You and your agent can both see and use it in the app's Browser view, signed in as you."
    : shareable ? "Share this tab to use it from the app's Browser view. Only shared tabs are reachable." : "This page can't be shared. Open a website first.";
  $("shareBtn").textContent = isShared ? "Stop sharing this tab" : "Share this tab";
  $("shareBtn").disabled = !isShared && !shareable;
  $("shareBtn").onclick = async () => {
    showError(null);
    try { await ask({ type: isShared ? "unshare" : "share", tabId: tab.id }); } catch (err) { showError(err); }
    void render();
  };
}

$("pairBtn").onclick = async () => {
  showError(null);
  try { await ask({ type: "pair", code: $("code").value }); } catch (err) { showError(err); }
  setTimeout(render, 800);
};
$("unpairBtn").onclick = async () => { await ask({ type: "unpair" }).catch(showError); void render(); };
chrome.runtime.onMessage.addListener((m) => { if (m.type === "status") void render(); });
void render();
