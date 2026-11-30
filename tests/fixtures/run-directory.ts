/** Fixture-only Run directory preparation for records that tests write by hand; the product only claims slots at launch. */
import { existsSync, mkdirSync, readdirSync, rmdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { assertOwnedRunStateDirectory, claimFreshDirectRunDirectory } from "../../lib/runs-ownership.ts";

export function claimRunStateDirectory(stateDir: string, run: string): string {
  const path = resolve(stateDir);
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path) && readdirSync(path).length === 0) rmdirSync(path);
  if (!existsSync(path)) claimFreshDirectRunDirectory(path, run, () => {});
  return assertOwnedRunStateDirectory(path, run);
}
