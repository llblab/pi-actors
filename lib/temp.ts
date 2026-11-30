/**
 * Extension temp-directory helpers
 * Zones: temp directory, cleanup, runtime files
 * Owns extension tmp preparation and tool-output expiry, not Run or review-state retirement.
 */

import { lstat, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { TOOL_OUTPUT_TEMP_ENTRY } from "./paths.ts";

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
