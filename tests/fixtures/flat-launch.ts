/** Direct adapter fixtures use a checked flat slot; this port does not stand in for SDK lifetime evidence. */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { admitDirectRunSession, startDirectSessionRun, type AsyncRunStartOptions, type AsyncRunStartParams } from "../../lib/async-runs.ts";
import { directRunSessionPaths } from "../../lib/paths.ts";

export function fixtureFlatLaunchContext(root: string, ownerId: string, cwd = root) {
  mkdirSync(root, { recursive: true });
  const support = admitDirectRunSession(root, ownerId, () => true);
  assert.ok(support, "Fixture requires checked flat session support");
  const binding = { root, ownerId, sessionIsCurrent: support.frame };
  return {
    cwd, sessionManager: { getSessionId: () => ownerId },
    launchRun: (params: AsyncRunStartParams, workDir: string, options: AsyncRunStartOptions) => startDirectSessionRun(params, workDir, binding, options),
    readRunReceiptSession: () => support.frame() ? ownerId : undefined,
  };
}

const FIXTURE_OWNER = "fixture-owner";

/** The flat slot a fixture Run with this exact name occupies under `root`. */
export function fixtureRunDir(root: string, run: string, ownerId = FIXTURE_OWNER): string {
  return join(directRunSessionPaths(root, ownerId)!.directory, run);
}

/** Launch a real Run into a checked flat session under `root`; the session is admitted on first use. */
export function startFixtureRun(root: string, params: AsyncRunStartParams, cwd: string, options: AsyncRunStartOptions = {}) {
  const ownerId = params.ownerId ?? FIXTURE_OWNER;
  const support = admitDirectRunSession(root, ownerId, () => true);
  assert.ok(support, "Fixture requires checked flat session support");
  return startDirectSessionRun(params, cwd, { root, ownerId, sessionIsCurrent: support.frame }, options);
}
