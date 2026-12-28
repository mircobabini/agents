import { after, test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { JSDOM } from "jsdom";

register("./fixtures/tsx-loader.mjs", import.meta.url);

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
  url: "http://127.0.0.1:3018/",
});
const win = dom.window;
Object.assign(globalThis, {
  window: win,
  document: win.document,
  HTMLElement: win.HTMLElement,
  HTMLButtonElement: win.HTMLButtonElement,
  HTMLTextAreaElement: win.HTMLTextAreaElement,
  HTMLInputElement: win.HTMLInputElement,
  Element: win.Element,
  Node: win.Node,
  Event: win.Event,
  CustomEvent: win.CustomEvent,
  MouseEvent: win.MouseEvent,
  KeyboardEvent: win.KeyboardEvent,
  DOMException: win.DOMException,
  localStorage: win.localStorage,
  sessionStorage: win.sessionStorage,
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { value: win.navigator, configurable: true });
win.HTMLElement.prototype.scrollIntoView = () => {};

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");

const decisionsCache = await import("../lib/decisions-cache" + ".ts");
const { DecisionsPanel } = await import("../components/orchestrator/decisions-panel" + ".tsx");

after(() => {
  dom.window.close();
});

const flushMicrotasks = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
};

function makeDecision(
  threadId: string,
  id: string,
  seq: number,
  title: string,
  status: "pending" | "resolved",
  sourceKey: string | null = null,
) {
  return {
    id,
    seq,
    threadId,
    workerThreadId: null,
    workerTitle: null,
    workerRole: null,
    sourceKey,
    title,
    problem: `Problem for ${title}`,
    options: [{ label: "Ship it" }],
    recommendedIndex: 0,
    recommendationReason: null,
    priority: "normal" as const,
    reversibility: "reversible" as const,
    category: null,
    confidence: null,
    evidence: [],
    status,
    chosenIndex: status === "resolved" ? 0 : null,
    chosenLabel: status === "resolved" ? "Ship it" : null,
    note: null,
    snoozed: false,
    snoozedUntil: null,
    createdAt: "2026-12-09T00:00:00Z",
    updatedAt: "2026-12-09T00:00:00Z",
    resolvedAt: status === "resolved" ? "2026-12-09T00:05:00Z" : null,
    canRespond: status === "pending",
    kind: "choice" as const,
    steps: [],
    allowedActions: ["choose"],
    awaitingOrchestrator: false,
    chatAnsweredAt: null,
    actionOutcome: null,
    snoozeCount: 0,
    helpCount: 0,
    doneAfterMs: null,
    taskId: null,
    rationale: null,
  };
}

function getTabButtons(container: HTMLElement) {
  const buttons = [...container.querySelectorAll("button")];
  const openBtn = buttons.find((b) => /^Open \(\d+\)$/.test(b.textContent?.trim() ?? ""));
  const resolvedBtn = buttons.find((b) => /^Resolved \(\d+\)$/.test(b.textContent?.trim() ?? ""));
  assert.ok(openBtn, "Open tab button should exist");
  assert.ok(resolvedBtn, "Resolved tab button should exist");
  return { openBtn, resolvedBtn };
}

function assertActiveTab(container: HTMLElement, expected: "open" | "resolved") {
  const { openBtn, resolvedBtn } = getTabButtons(container);
  if (expected === "open") {
    assert.equal(openBtn.style.background, "var(--fg-panel)");
    assert.notEqual(resolvedBtn.style.background, "var(--fg-panel)");
  } else {
    assert.equal(resolvedBtn.style.background, "var(--fg-panel)");
    assert.notEqual(openBtn.style.background, "var(--fg-panel)");
  }
}

test("DecisionsPanel defaults to Open (0) even with resolved decisions and never pre-fetches resolved", async () => {
  decisionsCache.clearDecisionsCache();
  decisionsCache.setDecisionsCacheUser("alex|admin");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const savedFetch = globalThis.fetch;
  let resolvedCalls = 0;

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("status=resolved")) {
      resolvedCalls += 1;
      return new Response(JSON.stringify({
        items: [makeDecision("t-empty-open", "r-1", 1, "Already Resolved", "resolved")],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ items: [], resolvedCount: 3 }), { status: 200 });
  }) as typeof fetch;

  try {
    await act(async () => {
      root.render(React.createElement(DecisionsPanel, {
        threadId: "t-empty-open",
        withWorkers: false,
        cacheScopeKey: "alex|admin",
      }));
    });
    await flushMicrotasks();

    assertActiveTab(container, "open");
    assert.ok(container.textContent?.includes("Open (0)"));
    assert.ok(container.textContent?.includes("Resolved (3)"));
    assert.ok(container.textContent?.includes("No open decisions"));
    assert.equal(resolvedCalls, 0);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    globalThis.fetch = savedFetch;
  }
});

