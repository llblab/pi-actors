#!/usr/bin/env node

/** Actor-owned Run summary utilities. */

// @ts-nocheck

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

function fail(message) {
  console.error(message);
  process.exit(1);
}

function usage() {
  console.error(`Usage:
  run-utils.mjs run-summary <state-root>
  run-utils.mjs run-ops-snapshot <state-root> [lines] [stale-minutes] [run]`);
}

function* runSlots(root) {
  if (!existsSync(root)) return;
  for (const session of readdirSync(root, { withFileTypes: true })) {
    if (!session.isDirectory()) continue;
    for (const entry of readdirSync(join(root, session.name), { withFileTypes: true })) {
      if (entry.isDirectory()) yield { session: session.name, name: entry.name };
    }
  }
}

function readJson(file) {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function getRunStatus(run, steps, result) {
  if (steps?.status) return steps.status;
  if (result?.code !== undefined) return result.code === 0 ? "done" : "failed";
  return run.status ?? "unknown";
}

function collectRunSummary(root) {
  const rows = [];
  for (const { session, name } of runSlots(root)) {
    const runDir = join(root, session, name);
    const file = join(runDir, "run.json");
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    const run = readJson(file);
    if (!run) {
      rows.push({ run: relative(root, file), status: "invalid-json", recipe: "", updated: "" });
      continue;
    }
    const steps = readJson(join(runDir, "steps.json"));
    const result = readJson(join(runDir, "result.json"));
    rows.push({
      run: run.run_id ?? run.run ?? name,
      session,
      status: getRunStatus(run, steps, result),
      recipe: run.recipe ?? run.recipe_file ?? "",
      updated:
        steps?.updated_at ??
        result?.completedAt ??
        run.updated_at ??
        run.completed_at ??
        run.createdAt ??
        "",
    });
    Object.defineProperty(rows.at(-1), "dir", { value: runDir, enumerable: false });
  }
  rows.sort((a, b) => `${a.status}:${a.run}:${a.session ?? ""}`.localeCompare(`${b.status}:${b.run}:${b.session ?? ""}`));
  return rows;
}

/** Select Trace only from a reported Run; the selector is not a filesystem path. */
function locateRunTrace(runs, inspectedRun) {
  const [first, name, extra] = inspectedRun.split("/", 3);
  if (!first || name === "" || extra !== undefined) return { unavailable: "run_not_in_report" };
  const matches = runs.filter((row) => row.dir && row.run === (name ?? first) && (name === undefined || row.session === first));
  if (matches.length === 1) return { file: join(matches[0].dir, "trace.jsonl") };
  if (matches.length > 1) return { unavailable: "ambiguous_run_name", sessions: matches.map((row) => row.session) };
  return { unavailable: "run_not_in_report" };
}

function tailJsonl(file, linesValue = "80") {
  if (!existsSync(file)) return [];
  const lines = Number.parseInt(linesValue, 10);
  const count = Number.isFinite(lines) && lines > 0 ? lines : 80;
  return readFileSync(file, "utf8")
    .trimEnd()
    .split("\n")
    .filter(Boolean)
    .slice(-count)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { raw: line };
      }
    });
}

function runOpsSnapshot(root, linesValue = "80", staleMinutesValue = "60", runValue = "") {
  const runs = collectRunSummary(root);
  const inspectedRun = String(runValue);
  const staleMs = Number(staleMinutesValue) * 60 * 1000;
  const now = Date.now();
  const recommendations = runs.flatMap((run) => {
    const updatedMs = Date.parse(run.updated || "");
    const stale =
      Number.isFinite(updatedMs) &&
      Number.isFinite(staleMs) &&
      now - updatedMs > staleMs;
    if (run.status === "running" && stale) {
      return [{
        run: run.run,
        reason: "running-stale",
        session: run.session,
        suggested_inspect: { run: run.run },
      }];
    }
    if (["failed", "exited", "killed"].includes(run.status)) {
      return [{
        run: run.run,
        reason: `terminal-${run.status}`,
        session: run.session,
        suggested_inspect: { run: run.run },
      }];
    }
    return [];
  });
  // Without a selection the report covers the Runs only.
  const located = inspectedRun ? locateRunTrace(runs, inspectedRun) : {};
  console.log(JSON.stringify({
    runs,
    inspectedRun,
    trace: located.file ? tailJsonl(located.file, linesValue) : [],
    ...(located.unavailable ? { trace_unavailable: located.unavailable, trace_candidate_sessions: located.sessions } : {}),
    recommendations,
  }, null, 2));
}

function run(argv = process.argv.slice(2)) {
  const [command, stateRoot, ...args] = argv;
  if (command !== "run-summary" && command !== "run-ops-snapshot") {
    usage();
    fail(`Unknown command: ${command ?? ""}`);
  }
  if (!stateRoot) fail("A non-empty <state-root> is required.");
  const root = resolve(stateRoot.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
  if (command === "run-summary") console.log(JSON.stringify(collectRunSummary(root), null, 2));
  else runOpsSnapshot(root, ...args);
}

try {
  run();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
