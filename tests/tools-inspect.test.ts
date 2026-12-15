import "./test-environment.mjs";

import assert from "node:assert/strict";
import fs from "node:fs";
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseDocument } from "yaml";

import { writeJsonAtomic } from "../lib/file-state.ts";
import { INSPECT_EVENT_LIMIT, readNamedDirectRunSummary } from "../lib/inspector.ts";
import { RUN_DELIVERY_MODEL_MAX_BYTES } from "../lib/limits.ts";
import { directRunSessionPaths } from "../lib/paths.ts";
import { readDirectRunDisplayInventory } from "../lib/runs-index.ts";
import { RUN_OUTCOME_PROTOCOL } from "../lib/runs-outcomes.ts";
import { appendRunTraceEvent } from "../lib/runs-trace.ts";
import { claimRunStateDirectory } from "./fixtures/run-directory.ts";
import { createInspectToolDefinition } from "../lib/tools-inspect.ts";
import { formatSelectedYamlMetadata } from "../lib/tools-response.ts";

const OWNER = "session-a";

async function slot(root: string, run: string, options: { owner?: string; code?: number; trace?: object[]; controls?: object[]; meta?: object } = {}) {
  const owner = options.owner ?? OWNER, paths = directRunSessionPaths(root, owner)!;
  await mkdir(paths.directory, { recursive: true });
  const stateDir = claimRunStateDirectory(join(paths.directory, run), run), generation = `generation-${run}`;
  await writeFile(join(stateDir, "run.json"), JSON.stringify({
    run, state_dir: stateDir, ownerId: owner, delivery_owner_id: owner, run_instance_id: generation, outcome_protocol: RUN_OUTCOME_PROTOCOL,
    createdAt: "2026-01-01T00:00:00.000Z", control: ["pause"], recipe: "demo-recipe", template: "echo demo", values: {},
    recipe_context_records: [{ depth: 0, import_path: [], logical_reference: "demo/task", name: "task", role: "entry",
      recipe: { template: "echo demo" }, source_file: "/private/recipes/task.json", source_kind: "explicit_file_recipe" }],
    ...options.meta,
  }));
  if (options.code !== undefined) await writeFile(join(stateDir, "result.json"), JSON.stringify({
    run_instance_id: generation, code: options.code, completedAt: "2026-01-01T00:01:00.000Z", terminal_acceptance: "natural",
  }));
  if (options.trace) await writeFile(join(stateDir, "trace.jsonl"), options.trace.map(item => JSON.stringify(item) + "\n").join(""));
  if (options.controls) await writeFile(join(stateDir, "controls.jsonl"),
    options.controls.map(item => JSON.stringify({ run_instance_id: generation, ...item }) + "\n").join(""));
  return stateDir;
}

/** The same ports the extension runtime binds to one admitted session. */
function context(root: string, owner = OWNER, caller = owner) {
  const current = () => true;
  return {
    sessionManager: { getSessionId: () => caller },
    readDirectInventory: () => readDirectRunDisplayInventory(root, owner, current),
    directControlTarget: () => assert.fail("The list must not select a Control target"),
    readDirectSummary: (run: string) => readNamedDirectRunSummary(root, owner, run, current),
  };
}

