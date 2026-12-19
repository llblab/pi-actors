/**
 * Extension temp-directory helpers
 * Zones: temp directory, cleanup, runtime files
 * Owns extension tmp preparation and tool-output expiry, not Run or review-state retirement.
 */

import { lstat, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { mkdirSync, mkdtempSync } from "node:fs";
import { mutationLockPath, withFileMutationLock } from "./file-state.ts";
import { observeDirectDirectoryFrame } from "./runs-ownership.ts";
import { directRunSessionPaths, TOOL_OUTPUT_TEMP_ENTRY } from "./paths.ts";

/** Allocate only on overflow. Session expiry takes the same root lock. */
export function createToolOutputDirectory(session: { root: string; ownerId: string; sessionIsCurrent(): boolean } | undefined): string {
  const refused = () => new Error("Tool output session unavailable or changed");
  if (!session?.sessionIsCurrent()) throw refused();
  const { root, ownerId } = session;
  const paths = directRunSessionPaths(root, ownerId);
  if (!paths) throw refused();
  return withFileMutationLock(root, () => {
    if (!session.sessionIsCurrent()) throw refused();
    const outputs = join(paths.directory, ".outputs");
    try { mkdirSync(outputs, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const frame = observeDirectDirectoryFrame(outputs);
    if (!frame || !session.sessionIsCurrent() || !frame.unchanged()) throw refused();
    const dir = mkdtempSync(join(outputs, "tool-"));
    if (!session.sessionIsCurrent() || !frame.unchanged() || !observeDirectDirectoryFrame(dir)) throw refused();
    return dir;
  }, { expectedLockPath: mutationLockPath(root) });
}

// Only the retired global output slot uses the old 24-hour expiry.
export const DEFAULT_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export async function cleanupStaleToolOutputs(
  tempDir: string,
  maxAgeMs = DEFAULT_TEMP_MAX_AGE_MS,
  now = Date.now(),
): Promise<number> {
  const path = join(tempDir, TOOL_OUTPUT_TEMP_ENTRY);
  try {
    const info = await lstat(path);
    if ((!info.isFile() && !info.isDirectory()) || now - info.mtimeMs <= maxAgeMs) return 0;
    await rm(path, { force: true, recursive: true });
    return 1;
  } catch {
    return 0; // Best effort; cleanup races are not fatal to startup.
  }
}

export async function prepareExtensionTempDir(
  tempDir: string,
  maxAgeMs = DEFAULT_TEMP_MAX_AGE_MS,
): Promise<number> {
  await mkdir(tempDir, { recursive: true });
  return cleanupStaleToolOutputs(tempDir, maxAgeMs);
}