test("Focusing an open card consumes focusTarget; remounting after resolution stays on Open", async () => {
  decisionsCache.clearDecisionsCache();
  decisionsCache.setDecisionsCacheUser("alex|admin");
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root = createRoot(container);
  const savedFetch = globalThis.fetch;
  let cardStatus: "pending" | "resolved" = "pending";
  let resolvedCalls = 0;
  const consumedNonces: number[] = [];

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("status=resolved")) {
      resolvedCalls += 1;
      return new Response(JSON.stringify({
        items: cardStatus === "resolved" ? [makeDecision("t-focus", "d-1", 1, "Focused Card", "resolved", "sk-1")] : [],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      items: cardStatus === "pending" ? [makeDecision("t-focus", "d-1", 1, "Focused Card", "pending", "sk-1")] : [],
      resolvedCount: cardStatus === "resolved" ? 1 : 0,
    }), { status: 200 });
  }) as typeof fetch;

  try {
    let activeTarget: { threadId?: string; sourceKey?: string; nonce: number } | null = {
      threadId: "t-focus",
      sourceKey: "sk-1",
      nonce: 1,
    };
    const onFocusConsumed = (nonce: number) => {
      consumedNonces.push(nonce);
      if (activeTarget?.nonce === nonce) activeTarget = null;
    };

    await act(async () => {
      root.render(React.createElement(DecisionsPanel, {
        threadId: "t-focus",
        withWorkers: false,
        cacheScopeKey: "alex|admin",
        focusTarget: activeTarget,
        onFocusConsumed,
      }));
    });
    await flushMicrotasks();

    assert.deepEqual(consumedNonces, [1]);
    assert.equal(activeTarget, null);
    assertActiveTab(container, "open");
    assert.equal(resolvedCalls, 0);

    // Resolve the card, unmount, and remount (simulating thread switch away and back).
    cardStatus = "resolved";
    await act(async () => { root.unmount(); });
    root = createRoot(container);

    await act(async () => {
      root.render(React.createElement(DecisionsPanel, {
        threadId: "t-focus",
        withWorkers: false,
        cacheScopeKey: "alex|admin",
        focusTarget: activeTarget,
        onFocusConsumed,
      }));
    });
    await flushMicrotasks();

    assertActiveTab(container, "open");
    assert.ok(container.textContent?.includes("Open (0)"));
    assert.ok(container.textContent?.includes("Resolved (1)"));
    assert.equal(resolvedCalls, 0);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    globalThis.fetch = savedFetch;
  }
});

test("Stale focusTarget from another thread does not switch target thread to Resolved", async () => {
  decisionsCache.clearDecisionsCache();
  decisionsCache.setDecisionsCacheUser("alex|admin");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const savedFetch = globalThis.fetch;
  let resolvedCalls = 0;
  const consumedNonces: number[] = [];

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("status=resolved")) {
      resolvedCalls += 1;
      return new Response(JSON.stringify({
        items: [makeDecision("t-b", "b-1", 1, "Session B Old #1", "resolved")],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      items: [makeDecision("t-b", "b-2", 2, "Session B Open #2", "pending")],
      resolvedCount: 1,
    }), { status: 200 });
  }) as typeof fetch;

  try {
    await act(async () => {
      root.render(React.createElement(DecisionsPanel, {
        threadId: "t-b",
        withWorkers: false,
        cacheScopeKey: "alex|admin",
        focusTarget: { threadId: "t-a", seq: 1, nonce: 7 },
        onFocusConsumed: (nonce: number) => consumedNonces.push(nonce),
      }));
    });
    await flushMicrotasks();

    assert.deepEqual(consumedNonces, [7]);
    assertActiveTab(container, "open");
    assert.ok(container.textContent?.includes("Session B Open #2"));
    assert.equal(resolvedCalls, 0);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    globalThis.fetch = savedFetch;
  }
});

test("Unmatchable focusTarget settles via onFocusConsumed after one resolved lookup and stays on Open", async () => {
  decisionsCache.clearDecisionsCache();
  decisionsCache.setDecisionsCacheUser("alex|admin");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const savedFetch = globalThis.fetch;
  let resolvedCalls = 0;
  const consumedNonces: number[] = [];

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("status=resolved")) {
      resolvedCalls += 1;
      return new Response(JSON.stringify({
        items: [makeDecision("t-miss", "m-1", 1, "Resolved #1", "resolved")],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      items: [makeDecision("t-miss", "m-2", 2, "Open #2", "pending")],
      resolvedCount: 1,
    }), { status: 200 });
  }) as typeof fetch;

  try {
    await act(async () => {
      root.render(React.createElement(DecisionsPanel, {
        threadId: "t-miss",
        withWorkers: false,
        cacheScopeKey: "alex|admin",
        focusTarget: { threadId: "t-miss", seq: 999, nonce: 11 },
        onFocusConsumed: (nonce: number) => consumedNonces.push(nonce),
      }));
    });
    await flushMicrotasks();

    assert.equal(resolvedCalls, 1);
    assert.deepEqual(consumedNonces, [11]);
    assertActiveTab(container, "open");
    assert.ok(container.textContent?.includes("Open #2"));
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    globalThis.fetch = savedFetch;
  }
});