async function withRoot(body: (root: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-inspect-")));
  try { await body(root); } finally { await rm(root, { recursive: true, force: true }); }
}

const call = (params: object, ctx: unknown) =>
  createInspectToolDefinition().execute("inspect", params, undefined, undefined, ctx);
const yaml = (text: string) => {
  assert.ok(text.startsWith("\n---\n") && text.endsWith("\n---"));
  const doc = parseDocument(text.slice(5, -4));
  assert.deepEqual(doc.errors, []);
  return doc.toJS();
};

test("Inspect has one optional argument and no views", () => {
  const tool = createInspectToolDefinition();
  assert.equal(tool.name, "actors_inspect");
  assert.deepEqual(Object.keys(tool.parameters.properties), ["run"]);
  assert.deepEqual(tool.parameters.required, []);
  assert.equal(tool.parameters.additionalProperties, false);
  assert.match(tool.description, /Results arrive on their own/);
});

test("Inspect without a run lists this session's Runs with their state", async () => withRoot(async root => {
  const done = await slot(root, "done-0", { code: 0 }), failed = await slot(root, "failed-0", { code: 2 });
  await slot(root, "open-0");
  await slot(root, "foreign-0", { owner: "session-b", code: 0 });
  const result = await call({}, context(root));
  assert.deepEqual(yaml(result.content[0].text), result.details);
  const rows = Object.fromEntries(result.details.runs.map((row: { run: string; status: string }) => [row.run, row.status]));
  assert.deepEqual(Object.keys(rows).sort(), ["done-0", "failed-0", "open-0"]);
  assert.equal(rows["done-0"], "done");
  assert.equal(rows["failed-0"], "failed");
  assert.notEqual(rows["open-0"], "done");
  assert.deepEqual(result.details.runs.map((row: { directory: string }) => row.directory).filter((path: string) => path === done || path === failed).length, 2);
  assert.equal((await call({ run: "" }, context(root))).details.runs.length, 3);
  await assert.rejects(call({}, {}), /Runs are unavailable for this session/);
}));

test("Inspect inventory never gives a replaced ordinary or singleton row the new generation's status", async t => withRoot(async root => {
  const stableDir = await slot(root, "stable", { code: 0 });
  const stopped = await slot(root, "stopped", { trace: [{ id: "owned-cancel", ts: "2026-01-01T00:00:00.000Z",
    kind: "run.cancel", summary: "Selected interruption" }] });
  const targets = new Map<number, { directory: string; staged: string; kind: string }>();
  for (const [name, pid, singleton, kind] of [["ordinary", 2_000_000_021, false, "run.kill"],
    ["service", 2_000_000_022, true, "run.cancel"]] as const) {
    const directory = await slot(root, name, { meta: { pid, singleton } });
    const staged = join(root, `next-${name}.json`);
    await writeFile(staged, JSON.stringify({ ...JSON.parse(await readFile(join(directory, "run.json"), "utf8")),
      run_instance_id: `new-${name}` }));
    targets.set(pid, { directory, staged, kind });
  }
  const realKill = process.kill.bind(process), replaced: number[] = [];
  const probe = t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    const target = targets.get(pid);
    if (!target) return realKill(pid, signal);
    assert.equal(signal, 0, "Only the display reader's liveness probe is involved");
    assert.ok(!replaced.includes(pid), "Do not follow a generation after a refusal");
    replaced.push(pid);
    fs.renameSync(target.staged, join(target.directory, "run.json"));
    fs.writeFileSync(join(target.directory, "trace.jsonl"), JSON.stringify({ id: `new-${pid}`,
      ts: "2026-01-01T00:00:00.000Z", kind: target.kind, summary: "Replacement only" }) + "\n");
    throw Object.assign(new Error("controlled absence"), { code: "ESRCH" });
  });
  const oldOpen = fs.openSync, opened: string[] = [];
  const watched = t.mock.method(fs, "openSync", (...args: Parameters<typeof oldOpen>) => {
    opened.push(String(args[0]));
    return oldOpen(...args);
  });
  syncBuiltinESMExports();
  try {
    const { content, details } = await call({}, context(root));
    assert.deepEqual(replaced.sort(), [...targets.keys()].sort());
    assert.deepEqual(yaml(content[0].text), details);
    assert.equal(details.partial, true);
    assert.deepEqual(details.runs.toSorted((a: { run: string }, b: { run: string }) => a.run.localeCompare(b.run)), [
      { run: "stable", status: "done", directory: stableDir }, { run: "stopped", status: "cancelled", directory: stopped },
    ]);
    assert.deepEqual(opened.filter(path => /[/\\]trace\.jsonl$/u.test(path)), [join(stopped, "trace.jsonl")],
      "Read the unchanged interruption, not a replacement Trace or the Trace of a natural result");
  } finally { probe.mock.restore(); watched.mock.restore(); syncBuiltinESMExports(); }
}));

test("Inspect keeps an ordered prefix of whole rows under the encoded YAML cap", async () => withRoot(async root => {
  const location = join(root, "répertoire");
  await mkdir(location);
  const rows = [];
  for (let i = 0; i < 108; i++) {
    const run = `run-${String(i).padStart(3, "0")}-${"e".repeat(84)}`;
    rows.push({ run, status: "done", directory: await slot(location, run, { code: 0 }) });
  }
  // Read the admitted order, not the fixture's write order. This also proves every row was eligible.
  const ctx = context(location);
  const observed = ctx.readDirectInventory();
  assert.equal(observed.state, "available");
  assert.equal(observed.coverage, "observed");
  assert.equal(observed.runs.length, rows.length);
  const byName = new Map(rows.map(row => [row.run, row]));
  const expected = observed.runs.map(row => byName.get(row.run)!);
  assert.ok(Buffer.byteLength(formatSelectedYamlMetadata({ runs: expected })) > RUN_DELIVERY_MODEL_MAX_BYTES);
  const { content, details } = await call({}, ctx);
  assert.ok(Buffer.byteLength(content[0].text) <= RUN_DELIVERY_MODEL_MAX_BYTES);
  assert.deepEqual(yaml(content[0].text), details);
  const count = details.runs.length;
  assert.ok(count > 0 && count < rows.length - 1);
  assert.deepEqual(details, { runs: expected.slice(0, count), partial: true, runs_omitted: rows.length - count });
  assert.ok(Buffer.byteLength(formatSelectedYamlMetadata({
    runs: expected.slice(0, count + 1), partial: true, runs_omitted: rows.length - count - 1,
  })) > RUN_DELIVERY_MODEL_MAX_BYTES);
  const omitted = expected[count]!;
  const exact = await call({ run: omitted.run }, ctx);
  assert.equal(exact.details.files.directory, omitted.directory, "An omitted list row stays individually inspectable");
}));

