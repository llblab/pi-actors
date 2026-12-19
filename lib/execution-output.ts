/**
 * Registered tool execution output.
 * Zones: command execution results, bounded output formatting, temp artifacts
 * Owns stdout/stderr failure formatting, tail truncation, and full-output temp-file persistence.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { sanitizeFilePart } from "./identity.ts";
import * as Limits from "./limits.ts";
import * as ToolsResponse from "./tools-response.ts";

export interface FormattedOutput {
  text: string;
  truncated: boolean;
  fullOutputPath?: string;
}

function writeFullOutput(
  createDirectory: () => string,
  toolName: string,
  stream: string,
  content: string,
): string | undefined {
  try {
    const dir = createDirectory();
    const filePath = join(
      dir,
      `${sanitizeFilePart(toolName)}-${sanitizeFilePart(stream)}.txt`,
    );
    writeFileSync(filePath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return filePath;
  } catch {
    return undefined;
  }
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

export function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

export function trimToTailBytes(value: string, maxBytes: number): string {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.length <= maxBytes) return value;
  let start = Math.ceil(buffer.length - maxBytes);
  // Skip only the cut code point's continuation bytes, not genuine U+FFFD text.
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++;
  return buffer.subarray(start).toString("utf8");
}

export function truncateTailContent(content: string): {
  content: string;
  outputBytes: number;
  outputLines: number;
  totalBytes: number;
  totalLines: number;
  truncated: boolean;
} {
  const totalBytes = byteLength(content);
  const lines = content.split("\n");
  const totalLines = lines.length;
  let output =
    totalLines > Limits.TOOL_OUTPUT_MAX_LINES
      ? lines.slice(-Limits.TOOL_OUTPUT_MAX_LINES).join("\n")
      : content;
  output = trimToTailBytes(output, Limits.TOOL_OUTPUT_MAX_BYTES);
  const outputBytes = byteLength(output);
  const outputLines = output ? output.split("\n").length : 0;
  return {
    content: output,
    outputBytes,
    outputLines,
    totalBytes,
    totalLines,
    truncated: outputBytes < totalBytes || outputLines < totalLines,
  };
}

export function formatToolText(text: string): string {
  return `\n${text.replace(/^\n+/, "")}`;
}

export interface OutputDestination {
  createToolOutputDirectory?: () => string;
  onRunDiagnostic?: (body: string) => void;
}

export function formatOutput(
  toolName: string,
  stream: string,
  content: string,
  destination?: OutputDestination,
  capturedPath?: string,
): FormattedOutput {
  const body = content.trimEnd() || "(no output)";
  const truncation = truncateTailContent(body);
  if (!truncation.truncated) {
    return { text: formatToolText(truncation.content), truncated: false };
  }
  const create = destination?.createToolOutputDirectory;
  const fullOutputPath = capturedPath ?? (create ? writeFullOutput(create, toolName, stream, body) : undefined);
  const location = fullOutputPath ? ` Full output saved to: ${fullOutputPath}` : create ? " Full output could not be saved." : "";
  const notice = `[Output truncated: ${truncation.outputLines} of ${truncation.totalLines} lines (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).${location}]`;
  return {
    text: formatToolText(`${truncation.content}\n\n${notice}`),
    truncated: true,
    fullOutputPath,
  };
}

export function formatFailureOutput(
  toolName: string,
  code: number,
  killed: boolean,
  stdout: string,
  stderr: string,
  destination?: OutputDestination,
): FormattedOutput {
  const parts: string[] = [];
  if (stderr.trim()) parts.push(`stderr:\n${stderr.trimEnd()}`);
  if (stdout.trim()) parts.push(`stdout:\n${stdout.trimEnd()}`);
  // Compiler-owned exit status is far below the shared metadata bound.
  const header = (ToolsResponse.renderYamlMetadata({ exit_code: code, killed }, Limits.RUN_DELIVERY_MODEL_MAX_BYTES) as
    Extract<ToolsResponse.YamlMetadataRendering, { state: "available" }>).text;
  // A failure with no selected stream text stays metadata-only bare YAML; no filler body is invented.
  if (parts.length === 0) return { text: formatToolText(ToolsResponse.frameMetadataDocument(header)), truncated: false };
  // The existing formatter keeps trim/tail/temp-file/loss basis; only the exit label moves into YAML.
  const body = parts.join("\n\n");
  const formatted = formatOutput(toolName, "error", body, destination);
  if (formatted.truncated) destination?.onRunDiagnostic?.(ToolsResponse.frameMetadataDocument(header, body));
  return {
    ...formatted,
    text: formatToolText(ToolsResponse.frameMetadataDocument(header, formatted.text.replace(/^\n+/u, ""))),
  };
}
