/**
 * Run Control delivery.
 * Zones: generation-fenced endpoint resolution, FIFO/named-pipe writes, durable outcomes
 * Owns delivery of persisted actor-local Controls to ready service endpoints.
 */
export interface RunControlEndpoint {
    path: string;
    type: "fifo" | "named-pipe";
}
export interface DeliverRunControlOptions {
    namedPipeSend?: (path: string, payload: string) => Promise<number>;
    platform?: NodeJS.Platform;
}
export interface DeliverRunControlRequest {
    action: string;
    input?: unknown;
    run_instance_id: string;
}
export declare function encodeRunControlWire(wire: {
    action: string;
    id: string;
    input?: unknown;
}): {
    bytes: number;
    payload: string;
};
export declare function readRunControlEndpoint(stateDir: string, runInstanceId: string): RunControlEndpoint | undefined;
/** Called by the service only after opening its transport. This record is not a live probe or delivery authority. */
export declare function openedRunControlEndpointRecord(endpoint: RunControlEndpoint, runInstanceId: string): {
    path: string;
    type: "fifo" | "named-pipe";
    ready_at: string;
    run_instance_id: string;
    readiness: string;
};
/** Check the size and generation of the endpoint record without probing its target. */
export declare function observeRunControlEndpoint(stateDir: string, runInstanceId: string): {
    state: "absent";
    unchanged: () => boolean;
} | {
    state: "unavailable";
    unchanged: () => boolean;
} | {
    state: "observed";
    endpoint: RunControlEndpoint;
    openedAt?: string | undefined;
    unchanged: () => boolean;
};
export declare function deliverRunControl(run: string, stateDir: string, request: DeliverRunControlRequest, options?: DeliverRunControlOptions): Promise<Record<string, unknown>>;