test("Inspect summarizes one Run from admitted, redacted evidence", async () => withRoot(async root => {
  const trace = Array.from({ length: INSPECT_EVENT_LIMIT + 2 }, (_, index) => ({ id: `event-${index}`,
    ts: `2026-01-01T00:00:0${index}.000Z`, kind: "run.step", summary: index === INSPECT_EVENT_LIMIT + 1
      ? "token=SUMMARY_SECRET " + "long ".repeat(100) : `step ${index}`, ...(index === INSPECT_EVENT_LIMIT ? { level: "warning" } : {}) }));
  const stateDir = await slot(root, "demo-0", { code: 3, trace, controls: [{ id: "control-1", action: "pause", status: "queued",
    queued_at: "2026-01-01T00:00:00.000Z", input: { token: "CONTROL_SECRET" } }] });
  await mkdir(join(stateDir, "evidence"), { recursive: true });
  await writeFile(join(stateDir, "stdout.txt"), "first 🌍\nOUTPUT_BODY_SECRET");
  await writeFile(join(stateDir, "stderr.txt"), "");
  const before = await readFile(join(stateDir, "trace.jsonl"), "utf8");
  const result = await call({ run: "demo-0" }, context(root)), summary = result.details;
  assert.deepEqual(yaml(result.content[0].text), summary);
  assert.deepEqual([summary.run, summary.status, summary.recipe, summary.exit_code], ["demo-0", "failed", "demo/task", 3]);
  assert.deepEqual([summary.started_at, summary.finished_at], ["2026-01-01T00:00:00.000Z", "2026-01-01T00:01:00.000Z"]);
  assert.equal(summary.events.length, INSPECT_EVENT_LIMIT);
  assert.equal(summary.events.at(-2).level, "warning");
  assert.ok(summary.events.at(-1).summary.length <= 201 && summary.events.at(-1).summary.endsWith("…"));
  assert.equal(summary.pending_controls, 1);
  assert.equal(Object.hasOwn(summary, "actions"), false, "A finished Run offers no Control actions");
  const resultBytes = (await readFile(join(stateDir, "result.json"))).length;
  assert.deepEqual(summary.files, { directory: stateDir,
    result: { path: join(stateDir, "result.json"), bytes: resultBytes, lines: 1 },
    stdout: { path: join(stateDir, "stdout.txt"), bytes: Buffer.byteLength("first 🌍\nOUTPUT_BODY_SECRET"), lines: 2 } });
  assert.doesNotMatch(JSON.stringify(result), /SUMMARY_SECRET|CONTROL_SECRET|OUTPUT_BODY_SECRET|\/private\/recipes/);
  assert.equal(await readFile(join(stateDir, "trace.jsonl"), "utf8"), before);
  assert.equal((await call({ run: "run:demo-0" }, context(root))).details.run, "demo-0", "Control spelling is accepted");
}));

test("Inspect refuses unknown, foreign and unbound Runs and reports missing evidence", async () => withRoot(async root => {
  await slot(root, "quiet-0", { code: 0 });
  const quiet = (await call({ run: "quiet-0" }, context(root))).details;
  assert.equal(quiet.events, "unavailable");
  assert.equal(Object.hasOwn(quiet.files, "output"), false);
  for (const run of ["missing-0", "../quiet-0"]) {
    await assert.rejects(call({ run }, context(root)), (error: Error) => {
      assert.equal(yaml(error.message).result, "Run not found in this session");
      assert.deepEqual(yaml(error.message).next, { tool: "actors_inspect" });
      return true;
    });
  }
  await assert.rejects(call({ run: "quiet-0" }, context(root, OWNER, "session-b")), /session_mismatch/);
  await assert.rejects(call({ run: "quiet-0" }, {}), /Run not found in this session/);
}));

