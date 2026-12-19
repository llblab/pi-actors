/**
 * Registered tool execution runtime
 * Zones: tool execution, command templates, output formatting
 * Owns command-template invocation execution and pi tool-result payload formatting
 */
import * as CommandTemplates from "./command-templates.ts";
import type { RegisteredTool } from "./config.ts";
import { type OutputDestination } from "./execution-output.ts";
export interface ToolExecOptions {
    /** The observing runner records acceptance after extraction, never on a raw envelope. */
    selectResponse?: (raw: ToolExecResult) => Promise<ToolExecResult>;
    pipelinePrompt?: "stdin" | number;
    actorRecipeContext?: CommandTemplates.CommandTemplateActorRecipeContext;
    evidenceContext?: {
        acceptOutput?: CommandTemplates.CommandTemplateObjectConfig["accept_output"];
        label?: string;
        repeatIndex?: string;
    };
    cwd?: string;
    signal?: AbortSignal;
    stdin?: string;
    timeout?: number;
    retry?: number;
    createToolOutputDirectory?: () => string;
    captureDir?: string;
    captureLimitBytes?: number;
    env?: Record<string, string | null>;
}
export interface ToolExecResult {
    stdout: string;
    stderr: string;
    code: number;
    killed: boolean;
    stdoutBytes?: number;
    stderrBytes?: number;
    stdoutFile?: string;
    stderrFile?: string;
    evidenceRef?: string;
    stdoutTruncated?: boolean;
    stderrTruncated?: boolean;
    /** Complete internal stdout for downstream pipeline stdin; never returned to model-facing output. */
    pipelineStdout?: string;
    /** The answer came from a declared `result_extract`, not from a raw command capture. */
    extractedResponse?: true;
    /** Extraction-specific failure cause; unowned failures keep the shared command classification. */
    failureReason?: string;
}
export interface BranchReport {
    code: number;
    command: string;
    failureReason?: string;
    killed: boolean;
    label: string;
    status: "done" | "failed" | "timeout";
    stderr?: string;
    stderrBytes: number;
    stderrCapturedBytes: number;
    stderrFile?: string;
    stderrTruncated?: boolean;
    stdout?: string;
    stdoutBytes: number;
    stdoutCapturedBytes: number;
    stdoutFile?: string;
    stdoutTruncated?: boolean;
}
export interface SoftQuorumReport {
    coverage: number;
    degraded: boolean;
    done: number;
    expected: number;
    failed: number;
    usable: boolean;
}
export interface RegisteredToolExecutionResult {
    content: Array<{
        type: "text";
        text: string;
    }>;
    details: {
        branches?: BranchReport[];
        code: number;
        command: string;
        fullOutputPath?: string;
        killed: boolean;
        launch_kind: "tool";
        stderrBytes?: number;
        stderrCapturedBytes?: number;
        stderrFile?: string;
        stderrTruncated?: boolean;
        stdoutBytes?: number;
        stdoutCapturedBytes?: number;
        stdoutFile?: string;
        stdoutTruncated?: boolean;
        nonCriticalFailures?: Array<{
            code: number;
            command: string;
            killed: boolean;
        }>;
        softQuorum?: SoftQuorumReport;
        failureReason?: string;
        template: CommandTemplates.CommandTemplateValue;
        templateWarnings?: string[];
        tool: string;
        truncated: boolean;
    };
}
export type RegisteredToolExec = (command: string, args: string[], options?: ToolExecOptions) => Promise<ToolExecResult>;
export declare function applyOutputAcceptancePolicy(result: ToolExecResult, output: string | undefined): Promise<ToolExecResult>;
export declare function executeRegisteredTool(cfg: RegisteredTool, params: Record<string, unknown>, exec: RegisteredToolExec, cwd: string, signal?: AbortSignal, kernel?: OutputDestination & {
    readonly onPrimaryCommandSelected?: (result: Readonly<ToolExecResult>) => void | Promise<void>;
    readonly onFinalResponseSelected?: (text: string, upstreamTruncated: boolean) => void | Promise<void>;
}): Promise<RegisteredToolExecutionResult>;
