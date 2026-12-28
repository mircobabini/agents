import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BUILT_IN_COLOR_SCHEMES,
  buildCustomSchemesCss,
  defaultBranding,
  getAllColorSchemes,
  isValidSchemeId,
  resolveDefaultScheme,
  resolveDefaultTheme,
  resolveThemeColors,
  sanitizeCustomSchemes,
  toClientBranding,
} from "../config/branding.ts";

describe("branding custom color schemes", () => {
  it("validates scheme ids strictly", () => {
    assert.equal(isValidSchemeId("ocean"), true);
    assert.equal(isValidSchemeId("custom-brand-2"), true);
    assert.equal(isValidSchemeId(""), false);
    assert.equal(isValidSchemeId("-bad"), false);
    assert.equal(isValidSchemeId("BadCase"), false);
    assert.equal(isValidSchemeId("ocean\"]{color:red}"), false);
  });

  it("sanitizes custom schemes and rejects unsafe CSS tokens and values", () => {
    const schemes = sanitizeCustomSchemes([
      {
        id: "ocean",
        label: "Ocean",
        description: "Deep navy, blue & seafoam",
        colors: ["#0D2D4E", "#0067A2", "#9CDC00", "javascript:alert(1)"],
        light: {
          "--fg-page-bg": "#F4F7FA",
          "--fg-accent": "#0067A2",
          "--fg-scroll-shadow": "0 2px 8px rgba(13, 45, 78, 0.08)",
          "--not-fg": "#123456",
          "--fg-evil-breakout": "red; } body { display:none }",
          "--fg-evil-style": "red</style><script>alert(1)</script>",
          "--fg-evil-url": "url(https://evil.example/a.png)",
          "--fg-evil-import": "@import url(evil.css)",
        },
        dark: {
          "--fg-page-bg": "#091929",
          "--fg-accent": "#9CDC00",
        },
      },
      {
        id: "ocean",
        label: "Duplicate ignored",
        light: { "--fg-page-bg": "#FFFFFF" },
      },
      {
        id: "BAD_ID",
        label: "Invalid id",
        light: { "--fg-page-bg": "#FFFFFF" },
      },
      {
        id: "empty-tokens",
        label: "No valid tokens",
        light: { "--other": "#000" },
      },
    ]);

    assert.equal(schemes.length, 1);
    assert.equal(schemes[0].id, "ocean");
    assert.deepEqual(schemes[0].colors, ["#0D2D4E", "#0067A2", "#9CDC00"]);
    assert.deepEqual(schemes[0].light, {
      "--fg-page-bg": "#F4F7FA",
      "--fg-accent": "#0067A2",
      "--fg-scroll-shadow": "0 2px 8px rgba(13, 45, 78, 0.08)",
    });
    assert.deepEqual(schemes[0].dark, {
      "--fg-page-bg": "#091929",
      "--fg-accent": "#9CDC00",
    });
  });

  it("emits high-specificity CSS rules for light and dark variants", () => {
    const schemes = sanitizeCustomSchemes([
      {
        id: "ocean",
        label: "Ocean",
        light: { "--fg-page-bg": "#F4F7FA", "--fg-accent": "#0067A2" },
        dark: { "--fg-page-bg": "#091929", "--fg-accent": "#9CDC00" },
      },
    ]);
    const css = buildCustomSchemesCss(schemes);
    assert.match(css, /html\[data-scheme="ocean"\]\[data-theme="light"\]/);
    assert.match(css, /--fg-page-bg: #F4F7FA;/);
    assert.match(css, /color-scheme: light;/);
    assert.match(css, /html\[data-scheme="ocean"\]\[data-theme="dark"\]/);
    assert.match(css, /--fg-accent: #9CDC00;/);
    assert.match(css, /color-scheme: dark;/);
  });

  it("resolves defaultScheme and defaultTheme with safe fallbacks", () => {
    const customSchemes = sanitizeCustomSchemes([
      {
        id: "ocean",
        label: "Ocean",
        light: { "--fg-page-bg": "#F4F7FA" },
        dark: { "--fg-page-bg": "#091929" },
      },
    ]);

    assert.equal(resolveDefaultScheme({ defaultScheme: "ocean", customSchemes }), "ocean");
    assert.equal(resolveDefaultScheme({ defaultScheme: "liftoff", customSchemes }), "liftoff");
    assert.equal(resolveDefaultScheme({ defaultScheme: "nonexistent", customSchemes }), "mocha");
    assert.equal(resolveDefaultTheme({ defaultTheme: "light" }), "light");
    assert.equal(resolveDefaultTheme({ defaultTheme: "dark" }), "dark");
    assert.equal(resolveDefaultTheme({}), "dark");
  });

  it("resolves viewport and manifest theme colors from the default scheme", () => {
    const customSchemes = sanitizeCustomSchemes([
      {
        id: "ocean",
        label: "Ocean",
        light: { "--fg-page-bg": "#F4F7FA" },
        dark: { "--fg-page-bg": "#091929" },
      },
    ]);

    assert.deepEqual(resolveThemeColors({ defaultScheme: "ocean", customSchemes }), {
      light: "#F4F7FA",
      dark: "#091929",
    });
    assert.deepEqual(resolveThemeColors({ defaultScheme: "liftoff" }), {
      light: "#F5F7FB",
      dark: "#0D1117",
    });
    assert.deepEqual(resolveThemeColors({ defaultScheme: "unknown" }), {
      light: "#F7F5F2",
      dark: "#1A1510",
    });
  });

  it("lists custom schemes ahead of built-ins without duplicates and strips raw maps for client", () => {
    const customSchemes = sanitizeCustomSchemes([
      {
        id: "ocean",
        label: "Ocean",
        description: "Navy, blue & green",
        colors: ["#0D2D4E", "#0067A2", "#9CDC00"],
        light: { "--fg-page-bg": "#F4F7FA" },
        dark: { "--fg-page-bg": "#091929" },
      },
    ]);

    const all = getAllColorSchemes({ customSchemes });
    assert.equal(all[0].id, "ocean");
    assert.equal(all.length, BUILT_IN_COLOR_SCHEMES.length + 1);

    const client = toClientBranding({ ...defaultBranding, defaultScheme: "ocean", customSchemes });
    assert.equal(client.customSchemes?.[0].id, "ocean");
    assert.equal(client.customSchemes?.[0].light, undefined);
    assert.equal(client.customSchemes?.[0].dark, undefined);
  });
});
