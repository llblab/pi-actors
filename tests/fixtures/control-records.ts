import { readRunControlJournalFromStateDir, type RunControlRecord } from "../../lib/runs-controls.ts";

/** Typed convenience for controlled fixture records, not journal validation. */
export function readControlRecords(stateDir: string): RunControlRecord[] {
  return readRunControlJournalFromStateDir(stateDir).records as RunControlRecord[];
}
