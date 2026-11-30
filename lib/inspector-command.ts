/**
 * Actor Inspector command adapter.
 * Zones: Pi command registration, overlay construction, owned-run control ports
 * Owns host-facing Inspector launch wiring without owning Inspector state or actions.
 */

import type { DirectActorInspectorAccess } from "./inspector.ts";
import * as InspectorOverlay from "./inspector-overlay.ts";
import type * as Pi from "./pi.ts";

export function registerActorInspectorCommand(
  pi: Pi.ExtensionAPI,
  getDirectInspector: (ctx: Pi.ExtensionContext) => DirectActorInspectorAccess | undefined,
): void {
  pi.registerCommand("actor-inspector", {
    description: "Open the keyboard-driven Actor Inspector",
    handler: async (_args, ctx) => {
      const direct = getDirectInspector(ctx);
      if (!direct) {
        ctx.ui.notify("report: actor_inspector\nstate: unavailable\nreason: flat_session_not_admitted", "warning");
        return;
      }
      ctx.ui.setWidget("zz-pi-actors-comms", undefined);
      await ctx.ui.custom<void>(
        (tui, theme, _keybindings, done) =>
          new InspectorOverlay.ActorInspectorOverlay({ done, theme, tui, direct }),
        {
          overlay: true,
          overlayOptions: {
            anchor: "center",
            width: "94%",
            minWidth: 72,
            maxHeight: "94%",
            margin: 1,
          },
        },
      );
    },
  });
}
