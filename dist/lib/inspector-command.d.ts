/**
 * Actor Inspector command adapter.
 * Zones: Pi command registration, overlay construction, owned-run control ports
 * Owns host-facing Inspector launch wiring without owning Inspector state or actions.
 */
import type { DirectActorInspectorAccess } from "./inspector.ts";
import type * as Pi from "./pi.ts";
export declare function registerActorInspectorCommand(pi: Pi.ExtensionAPI, getDirectInspector: (ctx: Pi.ExtensionContext) => DirectActorInspectorAccess | undefined): void;
