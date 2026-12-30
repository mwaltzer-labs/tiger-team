import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { addonTabsScript, initAddonTabs, nextTab, type AddonTabButton, type AddonTabKeyEvent, type AddonTabPanel } from "@tiger/ui/addon-tabs";
import { GET as addonFeaturesScriptRoute } from "../pages/scripts/addon-features.js.ts";

test("tab navigation wraps and supports Home and End", () => {
  assert.equal(nextTab("ArrowRight", 2, 3), 0);
  assert.equal(nextTab("ArrowLeft", 0, 3), 2);
  assert.equal(nextTab("Home", 2, 3), 0);
  assert.equal(nextTab("End", 0, 3), 2);
  assert.equal(nextTab("Tab", 1, 3), null);
});

function runTabBehaviorHarness(mode: "init" | "script") {
  const hashListeners: Array<() => void> = [];
  const replaced: string[] = [];
  let currentHash = "#second";

  const makeTab = (id: string, controls: string) => {
    const attrs = new Map<string, string>([["aria-controls", controls]]);
    const clicks: Array<() => void> = [];
    const keys: Array<(event: AddonTabKeyEvent) => void> = [];
    let focused = 0;

    function addEventListener(type: "click", listener: () => void): void;
    function addEventListener(type: "keydown", listener: (event: AddonTabKeyEvent) => void): void;
    function addEventListener(type: "click" | "keydown", listener: (() => void) | ((event: AddonTabKeyEvent) => void)): void {
      if (type === "click") clicks.push(() => { listener({ key: "", preventDefault() {} }); });
      else keys.push(listener);
    }

    const button: AddonTabButton & { attrs: Map<string, string>; clicks: Array<() => void>; keys: Array<(event: AddonTabKeyEvent) => void>; focused: () => number } = {
      id,
      tabIndex: -1,
      attrs,
      clicks,
      keys,
      focused: () => focused,
      getAttribute: name => attrs.get(name) ?? null,
      setAttribute: (name, value) => { attrs.set(name, value); },
      focus: () => { focused += 1; },
      addEventListener,
    };

    return button;
  };

  const makePanel = (id: string): AddonTabPanel & { attrs: Map<string, string> } => {
    const attrs = new Map<string, string>();

    return {
      id,
      hidden: false,
      tabIndex: -1,
      attrs,
      setAttribute: (name, value) => { attrs.set(name, value); },
    };
  };

  const tabs = [makeTab("tab-first", "first"), makeTab("tab-second", "second")];
  const panels = new Map([["first", makePanel("first")], ["second", makePanel("second")]]);
  const tablist = { hidden: true };
  const classes: string[] = [];

  const root = {
    classList: { add: (name: string) => { classes.push(name); } },
    querySelector: () => tablist,
    querySelectorAll: () => tabs,
  };

  const env = {
    document: {
      getElementById: (id: string) => panels.get(id) ?? null,
      querySelector: () => root,
      querySelectorAll: () => [root],
    },
    window: { addEventListener: (_type: string, listener: () => void) => { hashListeners.push(listener); } },
    history: { replaceState: (_data: null, _unused: string, url?: string | null) => { if (url != null) replaced.push(url); } },
    location: { get hash() { return currentHash; } },
  };

  if (mode === "init") {
    initAddonTabs(root, env, { syncHash: true });
  } else {
    vm.runInNewContext(addonTabsScript(".addon-features", { syncHash: true }), env);
  }

  assert.deepEqual(classes, ["is-tabbed"]);
  assert.equal(tablist.hidden, false);
  assert.equal(tabs[1]?.attrs.get("aria-selected"), "true");
  assert.equal(panels.get("first")?.hidden, true);
  assert.equal(panels.get("second")?.hidden, false);

  let prevented = false;
  tabs[1]?.keys[0]?.({ key: "ArrowRight", preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(tabs[0]?.attrs.get("aria-selected"), "true");
  assert.equal(tabs[0]?.focused(), 1);
  assert.deepEqual(replaced, ["#first"]);

  currentHash = "#second";
  hashListeners[0]?.();
  assert.equal(tabs[1]?.attrs.get("aria-selected"), "true");
}

test("initAddonTabs and addonTabsScript share identical selection, keyboard navigation, and hash sync behavior", () => {
  runTabBehaviorHarness("init");
  runTabBehaviorHarness("script");
});

test("static addon portal scripts serve shot dialog, tab hash sync, and mobile copy-link behavior", async () => {
  const response = addonFeaturesScriptRoute();
  const featuresJs = await response.text();

  assert.equal(response.headers.get("Content-Type"), "text/javascript; charset=utf-8");
  assert.match(featuresJs, /const dialog = document\.querySelector\("\[data-shot-dialog\]"\)/u);
  assert.match(featuresJs, /window\.addEventListener\('hashchange', fromHash\)/u);

  const copyJs = readFileSync(new URL("../../public/scripts/addon-copy.js", import.meta.url), "utf8");

  assert.match(copyJs, /closest\("\[data-copy-url\]"\)/u);
  assert.match(copyJs, /navigator\.clipboard\?\.writeText/u);
});