test("Inspect reports sizes and follows a single running command's capture", async () => withRoot(async root => {
  const stateDir = await slot(root, "live-0");
  const files = async () => (await call({ run: "live-0" }, context(root))).details.files;
  assert.deepEqual(await files(), { directory: stateDir });
  // The only command writes its own capture until the Run publishes stdout.txt.
  await writeFile(join(stateDir, "step-1.stdout.txt"), "a\nb\n");
  await writeFile(join(stateDir, "step-1.stderr.txt"), "");
  await writeFile(join(stateDir, "steps.json"), "{}\n");
  assert.deepEqual(await files(), { directory: stateDir, steps: { path: join(stateDir, "steps.json"), bytes: 3, lines: 1 },
    stdout: { path: join(stateDir, "step-1.stdout.txt"), bytes: 4, lines: 2 } });
  // Several captures are not guessed between: steps.json says which is which.
  await writeFile(join(stateDir, "step-2.stdout.txt"), "c\n");
  assert.equal("stdout" in await files(), false);
  // A file too large to count cheaply still reports its size.
  await writeFile(join(stateDir, "stdout.txt"), Buffer.alloc(4 * 1024 * 1024 + 1, 0x61));
  assert.deepEqual((await files()).stdout, { path: join(stateDir, "stdout.txt"), bytes: 4 * 1024 * 1024 + 1 });
}));

test("Inspect omits aliased files without treating the canonical stream as absent", async t => withRoot(async root => {
  const recipe = join(root, "alias-recipe.json"), external = join(root, "outside.txt");
  const stateDir = await slot(root, "aliases-0", { meta: { recipe_file: recipe } });
  await writeFile(external, "material outside the Run\n");
  const aliases = [recipe, join(stateDir, "stdout.txt")];
  await link(external, aliases[0]!);
  if (process.platform === "win32") await link(external, aliases[1]!);
  else await symlink(external, aliases[1]!);
  await writeFile(join(stateDir, "step-1.stdout.txt"), "capture must not replace a refused file\n");
  const opened: string[] = [], open = fs.openSync;
  const probe = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    if (aliases.includes(String(args[0]))) opened.push(String(args[0]));
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual((await call({ run: "aliases-0" }, context(root))).details.files, { directory: stateDir });
    assert.deepEqual(opened, []);
  } finally { probe.mock.restore(); syncBuiltinESMExports(); }
}));

test("Inspect withholds a file replaced between its leaf probe and opened descriptor", async t => withRoot(async root => {
  const stateDir = await slot(root, "swap-0"), stream = join(stateDir, "stdout.txt");
  await writeFile(stream, "first file\n");
  const alias = join(stateDir, "swap.txt");
  await writeFile(alias, "second file"); // Same size and a distinct physical file.
  let swapped = false;
  const open = fs.openSync;
  const probe = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    if (!swapped && args[0] === stream) {
      swapped = true;
      fs.renameSync(alias, stream);
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual((await call({ run: "swap-0" }, context(root))).details.files, { directory: stateDir });
    assert.equal(swapped, true);
  } finally { probe.mock.restore(); syncBuiltinESMExports(); }
}));

test("Inspect keeps the Run when Trace grows and only withholds facts that depend on it", async t => withRoot(async root => {
  for (const [run, code] of [["trace-finished", 6], ["trace-interrupted", undefined]] as const) {
    const directory = await slot(root, run, { code, trace: [{ id: "first-event", ts: "2026-01-01T00:00:00.000Z",
      kind: "run.cancel", summary: "First observed interruption" }] });
    const stream = join(directory, "stdout.txt"), tracePath = join(directory, "trace.jsonl");
    await writeFile(stream, "owned\n");
    const open = fs.openSync;
    let appended = false, reading = true, traceReads = 0;
    const probe = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
      if (args[0] === tracePath && reading) traceReads++;
      if (!appended && args[0] === stream) {
        assert.equal(traceReads, 1, "Make the append after the initial Trace sample");
        appended = true;
        reading = false;
        try { appendRunTraceEvent(directory, { kind: "run.kill", summary: "Late interruption" }); }
        finally { reading = true; }
      }
      return open(...args);
    });
    syncBuiltinESMExports();
    try {
      const { details, content } = await call({ run }, context(root));
      assert.equal(appended, true);
      assert.equal(traceReads, 1, "Do not reread the changed journal for this reply");
      assert.deepEqual(yaml(content[0].text), details);
      assert.equal(details.events, "unavailable");
      assert.equal(details.status, code === undefined ? "unknown" : "failed");
      assert.equal(details.exit_code, code);
      assert.equal(Object.hasOwn(details, "actions"), false);
      assert.deepEqual(details.files.stdout, { path: stream, bytes: 6, lines: 1 });
    } finally { probe.mock.restore(); syncBuiltinESMExports(); }
  }
}));

