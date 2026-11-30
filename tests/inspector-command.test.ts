import "./test-environment.mjs";

import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { registerActorInspectorCommand } from "../lib/inspector-command.ts";
import type { ActorInspectorOverlay } from "../lib/inspector-overlay.ts";
import type { DirectActorInspectorAccess } from "../lib/inspector.ts";
import type { ExtensionAPI, ExtensionContext } from "../lib/pi.ts";

test("Actor Inspector command requires one admitted flat binding and never falls back on refusal", async () => {
  let command: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
  const pi = { registerCommand(name, config) { assert.equal(name, "actor-inspector"); command = config; } } satisfies Pick<ExtensionAPI, "registerCommand">;
  const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text } as unknown as Theme;
  const tui = { requestRender() {} } as unknown as TUI;
  const uiCalls: string[] = [];
  let opens = 0, active = true, binding: DirectActorInspectorAccess | undefined;
  const ctx = { ui: {
    notify(text: string) { uiCalls.push(text); },
    setWidget(name: string) { uiCalls.push(name); },
    async custom(factory: (tui: TUI, theme: Theme, keybindings: unknown, done: () => void) => ActorInspectorOverlay) {
      const overlay = factory(tui, theme, undefined, () => {});
      try {
        assert.match(overlay.render(90).join("\n"), /No owned actor runs/);
        active = false;
        overlay.invalidate();
        assert.match(overlay.render(90).join("\n"), /Inspector session unavailable/);
      } finally { overlay.dispose(); }
    },
  } } as unknown as ExtensionContext;
  let admits = 0;
  registerActorInspectorCommand(pi as ExtensionAPI, candidate => {
    assert.equal(candidate, ctx); admits++; return binding;
  });
  assert.ok(command);
  await command.handler("", ctx as Parameters<NonNullable<typeof command.handler>>[1]);
  assert.deepEqual(uiCalls, ["report: actor_inspector\nstate: unavailable\nreason: flat_session_not_admitted"]);
  binding = { isCurrent: () => active, observeList: () => {
    opens++;
    return { items: [], has: () => false, readProgress: () => undefined, readRecipe: () => undefined, readTrace: () => undefined,
      readControl: () => undefined, prepareKill: () => undefined };
  } };
  await command.handler("", ctx as Parameters<NonNullable<typeof command.handler>>[1]);
  assert.deepEqual(uiCalls, ["report: actor_inspector\nstate: unavailable\nreason: flat_session_not_admitted", "zz-pi-actors-comms"]);
  assert.deepEqual([admits, opens], [2, 1], "Rendering and revocation do not re-admit the command context");
});
