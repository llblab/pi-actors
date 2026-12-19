/**
 * Registry path helpers
 * Zones: paths, registry config, temp directory
 * Owns agent directory, tools config, recipe root, and actor run state root resolution
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function getAgentDir(
  env: Record<string, string | undefined> = process.env,
): string {
  return env.PI_CODING_AGENT_DIR
    ? resolve(env.PI_CODING_AGENT_DIR)
    : join(homedir(), ".pi", "agent");
}

export interface ExtensionRuntimePaths {
  configPath: string;
  runStateRoot: string;
  tempDir: string;
}

export function getConfigPath(agentDir = getAgentDir()): string {
  return join(agentDir, "tool-registry.json");
}

export function getExtensionTmpDir(
  agentDir = getAgentDir(),
  extensionName = "pi-actors",
): string {
  return join(agentDir, "tmp", extensionName);
}

/** Legacy global formatter spills: cleanup only. New spills belong to the session. */
export const TOOL_OUTPUT_TEMP_ENTRY = "outputs";

const DIRECT_RUN_NAME_LEDGER_FILE = ".names.json";
export const RUN_SESSION_OWNER_MAX_LENGTH = 4_096;
/** Namespace for launches without a logical session; it is a bucket, not a session identity. */
export const UNOWNED_SESSION = "_unowned";

/** Digest only: callers still own exact identity admission and physical path checks. */
export function runSessionOwnerDigest(ownerId: string): string {
  return createHash("sha256").update(ownerId).digest("hex");
}

/**
 * Directory name of one logical session. 64 digest bits keep Run-local Unix socket addresses
 * within the OS limit; owner records inside, not this name, establish ownership.
 */
export function runSessionDirectoryKey(ownerId: string): string {
  return runSessionOwnerDigest(ownerId).slice(0, 16);
}

/** Candidate enumeration shape, not proof that a directory belongs to a session. */
export function isDirectRunSessionKey(value: string): boolean {
  return /^[0-9a-f]{16}$/u.test(value);
}

/** Canonical support names within a selected directory; not an ownership observation. */
export function directRunSessionSupportPaths(directory: string): Readonly<{ ledgerPath: string; deliveryPath: string }> {
  return { ledgerPath: join(directory, DIRECT_RUN_NAME_LEDGER_FILE), deliveryPath: join(directory, ".delivery.json") };
}

/** Candidate paths only; does not follow the filesystem or mint session, work or read authority. */
export function directRunSessionPaths(root: string, ownerId: unknown): Readonly<{
  directory: string;
  ledgerPath: string;
  deliveryPath: string;
}> | undefined {
  if (typeof ownerId !== "string" || ownerId.length > RUN_SESSION_OWNER_MAX_LENGTH || !ownerId.isWellFormed()) return undefined;
  const trimmed = ownerId.trim();
  if (!trimmed || trimmed.toLowerCase() === UNOWNED_SESSION) return undefined;
  const directory = join(root, runSessionDirectoryKey(ownerId));
  return Object.freeze({ directory, ...directRunSessionSupportPaths(directory) });
}

export function getRunStateRoot(agentDir = getAgentDir()): string {
  return join(getExtensionTmpDir(agentDir), "runs");
}

export function getExtensionRuntimePaths(
  agentDir = getAgentDir(),
): ExtensionRuntimePaths {
  return {
    configPath: getConfigPath(agentDir),
    runStateRoot: getRunStateRoot(agentDir),
    tempDir: getExtensionTmpDir(agentDir),
  };
}

export const EXTENSION_RUNTIME_PATHS = getExtensionRuntimePaths();

export function getExtensionPackageRoot(extensionUrl: string): string {
  let current = dirname(fileURLToPath(extensionUrl));
  while (true) {
    if (existsSync(join(current, "package.json"))) return current;
    const parent = dirname(current);
    if (parent === current) return dirname(fileURLToPath(extensionUrl));
    current = parent;
  }
}

export interface RawExtensionCheckoutOptions {
  agentDir?: string;
  cwd?: string;
}

export function isRawExtensionCheckout(
  extensionUrl: string,
  options: RawExtensionCheckoutOptions = {},
): boolean {
  const packageRoot = resolve(getExtensionPackageRoot(extensionUrl));
  const agentDir = resolve(options.agentDir ?? getAgentDir());
  const cwd = resolve(options.cwd ?? process.cwd());
  return dirname(packageRoot) === join(agentDir, "extensions") ||
    dirname(packageRoot) === join(cwd, ".pi", "extensions");
}

export function getExtensionSkillsDir(extensionUrl: string): string {
  return join(getExtensionPackageRoot(extensionUrl), "skills");
}

export function getExistingExtensionSkillPaths(extensionUrl: string): string[] {
  const skillsDir = getExtensionSkillsDir(extensionUrl);
  return existsSync(skillsDir) ? [skillsDir] : [];
}

export function getRecipeRoot(agentDir = getAgentDir()): string {
  return join(agentDir, "recipes");
}

export function getRecipeDraftRoot(agentDir = getAgentDir()): string {
  return join(getRecipeRoot(agentDir), "drafts");
}