test("Inspect keeps stable files and events when the selected result changes or first appears", async t => withRoot(async root => {
  for (const [run, initial] of [["late-result", undefined], ["changed-result", 7]] as const) {
    const directory = await slot(root, run, { code: initial, meta: { pid: process.pid },
      trace: [{ id: "owned-event", ts: "2026-01-01T00:00:00.000Z", kind: "run.start", summary: "Stable event" }] });
    const stream = join(directory, "stdout.txt"), result = join(directory, "result.json");
    await writeFile(stream, "same generation\n");
    let published = false, readsOfNewResult = 0;
    const open = fs.openSync;
    const probe = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
      if (published && args[0] === result) readsOfNewResult++;
      if (!published && args[0] === stream) {
        // Controlled same-generation terminal bytes at the canonical publication path, not native evidence.
        writeJsonAtomic(result, { run_instance_id: `generation-${run}`, code: 3,
          completedAt: "2026-01-01T00:02:00.000Z", terminal_acceptance: "natural" });
        published = true;
      }
      return open(...args);
    });
    syncBuiltinESMExports();
    try {
      const { details, content } = await call({ run }, context(root));
      assert.equal(published, true);
      assert.equal(readsOfNewResult, 0, "Do not follow the new result on this reply");
      assert.deepEqual(yaml(content[0].text), details);
      assert.equal(details.status, "unknown");
      for (const field of ["actions", "finished_at", "exit_code"]) assert.equal(Object.hasOwn(details, field), false, field);
      assert.deepEqual(details.files, { directory, stdout: { path: stream, bytes: 16, lines: 1 } });
      assert.deepEqual(details.events, [{ at: "2026-01-01T00:00:00.000Z", kind: "run.start", summary: "Stable event" }]);
    } finally { probe.mock.restore(); syncBuiltinESMExports(); }
    const fresh = (await call({ run }, context(root))).details;
    assert.deepEqual([fresh.status, fresh.exit_code, fresh.finished_at], ["failed", 3, "2026-01-01T00:02:00.000Z"]);
  }
}));

test("Inspect refuses a generation replacement during exact-Run observation", async t => withRoot(async root => {
  const run = "reentry-0", stateDir = await slot(root, run, { code: 0 });
  const meta = join(stateDir, "run.json"), result = join(stateDir, "result.json");
  const nextMeta = join(root, "replacement.json"), trace = join(stateDir, "trace.jsonl");
  await writeFile(nextMeta, JSON.stringify({ ...JSON.parse(await readFile(meta, "utf8")),
    run_instance_id: "replacement-generation" }));
  let replaced = false;
  const open = fs.openSync;
  const probe = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    if (!replaced && args[0] === result) {
      replaced = true;
      fs.renameSync(nextMeta, meta);
      fs.writeFileSync(trace, JSON.stringify({ id: "replacement", ts: "2026-01-01T00:01:00.000Z",
        kind: "run.start", summary: "replacement evidence" }) + "\n");
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(call({ run }, context(root)), /Run not found in this session/);
    assert.equal(replaced, true);
  } finally { probe.mock.restore(); syncBuiltinESMExports(); }
}));

test("Inspect refuses aliased Run metadata and an owned name that resolves outside the session", async t => withRoot(async root => {
  const run = "metadata-0", stateDir = await slot(root, run, { code: 4 });
  const meta = join(stateDir, "run.json"), external = join(root, "external-run.json");
  fs.renameSync(meta, external);
  await link(external, meta);
  const open = fs.openSync, opened: string[] = [];
  const probe = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    opened.push(String(args[0]));
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(call({ run }, context(root)), /Run not found in this session/);
    assert.ok(!opened.includes(meta) && !opened.includes(join(stateDir, "result.json")));
  } finally { probe.mock.restore(); syncBuiltinESMExports(); }
  fs.unlinkSync(meta);
  fs.renameSync(external, meta);
  const relocated = join(root, "relocated");
  fs.renameSync(stateDir, relocated);
  await symlink(relocated, stateDir, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(call({ run }, context(root)), /Run not found in this session/);
}));

test("Inspect does not attribute a foreign result or steps manifest to the selected generation", async () => withRoot(async root => {
  const run = "stale-evidence-0", stateDir = await slot(root, run, { code: 7 });
  const result = join(stateDir, "result.json");
  await writeFile(result, JSON.stringify({ ...JSON.parse(await readFile(result, "utf8")), run_instance_id: "foreign" }));
  await writeFile(join(stateDir, "steps.json"), JSON.stringify({ run, run_instance_id: "foreign" }));
  const { details } = await call({ run }, context(root));
  assert.equal(details.status, "exited");
  assert.equal(details.exit_code, undefined);
  assert.equal(details.finished_at, undefined);
  assert.deepEqual(details.files, { directory: stateDir });
}));

