/**
 * Shared response formatting.
 * Zones: compact text summaries, snapshot/literal rendering, JSON switching, next-action rendering.
 * Owns model-facing formatting shared by tool and coordinator delivery paths.
 * Excludes: evidence reads/admission, source visibility, clock measurement and lifecycle/delivery authority.
 */
export type YamlMetadataRendering = {
    readonly state: "available";
    readonly text: string;
} | {
    readonly state: "unavailable";
    readonly reason: "budget_invalid" | "metadata_invalid" | "metadata_too_large";
};
/** For fresh metadata only, after each affected scalar is double-quoted. Never pass authored body text. */
export declare function escapeQuotedYamlMetadata(text: string): string;
/** Serialize already selected fresh metadata, without imposing a tool or carrier policy. */
export declare function formatSelectedYamlMetadata(value: unknown, defaultStringType?: "PLAIN" | "QUOTE_DOUBLE"): string;
/** Pure fresh response formatting, not admission or authority. */
export declare function renderYamlMetadata(value: unknown, byteBudget: number): YamlMetadataRendering;
/** Exact metadata spelling for the existing completion carrier, including canonical replay checks. */
export declare function renderCompletionCoreV1Metadata(value: unknown, byteBudget: number): YamlMetadataRendering;
export type YamlPart = {
    full: Record<string, unknown>;
    selected: Record<string, unknown>;
};
/** One selected metadata node, kept whole or covered by a field/group omission. */
export declare function selectYamlNode(key: string, value: unknown, byteBudget: number, total?: number): YamlPart;
/** Opaque selected text or string sequence; malformed selections stay unavailable without repair. */
export declare function selectYamlField(key: string, value: string | readonly string[], byteBudget: number): YamlPart;
/** Grow whole selected fields in priority order while the complete document still fits. */
export declare function growYamlDocument(render: () => Record<string, unknown>, order: readonly YamlPart[], byteBudget: number): string;
/** Uncapped UI-only flat metadata; never borrow a model-output allowance for notices. */
export declare function formatYamlNotice(value: Record<string, string | number | boolean>): string;
/** Close one rendered YAML header; only an opaque body follows the closing marker. */
export declare function frameMetadataDocument(header: string, body?: string): string;
export declare function formatMarkdownField(key: string, value: string, depth?: number): string;
export declare function formatLiteralBlock(value: string): string;
export declare function withLeadingLineBreak(text: string): string;
export declare function spaceToolResult<T>(result: T): T;
export declare function spaceToolError(error: unknown): unknown;
export declare function asRecord(value: unknown): Record<string, unknown>;
export declare function jsonText(value: unknown): string;
export declare function runNextActions(run: unknown): string[];
export declare function compactAsyncRunStatus(value: unknown): string;
/** Full spawn metadata retains legacy JSON selection; projection is not launch or source authority. */
export declare function spawnMetadataText(value: unknown, verbose: boolean | undefined, compact: string): string;
/** An Actor's launch became a request to its coordinator: neither a launch receipt nor an error. */
export declare function nestedLaunchResult(receipt: {
    result: string;
    launched: false;
    request: string;
}): {
    content: {
        type: "text";
        text: string;
    }[];
    details: {
        result: string;
        launched: false;
        request: string;
    };
};
/** Compact metadata-only document text: one leading LF, no trailing LF, shared emitter budget. */
export declare const TOOL_HEADER_BUDGET: number;
export declare function frameToolHeader(header: string): string;
export declare function compactYamlDocument(value: Record<string, unknown>): string;
