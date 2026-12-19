#!/usr/bin/env node

/**
 * Detached async-runner executable.
 *
 * Owns the run child-process control loop directly. Reusable runtime
 * primitives stay in lib/; this script should remain understandable without
 * chasing a one-off lib entrypoint domain.
 */

import {
  appendFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function packageRoot() {
  return dirname(dirname(fileURLToPath(import.meta.url)));
}

async function importRuntimeModule(name) {
  const root = packageRoot();
  const compiled = join(root, "dist", "lib", `${name}.js`);
  const source = join(root, "lib", `${name}.ts`);
  return await import(
    pathToFileURL(existsSync(compiled) ? compiled : source).href
  );
}

const {
  appendRecipeContextToPiArgs,
  attachPiSessionDir,
  inheritPiModelArgs,
  materializePiPrintPromptArg,
  piPrintResponseMode,
} = await importRuntimeModule("recipes-context");
const { buildReviewPreflightDiagnostic, formatReviewPreflightDiagnostic } =
  await importRuntimeModule("preflight-diagnostics");
const { execCommandTemplate } = await importRuntimeModule("command-templates");
const { applyOutputAcceptancePolicy, executeRegisteredTool } =
  await importRuntimeModule("execution");
const { writeJsonAtomic } = await importRuntimeModule("file-state");
const { appendRunTraceEvent } = await importRuntimeModule("runs-trace");
const { admitRunResultProducer, publishRunResult, withRunProducerEvidence, withRunWorkAdmission } = await importRuntimeModule("runs-results");
const { describeRunOutput } = await importRuntimeModule("runs-outcomes");

function quoteCommandDetailPart(value) {
  if (value === "") return "''";
  if (/^[A-Za-z0-9_/:=.,@%+\-]+$/.test(value)) return value;
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function formatCommandDetail(command, args) {
  return [command, ...args].map(quoteCommandDetailPart).join(" ");
}

function captureDetails(result) {
  return {
    ...(typeof result.stdoutBytes === "number" ? { stdout_bytes: result.stdoutBytes } : {}),
    ...(typeof result.stderrBytes === "number" ? { stderr_bytes: result.stderrBytes } : {}),
    ...(result.stdoutTruncated ? { stdout_truncated: true } : {}),
    ...(result.stderrTruncated ? { stderr_truncated: true } : {}),
  };
}

function summarizeCommandDetail(commandDetail) {
  return commandDetail.length > 160
    ? `${commandDetail.slice(0, 157)}...`
    : commandDetail;
}

/** The Run already holds this failure; printing it again would change its published error file. */
let failurePublished = false;

export async function runAsyncRunner(stateDir = process.argv[2]) {
  if (!stateDir) throw new Error("missing state dir");
  const { meta, producer } = admitRunResultProducer(stateDir);
  let terminalPublicationStarted = false;
  let finalStdoutAdmissionPending = false;
  // The command whose capture is the Run's whole output, and the executor's composed final answer otherwise.
  const commandResults = new WeakMap();
  let primaryCommand;
  let finalResponse;
  let fullDiagnostic;
  // Pi's JSON, RPC and interactive streams are not an answer to show.
  let unsupportedResponseFormat = false;
  const resultPath = join(stateDir, "result.json");
  const tracePath = join(stateDir, "trace.jsonl");
  const stdoutPath = join(stateDir, "stdout.txt");
  const stderrPath = join(stateDir, "stderr.txt");
  const executionPath = join(stateDir, "steps.json");
  function event(kind, data = {}) {
    appendRunTraceEvent(stateDir, { kind, data });
  }
  function observation(kind, summary, data = {}, delivery = "log", level = "info") {
    appendRunTraceEvent(stateDir, {
      kind,
      summary,
      data,
      ...(delivery === "followup" ? { attention: "followup" } : {}),
      ...(level === "error" ? { level: "error" } : {}),
    });
  }
  let activeSubagents = 0;
  let completedSubagents = 0;
  let captureCounter = 0;
  const subagentFailures = [];
  const evidenceRecords = [];
  const stageOccurrences = new Map();
  let reportEvidence;
  /** Move one finished command's last captures to the Run's own files, so each stream exists once. */
  function publishCommandStreams(commandId) {
    const record = evidenceRecords.find(item => item.id === commandId);
    const attempt = record?.attempts?.at(-1);
    for (const [stream, target] of [["stdout", stdoutPath], ["stderr", stderrPath]]) {
      const captured = attempt?.[stream];
      if (!captured?.path || captured.complete === false) continue;
      const source = join(stateDir, captured.path);
      if (!existsSync(source) || source === target) continue;
      const size = statSync(source).size;
      if (stream === "stderr") {
        // The error file may already hold runner diagnostics; keep both.
        if (size > 0) appendFileSync(target, readFileSync(source));
        rmSync(source);
      } else {
        if (existsSync(target)) continue;
        renameSync(source, target);
      }
      if (size > 0) captured.path = stream === "stdout" ? "stdout.txt" : "stderr.txt";
      else delete captured.path;
    }
  }
  /** The last finished command whose whole capture is exactly this text, such as a sequence's final step. */
  function commandPrinting(text) {
    const expected = Buffer.from(text);
    return expected.length === 0 ? undefined : evidenceRecords.findLast(record => {
      const captured = record.attempts?.at(-1)?.stdout;
      if (record.status !== "done" || !captured?.path || captured.complete === false || captured.bytes !== expected.length) return false;
      const source = join(stateDir, captured.path);
      return existsSync(source) && readFileSync(source).equals(expected);
    })?.id;
  }
  /** An empty stream is not a file worth opening: remove it and its reference. */
  function dropEmptyStreams() {
    for (const record of evidenceRecords) {
      for (const attempt of record.attempts ?? []) {
        for (const stream of [attempt.stdout, attempt.stderr]) {
          if (!stream?.path || stream.complete === false || stream.bytes !== 0) continue;
          rmSync(join(stateDir, stream.path), { force: true });
          delete stream.path;
        }
      }
    }
    for (const path of [stdoutPath, stderrPath]) {
      // Windows refuses to remove the error file while the runner still holds it open.
      try { if (statSync(path).size === 0) rmSync(path); } catch { /* absent or still open */ }
    }
  }
  /** One record of the Run's steps and progress; terminal publication supplies its own counts. */
  function writeExecutionManifest(status, totals = { completed: completedSubagents, failures: subagentFailures }) {
    writeJsonAtomic(executionPath, {
      version: 1,
      run: meta.run,
      run_instance_id: producer.runInstanceId,
      status,
      ...(meta.model_policy ? { model_policy: meta.model_policy } : {}),
      ...(meta.profile ? { profile: meta.profile } : {}),
      active_subagents: activeSubagents,
      completed: totals.completed,
      failures: totals.failures,
      ...(totals.failureReason ? { failure_reason: totals.failureReason } : {}),
      commands: [...evidenceRecords].sort((left, right) =>
        left.id.localeCompare(right.id)
      ),
      ...(reportEvidence ? { report_evidence: reportEvidence } : {}),
      updated_at: new Date().toISOString(),
    });
  }
  function commandSessionFiles(sessionDir) {
    if (!sessionDir) return [];
    try {
      return readdirSync(sessionDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
        .map((entry) => relative(stateDir, join(sessionDir, entry.name)).replaceAll("\\", "/"))
        .sort();
    } catch {
      return [];
    }
  }
  function commandEvidenceStartRecord({
    commandDetail,
    commandId,
    materialized,
    options,
    sessionDir,
    stage,
    occurrence,
  }) {
    const recipeContext = options?.actorRecipeContext;
    return {
      id: commandId,
      stage,
      occurrence,
      status: "running",
      started_at: new Date().toISOString(),
      ...(options?.evidenceContext?.label
        ? { label: options.evidenceContext.label }
        : {}),
      ...(options?.evidenceContext?.repeatIndex !== undefined
        ? { branch_index: options.evidenceContext.repeatIndex }
        : {}),
      ...(recipeContext ? { recipe_context: recipeContext } : {}),
      command: commandDetail,
      ...(materialized.promptFile
        ? { prompt_file: relative(stateDir, materialized.promptFile).replaceAll("\\", "/") }
        : {}),
      ...(materialized.promptBytes
        ? { prompt_bytes: materialized.promptBytes }
        : {}),
      ...(sessionDir ? { session_dir: relative(stateDir, sessionDir).replaceAll("\\", "/") } : {}),
      attempts: [],
      semantic_acceptance:
        options?.evidenceContext?.acceptOutput !== undefined ||
        stage === "preflight"
          ? "pending"
          : "not_required",
    };
  }
  function commandAttemptEvidence({ attempt, result, nativeExitCode, nativeSignal }) {
    return {
      attempt,
      code: result.code,
      ...(nativeExitCode !== undefined ? { native_exit_code: nativeExitCode } : {}),
      ...(nativeSignal ? { native_signal: nativeSignal } : {}),
      killed: result.killed,
      stdout: {
        ...(result.stdoutFile ? { path: relative(stateDir, result.stdoutFile).replaceAll("\\", "/") } : {}),
        bytes: result.stdoutCaptureIncomplete ? result.stdoutFileBytes ?? null : result.stdoutBytes ?? Buffer.byteLength(result.stdout),
        ...(result.stdoutCaptureIncomplete ? { complete: false, bytes_observed: result.stdoutBytes, error: "capture_write_failed" } : {}),
      },
      stderr: {
        ...(result.stderrFile ? { path: relative(stateDir, result.stderrFile).replaceAll("\\", "/") } : {}),
        bytes: result.stderrCaptureIncomplete ? result.stderrFileBytes ?? null : result.stderrBytes ?? Buffer.byteLength(result.stderr),
        ...(result.stderrCaptureIncomplete ? { complete: false, bytes_observed: result.stderrBytes, error: "capture_write_failed" } : {}),
      },
    };
  }
  function commandEvidenceRecord({
    commandDetail,
    commandId,
    materialized,
    options,
    attempts,
    result,
    rawExitCode,
    extracted,
    sessionDir,
    stage,
    occurrence,
    startedAt,
  }) {
    const recipeContext = options?.actorRecipeContext;
    const expectedReviewMarker =
      options?.evidenceContext?.acceptOutput === "review_evidence";
    const expectedPreflightMarker = options?.evidenceContext?.acceptOutput === "preflight" || stage === "preflight";
    const semanticStdout = result.stdoutTruncated && result.stdoutFile && existsSync(result.stdoutFile)
      ? readFileSync(result.stdoutFile, "utf8")
      : result.stdout;
    const firstNonWhitespaceLine = semanticStdout
      .split(/\r?\n/)
      .find((line) => line.trim().length > 0);
    const markerAccepted = expectedReviewMarker
      ? firstNonWhitespaceLine?.trim() === "ACTOR_REVIEW_RESULT"
      : expectedPreflightMarker
        ? firstNonWhitespaceLine?.trim() === "ACTOR_PREFLIGHT_OK"
        : undefined;
    return {
      id: commandId,
      stage,
      occurrence,
      status: result.code === 0 ? "done" : "failed",
      started_at: startedAt,
      completed_at: new Date().toISOString(),
      ...(options?.evidenceContext?.label
        ? { label: options.evidenceContext.label }
        : {}),
      ...(options?.evidenceContext?.repeatIndex !== undefined
        ? { branch_index: options.evidenceContext.repeatIndex }
        : {}),
      ...(recipeContext ? { recipe_context: recipeContext } : {}),
      command: commandDetail,
      ...(materialized.promptFile
        ? { prompt_file: relative(stateDir, materialized.promptFile).replaceAll("\\", "/") }
        : {}),
      ...(materialized.promptBytes
        ? { prompt_bytes: materialized.promptBytes }
        : {}),
      ...(sessionDir ? { session_dir: relative(stateDir, sessionDir).replaceAll("\\", "/") } : {}),
      ...(commandSessionFiles(sessionDir).length > 0
        ? { session_files: commandSessionFiles(sessionDir) }
        : {}),
      attempts,
      ...(extracted ? { result_extract: true } : {}),
      exit_code: rawExitCode ?? result.code,
      ...(attempts.at(-1)?.native_exit_code !== undefined
        ? { native_exit_code: attempts.at(-1).native_exit_code } : {}),
      effective_exit_code: result.code,
      killed: result.killed,
      stdout_bytes: result.stdoutBytes ?? Buffer.byteLength(result.stdout),
      stderr_bytes: result.stderrBytes ?? Buffer.byteLength(result.stderr),
      stdout_truncated: result.stdoutTruncated === true,
      stderr_truncated: result.stderrTruncated === true,
      semantic_acceptance:
        markerAccepted === undefined
          ? "not_required"
          : markerAccepted && result.code === 0
            ? "accepted"
            : "rejected",
    };
  }
  function auditReviewReport(text) {
    const required = evidenceRecords
      .filter((record) =>
        ["reviewer", "verifier", "merger", "judge"].includes(record.stage)
      )
      .map((record) => `steps.json#${record.id}`);
    if (required.length === 0) return undefined;
    const cited = [...new Set(
      text.match(/steps\.json#command-\d{3}/g) || [],
    )].sort();
    const missing = required.filter((reference) => !cited.includes(reference));
    const claimsComplete = /\bStatus\b[\s:*#_-]{0,40}\bcomplete\b/i.test(text);
    return {
      required,
      cited,
      missing,
      claims_complete: claimsComplete,
      complete_allowed: missing.length === 0,
    };
  }
  /** Called once for the command being admitted, so the prompt shares that step's number. */
  function promptFilePath() {
    return join(stateDir, `step-${captureCounter}.prompt.md`);
  }
  function readPromptText(promptFile) {
    if (!promptFile) return undefined;
    try {
      return readFileSync(promptFile, "utf8");
    } catch {
      return undefined;
    }
  }
  async function observedExec(command, args, options) {
    const {
      captureName, commandDetail, commandId, evidenceIndex, execArgs, materialized, occurrence, session, stage, startedEvidence,
    } = withRunWorkAdmission(stateDir, producer, () => {
      captureCounter += 1;
      const commandId = `command-${String(captureCounter).padStart(3, "0")}`;
      const contextArgs = appendRecipeContextToPiArgs(
        command,
        inheritPiModelArgs(command, args, meta.values),
        meta.recipe_context_records,
        options?.actorRecipeContext,
      );
      const session = attachPiSessionDir(
        command,
        contextArgs,
        join(stateDir, "sessions", commandId),
      );
      const materialized = materializePiPrintPromptArg(
        command,
        session.args,
        promptFilePath,
      );
      const execArgs = materialized.args;
      const transport = options?.pipelinePrompt;
      const commandDetail = formatCommandDetail(command, typeof transport === "number"
        ? execArgs.map((arg, i) => i === transport ? "<prompt>" : arg) : execArgs);
      const stage =
        options?.actorRecipeContext?.alias ||
        options?.actorRecipeContext?.name ||
        "command";
      const occurrence = (stageOccurrences.get(stage) || 0) + 1;
      stageOccurrences.set(stage, occurrence);
      if (
        (materialized.promptFile || transport !== undefined) &&
        ["verifier", "merger", "judge", "normalizer"].includes(stage)
      ) {
        const references = evidenceRecords
          .filter((record) =>
            ["reviewer", "verifier", "merger", "judge"].includes(record.stage)
          )
          .map((record) => `ACTOR_EVIDENCE_REF: steps.json#${record.id}`);
        if (references.length > 0) {
          const suffix = `\n\nRetained actor evidence references available for citation:\n${references.join("\n")}\n`;
          if (materialized.promptFile) {
            appendFileSync(materialized.promptFile, suffix);
            materialized.promptBytes = statSync(materialized.promptFile).size;
          } else if (transport === "stdin") {
            options = { ...options, stdin: options.stdin + suffix };
          } else {
            execArgs[transport] += suffix;
          }
        }
      }
      activeSubagents += 1;
      const evidenceIndex = evidenceRecords.length;
      const startedEvidence = commandEvidenceStartRecord({
        commandDetail,
        commandId,
        materialized,
        options,
        sessionDir: session.sessionDir,
        stage,
        occurrence,
      });
      evidenceRecords.push(startedEvidence);
      writeExecutionManifest("running");
      event("command.start", {
        command_id: commandId,
        command: commandDetail,
      });
      const captureName = `step-${captureCounter}`;
      return { captureName, commandDetail, commandId, evidenceIndex, execArgs, materialized, occurrence, session, stage, startedEvidence };
    });
    const attempts = [];
    let completed = false;
    let completedObservation;
    try {
      const rawResult = await execCommandTemplate(command, execArgs, {
        ...options,
        captureDir: stateDir,
        captureName,
        admitSpawn: (start) => withRunWorkAdmission(stateDir, producer, start),
        onAttemptComplete: (receipt) => {
          attempts.push(commandAttemptEvidence(receipt));
          withRunProducerEvidence(stateDir, producer, ({ status }) => {
            evidenceRecords[evidenceIndex] = { ...startedEvidence, attempts: [...attempts] };
            writeExecutionManifest(status);
          });
        },
      });
      let result = options?.selectResponse
        ? await options.selectResponse(rawResult)
        : await applyOutputAcceptancePolicy(rawResult, options?.evidenceContext?.acceptOutput);
      result = {
        ...result,
        evidenceRef: `steps.json#${commandId}`,
      };
      const preflightDiagnostic = result.code !== 0
        ? buildReviewPreflightDiagnostic({
            args: execArgs,
            code: result.code,
            killed: result.killed,
            ...(materialized.promptFile ? { promptFile: materialized.promptFile } : {}),
            promptText: readPromptText(materialized.promptFile),
            stderr: result.stderr,
            stdout: result.stdout,
          })
        : undefined;
      if (preflightDiagnostic) {
        result = {
          ...result,
          stderr: [
            result.stderr,
            formatReviewPreflightDiagnostic(preflightDiagnostic),
          ].filter(Boolean).join("\n"),
        };
      }
      evidenceRecords[evidenceIndex] = commandEvidenceRecord({
        commandDetail,
        commandId,
        materialized,
        options,
        attempts,
        result,
        rawExitCode: rawResult.code,
        extracted: Boolean(options?.selectResponse),
        sessionDir: session.sessionDir,
        stage,
        occurrence,
        startedAt: startedEvidence.started_at,
      });
      completedSubagents += 1;
      if (result.code !== 0) {
        // The command's own record holds its text, streams and prompt.
        subagentFailures.push({
          command_id: commandId,
          code: result.code,
          killed: result.killed,
          ...(preflightDiagnostic ? { preflight: preflightDiagnostic } : {}),
        });
      }
      completedObservation = () => observation(
        "command.done",
        `Command ${summarizeCommandDetail(commandDetail)} completed with code ${result.code}`,
        {
          command_id: commandId,
          code: result.code,
          killed: result.killed,
          ...captureDetails(result),
          ...(preflightDiagnostic ? { preflight: preflightDiagnostic } : {}),
        },
        "log",
        result.code === 0 ? "info" : "error",
      );
      const responseMode = piPrintResponseMode(command, execArgs);
      if (responseMode === "unsupported") unsupportedResponseFormat = true;
      // A Pi session command's answer is its final response, not its raw stream.
      if (!session.sessionDir && responseMode === undefined) commandResults.set(result, commandId);
      completed = true;
      return result;
    } catch (error) {
      evidenceRecords[evidenceIndex] = {
        ...startedEvidence,
        status: "interrupted",
        completed_at: new Date().toISOString(),
        attempts,
        ...(commandSessionFiles(session.sessionDir).length > 0
          ? { session_files: commandSessionFiles(session.sessionDir) } : {}),
        semantic_acceptance: "unavailable",
        interruption: { message: error instanceof Error ? error.message : String(error) },
      };
      throw error;
    } finally {
      activeSubagents = Math.max(0, activeSubagents - 1);
      try {
        withRunProducerEvidence(stateDir, producer, ({ status }) => {
          writeExecutionManifest(status);
          if (completed) completedObservation();
        });
      } catch (error) {
        if (completed) throw error;
        // Keep the primary execution rejection; never write evidence into a replacement generation.
        console.error("Run interrupted-command evidence could not be persisted.");
      }
    }
  }
  try {
    withRunWorkAdmission(stateDir, producer, () => {
      event("run.runner.start", { pid: process.pid });
    });
    const result = await executeRegisteredTool(
      {
        name: "run_actor",
        description: "Detached command-template run actor",
        template: meta.template,
        args: [],
        defaults: {},
      },
      meta.values || {},
      observedExec,
      meta.cwd,
      undefined,
      { onRunDiagnostic: text => { fullDiagnostic = text; },
        onPrimaryCommandSelected: selected => { primaryCommand = commandResults.get(selected); },
        onFinalResponseSelected: (text, upstreamTruncated) => { finalResponse = { text, upstreamTruncated }; } },
    );
    const text = result.content?.[0]?.text || "";
    finalStdoutAdmissionPending = true;
    withRunProducerEvidence(stateDir, producer, () => {
      // Only a refusal before entering the write bypasses the legacy I/O failure path.
      finalStdoutAdmissionPending = false;
      // One copy: a command whose capture is the whole output becomes the Run's files; otherwise the final text is written.
      const source = primaryCommand ?? (finalResponse && !finalResponse.upstreamTruncated ? commandPrinting(finalResponse.text) : undefined);
      if (source) publishCommandStreams(source);
      if (!existsSync(stdoutPath)) writeFileSync(stdoutPath, finalResponse?.text ?? text, { flag: "wx" });
    });
    reportEvidence = auditReviewReport(text);
    if (
      reportEvidence?.claims_complete &&
      reportEvidence.complete_allowed !== true
    ) {
      const error = new Error(
        `review report evidence incomplete: missing ${reportEvidence.missing.join(", ")}`,
      );
      error.details = {
        code: 65,
        failureReason: "incomplete review report evidence",
      };
      throw error;
    }
    terminalPublicationStarted = true;
    publishRunResult(stateDir, producer, {
      code: result.details.code,
      command: result.details.command,
      killed: result.details.killed,
      truncated: result.details.truncated,
    }, {
      primaryText: () => unsupportedResponseFormat ? { output: null, output_unavailable: "response_format_unsupported" }
        : describeRunOutput(stdoutPath, producer.runInstanceId, primaryCommand || !finalResponse
          ? undefined : { upstream_truncated: finalResponse.upstreamTruncated }),
      trace: { kind: "run.done", data: { code: result.details.code } },
      prepare: () => {
        dropEmptyStreams();
        writeExecutionManifest("done", {
          completed: 1,
          failures: result.details.nonCriticalFailures || [],
        });
      },
    });
  } catch (error) {
    // Authority refusal and failed terminal publication must not become an invented workload code or implicit retry.
    if (terminalPublicationStarted || finalStdoutAdmissionPending) throw error;
    const details = error && typeof error === "object" ? error.details : undefined;
    const code = typeof details?.code === "number" ? details.code : 1;
    const failed = evidenceRecords.findLast(record => record.status !== "done" || record.effective_exit_code > 0 || record.exit_code > 0);
    // A command that simply failed after printing explains itself in its own files; do not copy them into the record.
    const attempt = failed?.attempts?.at(-1);
    const selfExplained = !failed?.result_extract && details?.failureReason === "command_failed" &&
      Boolean(attempt?.stdout?.bytes || attempt?.stderr?.bytes);
    const message = selfExplained ? `Command exited with code ${code}.` : error instanceof Error ? error.message : String(error);
    publishRunResult(stateDir, producer, {
      code,
      error: message,
      killed: Boolean(details?.killed),
      ...(Array.isArray(details?.branches) && details.branches.length > 0 ? { branches: details.branches } : {}),
      ...(details?.failureReason ? { failure_reason: details.failureReason } : {}),
      ...(details?.softQuorum ? { soft_quorum: details.softQuorum } : {}),
    }, {
      // A failed Run answers with its errors; without any, with whatever it printed.
      primaryText: () => describeRunOutput(existsSync(stderrPath) ? stderrPath : stdoutPath, producer.runInstanceId),
      trace: {
        kind: "run.failed",
        data: { error: message, ...(details?.failureReason ? { failure_reason: details.failureReason } : {}) },
      },
      prepare: () => {
        if (failed && !failed.result_extract) publishCommandStreams(failed.id);
        // The runner adds its reason only when the failing command's own output does not carry it.
        if (!selfExplained) appendFileSync(stderrPath, `${fullDiagnostic ?? message}\n`);
        dropEmptyStreams();
        writeExecutionManifest("failed", {
          completed: 0,
          failures: Array.isArray(details?.branches) && details.branches.length > 0
            ? details.branches
            : subagentFailures.length > 0
              ? subagentFailures
              : [{ message }],
          ...(details?.failureReason ? { failureReason: details.failureReason } : {}),
        });
      },
    });
    failurePublished = true;
    throw error;
  }
}

try {
  await runAsyncRunner(process.argv[2]);
} catch (error) {
  if (!failurePublished) console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