test("Wrapped Inspect preserves exact singleton access and refuses replacement during a late file observation", async t => withRoot(async root => {
  const { createActorExtensionRuntime } = await import("../lib/extension-runtime.ts");
  const { createDirectRunAttentionState, observeDirectRunAttention, createRunUiObservationState, readDirectRunDeliverySnapshot } =
    await import("../lib/observability.ts");
  const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
  const runner = process.pid; // The fixture process is not a Run; no native signal is authorized.
  const run = "inspect-service", foreign = "foreign-service";
  const definitions = new Map<string, any>();
  const ctx = {
    cwd: getAgentDir(), hasUI: false, isIdle: () => false, ui: { setWidget: () => undefined, notify: () => undefined },
    sessionManager: { getSessionId: () => OWNER, getLeafEntry: () => undefined },
    readDirectSummary: () => assert.fail("A copied port is not authority"),
  };
  const signals = t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
    assert.equal(signal, 0);
    return pid === runner;
  });
  const runtime = createActorExtensionRuntime({
    getActiveTools: () => [], getAllTools: () => [...definitions.values()], getThinkingLevel: () => "off",
    registerTool: (definition: any) => definitions.set(definition.name, definition), registerMessageRenderer: () => undefined,
    setActiveTools: () => undefined, sendMessage: () => assert.fail("A singleton does not request delivery"),
  } as never, root);
  runtime.registerCoreTools();
  const inspect = (run?: string, context: unknown = ctx) =>
    definitions.get("actors_inspect").execute("wrapped-inspect", run === undefined ? {} : { run }, undefined, undefined, context);
  try {
    await runtime.onSessionStart(ctx as never, { type: "session_start", reason: "startup" });
    const directory = await slot(root, run, { meta: { singleton: true, pid: runner } });
    await slot(root, foreign, { owner: "other-session", meta: { singleton: true } });
    const finished = "finished-service", finishedDir = await slot(root, finished, { code: 0, meta: { singleton: true } });
    const list = await inspect();
    assert.deepEqual(yaml(list.content[0].text), list.details);
    assert.deepEqual(list.details.runs.sort((a: { run: string }, b: { run: string }) => a.run.localeCompare(b.run)),
      [{ run: finished, status: "done", directory: finishedDir }, { run, status: "running", directory }]);
    const attention = createDirectRunAttentionState();
    observeDirectRunAttention(attention, root, OWNER, () => true);
    const trace = join(directory, "trace.jsonl");
    await writeFile(trace, ["notify", "steer"].map(kind => JSON.stringify({
      id: `service-${kind}`, kind: "checkpoint.ready", ts: "2026-01-01T00:00:00.000Z", summary: "Service activity", attention: kind,
    }) + "\n").join(""));
    const traceOpens: string[] = [], originalOpen = fs.openSync;
    const readTrace = t.mock.method(fs, "openSync", (...args: Parameters<typeof originalOpen>) => {
      if (args[0] === trace) traceOpens.push(trace);
      return originalOpen(...args);
    });
    syncBuiltinESMExports();
    try {
      observeDirectRunAttention(attention, root, OWNER, () => true, {
        ordinary: () => assert.fail("A singleton is not an ordinary attention source"),
        steer: () => assert.fail("A singleton is not an urgent attention source"),
      });
      assert.deepEqual(traceOpens, [], "Attention must not open the inspectable singleton's Trace");
    } finally { readTrace.mock.restore(); syncBuiltinESMExports(); }
    const snapshot = readDirectRunDeliverySnapshot(createRunUiObservationState(), root, OWNER, () => true);
    assert.deepEqual(snapshot?.snapshot.summary.runs, [], "Neither active nor terminal singletons enter delivery");

    const stable = await inspect(run);
    assert.equal(stable.details.status, "running");
    assert.deepEqual(stable.details.actions, ["kill", "pause"]);
    assert.equal(stable.details.files.directory, directory);
    await assert.rejects(inspect(foreign), /Run not found in this session/);
    await assert.rejects(inspect(run, { ...ctx, sessionManager: { ...ctx.sessionManager } }), /Run not found in this session/);

    const meta = join(directory, "run.json"), stdout = join(directory, "stdout.txt"), staged = join(root, "new-run.json");
    await writeFile(stdout, "original output\n");
    await writeFile(staged, JSON.stringify({ ...JSON.parse(await readFile(meta, "utf8")), run_instance_id: "reentered" }));
    let replaced = false;
    const open = fs.openSync;
    const probe = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
      if (!replaced && args[0] === stdout) {
        replaced = true;
        fs.renameSync(staged, meta);
      }
      return open(...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(inspect(run), /Run not found in this session/);
      assert.equal(replaced, true);
    } finally { probe.mock.restore(); syncBuiltinESMExports(); }
  } finally {
    try { runtime.onSessionShutdown("quit", ctx as never); } finally { signals.mock.restore(); }
  }
}));

