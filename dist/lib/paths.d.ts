/**
 * Registry path helpers
 * Zones: paths, registry config, temp directory
 * Owns agent directory, tools config, recipe root, and actor run state root resolution
 */
export declare function getAgentDir(env?: Record<string, string | undefined>): string;
export interface ExtensionRuntimePaths {
    configPath: string;
    runStateRoot: string;
    tempDir: string;
}
export declare function getConfigPath(agentDir?: string): string;
export declare function getExtensionTmpDir(agentDir?: string, extensionName?: string): string;
/** Legacy global formatter spills: cleanup only. New spills belong to the session. */
export declare const TOOL_OUTPUT_TEMP_ENTRY = "outputs";
export declare const RUN_SESSION_OWNER_MAX_LENGTH = 4096;
/** Namespace for launches without a logical session; it is a bucket, not a session identity. */
export declare const UNOWNED_SESSION = "_unowned";
/** Digest only: callers still own exact identity admission and physical path checks. */
export declare function runSessionOwnerDigest(ownerId: string): string;
/**
 * Directory name of one logical session. 64 digest bits keep Run-local Unix socket addresses
 * within the OS limit; owner records inside, not this name, establish ownership.
 */
export declare function runSessionDirectoryKey(ownerId: string): string;
/** Candidate enumeration shape, not proof that a directory belongs to a session. */
export declare function isDirectRunSessionKey(value: string): boolean;
/** Canonical support names within a selected directory; not an ownership observation. */
export declare function directRunSessionSupportPaths(directory: string): Readonly<{
    ledgerPath: string;
    deliveryPath: string;
}>;
/** Candidate paths only; does not follow the filesystem or mint session, work or read authority. */
export declare function directRunSessionPaths(root: string, ownerId: unknown): Readonly<{
    directory: string;
    ledgerPath: string;
    deliveryPath: string;
}> | undefined;
export declare function getRunStateRoot(agentDir?: string): string;
export declare function getExtensionRuntimePaths(agentDir?: string): ExtensionRuntimePaths;
export declare const EXTENSION_RUNTIME_PATHS: ExtensionRuntimePaths;
export declare function getExtensionPackageRoot(extensionUrl: string): string;
export interface RawExtensionCheckoutOptions {
    agentDir?: string;
    cwd?: string;
}
export declare function isRawExtensionCheckout(extensionUrl: string, options?: RawExtensionCheckoutOptions): boolean;
export declare function getExtensionSkillsDir(extensionUrl: string): string;
export declare function getExistingExtensionSkillPaths(extensionUrl: string): string[];
export declare function getRecipeRoot(agentDir?: string): string;
export declare function getRecipeDraftRoot(agentDir?: string): string;
