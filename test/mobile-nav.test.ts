import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./fixtures/tsx-loader.mjs", import.meta.url);
const { isTextInputElement, shouldDefaultInboxOnMobile, shouldShowMobileTabs } = await import("../lib/mobile-nav");

test("shouldDefaultInboxOnMobile defaults to inbox unless deep-linked", () => {
  assert.equal(shouldDefaultInboxOnMobile(""), true);
  assert.equal(shouldDefaultInboxOnMobile("#"), true);
  assert.equal(shouldDefaultInboxOnMobile("#chats"), true);
  assert.equal(shouldDefaultInboxOnMobile("#chats/%5Bproject%3AFoo%5D"), true);

  assert.equal(shouldDefaultInboxOnMobile("#chat/abc123"), false);
  assert.equal(shouldDefaultInboxOnMobile("#new?workspace=wsdev0001&prompt=hi"), false);
  assert.equal(shouldDefaultInboxOnMobile("#projects"), false);
  assert.equal(shouldDefaultInboxOnMobile("#feeds"), false);
  assert.equal(shouldDefaultInboxOnMobile("#settings"), false);
});

test("shouldShowMobileTabs keeps bottom bar open except when keyboard/composer takes the bottom", () => {
  assert.equal(
    shouldShowMobileTabs({ isMobile: false, centerView: "projects", inboxShown: false, hasBottomComposer: false, textInputFocused: false }),
    false,
  );
  assert.equal(
    shouldShowMobileTabs({ isMobile: true, centerView: "chat", inboxShown: true, hasBottomComposer: true, textInputFocused: false }),
    true,
  );
  assert.equal(
    shouldShowMobileTabs({ isMobile: true, centerView: "chat", inboxShown: false, hasBottomComposer: true, textInputFocused: false }),
    false,
  );
  assert.equal(
    shouldShowMobileTabs({ isMobile: true, centerView: "chat", inboxShown: false, hasBottomComposer: false, textInputFocused: false }),
    true,
  );
  for (const view of ["projects", "feeds", "artifacts", "skills", "agents", "workspaces", "dashboard", "usage", "settings"]) {
    assert.equal(
      shouldShowMobileTabs({ isMobile: true, centerView: view, inboxShown: false, hasBottomComposer: false, textInputFocused: false }),
      true,
      `expected tabs visible on ${view}`,
    );
    assert.equal(
      shouldShowMobileTabs({ isMobile: true, centerView: view, inboxShown: false, hasBottomComposer: false, textInputFocused: true }),
      false,
      `expected tabs hidden while text input focused on ${view}`,
    );
  }
  assert.equal(
    shouldShowMobileTabs({ isMobile: true, centerView: "chat", inboxShown: true, hasBottomComposer: true, textInputFocused: true }),
    false,
  );
});

function fakeEl(tagName: string, opts: { type?: string; isContentEditable?: boolean; contenteditableAttr?: string | null } = {}): Element {
  return {
    tagName,
    type: opts.type,
    isContentEditable: opts.isContentEditable,
    getAttribute(name: string) {
      if (name === "type") return opts.type ?? null;
      if (name === "contenteditable") return opts.contenteditableAttr ?? null;
      return null;
    },
  } as unknown as Element;
}

test("isTextInputElement detects text inputs, textareas, and contenteditable", () => {
  assert.equal(isTextInputElement(null), false);
  assert.equal(isTextInputElement(fakeEl("BUTTON")), false);
  assert.equal(isTextInputElement(fakeEl("TEXTAREA")), true);
  assert.equal(isTextInputElement(fakeEl("INPUT", { type: "text" })), true);
  assert.equal(isTextInputElement(fakeEl("INPUT", { type: "search" })), true);
  assert.equal(isTextInputElement(fakeEl("INPUT", { type: "email" })), true);
  assert.equal(isTextInputElement(fakeEl("INPUT")), true);
  assert.equal(isTextInputElement(fakeEl("INPUT", { type: "checkbox" })), false);
  assert.equal(isTextInputElement(fakeEl("INPUT", { type: "file" })), false);
  assert.equal(isTextInputElement(fakeEl("INPUT", { type: "submit" })), false);
  assert.equal(isTextInputElement(fakeEl("DIV", { isContentEditable: true })), true);
  assert.equal(isTextInputElement(fakeEl("DIV", { contenteditableAttr: "true" })), true);
  assert.equal(isTextInputElement(fakeEl("DIV", { contenteditableAttr: "" })), true);
  assert.equal(isTextInputElement(fakeEl("DIV", { contenteditableAttr: "false" })), false);
});
