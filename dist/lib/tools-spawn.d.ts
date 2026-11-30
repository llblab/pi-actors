/**
 * Public spawn tool behavior
 * Zones: actor launch, draft recipe capture, launch diagnostics
 * Owns the public spawn execution path for run-backed actors
 */
import { type ToolRunLaunchContext } from "./tools-access.ts";
export type SpawnToolContext = ToolRunLaunchContext;
export declare function createSpawnToolDefinition<TContext extends SpawnToolContext>(): any;