test("Inspect distinguishes the editable draft from the Run's Recipe file", async () => withRoot(async root => {
  const recipe = join(root, "task.json"), draft = join(root, "run-0.json");
  await writeFile(recipe, JSON.stringify({ template: "echo from-recipe" }));
  await writeFile(draft, JSON.stringify({ template: "echo from-draft" }));
  await slot(root, "named-0", { meta: { recipe_file: recipe } });
  await slot(root, "run-0", { meta: { draft_recipe: draft } });
  const named = await call({ run: "named-0" }, context(root));
  assert.equal(named.details.files.recipe.path, recipe);
  assert.doesNotMatch(named.content[0].text, /echo from-/u);
  await writeFile(draft, JSON.stringify({ template: "echo from-replacement" }));
  const inline = await call({ run: "run-0" }, context(root));
  assert.equal(inline.details.files.recipe, undefined);
  assert.deepEqual(inline.details.files.draft, { path: draft, mutable: true });
  assert.match(inline.content[0].text, /mutable: true/u);
  assert.doesNotMatch(inline.content[0].text, /echo from-/u);
  await rm(draft);
  assert.equal("draft" in (await call({ run: "run-0" }, context(root))).details.files, false);
}));

test("Inspect completion_recovery preserves the exact batch id and conflict/unknown classification", async () => withRoot(async root => {
  await slot(root, "open-0");
  const batch = `batch-${"b".repeat(122)}`;
  assert.equal(batch.length, 128);
  for (const evidence of ["conflict", "unknown"] as const) {
    const reason = evidence === "conflict" ? "conflicting session evidence" : "active session parent is unavailable";
    const recovery = { batch, evidence, reason };
    const ctx = { ...context(root), readCompletionRecovery: () => recovery };
    const result = await call({}, ctx);
    assert.deepEqual(result.details.completion_recovery, { ...recovery, notify_affected: false });
    assert.equal(result.details.completion_recovery.batch, batch, "the exact bounded batch id is never clipped");
    assert.equal(result.details.completion_recovery.evidence, evidence, "conflict and unknown stay distinct");
    assert.deepEqual(yaml(result.content[0].text), result.details);
    assert.ok(Buffer.byteLength(result.content[0].text) <= RUN_DELIVERY_MODEL_MAX_BYTES);
    const isolated = { ...ctx,
      readCompletionRecovery: () => assert.fail("Exact-name summaries must not read the live recovery diagnostic") };
    const exact = await call({ run: "open-0" }, isolated);
    assert.equal("completion_recovery" in exact.details, false, "exact-name summaries do not carry the list diagnostic");
  }
}));