test("Switching threadId while mounted on Resolved resets tab back to Open", async () => {
  decisionsCache.clearDecisionsCache();
  decisionsCache.setDecisionsCacheUser("alex|admin");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const savedFetch = globalThis.fetch;

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    const tid = url.includes("threadId=t-2") ? "t-2" : "t-1";
    if (url.includes("status=resolved")) {
      return new Response(JSON.stringify({
        items: [makeDecision(tid, `${tid}-r1`, 1, `${tid} Resolved`, "resolved")],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      items: tid === "t-2" ? [makeDecision("t-2", "t-2-o1", 2, "Thread 2 Open Card", "pending")] : [],
      resolvedCount: 1,
    }), { status: 200 });
  }) as typeof fetch;

  try {
    await act(async () => {
      root.render(React.createElement(DecisionsPanel, {
        threadId: "t-1",
        withWorkers: false,
        cacheScopeKey: "alex|admin",
      }));
    });
    await flushMicrotasks();

    const { resolvedBtn } = getTabButtons(container);
    await act(async () => { resolvedBtn.click(); });
    await flushMicrotasks();
    assertActiveTab(container, "resolved");
    assert.ok(container.textContent?.includes("t-1 Resolved"));

    await act(async () => {
      root.render(React.createElement(DecisionsPanel, {
        threadId: "t-2",
        withWorkers: false,
        cacheScopeKey: "alex|admin",
      }));
    });
    await flushMicrotasks();

    assertActiveTab(container, "open");
    assert.ok(container.textContent?.includes("Thread 2 Open Card"));
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    globalThis.fetch = savedFetch;
  }
});

test("Explicitly clicking Resolved or focusing a resolved chip on the same thread opens Resolved", async () => {
  decisionsCache.clearDecisionsCache();
  decisionsCache.setDecisionsCacheUser("alex|admin");
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root = createRoot(container);
  const savedFetch = globalThis.fetch;
  const consumedNonces: number[] = [];

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("status=resolved")) {
      return new Response(JSON.stringify({
        items: [makeDecision("t-explicit", "e-1", 1, "Archived Decision #1", "resolved", "sk-e1")],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      items: [],
      resolvedCount: 1,
    }), { status: 200 });
  }) as typeof fetch;

  try {
    // 1. Clicking Resolved tab loads and shows resolved items.
    await act(async () => {
      root.render(React.createElement(DecisionsPanel, {
        threadId: "t-explicit",
        withWorkers: false,
        cacheScopeKey: "alex|admin",
      }));
    });
    await flushMicrotasks();
    assertActiveTab(container, "open");

    const { resolvedBtn } = getTabButtons(container);
    await act(async () => { resolvedBtn.click(); });
    await flushMicrotasks();
    assertActiveTab(container, "resolved");
    assert.ok(container.textContent?.includes("Archived Decision #1"));

    // 2. Remounting with focusTarget for that resolved chip opens Resolved and consumes nonce.
    await act(async () => { root.unmount(); });
    root = createRoot(container);
    let activeTarget: { threadId?: string; sourceKey?: string; seq?: number; nonce: number } | null = {
      threadId: "t-explicit",
      sourceKey: "sk-e1",
      seq: 1,
      nonce: 21,
    };

    await act(async () => {
      root.render(React.createElement(DecisionsPanel, {
        threadId: "t-explicit",
        withWorkers: false,
        cacheScopeKey: "alex|admin",
        focusTarget: activeTarget,
        onFocusConsumed: (nonce: number) => {
          consumedNonces.push(nonce);
          if (activeTarget?.nonce === nonce) activeTarget = null;
        },
      }));
    });
    await flushMicrotasks();

    assert.deepEqual(consumedNonces, [21]);
    assert.equal(activeTarget, null);
    assertActiveTab(container, "resolved");
    assert.ok(container.textContent?.includes("Archived Decision #1"));

    // 3. Subsequent remount with cleared focusTarget defaults back to Open.
    await act(async () => { root.unmount(); });
    root = createRoot(container);
    await act(async () => {
      root.render(React.createElement(DecisionsPanel, {
        threadId: "t-explicit",
        withWorkers: false,
        cacheScopeKey: "alex|admin",
        focusTarget: activeTarget,
      }));
    });
    await flushMicrotasks();

    assertActiveTab(container, "open");
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    globalThis.fetch = savedFetch;
  }
});
