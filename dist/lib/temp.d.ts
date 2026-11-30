/**
 * Extension temp-directory helpers
 * Zones: temp directory, cleanup, runtime files
 * Owns extension tmp preparation and tool-output expiry, not Run or review-state retirement.
 */
export declare const DEFAULT_TEMP_MAX_AGE_MS: number;
export declare function cleanupStaleToolOutputs(tempDir: string, maxAgeMs?: number, now?: number): Promise<number>;
export declare function prepareExtensionTempDir(tempDir: string, maxAgeMs?: number): Promise<number>;
