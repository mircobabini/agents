import { after, test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { JSDOM } from "jsdom";
import type { InboxItem, InboxSection } from "../lib/inbox-state";
import type { ThreadMenuActions } from "../components/nav/thread-menu";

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
  HTMLInputElement: win.HTMLInputElement,
  Element: win.Element,
  Node: win.Node,
  Event: win.Event,
  CustomEvent: win.CustomEvent,
  MouseEvent: win.MouseEvent,
  PointerEvent: win.MouseEvent,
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
const { InboxColumn } = await import("../components/nav/inbox-column" + ".tsx");

after(() => {
  dom.window.close();
});

function makeItem(over: Partial<InboxItem> = {}): InboxItem {
  return {
    id: "t1",
    title: "Inbox chat",
    updatedAt: "2026-12-27 12:00:00",
    starred: false,
    projectId: null,
    agentId: null,
    workspaceId: null,
    preview: "Latest reply",
    lastRole: "assistant",
    model: null,
    unread: false,
    archived: false,
    working: false,
    ...over,
  };
}

function makeActions(over: Partial<ThreadMenuActions> = {}): ThreadMenuActions {
  return {
    onTogglePin: () => {},
    onStar: () => {},
    onToggleUnread: () => {},
    onToggleArchive: () => {},
    onRename: () => {},
    onCopyLink: () => {},
    onMoveToProject: () => {},
    onDelete: () => {},
    ...over,
  };
}

async function renderInbox(item: InboxItem, actions: ThreadMenuActions, onOpen = () => {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const sections: InboxSection[] = [{ id: "recent", label: "Recent", items: [item] }];
  await act(async () => {
    root.render(
      React.createElement(InboxColumn, {
        sections,
        allCount: 1,
        counts: { all: 1, unread: 0, starred: item.starred ? 1 : 0, archived: item.archived ? 1 : 0 },
        filter: {},
        onFilterChange: () => {},
        activeThreadId: null,
        focusedId: null,
        onOpen,
        actionsFor: () => actions,
        projects: [],
        agents: [],
        workspaces: [],
        onNewChat: () => {},
        searchRef: { current: null },
        loaded: true,
        modelName: (id: string) => id,
        olderOpen: false,
        olderShown: 10,
        onToggleOlder: () => {},
        onShowMoreOlder: () => {},
      }),
    );
  });
  return {
    container,
    cleanup: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

test("double-clicking an InboxRow invokes onTogglePin and does not invoke onStar", async () => {
  let pinCalls = 0;
  let starCalls = 0;
  const { container, cleanup } = await renderInbox(
    makeItem({ id: "t-pin" }),
    makeActions({
      onTogglePin: () => { pinCalls += 1; },
      onStar: () => { starCalls += 1; },
    }),
  );
  try {
    const rowButton = container.querySelector<HTMLButtonElement>('[data-inbox-row="t-pin"] > button');
    assert.ok(rowButton, "inbox row button should render");

    await act(async () => {
      rowButton.dispatchEvent(new win.MouseEvent("dblclick", { bubbles: true }));
    });

    assert.equal(pinCalls, 1);
    assert.equal(starCalls, 0);
  } finally {
    await cleanup();
  }
});

test("double-clicking an InboxRow does not throw when onTogglePin is omitted", async () => {
  let starCalls = 0;
  const { container, cleanup } = await renderInbox(
    makeItem({ id: "t-no-pin" }),
    makeActions({
      onTogglePin: undefined,
      onStar: () => { starCalls += 1; },
    }),
  );
  try {
    const rowButton = container.querySelector<HTMLButtonElement>('[data-inbox-row="t-no-pin"] > button');
    assert.ok(rowButton, "inbox row button should render");

    await assert.doesNotReject(async () => {
      await act(async () => {
        rowButton.dispatchEvent(new win.MouseEvent("dblclick", { bubbles: true }));
      });
    });

    assert.equal(starCalls, 0);
  } finally {
    await cleanup();
  }
});

test("Star remains available in the row menu and invokes onStar", async () => {
  let pinCalls = 0;
  let starCalls = 0;
  const { container, cleanup } = await renderInbox(
    makeItem({ id: "t-menu" }),
    makeActions({
      onTogglePin: () => { pinCalls += 1; },
      onStar: () => { starCalls += 1; },
    }),
  );
  try {
    const menuTrigger = container.querySelector<HTMLButtonElement>('[data-inbox-row="t-menu"] button[aria-label="Chat actions"]');
    assert.ok(menuTrigger, "row actions trigger should render");

    await act(async () => {
      menuTrigger.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
    });

    const menuItems = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    const starBtn = menuItems.find((b) => b.textContent?.trim() === "Star");
    assert.ok(starBtn, "Star action should remain in ThreadMenu");

    await act(async () => {
      starBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
    });

    assert.equal(starCalls, 1);
    assert.equal(pinCalls, 0);
  } finally {
    await cleanup();
  }
});