test("Inspect session list exposes the live Notify phase without leaking its prompt or wake id", async t => {
  const { createActorExtensionRuntime } = await import("../lib/extension-runtime.ts");
  const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 10_000;
  t.mock.method(performance, "now", () => now);
  const makeContext = (sessionId: string) => {
    let idle = false;
    const sessionManager = {
      getBranch: () => [], getEntry: () => undefined, getLeafEntry: () => undefined, getSessionId: () => sessionId,
    };
    const context = {
      cwd: getAgentDir(), hasUI: false, isIdle: () => idle, hasPendingMessages: () => false,
      ui: { notify: () => undefined, setStatus: () => undefined, setWidget: () => undefined,
        theme: { fg: (_tone: string, value: string) => value } },
      sessionManager,
    };
    return { context: context as never, setActiveIdle: (value: boolean) => { idle = value; } };
  };
  return withRoot(async root => {
    const runner = process.pid;
    const signals = t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
      assert.equal(signal, 0);
      return pid === runner;
    });
    const definitions = new Map<string, any>();
    let activeTools: string[] = [];
    const sent: Array<{ message: any; options: any }> = [];
    const runtime = createActorExtensionRuntime({
      getActiveTools: () => activeTools, getAllTools: () => [...definitions.values()], getThinkingLevel: () => "off",
      registerTool: (definition: any) => definitions.set(definition.name, definition), registerMessageRenderer: () => undefined,
      setActiveTools: (names: string[]) => { activeTools = [...names]; },
      sendMessage: (message: any, options: any) => sent.push({ message, options }),
    } as never, root);
    runtime.registerCoreTools();
    const original = makeContext(OWNER), replacement = makeContext("session-b");
    let current = original;
    const list = async (params: object = {}, context: unknown = current.context) => {
      const result = await definitions.get("actors_inspect").execute("notify-inspect", params, undefined, undefined, context);
      assert.deepEqual(yaml(result.content[0].text), result.details);
      return result;
    };
    const privateResult = (result: any, prompt: string) => {
      assert.equal(JSON.stringify(result).includes(prompt), false, "The Notify prompt must not leak");
    };
    try {
      await runtime.onSessionStart(original.context, { type: "session_start", reason: "startup" });
      runtime.beforeAgentStart("fixture", [{ name: "actors", filePath: join(process.cwd(), "skills/actors/SKILL.md") }], original.context);
      const notify = definitions.get("actors_notify");
      assert.ok(notify);
      await slot(root, "stable-0", { meta: { singleton: true, pid: runner } });
      const baseline = await list({ run: "stable-0" });
      assert.equal("notify" in baseline.details, false);

      const prompt = "R22_PRIVATE_NOTIFY_PROMPT";
      const accepted = await notify.execute("notify-followup", { prompt, delivery: "followUp", delay: 3000 }, undefined, undefined, original.context);
      assert.equal(accepted.details.accepted, true);
      const pending = await list();
      assert.equal(pending.details.notify.phase, "pending");
      assert.equal(pending.details.notify.delivery, "followUp");
      privateResult(pending, prompt);

      original.setActiveIdle(true);
      runtime.onAgentSettled(original.context, false);
      const countdown = await list();
      assert.equal(countdown.details.notify.phase, "countdown");
      assert.equal(countdown.details.notify.delivery, "followUp");
      assert.equal(countdown.details.notify.remaining_ms, 3000);
      now = 12_000;
      assert.equal((await list()).details.notify.remaining_ms, 1000, "Countdown is observed live, not a stale snapshot");
      t.mock.timers.tick(3000);
      assert.equal(sent.length, 1);
      assert.equal(sent[0]!.message.customType, "pi-actors-notify");
      const wakeId = sent[0]!.message.details.wakeId;
      const awaiting = await list();
      assert.equal(awaiting.details.notify.phase, "awaiting_start");
      privateResult(awaiting, prompt);
      assert.equal(JSON.stringify(awaiting).includes(wakeId), false, "The wake correlation id is private");
      for (const key of ["prompt", "wakeId", "wake_id"]) assert.equal(Object.hasOwn(awaiting.details.notify, key), false);

      runtime.onSelfPromptStart({ wakeId: "unrelated" }, original.context);
      assert.equal((await list()).details.notify.phase, "awaiting_start", "An unrelated turn is not the correlated start");
      runtime.onSelfPromptStart({ wakeId }, original.context);
      assert.equal((await list()).details.notify.phase, "awaiting_start", "A matching message before agent_start does not commit the start");
      runtime.onAgentStart(original.context);
      runtime.onSelfPromptStart({ wakeId: "wrong" }, original.context);
      assert.equal((await list()).details.notify.phase, "awaiting_start", "A wrong wake id after agent_start does not commit the start");
      runtime.onSelfPromptStart({ wakeId }, original.context);
      const running = await list();
      assert.equal(running.details.notify.phase, "running");
      assert.equal(JSON.stringify(running).includes(wakeId), false);
      privateResult(running, prompt);

      const summary = await list({ run: "stable-0" });
      assert.deepEqual(summary.details, baseline.details);
      assert.equal(summary.content[0].text, baseline.content[0].text, "Exact-name output is unchanged by list-only Notify state");

      runtime.onAgentSettled(original.context, false);
      assert.equal("notify" in (await list()).details, false, "Settlement does not report a stale running streak");

      original.setActiveIdle(false);
      const steerPrompt = "R22_PRIVATE_STEER_PROMPT";
      const steer = await notify.execute("notify-steer", { prompt: steerPrompt, delivery: "steer" }, undefined, undefined, original.context);
      assert.equal(steer.details.accepted, true);
      const pendingSteer = await list();
      assert.equal(pendingSteer.details.notify.phase, "pending");
      assert.equal(pendingSteer.details.notify.delivery, "steer");
      assert.equal(Object.hasOwn(pendingSteer.details.notify, "remaining_ms"), false);
      privateResult(pendingSteer, steerPrompt);
      assert.equal(JSON.stringify(pendingSteer).includes(wakeId), false);

      runtime.onInput(original.context);
      assert.equal("notify" in (await list()).details, false, "Cancellation clears the exposed live phase");

      await notify.execute("notify-reload", { prompt, delivery: "followUp", delay: 3000 }, undefined, undefined, original.context);
      assert.equal((await list()).details.notify.phase, "pending");
      await runtime.onSessionStart(replacement.context, { type: "session_start", reason: "new" });
      current = replacement;
      assert.equal("notify" in (await list()).details, false, "A replacement lifetime does not inherit the old pending Notify");
      await assert.rejects(list({}, original.context), /Runs are unavailable for this session/);
    } finally {
      try { try { runtime.onSessionShutdown("quit", current.context); } catch { /* cleanup */ } }
      finally { signals.mock.restore(); }
    }
  });
});
