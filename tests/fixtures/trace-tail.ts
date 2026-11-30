import assert from "node:assert/strict";
import { TRACE_EVENT_MAX_READ } from "../../lib/limits.ts";
import { observeRunTraceJournal } from "../../lib/runs-trace.ts";

export function readObservedTrace(stateDir: string) {
  const observed = observeRunTraceJournal(stateDir);
  assert.equal(observed.state, "observed", "Fixture requires an observed journal");
  return observed.read;
}

/** Keep fixture assertions on the checked bounded suffix; only actual absence has no events. */
export function readTraceTail(stateDir: string, limit = TRACE_EVENT_MAX_READ) {
  const observed = observeRunTraceJournal(stateDir);
  if (observed.state === "absent") return [];
  assert.equal(observed.state, "observed", "Unreadable Trace is not an empty tail");
  return observed.read.events.slice(-Math.max(1, Math.min(limit, TRACE_EVENT_MAX_READ))).map(({ event }) => event);
}
