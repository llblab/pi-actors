import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs, { type FSWatcher } from "node:fs";
import { EventEmitter } from "node:events";
import net from "node:net";
import { createHash } from "node:crypto";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { parseDocument } from "yaml";

import * as Limits from "../lib/limits.ts";
import { renderYamlMetadata } from "../lib/tools-response.ts";

/** Expected bare block-YAML notice text: no leading LF, no trailing LF. */
function noticeDocument(value: Record<string, unknown>): string {
  const rendered = renderYamlMetadata(value, Limits.RUN_DELIVERY_MODEL_MAX_BYTES);
  assert.equal(rendered.state, "available");
  return (rendered as { text: string }).text.replace(/\n$/u, "");
}

function freshCoreHeaders(text: string): any[] {
  const rows: any[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const framed = text.startsWith("---\n", cursor), start = cursor + (framed ? 4 : 0);
    const end = text.indexOf(framed ? "\n---\n" : "\n\n", start);
    assert.ok(!framed || end >= start);
    const doc = parseDocument(text.slice(start, end < 0 ? text.length : end), { uniqueKeys: true });
    assert.deepEqual(doc.errors, []);
    const row = doc.toJS(); rows.push(row);
    cursor = end < 0 ? text.length : end + (framed ? 5 : 2);
    for (const part of row._completion?.parts ?? []) {
      const length = part.body ?? part.marker; assert.ok(Number.isSafeInteger(length) && length >= 0); cursor += length;
    }
    if (framed && cursor < text.length) { assert.equal(text.slice(cursor, cursor + 2), "\n\n"); cursor += 2; }
  }
  return rows;
}
import { Text, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

const agentDir = await mkdtemp(join(tmpdir(), "pi-actors-run-ui-runtime-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;

const { createActorExtensionRuntime } = await import("../lib/extension-runtime.ts");
const { createRunUiRuntime, registerTranscriptRenderers } = await import("../lib/run-ui-runtime.ts");
const { createRunStateWatcher } = await import("../lib/observability.ts");
const {
  admitDirectRunSteerEnvelope,
  advanceDirectRunCompletionBatch,
  advanceDirectRunSteer,
  getRunSteerDeliveryId,
  observeDirectRunDeliveryJournal,
  formatRunCompletionBatchMessage,
  projectRunCompletionBatchPresentation,
} = await import("../lib/run-delivery.ts");
const { admitRunCompletionBatch } = await import("./fixtures/delivery-journal.ts");
const { claimRunStateDirectory } = await import("./fixtures/run-directory.ts");
const { directRunSessionPaths, getRunStateRoot } = await import("../lib/paths.ts");
const { appendRunTraceEvent } = await import("../lib/runs-trace.ts");
const { readTraceTail } = await import("./fixtures/trace-tail.ts");
const { RUN_OUTCOME_PROTOCOL } = await import("../lib/runs-outcomes.ts");
const { readProcessIdentity, readProcessLiveness } = await import("../lib/runs-process.ts");
const { bindFixtureBirth, captureFixtureBirths, joinFixtureRunners, observeFixtureBirth, requireFreshFixtureAbsence } = await import("./fixtures/runner-completion.ts");
let retainNativeFixtureState = false;
let retainBootstrapFixtureState = false;
let retainToolLaunchFixtureState = false;
let retainReloadFixtureState = false;
let settledMixedBirths: { runner: ReturnType<typeof bindFixtureBirth>; workloadPid: number } | undefined;

after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  if (retainNativeFixtureState || retainBootstrapFixtureState || retainToolLaunchFixtureState || retainReloadFixtureState) return;
  if (settledMixedBirths) {
    requireFreshFixtureAbsence(settledMixedBirths.runner);
    assert.equal(readProcessLiveness(settledMixedBirths.workloadPid), "dead", `Fixture workload absence unproven; retaining ${agentDir}`);
  }
  await rm(agentDir, { force: true, recursive: true });
});

function staleContext(sessionId = "session-a") {
  let stale = false;
  let statusCalls = 0;
  const notifications: Array<{ level: string; message: string }> = [];
  let sessionLeaf: Record<string, unknown> | undefined;
  let sessionBranch: Record<string, unknown>[] = [];
  const sessionEntries = new Map<string, Record<string, unknown>>();
  const ui = {
    notify: (message: string, level: string) => {
      notifications.push({ level, message });
    },
    setStatus: () => {
      statusCalls += 1;
    },
    setWidget: () => undefined,
    theme: { fg: (_tone: string, value: string) => value },
  };
  const sessionManager = {
    getBranch: () => sessionBranch,
    getEntry: (id: string) => sessionEntries.get(id),
    getLeafEntry: () => sessionLeaf,
    getSessionId: () => sessionId,
  };
  const context = {
    cwd: agentDir,
    get sessionManager() {
      if (stale) throw new Error("stale sessionManager");
      return sessionManager;
    },
    get ui() {
      if (stale) throw new Error("stale ui");
      return ui;
    },
  } as any;
  return {
    context,
    makeStale: () => {
      stale = true;
    },
    notifications: () => notifications,
    setSessionBranch: (entries: Record<string, unknown>[]) => {
      sessionEntries.clear();
      sessionBranch = entries;
      for (const entry of entries) sessionEntries.set(String(entry.id), entry);
      sessionLeaf = entries.at(-1);
    },
    statusCalls: () => statusCalls,
  };
}

function runtimeHarness(options: {
  deliveryDebounceMs?: number;
  notificationDelayMs?: number;
  directWatchPath?: Parameters<typeof createRunStateWatcher>[0]["watchPath"];
  sendFailures?: number;
  sendError?: Error;
  onSend?: () => void;
  onPriorityDelivery?: (kind: "completion" | "steer") => void;
  onVacantTurn?: () => undefined;
  teardownFailed?: boolean;
} = {}) {
  let activeContext: any;
  let callbackErrors = 0;
  const callbackFailures: unknown[] = [];
  let watcherCloseCalls = 0;
  let watcherOnChange: (() => void) | undefined;
  let reconciliationInput: any;
  let sendAttempts = 0;
  const sentMessages: Array<{ message: any; options: any }> = [];
  let teardownInput: { ownerId?: string; trigger?: string } = {};
  const runtime = createRunUiRuntime({
    createRunStateWatcher: ((input: any) => {
      watcherOnChange = () => input.direct.onChange(() => true);
      if (options.directWatchPath) return createRunStateWatcher({ ...input, watchPath: options.directWatchPath });
      return {
        close: () => {
          watcherCloseCalls += 1;
        },
        getDiagnostics: () => [],
        refresh: () => undefined,
      };
    }) as any,
    createRunTerminalReconciliationLoop: ((input: any) => {
      reconciliationInput = input;
      return {
        close: () => undefined,
        reconcileNow: () => {
          try {
            input.refreshWatcher();
            input.reconcile();
          } catch (error) {
            input.onError?.(error);
          }
        },
        start: () => undefined,
      };
    }) as any,
    deliveryDebounceMs: options.deliveryDebounceMs ?? 5,
    onPriorityDelivery: options.onPriorityDelivery,
    onVacantTurn: options.onVacantTurn,
    getActiveContext: () => activeContext,
    notificationDelayMs: options.notificationDelayMs ?? 5,
    onCallbackError: (error) => {
      callbackErrors += 1;
      callbackFailures.push(error);
    },
    pi: {
      sendMessage: (message: any, sendOptions: any) => {
        sendAttempts += 1;
        if (sendAttempts <= (options.sendFailures ?? 0)) {
          throw options.sendError ?? new Error("simulated completion send failure");
        }
        sentMessages.push({ message, options: sendOptions });
        options.onSend?.();
      },
    } as any,
  });
  return {
    callbackErrors: () => callbackErrors,
    callbackFailures: () => callbackFailures,
    reconciliationInput: () => reconciliationInput,
    runtime,
    sendAttempts: () => sendAttempts,
    sentMessages: () => sentMessages,
    setActiveContext: (ctx: any) => {
      activeContext = ctx;
    },
    shutdown: (reason: string, ownerId: string, ctx: any) => runtime.shutdown(reason, ctx, ({ trigger }) => {
      teardownInput = { ownerId, trigger };
      return { attempted: 0, attempts: [], discoveryFailed: 0, discoveryFailures: [],
        failed: options.teardownFailed ? 1 : 0, killed: 0, skipped: 0 };
    }),
    teardownInput: () => teardownInput,
    watcherCloseCalls: () => watcherCloseCalls,
    watcherOnChange: () => watcherOnChange,
  };
}

test("Runtime binds the exact manager lifetime and never revives a reused manager", async () => {
  const ownerId = "lifetime-epoch", flat = await flatSession(ownerId), harness = runtimeHarness();
  const first = staleContext(ownerId), replacement = staleContext(ownerId);
  try {
    flat.start(harness, first.context);
    assert.equal(harness.runtime.isCurrentSessionContext(first.context), true);
    assert.equal(harness.runtime.isCurrentSessionContext(replacement.context), false);
    const wrapper = { ...first.context };
    assert.equal(harness.runtime.isCurrentSessionContext(wrapper), true);
    harness.setActiveContext(replacement.context);
    assert.equal(harness.runtime.isCurrentSessionContext(first.context), false);
    flat.start(harness, replacement.context);
    assert.equal(harness.runtime.isCurrentSessionContext(first.context), false);
    assert.equal(harness.runtime.isCurrentSessionContext(replacement.context), true);
    flat.start(harness, first.context);
    assert.equal(harness.runtime.isCurrentSessionContext(first.context), false);
    assert.equal(harness.runtime.isCurrentSessionContext(wrapper), false);
    assert.equal(harness.runtime.isCurrentSessionContext({ ...first.context }), false);
  } finally { harness.runtime.close(); }
});

/** Owned flat session with a pre-seeded journal; fixture data, not SDK bootstrap evidence. */
async function flatSession(ownerId: string) {
  const root = await mkdtemp(join(agentDir, "flat-session-"));
  const paths = directRunSessionPaths(root, ownerId)!;
  await mkdir(paths.directory);
  await writeFile(paths.deliveryPath, JSON.stringify({ schema: "run-delivery-v1", owner_id: ownerId, receipts: [], steers: [] }));
  const directory = (run: string) => join(paths.directory, run);
  return {
    root, paths, directory,
    journal: () => observeDirectRunDeliveryJournal(root, ownerId).journal,
    start(harness: ReturnType<typeof runtimeHarness>, context: any) {
      harness.setActiveContext(context);
      harness.runtime.start(context, ownerId, { root, isCurrent: () => true });
    },
    terminal(run: string, generation: string) {
      if (!fs.existsSync(directory(run))) claimRunStateDirectory(directory(run), run);
      return writeFlatTerminalRun(ownerId, run, generation, directory(run));
    },
  };
}

const handledGeneration = (directory: string): string =>
  JSON.parse(fs.readFileSync(join(directory, "terminal-handled.json"), "utf8")).run_instance_id;
const unhandled = (directory: string): void => assert.equal(fs.existsSync(join(directory, "terminal-handled.json")), false);

/** Minimal host ports for a real extension runtime over one flat root. */
function extensionHarness(root: string, send: (message: any, options: any) => void = () => undefined) {
  const definitions = new Map<string, any>();
  return createActorExtensionRuntime({
    getActiveTools: () => [], getAllTools: () => [...definitions.values()], getThinkingLevel: () => "off",
    registerTool: (definition: any) => definitions.set(definition.name, definition), registerMessageRenderer: () => undefined,
    setActiveTools: () => undefined, sendMessage: send,
  } as never, root);
}
const newSession = { type: "session_start", reason: "new" } as const;

/** Real extension runtime hooks with captured Notify tool and flat delivery journal. */
async function notifyExtensionFixture(ownerId: string, fixtureOptions: {
  failCompletionSends?: number;
  completionSendError?: Error;
  onCompletionSend?: () => void;
  send?: (message: any, options: any) => void;
} = {}) {
  const root = await mkdtemp(join(agentDir, "notify-delivery-"));
  const sent: Array<{ message: any; options: any }> = [];
  const definitions = new Map<string, any>();
  let activeTools: string[] = [];
  let completionSendFailures = fixtureOptions.failCompletionSends ?? 0;
  const completionSendError = fixtureOptions.completionSendError ?? new Error("simulated completion send failure");
  const onCompletionSend = fixtureOptions.onCompletionSend;
  const extension = createActorExtensionRuntime({
    getActiveTools: () => activeTools, getAllTools: () => [...definitions.values()], getThinkingLevel: () => "off",
    registerTool: (definition: any) => definitions.set(definition.name, definition), registerMessageRenderer: () => undefined,
    setActiveTools: (names: string[]) => { activeTools = [...names]; },
    sendMessage: (message: any, options: any) => {
      if (fixtureOptions.send) {
        fixtureOptions.send(message, options);
        return;
      }
      if (message.customType === "pi-actors-run-batch" && completionSendFailures > 0) {
        completionSendFailures -= 1;
        throw completionSendError;
      }
      sent.push({ message, options });
      if (message.customType === "pi-actors-run-batch") onCompletionSend?.();
    },
  } as never, root);
  extension.registerCoreTools();
  const active = staleContext(ownerId);
  let idle = false;
  active.context.isIdle = () => idle;
  active.context.hasPendingMessages = () => false;
  await extension.onSessionStart(active.context, newSession);
  extension.beforeAgentStart("fixture", [{ name: "actors", filePath: join(process.cwd(), "skills/actors/SKILL.md") }], active.context);
  const paths = directRunSessionPaths(root, ownerId)!;
  const seedDir = async (run: string, generation: string, terminal: boolean, pid = 999_999_999) => {
    const dir = join(paths.directory, run);
    if (!fs.existsSync(dir)) claimRunStateDirectory(dir, run);
    if (terminal) await writeFlatTerminalRun(ownerId, run, generation, dir);
    else await writeFile(join(dir, "run.json"), JSON.stringify({ createdAt: "2026-09-01T12:00:00.000Z", cwd: agentDir,
      delivery_owner_id: ownerId, ownerId, pid, run, run_instance_id: generation, state_dir: dir }));
    return dir;
  };
  return {
    root, ownerId, sent, extension, active,
    setActiveIdle: (value: boolean) => { idle = value; },
    notify: async (input: Record<string, unknown>) =>
      definitions.get("actors_notify").execute("notify", input, undefined, undefined, active.context),
    inspect: async (input: Record<string, unknown> = {}) =>
      definitions.get("actors_inspect").execute("inspect", input, undefined, undefined, active.context),
    stageBlockedCompletion: async (evidence: "conflict" | "unknown") => {
      const dir = await seedDir(`blocked-${evidence}`, `blocked-generation-${evidence}`, true);
      const boundary = extension.onTurnEnd(completedBoundary(), active.context)!;
      const entry = boundary.entries!.at(-1) as any;
      assert.equal(entry.customType, "pi-actors-run-batch");
      active.setSessionBranch(evidence === "conflict"
        ? [{ ...entry, id: "conflict-entry", parentId: null, content: `${entry.content}\nconflicting` }]
        : [{ type: "custom", id: "missing-parent", parentId: "unavailable" }]);
      return { dir, entry };
    },
    stageUrgentSteer: async (run: string, generation: string) => {
      const dir = await seedDir(run, generation, false, process.pid);
      appendRunTraceEvent(dir, { kind: "checkpoint.urgent", attention: "steer", summary: "Urgent checkpoint" });
      return dir;
    },
    pendingBatch: () => observeDirectRunDeliveryJournal(root, ownerId).journal.completion_batch,
  };
}

/** Controlled live PID without a Run fingerprint: parent teardown must refuse to signal it and record the refusal. */
function seedUnprovenRun(root: string, ownerId: string, run = "unproven-0"): string {
  const directory = join(directRunSessionPaths(root, ownerId)!.directory, run);
  if (!fs.existsSync(directory)) claimRunStateDirectory(directory, run);
  fs.writeFileSync(join(directory, "run.json"), JSON.stringify({ run, state_dir: directory, ownerId,
    run_instance_id: `generation-${ownerId}-${run}`, pid: process.pid }));
  return directory;
}
const teardownAttempts = (directory: string): Array<Record<string, unknown>> => fs.existsSync(join(directory, "trace.jsonl"))
  ? readTraceTail(directory).filter(event => event.kind === "run.parent_teardown").map(event => event.data as Record<string, unknown>) : [];
function refuseSignals(t: import("node:test").TestContext): void {
  const kill = process.kill;
  t.mock.method(process, "kill", (...args: Parameters<typeof process.kill>) => {
    assert.equal(args[1], 0, "controlled teardown must not signal an unproven process");
    return Reflect.apply(kill, process, args);
  });
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function captureFixtureDirectoryWatches(t: import("node:test").TestContext, root: string) {
  const original = fs.watch;
  const watches: { path: string; handle: FSWatcher; closed: Promise<void> }[] = [];
  const hook = t.mock.method(fs, "watch", (path: Parameters<typeof original>[0], ...args: unknown[]) => {
    const handle: FSWatcher = Reflect.apply(original, fs, [path, ...args]);
    if (String(path).startsWith(`${root}${sep}`))
      watches.push({ path: String(path), handle, closed: new Promise(resolve => handle.once("close", resolve)) });
    return handle;
  });
  syncBuiltinESMExports();
  const awaitClose = async (selected: typeof watches) => {
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([Promise.all(selected.map(entry => entry.closed)), new Promise((_, reject) => {
        timeout = setTimeout(() => reject(Error("SDK fixture did not observe watcher closure")), 2_000);
      })]);
    } finally { if (timeout) clearTimeout(timeout); }
  };
  return {
    watches, awaitClose,
    async moveFrame(source: string, target: string) {
      // A Windows native directory-watch handle prevents renaming the fixture's frame.
      // Close only those captured handles; leave the SDK lifetime and kernel fences armed.
      if (process.platform === "win32") {
        const selected = watches.filter(entry => entry.path === source || entry.path.startsWith(`${source}${sep}`));
        assert.ok(selected.some(entry => entry.path === source), "Expected an actual watch on the SDK-admitted frame");
        for (const entry of selected) entry.handle.close();
        await awaitClose(selected);
      }
      fs.renameSync(source, target);
    },
    restore() { try { hook.mock.restore(); } finally { syncBuiltinESMExports(); } },
  };
}
const extensionTempDir = join(agentDir, "tmp", "pi-actors");

async function writeTerminalRun(
  ownerId: string,
  run: string,
  runInstanceId: string,
  lineage?: {
    deliveryOwnerId: string;
    parent?: { run: string; runInstanceId: string; stateDir: string };
  },
  stateDir = join(extensionTempDir, "runs", run),
  flatNatural = false,
  terminalAt = "2026-09-01T12:01:00.000Z",
): Promise<string> {
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, "run.json"), JSON.stringify({
    createdAt: "2026-09-01T12:00:00.000Z",
    cwd: agentDir,
    ...(lineage
      ? {
          delivery_owner_id: lineage.deliveryOwnerId,
          ...(lineage.parent
            ? {
                delivery_parent: {
                  run: lineage.parent.run,
                  run_instance_id: lineage.parent.runInstanceId,
                  state_dir: lineage.parent.stateDir,
                },
              }
            : {}),
        }
      : {}),
    ownerId,
    pid: 999_999_999,
    run,
    run_instance_id: runInstanceId,
    state_dir: stateDir,
    ...(flatNatural ? { outcome_protocol: RUN_OUTCOME_PROTOCOL } : {}),
  }));
  await writeFile(join(stateDir, "steps.json"), JSON.stringify({
    status: "done",
    completed: 1,
    failures: [],
    updated_at: terminalAt,
  }));
  await writeFile(join(stateDir, "result.json"), JSON.stringify({
    code: 0,
    ...(flatNatural ? { completedAt: terminalAt, terminal_acceptance: "natural", run_instance_id: runInstanceId }
      : { completed_at: terminalAt }),
  }));
  await rm(join(stateDir, "terminal-handled.json"), { force: true });
  return stateDir;
}

// Canonical-shaped fixture data, not a producer publication or native settlement.
function writeFlatTerminalRun(ownerId: string, run: string, generation: string, dir: string, deliveryOwnerId = ownerId, terminalAt?: string) {
  return writeTerminalRun(ownerId, run, generation, { deliveryOwnerId }, dir, true, terminalAt);
}

// Independent overcharge for an unrendered bodyless v4 row; either location variant can fit within it.
function flatCompanionRowBound(run: string, directory: string): number {
  const quote = (value: string) => JSON.stringify(value).replace(/[\u007f-\u009f\u2028\u2029\ufffe\uffff]/gu,
    c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return Buffer.byteLength(`\nindex: 64\nrun: ${quote(run)}\nstate: "done"\nresult_state: "not captured"\n` +
    `run_files_omission:\n  reason: "packet_byte_limit"\n  shown: 0\n  omitted: 1\n  total: 1\n` +
    `files:\n  - root: ${quote(directory)}\n    entries:\n      - path: "result.json"\n`);
}

test("Flat watcher accelerates urgent delivery, while reconciliation recovers a revoked wake", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const root = await mkdtemp(join(agentDir, "flat-wake-"));
  const ownerId = "flat-wake-owner", active = staleContext(ownerId), replacement = staleContext("new-owner");
  const paths = directRunSessionPaths(root, ownerId)!;
  const run = "demo", dir = join(paths.directory, run);
  class FakeWatcher extends EventEmitter {
    closes = 0;
    readonly path: string;
    readonly wake: () => void;
    constructor(path: string, wake: () => void) { super(); this.path = path; this.wake = wake; }
    close() { this.closes++; }
  }
  const registrations: FakeWatcher[] = [];
  const harness = runtimeHarness({ notificationDelayMs: 5, deliveryDebounceMs: 5, directWatchPath(path, wake) {
    const watcher = new FakeWatcher(path, wake);
    registrations.push(watcher);
    return watcher as unknown as FSWatcher;
  } });
  const journal = () => observeDirectRunDeliveryJournal(root, ownerId).journal;
  let admitted = false, idle = false;
  active.context.isIdle = () => idle;
  await mkdir(paths.directory);
  claimRunStateDirectory(dir, run);
  await writeFlatTerminalRun(ownerId, run, "initial", dir);
  await writeFile(paths.deliveryPath, JSON.stringify({ schema: "run-delivery-v1", owner_id: ownerId, receipts: [], steers: [] }));
  harness.setActiveContext(active.context);
  harness.runtime.start(active.context, ownerId, { root, isCurrent: () => admitted });
  try {
    assert.equal(registrations.length, 0);
    admitted = true;
    harness.runtime.primeDirectAttention(active.context);
    assert.deepEqual(registrations.map(watcher => watcher.path), [paths.directory, dir]);
    const [parent, first] = registrations as [FakeWatcher, FakeWatcher];
    appendRunTraceEvent(dir, { kind: "checkpoint.now", attention: "steer", summary: "Reach Pi before completion" });
    first.wake();
    t.mock.timers.tick(4);
    assert.equal(harness.sendAttempts(), 0);
    t.mock.timers.tick(1);
    assert.equal(harness.sentMessages()[0]?.options.deliverAs, "steer", "watch wake did not require a reconciliation tick");
    assert.equal(journal().steers[0]?.phase, "queued");
    assert.equal(journal().completion_batch, undefined);
    harness.runtime.projectContext([harness.sentMessages()[0]!.message], active.context);
    assert.equal(journal().steers.length, 0);

    first.wake(); // Queue a wake under the original Run-slot observation.
    await writeFlatTerminalRun(ownerId, run, "new-generation", dir);
    idle = true;
    t.mock.timers.tick(10);
    assert.equal(harness.sendAttempts(), 1, "a delayed wake cannot be used after its slot observation changes");
    assert.equal(journal().completion_batch, undefined);
    harness.reconciliationInput().refreshWatcher(); harness.reconciliationInput().reconcile();
    assert.equal(first.closes, 1);
    assert.equal(registrations.at(-1)!.path, dir);
    t.mock.timers.tick(5);
    assert.equal(harness.sentMessages()[1]?.options.deliverAs, "followUp", "independent observation recovers the missed terminal wake");
    assert.equal(JSON.parse(await readFile(join(dir, "terminal-handled.json"), "utf8")).run_instance_id, "new-generation");
    assert.equal(journal().steers.length, 0, "the replacement generation does not inherit the old steer");

    parent.wake();
    harness.setActiveContext(replacement.context);
    harness.runtime.start(replacement.context, "new-owner", { root, isCurrent: () => true });
    for (const handle of registrations) { handle.wake(); handle.emit("error", new Error("late callback")); }
    t.mock.timers.tick(25);
    assert.ok(registrations.every(handle => handle.closes === 1));
    assert.equal(harness.sendAttempts(), 2);
    assert.deepEqual(harness.callbackFailures(), []);
  } finally { harness.runtime.close(); }
});

test("Flat ordinary attention primes retained Trace and fences separate visible and follow-up effects", async () => {
  const ownerId = "flat-attention-owner", active = staleContext(ownerId), next = staleContext(ownerId);
  const root = await mkdtemp(join(agentDir, "flat-attention-"));
  const paths = directRunSessionPaths(root, ownerId)!;
  let admitted = false;
  const harness = runtimeHarness();
  const notify = active.context.ui.notify;
  const refresh = () => harness.reconciliationInput().reconcile();
  const publish = (dir: string, summary: string, attention: "notify" | "followup" | "steer", kind = "checkpoint.note") =>
    appendRunTraceEvent(dir, { kind, summary, attention });
  await mkdir(paths.directory);
  const metadata = (run: string, stateDir: string, extra = {}) => ({ run, ownerId, delivery_owner_id: ownerId,
    state_dir: stateDir, run_instance_id: `generation-${run}`, ...extra });
  const seed = async (run: string, extra = {}) => {
    const dir = join(paths.directory, run);
    claimRunStateDirectory(dir, run);
    await writeFile(join(dir, "run.json"), JSON.stringify(metadata(run, dir, extra)));
    return dir;
  };
  const owned = await seed("owned"), silent = await seed("silent", { notification_policy: "silent" });
  const foreign = await seed("foreign", { ownerId: "not-the-owner" });
  const outboxOnly = await seed("outbox-only");
  const scoped = await seed("inherited", { delivery_parent: { run: "other", run_instance_id: "other-gen", state_dir: foreign } });
  publish(owned, "old checkpoint", "followup");
  harness.setActiveContext(active.context);
  harness.runtime.start(active.context, ownerId, { root, isCurrent: () => admitted });
  try {
    refresh();
    admitted = true;
    harness.runtime.primeDirectAttention(active.context);
    const event = publish(owned, "new follow-up", "followup");
    publish(owned, "new visible notice", "notify");
    publish(owned, "urgent is not an ordinary hint", "steer");
    publish(silent, "silent never sends", "followup");
    publish(foreign, "foreign never sends", "followup");
    publish(scoped, "inherited never sends", "followup");
    await writeFile(join(outboxOnly, "outbox.jsonl"), JSON.stringify({ attention: "notify", summary: "legacy never sends" }) + "\n");
    refresh(); refresh();
    const checkpoints = () => active.notifications().map(note => parseDocument(note.message).toJS().checkpoint);
    assert.deepEqual(checkpoints(), ["new follow-up", "new visible notice"]);
    assert.equal(harness.sendAttempts(), 1);
    const sent = harness.sentMessages()[0]!;
    assert.equal(sent.message.customType, "pi-actors-run-trace");
    assert.equal(sent.message.display, false);
    assert.equal(sent.message.content, active.notifications()[0]!.message);
    assert.equal(sent.message.details.id, event.id);
    assert.equal(sent.message.details.runInstanceId, "generation-owned");
    assert.equal(fs.existsSync(paths.deliveryPath), false, "transient attention does not depend on or bootstrap packet state");
    const fresh = await seed("first-event-after-arm");
    publish(fresh, "new Run first checkpoint", "notify");
    refresh();
    assert.deepEqual(checkpoints(), ["new follow-up", "new visible notice", "new Run first checkpoint"]);

    const malformed = publish(fresh, "private-prefix\ud800tail", "followup");
    refresh(); refresh();
    const unavailable = active.notifications()[3]!.message, selected = harness.sentMessages()[1]!.message;
    assert.deepEqual(parseDocument(unavailable).toJS(), { run: "first-event-after-arm", checkpoint: "[unavailable]", checkpoint_reason: "malformed_selected_text" });
    assert.doesNotMatch(unavailable, /private-prefix|tail|\\ud800|\ufffd/u);
    assert.equal(selected.content, unavailable); assert.equal(selected.display, false);
    assert.equal(selected.details.id, malformed.id); assert.equal(selected.details.summary, malformed.summary);

    await writeFile(join(owned, "run.json"), JSON.stringify(metadata("owned", owned, { run_instance_id: "replacement-generation" })));
    refresh();
    assert.deepEqual(checkpoints(), ["new follow-up", "new visible notice", "new Run first checkpoint", "[unavailable]"], "existing Trace at a replaced generation is primed, not replayed");
    active.context.ui.notify = (message: string, level: string) => {
      notify(message, level);
      if (!message.includes("replace after notify")) return;
      harness.setActiveContext(next.context);
      harness.runtime.start(next.context, ownerId, { root, isCurrent: () => true });
    };
    publish(owned, "replace after notify", "followup");
    const retiredLoop = harness.reconciliationInput();
    refresh();
    assert.deepEqual(checkpoints(), ["new follow-up", "new visible notice", "new Run first checkpoint", "[unavailable]", "replace after notify"]);
    assert.equal(harness.sendAttempts(), 2, "a visible effect does not authorize follow-up to a replacement lifetime");
    retiredLoop.reconcile();
    assert.equal(next.notifications().length, 0);
    assert.deepEqual(harness.callbackFailures(), []);
  } finally { harness.runtime.close(); }
});

for (const delivery of ["steer", "followUp"] as const) {
  for (const evidence of ["conflict", "unknown"] as const) {
    test(`pending Notify ${delivery} still delivers with ${evidence} completion evidence`, async (t) => {
      const fixture = await notifyExtensionFixture(`notify-blocked-${delivery}-${evidence}`);
      if (delivery === "followUp") t.mock.timers.enable({ apis: ["setTimeout"] });
      const prompt = `survive ${delivery} ${evidence}`;
      try {
        await fixture.stageBlockedCompletion(evidence);
        const receipt = await fixture.notify({ prompt, delivery, ...(delivery === "followUp" ? { delay: 3000 } : {}) });
        assert.equal(receipt.details.accepted, true);
        if (delivery === "steer") {
          const result = fixture.extension.onTurnEnd(completedBoundary(), fixture.active.context);
          assert.ok(result, "conflict/unknown completion evidence must not suppress pending steer");
          assert.equal(result.continue, true);
          const entry = result.entries!.at(-1) as any;
          assert.equal(entry.customType, "pi-actors-notify");
          assert.ok(entry.content.endsWith(prompt));
        } else {
          fixture.setActiveIdle(true);
          fixture.extension.onAgentSettled(fixture.active.context, false);
          t.mock.timers.tick(3000);
          assert.equal(fixture.sent.length, 1, "conflict/unknown completion evidence must not suppress pending followUp");
          assert.equal(fixture.sent[0]!.message.customType, "pi-actors-notify");
          assert.ok(fixture.sent[0]!.message.content.endsWith(prompt));
          assert.equal(fixture.sent[0]!.options.deliverAs, "followUp");
        }
        assert.equal(fixture.pendingBatch()?.phase, "pending", "blocked completion evidence remains pending");
        assert.equal(fixture.sent.some(item => item.message.customType === "pi-actors-run-batch"), false);
      } finally { fixture.extension.onSessionShutdown("quit", fixture.active.context); }
    });
  }
}

for (const evidence of ["conflict", "unknown"] as const) {
  test(`pending Notify countdown exposes bounded ${evidence} completion recovery diagnostic and clears after resolution`, async (t) => {
    const fixture = await notifyExtensionFixture(`notify-recovery-diagnostic-${evidence}`);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const { entry } = await fixture.stageBlockedCompletion(evidence);
      const batchId = fixture.pendingBatch()!.batch_id;
      const reason = evidence === "conflict" ? "conflicting session evidence" : "active session parent is unavailable";
      assert.equal((await fixture.notify({ prompt: "run alongside blocked completion", delivery: "followUp", delay: 3000 })).details.accepted, true);
      fixture.setActiveIdle(true);
      fixture.extension.onAgentSettled(fixture.active.context, false);
      const blocked = await fixture.inspect();
      assert.equal(blocked.details.notify.phase, "countdown");
      assert.ok(blocked.details.notify.remaining_ms > 2000 && blocked.details.notify.remaining_ms <= 3000);
      assert.deepEqual(blocked.details.completion_recovery, { batch: batchId, evidence, reason, notify_affected: false });
      assert.equal(blocked.details.completion_recovery.batch, batchId, "completion_recovery preserves the exact admitted batch id");
      assert.deepEqual(parseDocument(blocked.content[0].text).toJS(), blocked.details);
      assert.equal("completion_recovery" in (await fixture.inspect({ run: `blocked-${evidence}` })).details, false,
        "exact-name summary carries no list diagnostic");
      assert.equal(JSON.stringify(blocked).includes("run alongside blocked completion"), false);
      // Resolution: the exact admitted batch entry is now present, so the batch finalizes and the diagnostic clears.
      fixture.active.setSessionBranch([{ ...entry, id: "admitted-entry", parentId: null }]);
      fixture.extension.onAgentSettled(fixture.active.context, false);
      assert.equal(fixture.pendingBatch(), undefined, "the resolved batch is finalized");
      const resolved = await fixture.inspect();
      assert.equal("completion_recovery" in resolved.details, false, "live recovery observation clears on resolution");
      assert.equal(resolved.details.notify.phase, "countdown", "resolution does not discard the pending Notify");
      assert.equal(fixture.sent.some(item => item.message.customType === "pi-actors-notify"), false);
    } finally { fixture.extension.onSessionShutdown("quit", fixture.active.context); }
  });
}

for (const evidence of ["conflict", "unknown"] as const) {
  test(`pending Notify followUp wakes once alongside ${evidence} completion recovery and clears after resolution`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const ownerId = `notify-recovery-wake-${evidence}`;
    const fixture = await notifyExtensionFixture(ownerId);
    const prompt = `survive completion recovery ${evidence}`;
    try {
      const { entry } = await fixture.stageBlockedCompletion(evidence);
      const batchId = fixture.pendingBatch()!.batch_id;
      assert.equal((await fixture.notify({ prompt, delivery: "followUp", delay: 3000 })).details.accepted, true);
      fixture.setActiveIdle(true);
      assert.doesNotThrow(() => fixture.extension.onAgentSettled(fixture.active.context, false));
      const reason = evidence === "conflict" ? "conflicting session evidence" : "active session parent is unavailable";
      const blocked = await fixture.inspect();
      assert.deepEqual(blocked.details.completion_recovery, { batch: batchId, evidence, reason, notify_affected: false });
      const warnings = fixture.active.notifications().filter(item => item.message.includes('stage: "completion recovery"'));
      assert.equal(warnings.length, 1, "the live completion-recovery warning is delivered once");
      assert.equal(warnings[0]!.level, "warning");
      assert.ok(warnings[0]!.message.includes(`evidence: "${evidence}"`));
      assert.equal(fixture.pendingBatch()?.batch_id, batchId);
      assert.equal(fixture.pendingBatch()?.phase, "pending");
      t.mock.timers.tick(3000);
      const wakes = fixture.sent.filter(item => item.message.customType === "pi-actors-notify");
      assert.equal(wakes.length, 1, "blocked completion evidence allows exactly one followUp wake");
      assert.ok(wakes[0]!.message.content.endsWith(prompt));
      assert.equal(wakes[0]!.options.deliverAs, "followUp");
      assert.equal(fixture.sent.some(item => item.message.customType === "pi-actors-run-batch"), false);
      t.mock.timers.tick(60000);
      assert.equal(fixture.sent.length, 1, "the followUp wake is not repeated");
      assert.equal(fixture.active.notifications().filter(item => item.message.includes('stage: "completion recovery"')).length, 1);
      fixture.active.setSessionBranch([{ ...entry, id: "resolved-recovery-entry", parentId: null }]);
      assert.doesNotThrow(() => fixture.extension.onAgentSettled(fixture.active.context, false));
      assert.equal(fixture.pendingBatch(), undefined, "the resolved batch finalizes");
      const resolved = await fixture.inspect();
      assert.equal("completion_recovery" in resolved.details, false);
    } finally { fixture.extension.onSessionShutdown("quit", fixture.active.context); }
  });
}

test("completion_recovery drops a historical observation when the pending batch is gone", async () => {
  const ownerId = "notify-recovery-stale";
  const fixture = await notifyExtensionFixture(ownerId);
  try {
    await fixture.stageBlockedCompletion("conflict");
    fixture.setActiveIdle(true);
    fixture.extension.onAgentSettled(fixture.active.context, false);
    const blocked = await fixture.inspect();
    assert.equal(blocked.details.completion_recovery.evidence, "conflict");
    const batchId = blocked.details.completion_recovery.batch;
    const input = { batchId, ownerId, tempDir: fixture.root };
    assert.equal(advanceDirectRunCompletionBatch(input, { kind: "queued" }), true);
    assert.equal(advanceDirectRunCompletionBatch(input, { kind: "presented" }), true);
    assert.equal(advanceDirectRunCompletionBatch(input, { kind: "finalize" }), true);
    assert.equal(fixture.pendingBatch(), undefined);
    fixture.extension.onAgentSettled(fixture.active.context, false);
    const current = await fixture.inspect();
    assert.equal("completion_recovery" in current.details, false, "no pending batch cannot report a historical blockage");
  } finally { fixture.extension.onSessionShutdown("quit", fixture.active.context); }
});

for (const delivery of ["steer", "followUp"] as const) {
  test(`pending Notify ${delivery} yields to an actually delivered completion`, async (t) => {
    const fixture = await notifyExtensionFixture(`notify-completion-priority-${delivery}`);
    if (delivery === "followUp") t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const dir = join(directRunSessionPaths(fixture.root, `notify-completion-priority-${delivery}`)!.directory, "ready-completion");
      claimRunStateDirectory(dir, "ready-completion");
      await writeFlatTerminalRun(`notify-completion-priority-${delivery}`, "ready-completion", "ready-generation", dir);
      const receipt = await fixture.notify({ prompt: "yield to completion", delivery, ...(delivery === "followUp" ? { delay: 3000 } : {}) });
      assert.equal(receipt.details.accepted, true);
      fixture.setActiveIdle(true);
      fixture.extension.onAgentSettled(fixture.active.context, false);
      if (delivery === "steer") {
        assert.equal(fixture.sent.length, 1);
        assert.equal(fixture.sent[0]!.message.customType, "pi-actors-run-batch");
        fixture.setActiveIdle(false);
        const next = fixture.extension.onTurnEnd(completedBoundary(), fixture.active.context);
        assert.equal(next, undefined, "the delivered completion cleared the pending self-prompt");
      } else {
        assert.equal(fixture.sent.length, 1);
        assert.equal(fixture.sent[0]!.message.customType, "pi-actors-run-batch");
        t.mock.timers.tick(5000);
        assert.equal(fixture.sent.length, 1, "a deferred followUp starts no countdown during its completion turn");
        fixture.setActiveIdle(false);
        fixture.extension.onTurnEnd(completedBoundary(), fixture.active.context);
        fixture.setActiveIdle(true);
        fixture.extension.onAgentSettled(fixture.active.context, false);
        t.mock.timers.tick(2999);
        assert.equal(fixture.sent.length, 1, "full idle delay restarts after the completion turn settles");
        t.mock.timers.tick(1);
        assert.equal(fixture.sent.length, 2);
        assert.equal(fixture.sent[1]!.message.customType, "pi-actors-notify");
        t.mock.timers.tick(5000);
        assert.equal(fixture.sent.length, 2, "the deferred followUp wakes exactly once");
      }
    } finally { fixture.extension.onSessionShutdown("quit", fixture.active.context); }
  });
}

for (const delivery of ["steer", "followUp"] as const) {
  test(`pending Notify ${delivery} yields to an actually delivered Run steer`, async (t) => {
    const fixture = await notifyExtensionFixture(`notify-steer-priority-${delivery}`);
    if (delivery === "followUp") t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      refuseSignals(t);
      await fixture.stageUrgentSteer("priority-steer", `priority-generation-${delivery}`);
      const receipt = await fixture.notify({ prompt: "yield to Run steer", delivery, ...(delivery === "followUp" ? { delay: 3000 } : {}) });
      assert.equal(receipt.details.accepted, true);
      fixture.setActiveIdle(true);
      fixture.extension.onAgentSettled(fixture.active.context, false);
      if (delivery === "followUp") t.mock.timers.tick(3000);
      assert.equal(fixture.sent.length, 1);
      assert.equal(fixture.sent[0]!.message.customType, "pi-actors-run-steer");
      assert.equal(fixture.sent[0]!.options.deliverAs, "steer");
      fixture.extension.onContext([fixture.sent[0]!.message], fixture.active.context);
      fixture.setActiveIdle(false);
      const probe = await fixture.notify({ prompt: "probe", delivery: "steer" });
      assert.equal(probe.details.replaced, false, "the delivered Run steer cleared the pending self-prompt");
    } finally { fixture.extension.onSessionShutdown("quit", fixture.active.context); }
  });
}

test("pending Notify followUp survives an uncertain failed Run steer send without steer replay", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ownerId = "notify-uncertain-steer-send";
  const sent: Array<{ message: any; options: any }> = [];
  let steerSends = 0, deliveryPath = "";
  const failure = new Error("controlled steer send throw");
  const fixture = await notifyExtensionFixture(ownerId, {
    send(message, options) {
      if (message.customType === "pi-actors-run-steer") {
        steerSends++;
        const raw = fs.readFileSync(deliveryPath, "utf8");
        // Change the observed journal leaf while the send is in flight so its failure transition cannot commit.
        fs.writeFileSync(deliveryPath, JSON.stringify(JSON.parse(raw), null, 4) + "\n");
        throw failure;
      }
      sent.push({ message, options });
    },
  });
  deliveryPath = directRunSessionPaths(fixture.root, ownerId)!.deliveryPath;
  try {
    refuseSignals(t);
    await fixture.stageUrgentSteer("uncertain-steer", "uncertain-steer-generation");
    const receipt = await fixture.notify({ prompt: "survive uncertain steer", delivery: "followUp", delay: 3000 });
    assert.equal(receipt.details.accepted, true);
    fixture.setActiveIdle(true);
    fixture.extension.onAgentSettled(fixture.active.context, false);
    assert.equal(steerSends, 1, "the steer send was attempted once");
    assert.equal(sent.length, 0, "no self-prompt was sent at settlement");
    assert.equal(observeDirectRunDeliveryJournal(fixture.root, ownerId).journal.steers[0]?.phase, "pending",
      "a failed failure transition leaves the steer pending");
    t.mock.timers.tick(3000);
    assert.equal(steerSends, 1, "the uncertain steer send is never replayed");
    assert.equal(sent.length, 1, "an uncertain steer send cannot suppress the pending followUp");
    assert.equal(sent[0]!.message.customType, "pi-actors-notify");
    assert.ok(sent[0]!.message.content.endsWith("survive uncertain steer"));
  } finally { fixture.extension.onSessionShutdown("quit", fixture.active.context); }
});

for (const phase of ["pending-exact", "queued-exact", "presented-exact"] as const) {
  test(`old recovered completion (${phase}) finalizes without suppressing a pending Notify followUp`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const ownerId = `notify-recovered-completion-${phase}`;
    const fixture = await notifyExtensionFixture(ownerId);
    try {
      const dir = join(directRunSessionPaths(fixture.root, ownerId)!.directory, `recovered-${phase}`);
      claimRunStateDirectory(dir, `recovered-${phase}`);
      await writeFlatTerminalRun(ownerId, `recovered-${phase}`, `recovered-generation-${phase}`, dir);
      const proposed = fixture.extension.onTurnEnd(completedBoundary(), fixture.active.context);
      assert.ok(proposed);
      const entry = proposed.entries!.at(-1) as any;
      assert.equal(entry.customType, "pi-actors-run-batch");
      fixture.active.setSessionBranch([{ ...entry, id: "recovered-exact", parentId: null }]);
      if (phase !== "pending-exact") {
        const batch = observeDirectRunDeliveryJournal(fixture.root, ownerId).journal.completion_batch!;
        assert.equal(advanceDirectRunCompletionBatch({ batchId: batch.batch_id, ownerId, tempDir: fixture.root }, { kind: "queued" }, () => true), true);
        if (phase === "presented-exact") {
          assert.equal(advanceDirectRunCompletionBatch({ batchId: batch.batch_id, ownerId, tempDir: fixture.root }, { kind: "presented" }, () => true), true);
        }
      }
      const receipt = await fixture.notify({ prompt: "survive old completion", delivery: "followUp", delay: 3000 });
      assert.equal(receipt.details.accepted, true);
      fixture.setActiveIdle(true);
      fixture.extension.onAgentSettled(fixture.active.context, false);
      assert.equal(fixture.sent.length, 0, "old completion recovery sends no completion in this event");
      assert.equal(fixture.pendingBatch(), undefined, "the recovered batch still finalizes without replay");
      t.mock.timers.tick(3000);
      assert.equal(fixture.sent.length, 1, "old recovery finalization is not same-event priority delivery");
      assert.equal(fixture.sent[0]!.message.customType, "pi-actors-notify");
      assert.ok(fixture.sent[0]!.message.content.endsWith("survive old completion"));
    } finally { fixture.extension.onSessionShutdown("quit", fixture.active.context); }
  });
}

test("failed recovered-batch acceptance cannot suppress a pending Notify followUp", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ownerId = "notify-recovered-accept-fails";
  const fixture = await notifyExtensionFixture(ownerId);
  const paths = directRunSessionPaths(fixture.root, ownerId)!;
  try {
    const dir = join(paths.directory, "accept-fails");
    claimRunStateDirectory(dir, "accept-fails");
    await writeFlatTerminalRun(ownerId, "accept-fails", "accept-fails-generation", dir);
    const proposed = fixture.extension.onTurnEnd(completedBoundary(), fixture.active.context)!;
    const entry = proposed.entries!.at(-1) as any;
    fixture.active.setSessionBranch([{ ...entry, id: "accept-fails-exact", parentId: null }]);
    const receipt = await fixture.notify({ prompt: "survive failed acceptance", delivery: "followUp", delay: 3000 });
    assert.equal(receipt.details.accepted, true);
    let sabotaged = 0;
    const rename = fs.renameSync;
    const hook = t.mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => {
      const result = Reflect.apply(rename, fs, args);
      if (String(args[1]) === paths.deliveryPath) {
        const journal = JSON.parse(fs.readFileSync(paths.deliveryPath, "utf8"));
        if (journal.completion_batch?.phase === "queued") {
          journal.completion_batch.phase = "pending";
          delete journal.completion_batch.queued_at;
          fs.writeFileSync(paths.deliveryPath, JSON.stringify(journal, null, 2) + "\n");
          sabotaged++;
        }
      }
      return result;
    });
    syncBuiltinESMExports();
    try {
      fixture.setActiveIdle(true);
      fixture.extension.onAgentSettled(fixture.active.context, false);
    } finally { hook.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(sabotaged, 1);
    assert.equal(fixture.pendingBatch()?.phase, "pending");
    assert.equal(fixture.sent.length, 0);
    t.mock.timers.tick(3000);
    assert.equal(fixture.sent.length, 1, "a failed acceptDirectBatch cannot count as delivered");
    assert.equal(fixture.sent[0]!.message.customType, "pi-actors-notify");
  } finally { fixture.extension.onSessionShutdown("quit", fixture.active.context); }
});

for (const mode of ["unselected-ready", "captured-pending"] as const) {
  test(`deferred idle completion flush preserves a pending Notify followUp (${mode})`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const ownerId = `notify-deferred-idle-${mode}`;
    const fixture = await notifyExtensionFixture(ownerId);
    try {
      const dir = join(directRunSessionPaths(fixture.root, ownerId)!.directory, "deferred-run");
      claimRunStateDirectory(dir, "deferred-run");
      await writeFlatTerminalRun(ownerId, "deferred-run", "deferred-generation", dir);
      if (mode === "captured-pending") {
        assert.ok(fixture.extension.onTurnEnd(completedBoundary(), fixture.active.context));
        assert.equal(fixture.pendingBatch()?.phase, "pending");
      }
      const receipt = await fixture.notify({ prompt: "survive deferred idle", delivery: "followUp", delay: 3000 });
      assert.equal(receipt.details.accepted, true);
      fixture.extension.onAgentSettled(fixture.active.context, false);
      assert.equal(fixture.sent.length, 0);
      assert.equal(mode === "captured-pending" ? fixture.pendingBatch()?.phase : fixture.pendingBatch(), mode === "captured-pending" ? "pending" : undefined);
      const probe = await fixture.notify({ prompt: "probe", delivery: "steer" });
      assert.equal(probe.details.replaced, true, "deferred completion flush must leave the pending followUp alive");
      t.mock.timers.tick(3000);
      assert.equal(fixture.sent.length, 0, "no completion or self-prompt is sent while still busy");
    } finally { fixture.extension.onSessionShutdown("quit", fixture.active.context); }
  });
}

for (const delivery of ["steer", "followUp"] as const) {
  for (const evidence of ["conflict", "unknown"] as const) {
    test(`pending Notify ${delivery} survives ${evidence} Run steer evidence without send or replay`, async (t) => {
      if (delivery === "followUp") t.mock.timers.enable({ apis: ["setTimeout"] });
      const ownerId = `notify-steer-evidence-${delivery}-${evidence}`;
      const fixture = await notifyExtensionFixture(ownerId);
      try {
        const run = `evidence-run-${delivery}-${evidence}`, generation = `evidence-generation-${delivery}-${evidence}`;
        refuseSignals(t);
        const dir = await fixture.stageUrgentSteer(run, generation);
        const event = readTraceTail(dir).find(item => item.kind === "checkpoint.urgent")!;
        const steerId = getRunSteerDeliveryId({ stateDir: dir, runInstanceId: generation, eventId: event.id });
        fixture.active.setSessionBranch(evidence === "conflict"
          ? [{ type: "custom_message", customType: "pi-actors-run-steer", content: "conflicting retained steer", id: "conflict-steer", parentId: null,
              details: { pi_actors_delivery: { kind: "urgent_steer", event_id: event.id, steer_id: steerId } } }]
          : [{ type: "custom_message", customType: "pi-actors-run-steer", id: "unknown-steer", parentId: null }]);
        fixture.extension.onAgentSettled(fixture.active.context, false);
        assert.equal(observeDirectRunDeliveryJournal(fixture.root, ownerId).journal.steers[0]?.phase, "pending");
        assert.equal(fixture.sent.length, 0, "conflict/unknown evidence prevents the steer send");
        const receipt = await fixture.notify({ prompt: `survive ${delivery} ${evidence}`, delivery, ...(delivery === "followUp" ? { delay: 3000 } : {}) });
        assert.equal(receipt.details.accepted, true);
        if (delivery === "steer") {
          const result = fixture.extension.onTurnEnd(completedBoundary(), fixture.active.context);
          assert.ok(result, "conflict/unknown steer evidence must not suppress a pending steer self-prompt");
          assert.equal(result.continue, true);
          assert.equal((result.entries!.at(-1) as any).customType, "pi-actors-notify");
        } else {
          fixture.setActiveIdle(true);
          fixture.extension.onAgentSettled(fixture.active.context, false);
          t.mock.timers.tick(3000);
          assert.equal(fixture.sent.length, 1, "conflict/unknown steer evidence must not suppress the pending followUp");
          assert.equal(fixture.sent[0]!.message.customType, "pi-actors-notify");
        }
        assert.equal(fixture.sent.some(item => item.message.customType === "pi-actors-run-steer"), false);
        assert.equal(observeDirectRunDeliveryJournal(fixture.root, ownerId).journal.steers[0]?.phase, "pending");
      } finally { fixture.extension.onSessionShutdown("quit", fixture.active.context); }
    });
  }
}

test("old recovered queued Run steer does not suppress a new Notify followUp or replay", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ownerId = "notify-recovered-queued-steer";
  const fixture = await notifyExtensionFixture(ownerId);
  try {
    refuseSignals(t);
    await fixture.stageUrgentSteer("queued-steer", "queued-generation");
    fixture.extension.onAgentSettled(fixture.active.context, false);
    assert.equal(fixture.sent.length, 1);
    assert.equal(fixture.sent[0]!.message.customType, "pi-actors-run-steer");
    assert.equal(observeDirectRunDeliveryJournal(fixture.root, ownerId).journal.steers[0]?.phase, "queued");
    const receipt = await fixture.notify({ prompt: "survive recovered queued steer", delivery: "followUp", delay: 3000 });
    assert.equal(receipt.details.accepted, true);
    fixture.setActiveIdle(true);
    fixture.extension.onAgentSettled(fixture.active.context, false);
    assert.equal(fixture.sent.filter(item => item.message.customType === "pi-actors-run-steer").length, 1, "queued steer is never replayed");
    t.mock.timers.tick(3000);
    assert.equal(fixture.sent.filter(item => item.message.customType === "pi-actors-run-steer").length, 1);
    const selfPrompts = fixture.sent.filter(item => item.message.customType === "pi-actors-notify");
    assert.equal(selfPrompts.length, 1, "old queued steer recovery is not same-event priority delivery");
    assert.ok(selfPrompts[0]!.message.content.endsWith("survive recovered queued steer"));
  } finally { fixture.extension.onSessionShutdown("quit", fixture.active.context); }
});

test("old presented Run steer recovery failure does not suppress a new Notify followUp or replay", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ownerId = "notify-recovered-presented-steer";
  const fixture = await notifyExtensionFixture(ownerId);
  try {
    refuseSignals(t);
    const dir = await fixture.stageUrgentSteer("presented-steer", "presented-generation");
    fixture.extension.onAgentSettled(fixture.active.context, false);
    assert.equal(fixture.sent.length, 1);
    const steerId = observeDirectRunDeliveryJournal(fixture.root, ownerId).journal.steers[0]!.steer_id;
    assert.equal(advanceDirectRunSteer({ ownerId, tempDir: fixture.root, steerId }, { kind: "presented" }, () => true), true);
    const receipt = await fixture.notify({ prompt: "survive recovered presented steer", delivery: "followUp", delay: 3000 });
    assert.equal(receipt.details.accepted, true);
    const tracePath = join(dir, "trace.jsonl"), write = fs.writeFileSync;
    let markerFaults = 0;
    fs.writeFileSync = ((target, ...args) => {
      if (String(target).startsWith(`${tracePath}.`) && String(target).endsWith(".tmp")) {
        markerFaults++;
        throw Object.assign(new Error("controlled presentation marker fault"), { code: "EIO" });
      }
      return Reflect.apply(write, fs, [target, ...args]);
    }) as typeof fs.writeFileSync;
    syncBuiltinESMExports();
    try {
      fixture.setActiveIdle(true);
      fixture.extension.onAgentSettled(fixture.active.context, false);
    } finally { fs.writeFileSync = write; syncBuiltinESMExports(); }
    assert.ok(markerFaults >= 1);
    assert.equal(observeDirectRunDeliveryJournal(fixture.root, ownerId).journal.steers[0]?.phase, "presented");
    assert.equal(fixture.sent.filter(item => item.message.customType === "pi-actors-run-steer").length, 1, "presented recovery is not replayed");
    t.mock.timers.tick(3000);
    assert.equal(fixture.sent.filter(item => item.message.customType === "pi-actors-run-steer").length, 1);
    const selfPrompts = fixture.sent.filter(item => item.message.customType === "pi-actors-notify");
    assert.equal(selfPrompts.length, 1, "old presented recovery failure is not same-event priority delivery");
    assert.ok(selfPrompts[0]!.message.content.endsWith("survive recovered presented steer"));
  } finally { fixture.extension.onSessionShutdown("quit", fixture.active.context); }
});

test("pending Notify followUp survives a throwing completion send without self-prompt uncertainty", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const watch = t.mock.method(fs, "watch", () => ({ on: () => undefined, close: () => undefined }) as unknown as FSWatcher);
  syncBuiltinESMExports();
  const ownerId = "notify-failed-completion-send";
  let fixture: Awaited<ReturnType<typeof notifyExtensionFixture>> | undefined;
  try {
    fixture = await notifyExtensionFixture(ownerId, { failCompletionSends: 1 });
    const receipt = await fixture.notify({ prompt: "survive failed completion", delivery: "followUp", delay: 3000 });
    assert.equal(receipt.details.accepted, true);
    fixture.setActiveIdle(true);
    fixture.extension.onAgentSettled(fixture.active.context, false);
    const dir = join(directRunSessionPaths(fixture.root, ownerId)!.directory, "failed-completion");
    claimRunStateDirectory(dir, "failed-completion");
    await writeFlatTerminalRun(ownerId, "failed-completion", "failed-generation", dir);
    t.mock.timers.tick(3000);
    const batch = fixture.pendingBatch();
    assert.equal(batch?.phase, "pending", "completion send failure remains durably recorded");
    assert.equal(batch?.attempts, 1);
    assert.match(batch?.last_error ?? "", /simulated completion send failure/);
    assert.equal(fixture.sent.length, 1);
    assert.equal(fixture.sent[0]!.message.customType, "pi-actors-notify");
    assert.ok(fixture.sent[0]!.message.content.endsWith("survive failed completion"));
    assert.equal(fixture.sent.some(item => item.message.customType === "pi-actors-run-batch"), false);
    assert.equal(fixture.active.notifications().some(item => item.message.includes('event: "self-prompt"')), false,
      "a failed completion send is not an uncertain self-prompt send");
  } finally {
    fixture?.extension.onSessionShutdown("quit", fixture.active.context);
    watch.mock.restore();
    syncBuiltinESMExports();
  }
});

test("pending Notify followUp is suppressed when completion send is followed by a bookkeeping fault", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const watch = t.mock.method(fs, "watch", () => ({ on: () => undefined, close: () => undefined }) as unknown as FSWatcher);
  const ownerId = "notify-completion-bookkeeping-fault";
  const recordError = new Error("simulated completion acceptance failure", { cause: new Error("original acceptance cause") });
  let fixture: Awaited<ReturnType<typeof notifyExtensionFixture>> | undefined;
  let deliveryPath = "";
  let failDeliveryWrite = false;
  const rename = fs.renameSync;
  const renameHook = t.mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => {
    if (failDeliveryWrite && String(args[1]) === deliveryPath) throw recordError;
    return Reflect.apply(rename, fs, args);
  });
  syncBuiltinESMExports();
  try {
    fixture = await notifyExtensionFixture(ownerId, { onCompletionSend: () => { failDeliveryWrite = true; } });
    deliveryPath = directRunSessionPaths(fixture.root, ownerId)!.deliveryPath;
    const receipt = await fixture.notify({ prompt: "must not send after completion", delivery: "followUp", delay: 3000 });
    assert.equal(receipt.details.accepted, true);
    fixture.setActiveIdle(true);
    fixture.extension.onAgentSettled(fixture.active.context, false);
    const dir = join(directRunSessionPaths(fixture.root, ownerId)!.directory, "bookkeeping-fault");
    claimRunStateDirectory(dir, "bookkeeping-fault");
    await writeFlatTerminalRun(ownerId, "bookkeeping-fault", "bookkeeping-generation", dir);
    t.mock.timers.tick(3000);
    failDeliveryWrite = false;
    assert.equal(fixture.sent.filter(item => item.message.customType === "pi-actors-run-batch").length, 1);
    assert.equal(fixture.sent.some(item => item.message.customType === "pi-actors-notify"), false,
      "the completion was already sent before its bookkeeping failed");
    assert.equal(fixture.pendingBatch()?.phase, "pending");
    const notices = fixture.active.notifications();
    const notice = notices.find(item => item.message.includes('stage: "pre-delivery"'));
    assert.ok(notice, "the post-send bookkeeping fault is surfaced as a fixed pre-delivery diagnostic");
    assert.ok(notice.message.includes('result: "suppressed; no self-prompt sent"'));
    assert.equal(notice.message.includes(recordError.message), false, "private fault text is not exposed");
    assert.equal(notice.message.includes("original acceptance cause"), false);
    assert.equal(notices.some(item => item.message.includes('stage: "send"')), false);
    t.mock.timers.tick(10000);
    assert.equal(fixture.sent.filter(item => item.message.customType === "pi-actors-run-batch").length, 1, "no automatic replay");
    assert.equal(fixture.sent.some(item => item.message.customType === "pi-actors-notify"), false);
  } finally {
    failDeliveryWrite = false;
    renameHook.mock.restore();
    fixture?.extension.onSessionShutdown("quit", fixture.active.context);
    watch.mock.restore();
    syncBuiltinESMExports();
  }
});

test("pending Notify followUp reports a fixed safe pre-delivery fault and never sends", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const watch = t.mock.method(fs, "watch", () => ({ on: () => undefined, close: () => undefined }) as unknown as FSWatcher);
  syncBuiltinESMExports();
  const ownerId = "notify-higher-priority-fault";
  let fixture: Awaited<ReturnType<typeof notifyExtensionFixture>> | undefined;
  try {
    fixture = await notifyExtensionFixture(ownerId);
    const receipt = await fixture.notify({ prompt: "must not send after priority fault", delivery: "followUp", delay: 3000 });
    assert.equal(receipt.details.accepted, true);
    fixture.setActiveIdle(true);
    fixture.extension.onAgentSettled(fixture.active.context, false);
    const dir = join(directRunSessionPaths(fixture.root, ownerId)!.directory, "priority-fault-run");
    claimRunStateDirectory(dir, "priority-fault-run");
    await writeFlatTerminalRun(ownerId, "priority-fault-run", "priority-fault-generation", dir);
    const cause = new Error("unrelated higher-priority cause");
    const fault = new Error("simulated higher-priority selection fault", { cause });
    let idleCalls = 0;
    const originalIsIdle = fixture.active.context.isIdle;
    fixture.active.context.isIdle = () => {
      idleCalls += 1;
      if (idleCalls === 1) return true;
      throw fault;
    };
    t.mock.timers.tick(3000);
    fixture.active.context.isIdle = originalIsIdle;
    assert.equal(idleCalls, 2, "the self-prompt guard runs before the higher-priority lookup");
    assert.equal(fixture.sent.length, 0, "neither the completion nor the self-prompt is sent");
    const notices = fixture.active.notifications();
    const notice = notices.find(item => item.message.includes('stage: "pre-delivery"'));
    assert.ok(notice, "the unrelated higher-priority fault is surfaced safely");
    assert.ok(notice.message.includes('result: "suppressed; no self-prompt sent"'));
    assert.equal(notice.message.includes(fault.message), false, "private fault text is not exposed");
    assert.equal(notice.message.includes(cause.message), false, "private cause text is not exposed");
    assert.equal(notices.some(item => item.message.includes('stage: "send"')), false);
    t.mock.timers.tick(10000);
    assert.equal(fixture.sent.length, 0, "no automatic replay");
  } finally {
    fixture?.extension.onSessionShutdown("quit", fixture.active.context);
    watch.mock.restore();
    syncBuiltinESMExports();
  }
});

test("pending Notify followUp predicate fault before send is not reported as send uncertainty", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const watch = t.mock.method(fs, "watch", () => ({ on: () => undefined, close: () => undefined }) as unknown as FSWatcher);
  syncBuiltinESMExports();
  const ownerId = "notify-predicate-fault";
  let fixture: Awaited<ReturnType<typeof notifyExtensionFixture>> | undefined;
  try {
    fixture = await notifyExtensionFixture(ownerId);
    const receipt = await fixture.notify({ prompt: "must not send after predicate fault", delivery: "followUp", delay: 3000 });
    assert.equal(receipt.details.accepted, true);
    fixture.setActiveIdle(true);
    fixture.extension.onAgentSettled(fixture.active.context, false);
    const cause = new Error("original predicate cause");
    const fault = new Error("simulated hasPendingMessages fault", { cause });
    let throwPredicate = false;
    fixture.active.context.hasPendingMessages = () => {
      if (throwPredicate) throw fault;
      return false;
    };
    throwPredicate = true;
    t.mock.timers.tick(3000);
    throwPredicate = false;
    assert.equal(fixture.sent.length, 0);
    const notices = fixture.active.notifications();
    const notice = notices.find(item => item.message.includes('stage: "pre-delivery"'));
    assert.ok(notice, "the predicate fault is surfaced safely");
    assert.ok(notice.message.includes('result: "suppressed; no self-prompt sent"'));
    assert.equal(notice.message.includes(fault.message), false, "private fault text is not exposed");
    assert.equal(notice.message.includes(cause.message), false, "private cause text is not exposed");
    assert.equal(notices.some(item => item.message.includes('stage: "send"')), false);
    t.mock.timers.tick(10000);
    assert.equal(fixture.sent.length, 0, "no automatic replay");
  } finally {
    fixture?.extension.onSessionShutdown("quit", fixture.active.context);
    watch.mock.restore();
    syncBuiltinESMExports();
  }
});

test("active completion priority follows exact accepted context, not a draft proposal or old recovery", async () => {
  const ownerId = "notify-active-priority-evidence", flat = await flatSession(ownerId), active = staleContext(ownerId);
  active.context.isIdle = () => false;
  const kinds: string[] = [], harness = runtimeHarness({ onPriorityDelivery: kind => kinds.push(kind) });
  flat.start(harness, active.context);
  try {
    const stateDir = await flat.terminal("draft-priority", "draft-generation");
    const draft = harness.runtime.onTurnEnd(completedBoundary(), active.context)!;
    assert.ok(draft);
    assert.deepEqual(kinds, [], "returning a boundary draft does not establish accepted priority");
    const entry = draft.entries![0] as any;
    active.setSessionBranch([{ ...entry, id: "committed", parentId: null }]);
    harness.runtime.projectContext(draft.entries!, active.context);
    assert.deepEqual(kinds, ["completion"], "exact accepted context proves fresh priority once");
    assert.equal(flat.journal().completion_batch, undefined);
    assert.equal(handledGeneration(stateDir), "draft-generation");
    harness.runtime.projectContext(draft.entries!, active.context);
    assert.deepEqual(kinds, ["completion"], "repeat context cannot replay priority");
  } finally { harness.runtime.close(); }
});

test("historical pending completion does not claim fresh priority after a new runtime lifetime", async () => {
  const ownerId = "notify-historical-pending", flat = await flatSession(ownerId);
  const firstActive = staleContext(ownerId), secondActive = staleContext(ownerId);
  firstActive.context.isIdle = () => false;
  secondActive.context.isIdle = () => false;
  const firstHarness = runtimeHarness();
  flat.start(firstHarness, firstActive.context);
  let entry: any;
  try {
    const stateDir = await flat.terminal("historical-pending", "historical-generation");
    const draft = firstHarness.runtime.onTurnEnd(completedBoundary(), firstActive.context)!;
    assert.ok(draft);
    entry = draft.entries![0];
    assert.equal(flat.journal().completion_batch?.phase, "pending");
    assert.equal(fs.existsSync(join(stateDir, "terminal-handled.json")), false);
  } finally { firstHarness.runtime.close(); }
  const kinds: string[] = [], secondHarness = runtimeHarness({ onPriorityDelivery: kind => kinds.push(kind) });
  secondActive.setSessionBranch([{ ...entry, id: "historical-committed", parentId: null }]);
  flat.start(secondHarness, secondActive.context);
  try {
    secondHarness.runtime.projectContext([entry], secondActive.context);
    assert.deepEqual(kinds, [], "a pending batch from an earlier lifetime is recovery, not fresh priority");
    assert.equal(flat.journal().completion_batch, undefined);
    assert.equal(handledGeneration(flat.directory("historical-pending")), "historical-generation");
    secondHarness.runtime.projectContext([entry], secondActive.context);
    assert.deepEqual(kinds, [], "repeat context after historical recovery cannot replay priority");
  } finally { secondHarness.runtime.close(); }
});

test("rejected active completion proposal does not claim priority or finalize the batch", async () => {
  const ownerId = "notify-rejected-draft", flat = await flatSession(ownerId), active = staleContext(ownerId);
  active.context.isIdle = () => false;
  const kinds: string[] = [], harness = runtimeHarness({ onPriorityDelivery: kind => kinds.push(kind) });
  flat.start(harness, active.context);
  try {
    await flat.terminal("rejected-draft", "rejected-generation");
    const draft = harness.runtime.onTurnEnd(completedBoundary(), active.context)!;
    assert.ok(draft);
    const entry = draft.entries![0] as any;
    const rejected = { ...entry, id: "rejected", parentId: null, content: `${entry.content}\nconflicting` };
    const projected = harness.runtime.projectContext([rejected], active.context);
    assert.equal(projected.some(message => (message as any)?.customType === "pi-actors-run-batch"), false);
    assert.deepEqual(kinds, [], "a rejected draft gives no priority delivery");
    assert.equal(flat.journal().completion_batch?.phase, "pending");
    assert.equal(fs.existsSync(join(flat.directory("rejected-draft"), "terminal-handled.json")), false);
  } finally { harness.runtime.close(); }
});

test("discarded active completion proposal does not defer pending Notify", async (t) => {
  const ownerId = "notify-discarded-proposal";
  const fixture = await notifyExtensionFixture(ownerId);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const paths = directRunSessionPaths(fixture.root, ownerId)!;
    const dir = join(paths.directory, "discarded-proposal");
    claimRunStateDirectory(dir, "discarded-proposal");
    await writeFlatTerminalRun(ownerId, "discarded-proposal", "discarded-generation", dir);
    const receipt = await fixture.notify({ prompt: "survive discarded proposal", delivery: "followUp", delay: 3000 });
    assert.equal(receipt.details.accepted, true);
    const draft = fixture.extension.onTurnEnd(completedBoundary(), fixture.active.context)!;
    const entry = draft.entries!.at(-1) as any;
    // Host replaces the proposed draft chain, leaving conflicting evidence and no completion delivery.
    fixture.active.setSessionBranch([{ ...entry, id: "replaced", parentId: null, content: `${entry.content}\nconflicting` }]);
    fixture.setActiveIdle(true);
    fixture.extension.onAgentSettled(fixture.active.context, false);
    t.mock.timers.tick(3000);
    assert.equal(fixture.sent.length, 1, "discarded proposal must not defer or consume pending Notify");
    assert.equal(fixture.sent[0]!.message.customType, "pi-actors-notify");
    assert.equal(fixture.pendingBatch()?.phase, "pending", "blocked completion remains pending");
  } finally { fixture.extension.onSessionShutdown("quit", fixture.active.context); }
});

test("old committed completion recovery does not consume pending Notify as fresh priority", async (t) => {
  const ownerId = "notify-old-recovery";
  const fixture = await notifyExtensionFixture(ownerId);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const paths = directRunSessionPaths(fixture.root, ownerId)!;
    const dir = join(paths.directory, "old-recovery");
    claimRunStateDirectory(dir, "old-recovery");
    await writeFlatTerminalRun(ownerId, "old-recovery", "old-generation", dir);
    const receipt = await fixture.notify({ prompt: "survive old recovery", delivery: "followUp", delay: 3000 });
    assert.equal(receipt.details.accepted, true);
    const draft = fixture.extension.onTurnEnd(completedBoundary(), fixture.active.context)!;
    const entry = draft.entries!.at(-1) as any;
    fixture.active.setSessionBranch([{ ...entry, id: "old-committed", parentId: null }]);
    fixture.setActiveIdle(true);
    fixture.extension.onAgentSettled(fixture.active.context, false);
    t.mock.timers.tick(3000);
    assert.equal(fixture.sent.length, 1, "old committed evidence finalizes the batch without consuming pending Notify");
    assert.equal(fixture.sent[0]!.message.customType, "pi-actors-notify");
    assert.equal(fixture.pendingBatch(), undefined);
  } finally { fixture.extension.onSessionShutdown("quit", fixture.active.context); }
});

for (const recovery of ["queued", "ack", "finalize"] as const) {
  test(`old ${recovery} completion recovery finalizes without notifying a newer Notify`, async () => {
    const ownerId = `notify-old-${recovery}-recovery`;
    const fixture = await notifyExtensionFixture(ownerId);
    try {
      const paths = directRunSessionPaths(fixture.root, ownerId)!;
      const run = `old-${recovery}`, generation = `old-${recovery}-generation`;
      const dir = join(paths.directory, run);
      claimRunStateDirectory(dir, run);
      await writeFlatTerminalRun(ownerId, run, generation, dir);
      const draft = fixture.extension.onTurnEnd(completedBoundary(), fixture.active.context)!;
      const entry = draft.entries!.at(-1) as any;
      fixture.active.setSessionBranch([{ ...entry, id: `old-${recovery}-committed`, parentId: null }]);
      const write = fs.writeFileSync;
      let failed = 0, deliveryWrites = 0;
      fs.writeFileSync = ((target, ...args) => {
        const path = String(target), content = typeof args[0] === "string" ? args[0] : "";
        const deliveryStage = path.startsWith(`${paths.deliveryPath}.`) && path.endsWith(".tmp");
        if (deliveryStage) deliveryWrites += 1;
        const fail = recovery === "queued"
          ? deliveryStage && content.includes('"phase": "presented"')
          : recovery === "ack"
            ? path.startsWith(`${join(dir, "terminal-handled.json")}.`) && path.endsWith(".tmp")
            : deliveryStage && deliveryWrites === 3;
        if (fail && failed++ === 0) throw Object.assign(new Error("controlled acceptance fault"), { code: "EIO" });
        return Reflect.apply(write, fs, [target, ...args]);
      }) as typeof fs.writeFileSync;
      syncBuiltinESMExports();
      let thrown: unknown;
      try { fixture.extension.onContext([entry], fixture.active.context); }
      catch (error) { thrown = error; }
      finally { fs.writeFileSync = write; syncBuiltinESMExports(); }
      assert.match(String((thrown as Error)?.message), /controlled acceptance fault/);
      assert.equal(failed, 1);
      assert.equal(fixture.pendingBatch()?.batch_id, (draft.entries!.at(-1) as any).details.pi_actors_delivery.batch_id);
      assert.equal(fixture.pendingBatch()?.phase, recovery === "queued" ? "queued" : "presented");
      const receipt = await fixture.notify({ prompt: `survive old ${recovery}`, delivery: "steer" });
      assert.equal(receipt.details.accepted, true);
      fixture.extension.onContext([entry], fixture.active.context);
      assert.equal(fixture.pendingBatch(), undefined);
      assert.equal(handledGeneration(dir), generation);
      const next = fixture.extension.onTurnEnd(completedBoundary(), fixture.active.context);
      assert.ok(next, "old completion recovery must not cancel the newer pending Notify");
      assert.equal((next.entries!.at(-1) as any).customType, "pi-actors-notify");
    } finally { fixture.extension.onSessionShutdown("quit", fixture.active.context); }
  });
}

test("self-prompt: only a proven vacant turn admits lower-priority delivery", async () => {
  const ownerId = "notify-priority", flat = await flatSession(ownerId), active = staleContext(ownerId);
  active.context.isIdle = () => false;
  let vacancies = 0;
  const harness = runtimeHarness({ onVacantTurn: () => { vacancies++; return undefined; } });
  flat.start(harness, active.context);
  const boundary = () => harness.runtime.onTurnEnd(completedBoundary(), active.context);
  try {
    assert.equal(boundary(), undefined);
    assert.equal(vacancies, 1);
    const dir = await flat.terminal("pending", "notify-priority-generation");
    appendRunTraceEvent(dir, { kind: "checkpoint", attention: "steer", summary: "first" });
    assert.equal(boundary(), undefined);
    assert.equal(harness.sentMessages()[0]?.options.deliverAs, "steer");
    assert.equal(vacancies, 1);
    harness.runtime.projectContext([harness.sentMessages()[0].message], active.context);
    const completion = boundary()!.entries![0] as any;
    assert.equal(completion.customType, "pi-actors-run-batch");
    assert.equal(vacancies, 1);
    active.setSessionBranch([{ ...completion, id: "disputed", parentId: null, content: "conflict" }]);
    assert.equal(boundary(), undefined);
    assert.equal(vacancies, 2, "blocked completion evidence grants the vacant turn to lower-priority delivery");
  } finally { harness.runtime.close(); }
});

test("Flat ordinary delivery consumes only its owned journal, recovers proven acceptance and fences later writes", async () => {
  const ownerId = "direct-completion-owner", active = staleContext(ownerId);
  const root = await mkdtemp(join(agentDir, "flat-completions-"));
  const paths = directRunSessionPaths(root, ownerId)!;
  let idle = false, swapOnSend = true, swaps = 0;
  active.context.isIdle = () => idle;
  const harness = runtimeHarness({ onSend() {
    if (!swapOnSend) return;
    // A byte-identical replacement is not the leaf admitted by the send callback.
    const replacement = `${paths.deliveryPath}.replacement`;
    fs.writeFileSync(replacement, fs.readFileSync(paths.deliveryPath));
    fs.renameSync(replacement, paths.deliveryPath);
    swaps++;
  } });
  const pending = () => observeDirectRunDeliveryJournal(root, ownerId).journal.completion_batch;
  const seed = async (run: string, generation: string, owner = ownerId) => {
    const dir = join(paths.directory, run);
    claimRunStateDirectory(dir, run);
    return writeFlatTerminalRun(owner, run, generation, dir, ownerId);
  };
  const handled = (dir: string) => JSON.parse(fs.readFileSync(join(dir, "terminal-handled.json"), "utf8"));
  const proposal = () => harness.runtime.onTurnEnd(completedBoundary(), active.context);
  await mkdir(paths.directory);
  const first = await seed("flat-first", "first-generation"), foreign = await seed("flat-foreign", "foreign-generation", "foreign-owner");
  const unbound = await seed("flat-unbound", "unbound-generation"), unboundResult = join(unbound, "result.json");
  const unboundBytes = '{"code":0,"error":"unbound result must not escape"}';
  await writeFile(unboundResult, unboundBytes);
  appendRunTraceEvent(first, { kind: "run.terminal", summary: "Controlled terminal companion" });
  const legacy = await writeTerminalRun(ownerId, "legacy-completion-is-not-a-fallback", "legacy-generation");
  harness.setActiveContext(active.context);
  harness.runtime.start(active.context, ownerId, { root, isCurrent: () => true });
  try {
    assert.equal(proposal(), undefined);
    assert.equal(fs.existsSync(paths.deliveryPath), false);
    await writeFile(paths.deliveryPath, JSON.stringify({ schema: "run-delivery-v1", owner_id: ownerId, receipts: [], steers: [] }));
    const entry = proposal()!.entries![0] as any;
    assert.deepEqual(pending()?.members.map(row => [row.state_dir, row.run_instance_id]), [[first, "first-generation"]]);
    assert.equal(pending()?.phase, "pending");
    assert.equal(fs.existsSync(join(first, "terminal-handled.json")), false);
    const bytes = await readFile(paths.deliveryPath);
    active.setSessionBranch([{ ...entry, id: "conflict", parentId: null, content: `${entry.content}\nchanged` }]);
    idle = true;
    assert.equal(harness.runtime.flushCompletionBatch(active.context), true);
    assert.equal(harness.sendAttempts(), 0, "conflicting evidence is not absence");
    assert.deepEqual(await readFile(paths.deliveryPath), bytes);
    active.setSessionBranch([{ ...entry, id: "exact", parentId: null }]);
    assert.equal(harness.runtime.flushCompletionBatch(active.context), true);
    assert.equal(harness.sendAttempts(), 0, "exact session evidence recovers without transport");
    assert.equal(handled(first).run_instance_id, "first-generation");
    assert.equal(pending(), undefined);

    const second = await seed("flat-second", "second-generation");
    assert.equal(harness.runtime.flushCompletionBatch(active.context), true);
    assert.equal(swaps, 1);
    const sent = harness.sentMessages()[0]!.message;
    assert.equal(sent.content, formatRunCompletionBatchMessage(pending()!));
    assert.equal(pending()?.phase, "pending", "post-send leaf replacement cannot be acknowledged by the original send");
    assert.equal(fs.existsSync(join(second, "terminal-handled.json")), false);
    harness.runtime.projectContext([sent], active.context);
    assert.equal(handled(second).run_instance_id, "second-generation");
    assert.equal(pending(), undefined);

    swapOnSend = false;
    const third = await seed("flat-third", "queued-original");
    idle = false;
    assert.ok(proposal());
    const queued = pending()!;
    advanceDirectRunCompletionBatch({ batchId: queued.batch_id, ownerId, tempDir: root }, { kind: "queued" });
    await seed("flat-third", "queued-replacement");
    idle = true;
    assert.equal(harness.runtime.flushCompletionBatch(active.context), true);
    assert.equal(harness.sendAttempts(), 1, "queued acceptance never resends");
    assert.equal(fs.existsSync(join(third, "terminal-handled.json")), false, "a receipt for the original cannot mark a replacement");
    assert.equal(pending(), undefined);
    assert.ok(observeDirectRunDeliveryJournal(root, ownerId).journal.receipts.some(row => row.delivery_id === queued.batch_id));
    assert.equal(harness.runtime.flushCompletionBatch(active.context), true);
    assert.equal(harness.sendAttempts(), 2, "the distinct replacement receives an ordinary idle send");
    assert.equal(handled(third).run_instance_id, "queued-replacement");
    assert.equal(pending(), undefined);
    assert.equal(fs.existsSync(join(foreign, "terminal-handled.json")), false);
    assert.equal(fs.existsSync(join(unbound, "terminal-handled.json")), false);
    assert.equal(await readFile(unboundResult, "utf8"), unboundBytes);
    assert.equal(fs.existsSync(join(legacy, "terminal-handled.json")), false);
  } finally { harness.runtime.close(); }
});

test("Flat ordinary capture reaches the row cap independently of the encoded byte cap", async (t) => {
  const ownerId = "rows", active = staleContext(ownerId), harness = runtimeHarness();
  const root = await mkdtemp(join(agentDir, "rows-"));
  const paths = directRunSessionPaths(root, ownerId)!;
  active.context.isIdle = () => false;
  await mkdir(paths.directory);
  await writeFile(paths.deliveryPath, JSON.stringify({ schema: "run-delivery-v1", owner_id: ownerId, receipts: [], steers: [] }));
  // Synthetic companions exercise checked observation and the real flat capture, not native producers.
  const expected = new Map<string, { generation: string; dir: string }>();
  for (let i = 0; i < 65; i++) {
    const run = `r${i}`, generation = `g${i}`, dir = join(paths.directory, run);
    claimRunStateDirectory(dir, run);
    await writeFlatTerminalRun(ownerId, run, generation, dir);
    expected.set(run, { generation, dir });
  }
  harness.setActiveContext(active.context);
  harness.runtime.start(active.context, ownerId, { root, isCurrent: () => true });
  const proposal = () => harness.runtime.onTurnEnd(completedBoundary(), active.context)!.entries![0] as any;
  try {
    const entry = proposal(), headers = freshCoreHeaders(entry.content);
    const batch = observeDirectRunDeliveryJournal(root, ownerId).journal.completion_batch!;
    assert.equal(batch.phase, "pending");
    assert.equal(batch.members.length, 65);
    assert.deepEqual(new Map(batch.members.map(row => [row.run, { generation: row.run_instance_id, dir: row.state_dir }])), expected);
    const source = batch.inventory_source!;
    assert.equal(source.path, join(paths.directory, ".inventories", `inventory-${source.sha256}.json`));
    const inventoryBytes = await readFile(source.path);
    assert.equal(inventoryBytes.length, source.bytes_total);
    assert.equal(createHash("sha256").update(inventoryBytes).digest("hex"), source.sha256);
    const inventory = JSON.parse(inventoryBytes.toString("utf8"));
    assert.equal(inventory.members_total, expected.size);
    assert.equal(inventory.members.length, expected.size);
    assert.deepEqual(new Map(inventory.members.map((row: any) => [row.run, row.run_instance_id])),
      new Map([...expected].map(([run, row]) => [run, row.generation])));
    assert.ok(inventory.members.every((row: any) => row.status === "done" && !Object.hasOwn(row, "state_dir")));
    assert.equal(headers.length, 64);
    const { service } = headers[0]._completion;
    assert.equal(service.header_layout, "rooted_files_v4");
    assert.equal(service.omitted_results, 1);
    assert.deepEqual(service.result_inventory, { ...source, root: join(paths.directory, ".inventories"), path: `inventory-${source.sha256}.json` });
    const locations = new Set(batch.file_navigation!.map(({ member_index }) => batch.members[member_index]!.run));
    assert.ok(locations.has(inventory.members[0].run));
    const fileOmission = { reason: "packet_byte_limit", shown: 0, omitted: 1, total: 1 };
    assert.deepEqual(headers.map(({ _completion, ...row }) => row), inventory.members.slice(0, 64).map(({ run }: { run: string }, index: number) => ({
      index, run, state: "done", result_state: "not captured", ...(locations.has(run)
        ? { files: [{ root: expected.get(run)!.dir, entries: [{ path: "result.json" }, { path: "steps.json" }] }] }
        : { run_files_omission: fileOmission }),
    })));
    assert.ok(headers.every(header => !header._completion?.parts), "A fixture row has no selected text to grow with a new share");
    const omitted = inventory.members[64];
    // Keep the actual service and rendered rows, then charge every full companion row
    // again, including the omitted row and both location variants. No source-body bytes.
    const bytes = Buffer.byteLength(entry.content), upperBound = [...expected].reduce(
      (sum, [run, { dir }]) => sum + flatCompanionRowBound(run, dir), bytes);
    assert.ok(upperBound < Limits.RUN_COMPLETION_MODEL_MAX_BYTES, `${upperBound} bytes including row 65`);
    await rm(join(expected.get(omitted.run)!.dir, "result.json"));
    assert.equal(proposal().content, entry.content, "Losing the omitted generation's result does not change a retained packet");
    assert.deepEqual(await readFile(source.path), inventoryBytes);
    assert.equal(harness.sendAttempts(), 0);
    t.diagnostic(`65 captured, 64 shown; ${bytes} bytes, at most ${upperBound} with the extra row and original service`);
  } finally { harness.runtime.close(); }
});

test("Flat interruption notices and their ACK use Trace-only status, not natural result or closure", async (t) => {
  const ownerId = "direct-interruption-owner", active = staleContext(ownerId);
  const root = await mkdtemp(join(agentDir, "flat-interruptions-"));
  const paths = directRunSessionPaths(root, ownerId)!;
  const harness = runtimeHarness();
  const oldEvents = new Map<string, string>(), results = new Map<string, string>();
  active.context.isIdle = () => false;
  await mkdir(paths.directory);
  for (const run of ["absent", "malformed", "stale", "trace-kill", "trace-cancel"]) {
    const stateDir = claimRunStateDirectory(join(paths.directory, run), run);
    await writeFlatTerminalRun(ownerId, run, "current", stateDir);
    // No real runner, exit or signal. Trace can report an interruption without proving either.
    const meta = join(stateDir, "run.json"), result = join(stateDir, "result.json");
    await writeFile(meta, JSON.stringify({ ...JSON.parse(await readFile(meta, "utf8")), pid: 0 }));
    if (run === "malformed") results.set(result, '{broken');
    else if (run === "stale") results.set(result, JSON.stringify({ code: 0, completedAt: "2026-09-01T12:01:00.000Z",
      run_instance_id: "previous", terminal_acceptance: "natural", error: "STALE RESULT BODY" }));
    else await rm(result);
    if (results.has(result)) await writeFile(result, results.get(result)!);
    if (run === "trace-kill" || run === "trace-cancel") appendRunTraceEvent(stateDir, { kind: run === "trace-kill" ? "run.kill" : "run.cancel" });
    const events = join(stateDir, "events.jsonl"), bytes = '{"event":"run.kill"}\n';
    await writeFile(events, bytes); oldEvents.set(events, bytes);
  }
  await writeFile(paths.deliveryPath, JSON.stringify({ schema: "run-delivery-v1", owner_id: ownerId, receipts: [], steers: [] }));
  const opened: string[] = [], read = fs.readFileSync;
  const observe = t.mock.method(fs, "readFileSync", (path: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (oldEvents.has(String(path))) opened.push(String(path));
    return Reflect.apply(read, fs, [path, ...args]);
  });
  syncBuiltinESMExports();
  try {
    harness.setActiveContext(active.context);
    harness.runtime.start(active.context, ownerId, { root, isCurrent: () => true });
    const draft = harness.runtime.onTurnEnd(completedBoundary(), active.context);
    assert.equal(draft?.entries?.length, 1);
    const entry = draft!.entries![0] as any;
    const captured = observeDirectRunDeliveryJournal(root, ownerId).journal.completion_batch!;
    assert.equal(captured.phase, "pending");
    assert.deepEqual(captured.members.map(row => [row.run, row.status, row.run_instance_id]).sort(), [
      ["absent", "exited", "current"], ["malformed", "exited", "current"], ["stale", "exited", "current"], ["trace-kill", "killed", "current"],
    ]);
    assert.ok(captured.members.every(row => !row.output && !row.primary_text));
    assert.equal(entry.content, formatRunCompletionBatchMessage(captured));
    assert.doesNotMatch(entry.content, /STALE RESULT BODY|state: (?:done|failed|cancelled)|closure:|native_exit:/);
    for (const row of captured.members) assert.equal(fs.existsSync(join(row.state_dir, "terminal-handled.json")), false);
    harness.runtime.projectContext([entry], active.context);
    assert.deepEqual(opened, [], "Flat ACK must not reopen legacy events after packet capture");
    const settled = observeDirectRunDeliveryJournal(root, ownerId).journal;
    assert.equal(settled.completion_batch, undefined);
    assert.ok(settled.receipts.some(row => row.delivery_id === captured.batch_id));
    for (const row of captured.members) {
      const marker = JSON.parse(await readFile(join(row.state_dir, "terminal-handled.json"), "utf8"));
      assert.deepEqual([marker.event, marker.run_instance_id, marker.status], ["run.notification", "current", row.status]);
    }
    assert.equal(fs.existsSync(join(paths.directory, "trace-cancel", "terminal-handled.json")), false);
    for (const [path, bytes] of [...oldEvents, ...results]) assert.equal(await readFile(path, "utf8"), bytes);
    assert.equal(fs.existsSync(join(paths.directory, "absent", "result.json")), false);
  } finally { harness.runtime.close(); observe.mock.restore(); syncBuiltinESMExports(); }
});

test("Flat removal distinguishes uncaptured completion, a frozen packet and a queued steer", async () => {
  for (const scenario of ["uncaptured", "pending", "urgent"] as const) {
    const ownerId = `flat-removal-${scenario}`, active = staleContext(ownerId);
    const root = await mkdtemp(join(agentDir, "flat-removal-"));
    const paths = directRunSessionPaths(root, ownerId)!;
    const run = "target-0", generation = `generation-${scenario}`;
    const seed = async (name: string, instance: string) => {
      const dir = join(paths.directory, name);
      claimRunStateDirectory(dir, name);
      return writeFlatTerminalRun(ownerId, name, instance, dir);
    };
    await mkdir(paths.directory);
    await writeFile(paths.deliveryPath, JSON.stringify({ schema: "run-delivery-v1", owner_id: ownerId, receipts: [], steers: [] }));
    const target = await seed(run, generation);
    // Removal here is the controlled equivalent of age cleanup; no native work is involved.
    const remove = (dir: string) => fs.rmSync(dir, { recursive: true });
    const harness = runtimeHarness();
    const proposal = () => harness.runtime.onTurnEnd(completedBoundary(), active.context);
    const journal = () => observeDirectRunDeliveryJournal(root, ownerId).journal;
    active.context.isIdle = () => false;
    active.context.hasPendingMessages = () => false;
    harness.setActiveContext(active.context);
    harness.runtime.start(active.context, ownerId, { root, isCurrent: () => true });
    try {
      assert.equal(journal().completion_batch, undefined);
      if (scenario === "uncaptured") {
        const surviving = await seed("survives-0", "survivor-generation");
        remove(target);
        assert.ok(proposal());
        assert.deepEqual(journal().completion_batch?.members.map(row => [row.state_dir, row.run_instance_id]), [[surviving, "survivor-generation"]]);
        assert.deepEqual(journal().receipts, [], "Removal cannot supply acceptance of an undiscovered result");
      } else if (scenario === "pending") {
        const entry = proposal()!.entries![0] as any;
        const batch = journal().completion_batch!;
        assert.equal(batch.phase, "pending");
        assert.deepEqual(batch.members.map(row => [row.state_dir, row.run_instance_id]), [[target, generation]]);
        assert.ok(freshCoreHeaders(entry.content)[0].files.some((root: { root: string }) => root.root === target));
        const frozen = await readFile(paths.deliveryPath);
        remove(target);
        assert.equal(fs.existsSync(target), false);
        assert.equal((proposal()!.entries![0] as any).content, entry.content, "Absence evidence permits the exact saved draft without the Run directory");
        active.setSessionBranch([{ ...entry, id: "conflicting", parentId: null, content: `${entry.content}\nnot exact` }]);
        assert.equal(proposal(), undefined);
        assert.equal(harness.sendAttempts(), 0);
        assert.deepEqual(await readFile(paths.deliveryPath), frozen, "Conflict is neither acceptance nor retry permission after removal");
        active.setSessionBranch([{ ...entry, id: "exact", parentId: null }]);
        assert.equal(harness.runtime.flushCompletionBatch(active.context), true);
        assert.equal(harness.sendAttempts(), 0);
        assert.equal(journal().completion_batch, undefined);
        assert.ok(journal().receipts.some(row => row.delivery_id === batch.batch_id));
        assert.equal(fs.existsSync(target), false, "Exact acceptance may finalize but must not recreate the slot to write a marker");
      } else {
        const event = appendRunTraceEvent(target, { kind: "checkpoint.urgent", attention: "steer", summary: "Retirement boundary" });
        assert.equal(proposal(), undefined);
        assert.equal(harness.sendAttempts(), 1);
        const sent = harness.sentMessages()[0]!.message;
        const queued = journal().steers[0]!;
        assert.equal(queued.phase, "queued");
        assert.equal(queued.event_id, event.id);
        assert.equal(queued.run_instance_id, generation);
        const frozen = await readFile(paths.deliveryPath);
        remove(target);
        const surviving = await seed("survives-0", "survivor-generation");
        assert.equal(fs.existsSync(join(surviving, "result.json")), true);
        assert.deepEqual(harness.runtime.projectContext([sent], active.context), [], "Exact steer text is not enough after the original slot is gone");
        assert.equal(proposal(), undefined, "The retained queued steer blocks a later ordinary completion");
        assert.equal(journal().completion_batch, undefined);
        assert.equal(harness.sendAttempts(), 1);
        assert.deepEqual(await readFile(paths.deliveryPath), frozen, "No acceptance, resend or disappearance is inferred");
        assert.equal(fs.existsSync(target), false);
      }
      assert.deepEqual(harness.callbackFailures(), []);
    } finally { harness.runtime.close(); }
  }
});

test("Flat urgent steer precedes completion and acknowledges only exact model context", async () => {
  const root = await mkdtemp(join(agentDir, "flat-steer-priority-"));
  const ownerId = "flat-steer-priority", active = staleContext(ownerId);
  const paths = directRunSessionPaths(root, ownerId)!, run = "urgent-0", dir = join(paths.directory, run);
  active.context.isIdle = () => false;
  const harness = runtimeHarness();
  await mkdir(paths.directory);
  claimRunStateDirectory(dir, run);
  await writeFlatTerminalRun(ownerId, run, "exact-generation", dir);
  await writeFile(paths.deliveryPath, JSON.stringify({ schema: "run-delivery-v1", owner_id: ownerId, receipts: [], steers: [] }));
  const checkpoint = appendRunTraceEvent(dir, { kind: "checkpoint.urgent", attention: "steer", summary: "Requires immediate review" });
  const state = () => observeDirectRunDeliveryJournal(root, ownerId).journal;
  const proposal = () => harness.runtime.onTurnEnd(completedBoundary(), active.context);
  harness.setActiveContext(active.context);
  harness.runtime.start(active.context, ownerId, { root, isCurrent: () => true });
  try {
    assert.equal(proposal(), undefined);
    const queued = state().steers[0]!;
    assert.equal(queued.phase, "queued"); assert.equal(queued.event_id, checkpoint.id);
    assert.equal(queued.run_instance_id, "exact-generation");
    assert.equal(state().completion_batch, undefined);
    const sent = harness.sentMessages()[0]!;
    assert.equal(harness.sendAttempts(), 1);
    assert.equal(sent.options.deliverAs, "steer"); assert.equal(sent.message.content, queued.content);
    assert.equal(proposal(), undefined); assert.equal(harness.sendAttempts(), 1, "current-lifetime queued steer must not resend");
    const markers = () => readTraceTail(dir).filter(event => event.kind === "delivery.steer_presented");
    assert.equal(markers().length, 0);
    assert.deepEqual(harness.runtime.projectContext([{ ...sent.message, content: `${queued.content}\nwrong` }], active.context), []);
    assert.equal(state().steers[0]?.phase, "queued");
    assert.equal(markers().length, 0);
    const write = fs.writeFileSync;
    let markerFault = 0;
    fs.writeFileSync = ((target, ...args) => {
      if (String(target).startsWith(`${join(dir, "trace.jsonl")}.`) && String(target).endsWith(".tmp")) {
        markerFault++;
        throw Object.assign(new Error("controlled marker publication fault"), { code: "EIO" });
      }
      return Reflect.apply(write, fs, [target, ...args]);
    }) as typeof fs.writeFileSync;
    syncBuiltinESMExports();
    try { assert.deepEqual(harness.runtime.projectContext([sent.message, sent.message], { ...active.context }), [sent.message]); }
    finally { fs.writeFileSync = write; syncBuiltinESMExports(); }
    assert.equal(markerFault, 1);
    assert.equal(state().steers[0]?.phase, "presented", "accepted presentation survives a separate local acknowledgement fault");
    assert.equal(markers().length, 0);
    assert.ok(proposal(), "completion may proceed once the urgent marker and receipt recover");
    assert.deepEqual(markers().map(event => event.data), [{ event_id: checkpoint.id, run_instance_id: "exact-generation", steer_id: queued.steer_id }]);
    assert.equal(state().steers.length, 0);
    assert.equal(state().receipts[0]?.delivery_id, queued.steer_id);
    assert.equal(fs.existsSync(join(dir, "terminal-handled.json")), false, "steer is not terminal acceptance");
    assert.equal(state().completion_batch?.phase, "pending");
    assert.equal(harness.sendAttempts(), 1);
  } finally { harness.runtime.close(); }
});

test("Flat urgent steer recovery respects saved bytes, uncertain evidence and late journal replacement", async () => {
  for (const scenario of ["absent", "unknown", "pending-unknown", "host-queued", "send-replacement", "generation-replacement"] as const) {
    const root = await mkdtemp(join(agentDir, "flat-steer-recovery-"));
    const ownerId = `steer-${scenario}`, active = staleContext(ownerId);
    const paths = directRunSessionPaths(root, ownerId)!, run = "urgent-0", dir = join(paths.directory, run);
    const generation = "original-generation";
    const state = () => observeDirectRunDeliveryJournal(root, ownerId).journal;
    const flush = () => harness.runtime.flushCompletionBatch(active.context);
    let authorized = false, replaced = false;
    const harness = runtimeHarness({ onSend() {
      if (scenario !== "send-replacement" || replaced) return;
      const spare = `${paths.deliveryPath}.other`;
      fs.writeFileSync(spare, fs.readFileSync(paths.deliveryPath));
      fs.renameSync(spare, paths.deliveryPath);
      replaced = true;
    } });
    await mkdir(paths.directory);
    claimRunStateDirectory(dir, run);
    await writeFlatTerminalRun(ownerId, run, generation, dir);
    await writeFile(paths.deliveryPath, JSON.stringify({ schema: "run-delivery-v1", owner_id: ownerId, receipts: [], steers: [] }));
    const event = appendRunTraceEvent(dir, { kind: "checkpoint.review", attention: "steer", summary: "Would be rendered differently today" });
    const input = { ownerId, tempDir: root, eventId: event.id, occurredAt: event.ts, run, stateDir: dir, runInstanceId: generation,
      kind: event.kind, level: "warning" as const, content: "Retained checkpoint\r\n\r\nnot regenerated" };
    const admitted = admitDirectRunSteerEnvelope(input, () => true)!;
    const steerId = getRunSteerDeliveryId(input);
    const uncertain = scenario === "unknown" || scenario === "pending-unknown";
    if (scenario !== "send-replacement" && scenario !== "pending-unknown") {
      advanceDirectRunSteer({ ownerId, tempDir: root, steerId }, { kind: "queued" }, () => true);
    }
    if (uncertain) active.setSessionBranch([{ type: "custom_message", id: "unidentified", parentId: null,
      customType: "pi-actors-run-steer", content: admitted.content }]);
    if (scenario === "generation-replacement") await writeFlatTerminalRun(ownerId, run, "replacement", dir);
    active.context.isIdle = () => false;
    active.context.hasPendingMessages = () => scenario === "host-queued";
    harness.setActiveContext(active.context);
    harness.runtime.start(active.context, ownerId, { root, isCurrent: () => authorized });
    try {
      authorized = true;
      const initial = await readFile(paths.deliveryPath);
      assert.equal(flush(), true);
      if (uncertain || scenario === "host-queued" || scenario === "generation-replacement") {
        if (uncertain) {
          assert.equal(flush(), true);
          const phase = scenario === "pending-unknown" ? "pending" : "queued";
          const notices = active.notifications().filter(item => item.message.includes('stage: "recovery"'));
          assert.equal(notices.length, 1);
          assert.equal(notices[0]!.level, "warning");
          assert.ok(notices[0]!.message.includes(`\nevidence: "unknown"\nphase: "${phase}"\nreason: `));
          assert.equal(state().steers[0]?.phase, phase);
        }
        assert.equal(harness.sendAttempts(), 0);
        assert.deepEqual(await readFile(paths.deliveryPath), initial);
        assert.equal(state().completion_batch, undefined);
        continue;
      }
      assert.equal(harness.sendAttempts(), 1);
      const sent = harness.sentMessages()[0]!.message;
      assert.equal(sent.content, admitted.content, "send the stored bytes, not a fresh formatting of Trace");
      assert.equal(state().steers[0]?.phase, scenario === "send-replacement" ? "pending" : "queued");
      if (scenario === "send-replacement") assert.deepEqual(await readFile(paths.deliveryPath), initial);
      assert.equal(flush(), true);
      assert.equal(harness.sendAttempts(), 1, "a returned send does not become retryable merely because the journal leaf changed");
      harness.runtime.projectContext([sent], active.context);
      assert.equal(state().steers.length, 0);
      assert.equal(state().receipts[0]?.delivery_id, admitted.steer_id);
    } finally { harness.runtime.close(); }
  }
});

test("Flat completion epochs: only the pinned lifetime captures or ACKs; saved packets replay as data", async (t) => {
  for (const scenario of ["context", "send", "throw", "recovery", "observation", "capture-return"] as const) {
    await t.test(scenario, async () => {
      const ownerId = `flat-epoch-${scenario}`, generation = `generation-${scenario}`;
      const flat = await flatSession(ownerId);
      const first = staleContext(ownerId), fresh = staleContext(ownerId);
      first.context.isIdle = fresh.context.isIdle = () => false;
      const directory = await flat.terminal("epoch-run", generation);
      const sentinel = new Error("reentrant send sentinel");
      let harness: ReturnType<typeof runtimeHarness>;
      const replace = () => flat.start(harness, fresh.context);
      harness = runtimeHarness({ onSend: scenario === "send" ? replace : scenario === "throw"
        ? () => { replace(); throw sentinel; } : undefined });
      flat.start(harness, first.context);
      const pending = () => flat.journal().completion_batch;
      const held = () => { assert.equal(pending()!.phase, "pending"); unhandled(directory); };
      const handled = () => { assert.equal(pending(), undefined); assert.equal(handledGeneration(directory), generation); };
      try {
        if (scenario === "observation") {
          const read = fs.readFileSync;
          let intercepted = 0;
          const hook = t.mock.method(fs, "readFileSync", (...args: unknown[]) => {
            if (String(args[0]) === join(directory, "result.json") && intercepted++ === 0) replace();
            return Reflect.apply(read, fs, args);
          });
          syncBuiltinESMExports();
          try { assert.equal(harness.runtime.onTurnEnd(completedBoundary(), first.context), undefined); }
          finally { hook.mock.restore(); syncBuiltinESMExports(); }
          assert.ok(intercepted > 0); assert.equal(pending(), undefined); unhandled(directory);
          assert.equal(harness.sendAttempts(), 0);
          return;
        }
        if (scenario === "capture-return") {
          const rename = fs.renameSync;
          let replaced = false;
          const hook = t.mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => {
            Reflect.apply(rename, fs, args);
            if (String(args[1]) === flat.paths.deliveryPath && !replaced) { replaced = true; replace(); }
          });
          syncBuiltinESMExports();
          try { assert.equal(harness.runtime.onTurnEnd(completedBoundary(), first.context), undefined); }
          finally { hook.mock.restore(); syncBuiltinESMExports(); }
          assert.equal(replaced, true); held();
          assert.equal(harness.sendAttempts(), 0);
          assert.equal(harness.runtime.isCurrentSessionContext(first.context), false);
          return;
        }
        const entry = harness.runtime.onTurnEnd(completedBoundary(), first.context)!.entries![0] as any;
        held();
        if (scenario === "context") {
          assert.equal(harness.runtime.onTurnEnd(completedBoundary(), fresh.context), undefined);
          const wrong = [{ ...entry, content: entry.content + "\nwrong full content" }];
          assert.equal(harness.runtime.projectContext(wrong, first.context).length, 0); held();
          const wrapper = { ...first.context };
          assert.equal(harness.runtime.isCurrentSessionContext(wrapper), true);
          harness.runtime.projectContext([entry], wrapper); handled();
        } else if (scenario === "send" || scenario === "throw") {
          const captured = pending();
          const oldWatcher = harness.watcherOnChange()!, oldLoop = harness.reconciliationInput();
          first.context.isIdle = () => true;
          if (scenario === "throw") assert.throws(() => harness.runtime.flushCompletionBatch(first.context), error => error === sentinel);
          else assert.equal(harness.runtime.flushCompletionBatch(first.context), true);
          assert.equal(harness.sendAttempts(), 1, "Transport effect survives epoch revocation; it is not delivery proof");
          assert.deepEqual(pending(), captured); held();
          harness.runtime.projectContext([entry], first.context); held();
          const closes = harness.watcherCloseCalls();
          oldWatcher(); oldLoop.refreshWatcher(); oldLoop.reconcile(); oldLoop.onError(sentinel);
          assert.equal(harness.watcherCloseCalls(), closes); assert.equal(harness.callbackErrors(), 0);
          assert.equal(harness.runtime.isCurrentSessionContext(fresh.context), true); held();
          harness.runtime.projectContext([entry], fresh.context); handled();
          flat.start(harness, first.context);
          assert.equal(harness.runtime.isCurrentSessionContext(first.context), false);
          assert.equal(harness.sendAttempts(), 1);
        } else {
          for (const entries of [
            [{ type: "custom", id: "missing", parentId: "absent" }],
            [{ ...entry, content: entry.content + "\nconflict", id: "conflict", parentId: null }],
          ]) {
            first.setSessionBranch(entries);
            assert.equal(harness.runtime.onTurnEnd(completedBoundary(), first.context), undefined); held();
          }
          first.setSessionBranch([{ ...entry, id: "exact", parentId: null }]);
          const branch = first.context.sessionManager.getBranch;
          first.context.sessionManager.getBranch = () => { const value = branch(); replace(); return value; };
          assert.equal(harness.runtime.onTurnEnd(completedBoundary(), first.context), undefined); held();
          fresh.setSessionBranch([{ ...entry, id: "exact", parentId: null }]);
          assert.equal(harness.runtime.onTurnEnd(completedBoundary(), fresh.context), undefined);
          handled(); assert.equal(harness.sendAttempts(), 0);
        }
      } finally { harness.runtime.close(); }
    });
  }
});

test("Flat capture refuses a recipient replaced during location observation", async (t) => {
  for (const scenario of ["manager", "session-id"] as const) {
    const ownerId = `location-${scenario}`, flat = await flatSession(ownerId);
    const first = staleContext(ownerId), replacement = staleContext(ownerId);
    let current = ownerId;
    first.context.sessionManager.getSessionId = () => current;
    first.context.isIdle = replacement.context.isIdle = () => false;
    const directory = await flat.terminal("location-run", "location-generation");
    const harness = runtimeHarness();
    flat.start(harness, first.context);
    const lstat = fs.lstatSync;
    let observations = 0;
    const hook = t.mock.method(fs, "lstatSync", (...args: unknown[]) => {
      if (String(args[0]) === join(directory, "stdout.txt") && observations++ === 0) {
        if (scenario === "manager") flat.start(harness, replacement.context);
        else current = `foreign-${ownerId}`;
      }
      return Reflect.apply(lstat, fs, args);
    });
    syncBuiltinESMExports();
    try {
      assert.equal(harness.runtime.onTurnEnd(completedBoundary(), first.context), undefined);
      assert.ok(observations > 0, "Actual Run-directory role observation was reached");
      assert.equal(harness.runtime.isCurrentSessionContext(first.context), false);
      assert.equal(harness.sendAttempts(), 0);
      assert.equal(flat.journal().completion_batch, undefined);
      unhandled(directory);
    } finally { hook.mock.restore(); syncBuiltinESMExports(); harness.runtime.close(); }
  }
});

test("Flat extension ports follow the awaited manager lifetime", async (t) => {
  const ownerId = "extension-manager", root = await mkdtemp(join(agentDir, "flat-extension-"));
  const first = staleContext(ownerId), replacement = staleContext(ownerId);
  first.context.isIdle = replacement.context.isIdle = () => false;
  const sent: any[] = [];
  const extension = extensionHarness(root, message => { sent.push(message); });
  const journal = () => observeDirectRunDeliveryJournal(root, ownerId).journal;
  try {
    await extension.onSessionStart(first.context, newSession);
    const directory = join(directRunSessionPaths(root, ownerId)!.directory, "extension-run");
    claimRunStateDirectory(directory, "extension-run");
    await writeFlatTerminalRun(ownerId, "extension-run", "extension-generation", directory);
    const entry = extension.onTurnEnd(completedBoundary(), first.context)!.entries![0] as any;
    const pending = journal().completion_batch!;
    await extension.onSessionStart(replacement.context, newSession);
    const wrapper = { ...replacement.context, isIdle: () => true };
    first.context.isIdle = () => true;
    first.makeStale();
    assert.doesNotThrow(() => extension.onAgentSettled(first.context));
    extension.onAgentSettled(staleContext(ownerId).context);
    extension.onSessionShutdown("quit", first.context);
    extension.onSessionShutdown("quit", staleContext(ownerId).context);
    assert.equal(sent.length, 0);
    assert.deepEqual(journal().completion_batch, pending);
    unhandled(directory);
    extension.onAgentSettled(wrapper);
    assert.equal(sent.length, 1, "Fresh wrapper sharing the actual replacement manager may flush");
    assert.equal(sent[0].content, entry.content);
    assert.equal(journal().completion_batch, undefined);
    assert.equal(handledGeneration(directory), "extension-generation");
    const unproven = seedUnprovenRun(root, ownerId);
    refuseSignals(t);
    extension.onSessionShutdown("quit", wrapper);
    assert.deepEqual(teardownAttempts(unproven).map(row => [row.outcome, row.trigger]), [["failed", "session_shutdown:quit"]]);
    extension.onAgentSettled(wrapper); extension.onContext([entry], wrapper);
    extension.onSessionShutdown("quit", wrapper);
    assert.equal(teardownAttempts(unproven).length, 1);
    assert.equal(sent.length, 1);
  } finally { extension.onSessionShutdown("quit", replacement.context); }
});

test("Wrapped flat launch receipts withhold navigation after a same-ID manager replacement", async (t) => {
  const flatRoot = await mkdtemp(join(agentDir, "flat-receipt-fence-"));
  const event = { type: "session_start", reason: "startup" } as const;
  const definitions = new Map<string, any>();
  let activeNames: string[] = [];
  const extension = createActorExtensionRuntime({
    getActiveTools: () => activeNames, getAllTools: () => [...definitions.values()], getThinkingLevel: () => "off",
    registerTool: (definition: any) => definitions.set(definition.name, definition), registerMessageRenderer: () => undefined,
    setActiveTools: (names: string[]) => { activeNames = names; }, sendMessage: () => assert.fail("No completion send"),
  } as never, flatRoot);
  extension.registerCoreTools();
  for (const source of ["spawn", "tool"] as const) {
    const ownerId = `receipt-flat-${source}`, original = staleContext(ownerId), next = staleContext(ownerId);
    const template = "unused-fixture-command", stable = "stable", changed = "changed";
    const directory = directRunSessionPaths(flatRoot, ownerId)!.directory;
    const dir = join(directory, changed);
    const originalManager = original.context.sessionManager;
    let replacement: Promise<void> | undefined, reached = 0, copiedCalls = 0;
    Object.assign(original.context, { readRunReceiptSession: () => { copiedCalls++; return ownerId; },
      launchRun: () => { copiedCalls++; assert.fail("A copied launch port is not authority"); } });
    await extension.onSessionStart(original.context, event);
    const spawn = t.mock.method(childProcess, "spawn", () => ({ pid: undefined, unref() {} }));
    const lstat = fs.lstatSync;
    const observe = t.mock.method(fs, "lstatSync", (path: fs.PathLike, ...args: unknown[]) => {
      if (path === join(dir, "stderr.txt") && !replacement && spawn.mock.callCount() === 2) {
        assert.ok(readTraceTail(dir).some(event => event.kind === "run.start"), "Launch evidence preceded the map observation");
        reached++;
        replacement = extension.onSessionStart(next.context, event);
        original.makeStale();
      }
      return Reflect.apply(lstat, fs, [path, ...args]);
    });
    syncBuiltinESMExports();
    try {
      const registeredName = `review_receipt_${source}`;
      if (source === "tool") await definitions.get("actors_tool_register").execute("register-receipt",
        { name: registeredName, template, async: true, description: "Controlled async receipt" }, undefined, undefined, original.context);
      const tool = definitions.get(source === "spawn" ? "actors_spawn" : registeredName);
      assert.ok(tool);
      const execute = (run: string) => tool.execute(`${source}-${run}`, source === "spawn" ? { as: `run:${run}`, template } : { run_id: run },
        undefined, undefined, original.context);
      const accepted = await execute(stable);
      assert.equal(accepted.details.file_navigation.state, "available");
      const received = await execute(changed);
      await replacement;
      assert.equal(reached, 1); assert.equal(spawn.mock.callCount(), 2);
      assert.equal(copiedCalls, 0);
      assert.notEqual(next.context.sessionManager, originalManager);
      assert.equal(next.context.sessionManager.getSessionId(), originalManager.getSessionId());
      assert.equal(received.details.state_dir, dir, "Keep the committed launch receipt, not a refusal or a replacement run");
      assert.equal(received.details.launch_source, source);
      assert.deepEqual(received.details.file_navigation, { state: "unavailable", reason: "session_changed" });
      assert.equal(JSON.parse(await readFile(join(dir, "run.json"), "utf8")).run_instance_id, received.details.run_instance_id);
      assert.ok(readTraceTail(dir).some(event => event.kind === "run.start"));
      const unadmitted = staleContext(ownerId).context;
      const args = source === "spawn" ? { as: "run:must-refuse", template } : { run_id: "must-refuse" };
      let current = tool;
      if (source === "tool") {
        await assert.rejects(tool.execute("old-binding", args, undefined, undefined, next.context), /Stale Recipe tool binding/);
        extension.beforeAgentStart("fixture", [], next.context);
        current = definitions.get(registeredName);
        assert.notEqual(current, tool);
        await assert.rejects(tool.execute("old-after-scan", args, undefined, undefined, next.context), /Stale Recipe tool binding/);
      }
      await assert.rejects(current.execute("unadmitted", args, undefined, undefined, unadmitted), /Flat Run launch session is unavailable or changed/);
      assert.equal(spawn.mock.callCount(), 2);
      assert.equal(fs.existsSync(join(directory, "must-refuse")), false);
      assert.equal(fs.existsSync(join(getRunStateRoot(), ownerId)), false);
    } finally {
      observe.mock.restore(); spawn.mock.restore(); syncBuiltinESMExports();
      try { await replacement; } finally { extension.onSessionShutdown("quit", replacement ? next.context : original.context); }
    }
  }
});

test("Returning to a session under a new manager revokes the old context and its lifecycle callbacks", async () => {
  const ownerId = "return-aba", flat = await flatSession(ownerId), other = await flatSession("return-beta");
  const alpha = staleContext(ownerId), beta = staleContext("return-beta"), returned = staleContext(ownerId);
  for (const item of [alpha, beta, returned]) item.context.isIdle = () => false;
  const harness = runtimeHarness();
  try {
    flat.start(harness, alpha.context);
    const directory = await flat.terminal("aba-run", "generation-aba");
    const wrapper = { ...alpha.context };
    assert.equal(harness.runtime.isCurrentSessionContext(wrapper), true);
    const entry = harness.runtime.onTurnEnd(completedBoundary(), wrapper)!.entries!.at(-1) as any;
    const before = fs.readFileSync(flat.paths.deliveryPath);
    const oldWatcher = harness.watcherOnChange()!, oldLoop = harness.reconciliationInput();
    other.start(harness, beta.context);
    flat.start(harness, returned.context);
    alpha.makeStale();
    assert.equal(harness.runtime.isCurrentSessionContext(alpha.context), false);
    assert.equal(harness.runtime.isCurrentSessionContext(wrapper), false);
    assert.equal(harness.runtime.isCurrentSessionContext({ ...returned.context }), true);
    assert.equal(harness.runtime.onTurnEnd(completedBoundary(), alpha.context), undefined);
    const messages = [entry];
    assert.equal(harness.runtime.projectContext(messages, alpha.context), messages);
    oldWatcher(); oldLoop.refreshWatcher(); oldLoop.reconcile(); oldLoop.onError(new Error("Revoked callback"));
    await delay(15);
    assert.equal(harness.callbackErrors(), 0);
    assert.equal(harness.runtime.isCurrentSessionContext(returned.context), true);
    assert.deepEqual(fs.readFileSync(flat.paths.deliveryPath), before);
    unhandled(directory);
    assert.equal(harness.sendAttempts(), 0);
  } finally { harness.runtime.close(); }
});

test("Concurrent startup admits only the last initialization and never a reused manager", async () => {
  const root = await mkdtemp(join(agentDir, "flat-concurrent-"));
  const kernel = extensionHarness(root, () => assert.fail("No idle send expected"));
  const alpha = staleContext("concurrent-a"), beta = staleContext("concurrent-b"), gamma = staleContext("concurrent-c");
  try {
    // Awaited preparation always yields; these controlled contexts test generation, not SDK DTO provenance.
    await Promise.all([alpha, beta, gamma].map(item => kernel.onSessionStart(item.context, newSession)));
    assert.equal(kernel.getDirectRunLauncher(alpha.context), undefined);
    assert.equal(kernel.getDirectRunLauncher(beta.context), undefined);
    assert.equal(typeof kernel.getDirectRunLauncher(gamma.context), "function");
    const first = staleContext("concurrent-d"), second = staleContext("concurrent-e");
    await Promise.all([first, second, first].map(item => kernel.onSessionStart(item.context, newSession)));
    for (const item of [first, second, gamma]) assert.equal(kernel.getDirectRunLauncher(item.context), undefined);
  } finally {
    // Reused controlled managers are deliberately not shutdown authority; close via a fresh lifetime.
    const cleanup = staleContext("concurrent-cleanup");
    await kernel.onSessionStart(cleanup.context, newSession);
    kernel.onSessionShutdown("quit", cleanup.context);
  }
});

test("Actual SDK lifecycle replays saved flat packets across tree, resume and import while fork and clone start empty", async () => {
  const { createAgentSessionRuntime, createAgentSessionServices, createAgentSessionFromServices, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const root = await mkdtemp(join(agentDir, "flat-history-"));
  const scopes: any[] = [], errors: unknown[] = [];
  const factory = async ({ cwd, sessionManager, sessionStartEvent }: any) => {
    const scope: any = { event: sessionStartEvent }; scopes.push(scope);
    const services = await createAgentSessionServices({ cwd, agentDir,
      settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
      resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        extensionFactories: [pi => {
          scope.kernel = createActorExtensionRuntime({ ...pi,
            sendMessage: () => assert.fail("Controlled busy lifecycle must not dispatch idle completions"),
          }, root);
          pi.on("session_start", async (event, ctx) => {
            // The whole controlled lifetime is busy, including watcher/settlement callbacks between manual boundaries.
            scope.ctx = { ...ctx, isIdle: () => false }; scope.event = event;
            await scope.kernel.onSessionStart(scope.ctx, event);
          });
          pi.on("session_shutdown", (event, ctx) => scope.kernel.onSessionShutdown(event.reason, ctx));
        }] } });
    const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, noTools: "all" });
    created.session.prompt = async () => { throw new Error("This lifecycle fixture forbids model requests"); };
    return { ...created, services, diagnostics: services.diagnostics };
  };
  const sdk = await createAgentSessionRuntime(factory, { cwd: agentDir, agentDir, sessionManager: SessionManager.create(agentDir, join(agentDir, "history-sessions")) });
  const bind = async (session: typeof sdk.session) => { await session.bindExtensions({ onError: error => errors.push(error.error) }); };
  sdk.setRebindSession(bind);
  try {
    await bind(sdk.session);
    assert.equal(scopes.at(-1).event.reason, "startup");
    assert.equal((await sdk.newSession()).cancelled, false);
    const alpha = scopes.at(-1), ownerId = sdk.session.sessionManager.getSessionId();
    assert.equal(alpha.event.reason, "new");
    const paths = directRunSessionPaths(root, ownerId)!;
    const terminal = async (run: string, generation: string) => {
      const dir = join(paths.directory, run);
      claimRunStateDirectory(dir, run);
      return writeFlatTerminalRun(ownerId, run, generation, dir);
    };
    const journal = () => observeDirectRunDeliveryJournal(root, ownerId).journal;
    await terminal("history-first", "generation-history-first");
    // Controlled busy-boundary probe uses a real SDK manager/lifecycle, not a generated model turn.
    const busy = alpha.ctx;
    const draft = alpha.kernel.onTurnEnd(completedBoundary(), busy).entries.at(-1);
    sdk.session.sessionManager.appendCustomMessageEntry(draft.customType, draft.content, draft.display, draft.details);
    alpha.kernel.onContext([draft], alpha.ctx);
    assert.equal(journal().completion_batch, undefined);
    const file = sdk.session.sessionManager.getSessionFile()!;
    await terminal("history-second", "generation-history-second");
    assert.doesNotThrow(() => alpha.kernel.onAgentSettled(alpha.ctx));
    const second = alpha.kernel.onTurnEnd(completedBoundary(), busy).entries.at(-1);
    const retained = fs.readFileSync(paths.deliveryPath), secondId = journal().completion_batch!.batch_id;
    sdk.session.sessionManager.branch(sdk.session.sessionManager.getLeafId()!);
    assert.equal(alpha.kernel.onTurnEnd(completedBoundary(), busy).entries.at(-1).content, second.content);
    assert.deepEqual(fs.readFileSync(paths.deliveryPath), retained);
    sdk.session.sessionManager.appendMessage({ role: "user", content: "Controlled fork point", timestamp: Date.now() });
    const forkPoint = sdk.session.sessionManager.getLeafId()!;
    assert.equal((await sdk.fork(forkPoint)).cancelled, false);
    const forked = scopes.at(-1), forkId = sdk.session.sessionManager.getSessionId();
    assert.notEqual(forkId, ownerId); assert.equal(forked.event.reason, "fork");
    assert.equal(observeDirectRunDeliveryJournal(root, forkId).journal.completion_batch, undefined);
    assert.ok(sdk.session.sessionManager.getBranch().some((entry: any) => entry.type === "custom_message" && entry.content === draft.content));
    assert.equal(forked.kernel.onTurnEnd(completedBoundary(), forked.ctx), undefined, "Copied history grants no packet");
    assert.deepEqual(fs.readFileSync(paths.deliveryPath), retained);
    assert.equal((await sdk.switchSession(file)).cancelled, false);
    const resumed = scopes.at(-1);
    assert.equal(resumed.event.reason, "resume");
    assert.equal(resumed.kernel.onTurnEnd(completedBoundary(), resumed.ctx).entries.at(-1).content, second.content);
    alpha.kernel.onContext([second], busy);
    assert.doesNotThrow(() => alpha.kernel.onAgentSettled(alpha.ctx));
    alpha.kernel.onSessionShutdown("quit", alpha.ctx);
    assert.deepEqual(fs.readFileSync(paths.deliveryPath), retained, "A revoked lifetime neither ACKs nor rewrites");
    assert.equal((await sdk.fork(forkPoint, { position: "at" })).cancelled, false);
    const cloneId = sdk.session.sessionManager.getSessionId();
    assert.notEqual(cloneId, ownerId); assert.notEqual(cloneId, forkId);
    assert.equal(observeDirectRunDeliveryJournal(root, cloneId).journal.completion_batch, undefined);
    const importedFile = join(agentDir, "controlled-history-import.jsonl"); fs.copyFileSync(file, importedFile);
    assert.equal((await sdk.importFromJsonl(importedFile)).cancelled, false);
    const imported = scopes.at(-1);
    assert.equal(sdk.session.sessionManager.getSessionId(), ownerId);
    assert.equal(imported.event.reason, "resume");
    assert.equal(imported.kernel.onTurnEnd(completedBoundary(), imported.ctx).entries.at(-1).content, second.content);
    imported.kernel.onContext([second], imported.ctx);
    assert.equal(journal().completion_batch, undefined);
    assert.ok(journal().receipts.some(row => row.delivery_id === secondId));
    assert.equal(handledGeneration(join(paths.directory, "history-second")), "generation-history-second");
    assert.equal(sdk.session.isStreaming, false);
    assert.deepEqual(errors, []);
  } finally { await sdk.dispose(); }
});

test("Actual SDK reload admits Inspector and delivers a fresh public Run from the reloaded entrypoint", async t => {
  const { createAgentSessionRuntime, createAgentSessionServices, createAgentSessionFromServices, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const { fileURLToPath } = await import("node:url");
  const { getExtensionTmpDir } = await import("../lib/paths.ts");
  const entrypoint = fileURLToPath(new URL("../index.ts", import.meta.url));
  const cwd = await mkdtemp(join(agentDir, "re-"));
  const manager = SessionManager.create(cwd, join(cwd, "sessions"));
  const owner = manager.getSessionId(), root = getExtensionTmpDir();
  const paths = directRunSessionPaths(root, owner)!;
  const run = "sdk-reload", stateDir = join(paths.directory, run);
  const resultPath = join(stateDir, "result.json");
  const starts: string[] = [], shutdowns: string[] = [], notices: string[] = [], errors: unknown[] = [];
  const providerTexts: string[] = [];
  let inspectorOpens = 0, requests = 0, providerFault: { value: unknown } | undefined;
  const births = captureFixtureBirths(t);
  const model = { id: "reload-fixture", name: "Reload fixture", api: "reload-fixture", provider: "reload-fixture",
    baseUrl: "https://unused.invalid", reasoning: false, input: ["text" as const], contextWindow: 200000, maxTokens: 128,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  let sdk: Awaited<ReturnType<typeof createAgentSessionRuntime>> | undefined;
  const failures: unknown[] = [];
  retainReloadFixtureState = true;
  try {
    sdk = await createAgentSessionRuntime(async ({ cwd, sessionManager, sessionStartEvent }) => {
      const services = await createAgentSessionServices({ cwd, agentDir,
        settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
        resourceLoaderOptions: { noExtensions: true, additionalExtensionPaths: [entrypoint], noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
          extensionFactories: [pi => {
            pi.on("session_start", event => { starts.push(event.reason); });
            pi.on("session_shutdown", event => { shutdowns.push(event.reason); });
            pi.registerProvider(model.provider, { api: model.api, apiKey: "fixture-only", baseUrl: model.baseUrl, models: [model],
              streamSimple: (_model, context) => {
                const result = (async () => {
                  requests++;
                  assert.ok(requests <= 3);
                  assert.equal(context.messages.find(message => message.role === "toolResult" && message.isError), undefined);
                  providerTexts.push(...context.messages.flatMap(message => typeof message.content === "string" ? [message.content]
                    : (message.content ?? []).flatMap(part => part.type === "text" ? [part.text] : [])));
                  if (requests === 2) {
                    assert.equal(births.births.length, 1);
                    await joinFixtureRunners([{ birth: births.births[0]!, path: resultPath }]);
                  }
                  const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
                    content: requests === 1 ? [{ type: "toolCall", id: "reload-launch", name: "actors_spawn", arguments: {
                      as: `run:${run}`, template: `{node} -e "console.log('reload-result')"`, values: { node: process.execPath },
                    } }] : [{ type: "text", text: "Reload fixture" }],
                    stopReason: requests === 1 ? "toolUse" : "stop", timestamp: Date.now(),
                    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
                      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } as any;
                  return message;
                })().catch(error => { providerFault ??= { value: error }; throw error; });
                return { async *[Symbol.asyncIterator]() { const message = await result; yield { type: "done", reason: message.stopReason, message }; }, result: () => result } as any;
              } });
          }] } });
      const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model, thinkingLevel: "off" });
      return { ...created, services, diagnostics: services.diagnostics };
    }, { cwd, agentDir, sessionManager: manager });
    const session = sdk.session;
    await session.bindExtensions({ onError: issue => errors.push(issue.error), uiContext: {
      notify: (message: string) => { notices.push(message); },
      setWidget: () => {}, setStatus: () => {}, theme: { fg: (_color: string, text: string) => text },
      custom: async () => { inspectorOpens++; },
    } as any });
    const oldRunner = session.extensionRunner!, oldContext = oldRunner.createCommandContext();
    const inspect = async () => {
      const runner = session.extensionRunner!, command = runner.getCommand("actor-inspector");
      assert.ok(command);
      await command.handler("", runner.createCommandContext());
    };
    await inspect(); assert.equal(inspectorOpens, 1);
    const physical = fs.statSync(paths.directory, { bigint: true });
    await session.reload();
    assert.notEqual(session.extensionRunner, oldRunner);
    assert.throws(() => oldContext.sessionManager, /stale/u);
    assert.deepEqual(starts, ["startup", "reload"]);
    assert.deepEqual(shutdowns, ["reload"]);
    assert.equal(session.sessionManager, manager);
    assert.equal(fs.statSync(paths.directory, { bigint: true }).ino, physical.ino);
    await inspect();
    assert.equal(inspectorOpens, 2, notices.join("\n"));
    session.setActiveToolsByName(["actors_spawn"]);
    try { await session.prompt("Run the isolated reload fixture."); }
    catch (error) { throw providerFault ? providerFault.value : error; }
    if (providerFault) throw providerFault.value;
    assert.deepEqual(errors, []);
    assert.equal(births.births.length, 1);
    const meta = JSON.parse(await readFile(join(stateDir, "run.json"), "utf8"));
    assert.equal(meta.run, run); assert.equal(meta.ownerId, owner); assert.equal(meta.pid, births.births[0]?.pid);
    assert.equal(JSON.parse(await readFile(resultPath, "utf8")).terminal_acceptance, "natural");
    assert.equal(JSON.parse(await readFile(join(stateDir, "terminal-handled.json"), "utf8")).run_instance_id, meta.run_instance_id);
    const saved = manager.getBranch().filter(row => row.type === "custom_message" && row.customType === "pi-actors-run-batch");
    assert.equal(saved.length, 1);
    const card = saved[0]; assert.ok(card?.type === "custom_message" && typeof card.content === "string");
    assert.match(card.content, /reload-result/u);
    assert.equal(providerTexts.filter(text => text === card.content).length, 1);
    const batch = freshCoreHeaders(card.content)[0]._completion.batch_id;
    const { journal } = observeDirectRunDeliveryJournal(root, owner);
    assert.equal(journal?.completion_batch, undefined);
    assert.deepEqual(journal?.receipts.map(row => row.delivery_id), [batch]);
  } catch (error) { failures.push(error); }
  finally {
    let settled = false;
    try {
      if (births.births.length) {
        assert.equal(births.births.length, 1);
        await joinFixtureRunners([{ birth: births.births[0]!, path: resultPath }]);
      }
      settled = true;
    } catch (error) { failures.push(error); }
    try { births.restore(); } catch (error) { failures.push(error); }
    if (settled) try { await sdk?.dispose(); } catch (error) { failures.push(error); }
    if (!failures.length) try {
      for (const birth of births.births) requireFreshFixtureAbsence(birth);
      retainReloadFixtureState = false;
    } catch (error) { failures.push(error); }
    if (failures.length) t.diagnostic(`SDK reload fixture retained: ${agentDir}`);
  }
  await (await import("./fixtures/runner-completion.ts")).throwFixtureErrors(failures);
});

test("Flat SDK bootstraps and launches after first use and whole loss under a fresh lifetime of the same saved session", async t => {
  const { planDirectRunSessionSeed } = await import("../lib/async-runs.ts");
  const { observeDirectRunSessionVacancy } = await import("../lib/runs-ownership.ts");
  const { createAgentSessionRuntime, createAgentSessionServices, createAgentSessionFromServices, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const root = await mkdtemp(join(agentDir, "flat-loss-"));
  const stateRoot = join(root, "tmp", "pi-actors"); await mkdir(stateRoot, { recursive: true });
  const script = join(root, "boot-work.cjs");
  await writeFile(script, `const fs=require('node:fs'), [ready,gate,text]=process.argv.slice(2);
const next=ready+'.'+process.pid; fs.writeFileSync(next,String(process.pid)); fs.renameSync(next,ready);
const timer=setInterval(()=>{if(fs.existsSync(gate)){clearInterval(timer);clearTimeout(deadline);process.stdout.write(text);}},10);
const deadline=setTimeout(()=>{clearInterval(timer);process.exitCode=97;},20000);`);
  type Kernel = ReturnType<typeof createActorExtensionRuntime>;
  type Context = Parameters<Kernel["onSessionStart"]>[0];
  const starts: { kernel: Kernel; ctx: Context; reason: string }[] = [], errors: unknown[] = [];
  const manager = SessionManager.create(agentDir, join(root, "sessions"));
  manager.appendMessage({ role: "user", content: "Saved before first flat admission", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Controlled saved reply" }], timestamp: Date.now(),
    api: "openai-completions", provider: "openai", model: "fixture", stopReason: "stop",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const owner = manager.getSessionId(), file = manager.getSessionFile()!, transcript = await readFile(file);
  const seed = planDirectRunSessionSeed(stateRoot, owner)!;
  const provision = async (files = seed.files) => {
    await mkdir(seed.directory);
    for (const { path, text } of files) await writeFile(path, text, { flag: "wx" });
  };
  const legacy = claimRunStateDirectory(join(getRunStateRoot(), owner, "saved-run"), "saved-run");
  const legacyMeta = join(legacy, "run.json"), legacyResult = join(legacy, "result.json");
  await writeFile(legacyMeta, JSON.stringify({ run: "saved-run", ownerId: owner, state_dir: legacy, run_instance_id: "legacy" }));
  await writeFile(legacyResult, '{"code":0,"run_instance_id":"legacy"}');
  const readLegacy = () => Promise.all([legacyMeta, legacyResult].map(path => readFile(path)));
  const legacyBytes = await readLegacy();
  let sends = 0;
  const sdk = await createAgentSessionRuntime(async ({ cwd, sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({ cwd, agentDir,
      settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
      resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        extensionFactories: [pi => {
          const kernel = createActorExtensionRuntime({ ...pi, sendMessage() { sends++; assert.fail("No fixture delivery"); } }, stateRoot);
          pi.on("session_start", async (event, ctx) => {
            const busy = { ...ctx, isIdle: () => false, hasPendingMessages: () => false };
            starts.push({ kernel, ctx: busy, reason: event.reason }); await kernel.onSessionStart(busy, event);
          });
          pi.on("session_shutdown", (event, ctx) => kernel.onSessionShutdown(event.reason, ctx));
        }] } });
    const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, noTools: "all" });
    created.session.prompt = async () => assert.fail("SDK lifecycle fixture forbids model requests");
    return { ...created, services, diagnostics: services.diagnostics };
  }, { cwd: agentDir, agentDir, sessionManager: manager });
  const bind = async (session: typeof sdk.session) => { await session.bindExtensions({ onError: issue => errors.push(issue.error) }); };
  sdk.setRebindSession(bind);
  const current = () => starts.at(-1)!;
  const refused = ({ kernel, ctx } = current()) => {
    assert.equal(kernel.getDirectRunLauncher(ctx), undefined);
    assert.ok(kernel.getDirectRunInspector);
    assert.equal(kernel.getDirectRunInspector(ctx), undefined);
    assert.deepEqual(kernel.readDirectRunInventory(ctx), { state: "unavailable", reason: "session_unavailable" });
  };
  const reopen = async () => {
    const previous = current().ctx.sessionManager;
    assert.equal((await sdk.newSession()).cancelled, false);
    assert.notEqual(sdk.session.sessionManager.getSessionId(), owner);
    assert.equal((await sdk.switchSession(file)).cancelled, false);
    const next = current(); assert.equal(next.reason, "resume");
    assert.equal(next.ctx.sessionManager.getSessionId(), owner); assert.notEqual(next.ctx.sessionManager, previous);
    assert.equal(sdk.session.sessionManager.getSessionFile(), file);
    return next;
  };
  const open = fs.openSync, kill = process.kill, spawn = childProcess.spawn;
  const watchCapture = captureFixtureDirectoryWatches(t, stateRoot), { watches } = watchCapture;
  const oldOpens: string[] = [], signals: unknown[] = [];
  const settled: { birth: ReturnType<typeof bindFixtureBirth>; workloadPid: number }[] = [];
  const births: ReturnType<typeof observeFixtureBirth>[] = [];
  const closedAt = new Map<ReturnType<typeof observeFixtureBirth>, number>();
  let launching = false;
  childProcess.spawn = ((...args: unknown[]) => {
    assert.equal(launching, true, "No dispatch outside the two explicit fixture launches");
    const runner: childProcess.ChildProcess = Reflect.apply(spawn, childProcess, args);
    const birth = observeFixtureBirth(runner);
    runner.once("close", () => { closedAt.set(birth, performance.now()); });
    births.push(birth);
    return runner;
  }) as typeof childProcess.spawn;
  fs.openSync = ((path, ...args) => {
    if (String(path).startsWith(`${legacy}${sep}`)) oldOpens.push(String(path));
    return Reflect.apply(open, fs, [path, ...args]);
  }) as typeof fs.openSync;
  process.kill = (pid, signal) => {
    if (signal !== 0) { signals.push([pid, signal]); return assert.fail("No stop or signal in the natural launch fixture"); }
    return kill(pid, signal);
  };
  syncBuiltinESMExports();
  const runWork = async ({ kernel, ctx }: ReturnType<typeof current>, phase: "first" | "after-loss") => {
    const launch = kernel.getDirectRunLauncher(ctx);
    assert.ok(launch);
    const ready = join(root, `${phase}-ready`), gate = join(root, `${phase}-gate`), text = `Flat SDK actual work: ${phase} 🌱`;
    const before = births.length;
    retainBootstrapFixtureState = true;
    let meta;
    try {
      launching = true;
      meta = launch({ template: "{node} {script} {ready} {gate} {text}", values: { node: process.execPath, script, ready, gate, text } });
    } finally { launching = false; }
    assert.equal(births.length, before + 1);
    const birth = bindFixtureBirth(births.slice(before), meta.pid);
    assert.deepEqual([meta.run, meta.ownerId, meta.state_dir], ["run-0", owner, join(seed.directory, "run-0")]);
    for (let i = 0; i < 500 && !fs.existsSync(ready) && !birth.close; i++) await delay(20);
    const workloadPid = Number(await readFile(ready, "utf8"));
    assert.ok(Number.isSafeInteger(workloadPid) && workloadPid > 0 && workloadPid !== birth.pid);
    assert.equal(readProcessLiveness(workloadPid), "alive");
    await writeFile(gate, "go", { flag: "wx" });
    const outcome = join(meta.state_dir, "result.json");
    await joinFixtureRunners([{ birth, path: outcome }]);
    assert.ok(Number.isFinite(closedAt.get(birth)), "Runner close was observed from original birth");
    assert.equal(readProcessLiveness(workloadPid), "dead", "Fresh ESRCH for the observed workload, not whole-scope closure");
    settled.push({ birth, workloadPid });
    const saved = JSON.parse(await readFile(outcome, "utf8"));
    assert.deepEqual([saved.run_instance_id, saved.terminal_acceptance, saved.code], [meta.run_instance_id, "natural", 0]);
    assert.equal(saved.output.source.run_instance_id, meta.run_instance_id);
    assert.equal(saved.output.source.path, join(meta.state_dir, "stdout.txt"));
    assert.equal(await readFile(saved.output.source.path, "utf8"), text);
    assert.equal(saved.output.source.sha256, createHash("sha256").update(text).digest("hex"));
    assert.deepEqual(kernel.readDirectRunInventory(ctx, "done"), { state: "available", coverage: "observed",
      runs: [{ run: meta.run, state_dir: meta.state_dir, ownerId: owner, run_instance_id: meta.run_instance_id, status: "done" }] });
    const lookup = kernel.readDirectRunEvidence(ctx, meta.run, { view: "recipe" });
    assert.ok(lookup && "identity" in lookup && "launch" in lookup);
    assert.equal(lookup.identity.run, meta.run);
    assert.equal((lookup.launch.values as Record<string, unknown>).text, text);
    return { meta };
  };
  const propose = ({ kernel, ctx }: ReturnType<typeof current>, expected: Awaited<ReturnType<typeof runWork>>["meta"]) => {
    const entry = kernel.onTurnEnd(completedBoundary(), ctx)?.entries?.at(-1);
    assert.equal(entry?.type, "custom_message");
    const content = entry.content;
    assert.ok(typeof content === "string");
    const { completion_batch: batch } = observeDirectRunDeliveryJournal(stateRoot, owner).journal;
    assert.equal(batch?.phase, "pending");
    assert.deepEqual(batch!.members.map(member => [member.run, member.run_instance_id, member.state_dir]),
      [[expected.run, expected.run_instance_id, expected.state_dir]]);
    return { entry, batch: batch!, content };
  };
  try {
    assert.equal(observeDirectRunSessionVacancy(stateRoot, owner).state, "absent");
    await bind(sdk.session);
    assert.equal(current().reason, "startup");
    assert.ok(current().kernel.getDirectRunLauncher(current().ctx));
    assert.deepEqual(current().kernel.readDirectRunInventory(current().ctx), { state: "available", coverage: "observed", runs: [] });
    for (const { path, text } of seed.files) assert.equal(await readFile(path, "utf8"), text);
    assert.deepEqual(watches.map(entry => entry.path), [seed.directory]);
    const retained = current();
    const { meta: first } = await runWork(retained, "first");
    const { entry: oldEntry, batch: oldBatch, content: oldText } = propose(retained, first);
    assert.ok(oldText.includes("Flat SDK actual work: first 🌱"));
    const firstDelivery = await readFile(directRunSessionPaths(stateRoot, owner)!.deliveryPath);
    const firstResult = await readFile(join(first.state_dir, "result.json"));
    const launch = retained.kernel.getDirectRunLauncher(retained.ctx);
    const inspector = retained.kernel.getDirectRunInspector?.(retained.ctx);
    assert.ok(launch && inspector && inspector.isCurrent());
    assert.equal(inspector.observeList().items[0]?.runInstanceId, first.run_instance_id);
    const detached = join(root, "detached-session");
    await watchCapture.moveFrame(seed.directory, detached); // The old physical object is preserved separately.
    assert.equal(inspector.isCurrent(), false); refused(retained);
    assert.throws(() => launch({ template: "never-run" }), /session is unavailable or changed/);
    assert.equal(observeDirectRunSessionVacancy(stateRoot, owner).state, "absent");
    const reborn = await reopen();
    assert.ok(reborn.kernel.getDirectRunLauncher(reborn.ctx));
    assert.deepEqual(reborn.kernel.readDirectRunInventory(reborn.ctx), { state: "available", coverage: "observed", runs: [] });
    for (const { path, text } of seed.files) assert.equal(await readFile(path, "utf8"), text);
    assert.throws(() => launch({ template: "never-run" }), /session is unavailable or changed/);
    reborn.kernel.onContext([oldEntry], reborn.ctx); // A previously proposed entry is data, not fresh admission.
    for (const { path, text } of seed.files) assert.equal(await readFile(path, "utf8"), text);
    const { meta: second } = await runWork(reborn, "after-loss");
    assert.equal(second.state_dir, first.state_dir);
    assert.notEqual(second.run_instance_id, first.run_instance_id);
    const { entry: newEntry, batch: newBatch, content: newText } = propose(reborn, second);
    assert.ok(newText.includes("Flat SDK actual work: after-loss 🌱"));
    assert.ok(!newText.includes("Flat SDK actual work: first 🌱"));
    assert.notEqual(newBatch.batch_id, oldBatch.batch_id);
    const { deliveryPath } = directRunSessionPaths(stateRoot, owner)!;
    const secondDelivery = await readFile(deliveryPath);
    reborn.kernel.onContext([oldEntry], reborn.ctx);
    assert.deepEqual(await readFile(deliveryPath), secondDelivery);
    assert.equal(fs.existsSync(join(second.state_dir, "terminal-handled.json")), false);
    reborn.kernel.onContext([newEntry], reborn.ctx);
    const admitted = observeDirectRunDeliveryJournal(stateRoot, owner).journal;
    assert.equal(admitted.completion_batch, undefined);
    assert.deepEqual(admitted.receipts.map(receipt => receipt.delivery_id), [newBatch.batch_id]);
    assert.equal(JSON.parse(await readFile(join(second.state_dir, "terminal-handled.json"), "utf8")).run_instance_id, second.run_instance_id);
    await watchCapture.moveFrame(seed.directory, join(root, "detached-reborn-session"));
    refused(reborn);
    const watchedSlot = () => watches.filter(entry => entry.path === seed.directory).length;
    const beforePartial = watchedSlot();
    await provision(seed.files.slice(0, 1));
    await reopen(); refused();
    assert.equal(observeDirectRunSessionVacancy(stateRoot, owner).state, "occupied");
    assert.deepEqual(fs.readdirSync(seed.directory), [".names.json"]);
    assert.equal(watchedSlot(), beforePartial, "No watcher may admit occupied partial support");
    for (const { path, text } of seed.files.slice(1)) await writeFile(path, text, { flag: "wx" });
    refused(); // Filling support does not arm an already-refused SDK manager.
    const fresh = await reopen();
    assert.ok(fresh.kernel.getDirectRunLauncher(fresh.ctx));
    assert.deepEqual(fresh.kernel.readDirectRunInventory(fresh.ctx), { state: "available", coverage: "observed", runs: [] });
    assert.equal(inspector.isCurrent(), false);
    assert.throws(() => launch({ template: "never-run" }), /session is unavailable or changed/);
    for (const { path, text } of seed.files) assert.equal(await readFile(path, "utf8"), text);
    assert.deepEqual(await readFile(join(detached, first.run, "result.json")), firstResult);
    assert.deepEqual(await readFile(join(detached, ".delivery.json")), firstDelivery);
    assert.equal(fs.existsSync(join(detached, first.run, "terminal-handled.json")), false);
  } catch (error) {
    if (retainBootstrapFixtureState) t.diagnostic(`Retaining bootstrap launch fixture state: ${root}`);
    throw error;
  } finally {
    try { await sdk.dispose(); }
    finally { fs.openSync = open; process.kill = kill; childProcess.spawn = spawn; watchCapture.restore(); }
  }
  await watchCapture.awaitClose(watches);
  assert.ok(watches.some(entry => entry.path === seed.directory), "Admitted lifetimes own an actual watcher");
  assert.deepEqual([oldOpens, signals, errors, sends, births.length], [[], [], [], 0, 2]);
  assert.deepEqual(await readLegacy(), legacyBytes);
  const reopenedTranscript = await readFile(file);
  assert.deepEqual(reopenedTranscript.subarray(0, transcript.length), transcript);
  const appended = reopenedTranscript.subarray(transcript.length).toString("utf8").trim().split("\n").filter(Boolean);
  assert.ok(appended.every(line => JSON.parse(line).type === "thinking_level_change"), "Only SDK thinking-level bookkeeping may be appended");
  assert.equal(settled.length, 2);
  for (const { birth, workloadPid } of settled) {
    requireFreshFixtureAbsence(birth);
    assert.equal(readProcessLiveness(workloadPid), "dead");
  }
  await Promise.all([rm(root, { recursive: true }), rm(legacy, { recursive: true })]);
  retainBootstrapFixtureState = false;
});

test("Flat SDK public spawn and registered async tool use the original private launch binding", async t => {
  const sdk = await import("@earendil-works/pi-coding-agent");
  const requireSdk = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const manifest = requireSdk.resolve("@earendil-works/pi-agent-core/package.json");
  const { runToolCall } = await import(new URL(JSON.parse(await readFile(manifest, "utf8")).exports["."].import, pathToFileURL(manifest)).href);
  const root = await mkdtemp(join(agentDir, "flat-tool-launch-")), stateRoot = join(root, "tmp", "pi-actors");
  await mkdir(stateRoot, { recursive: true });
  const script = join(root, "child.cjs");
  await writeFile(script, `const fs=require('node:fs'), [ready,gate,text]=process.argv.slice(2);
const next=ready+'.'+process.pid; fs.writeFileSync(next,String(process.pid)); fs.renameSync(next,ready);
const timer=setInterval(()=>{if(fs.existsSync(gate)){clearInterval(timer);clearTimeout(deadline);process.stdout.write(text);}},10);
const deadline=setTimeout(()=>{clearInterval(timer);process.exitCode=97;},20000);`);
  const manager = sdk.SessionManager.inMemory(root), owner = manager.getSessionId();
  const paths = directRunSessionPaths(stateRoot, owner)!, legacy = join(getRunStateRoot(), owner);
  const settings = sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  let kernel!: ReturnType<typeof createActorExtensionRuntime>, original!: Parameters<typeof kernel.onSessionStart>[0];
  let sends = 0;
  const loader = new sdk.DefaultResourceLoader({ cwd: root, agentDir, settingsManager: settings,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [pi => {
      kernel = createActorExtensionRuntime({ ...pi, sendMessage() { sends++; assert.fail("No auto delivery in this idle tool-call probe"); } },
        stateRoot);
      pi.on("session_start", async (event, ctx) => {
        original = { ...ctx, isIdle: () => false };
        await kernel.onSessionStart(original, event);
      });
      kernel.registerCoreTools();
    }] });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const { session } = await sdk.createAgentSession({ cwd: root, agentDir, resourceLoader: loader, sessionManager: manager, settingsManager: settings });
  session.prompt = async () => assert.fail("This SDK runToolCall fixture forbids inference");
  const errors: unknown[] = [], births: ReturnType<typeof observeFixtureBirth>[] = [];
  const closeTimes = new Map<ReturnType<typeof observeFixtureBirth>, number>();
  const settled: { birth: typeof births[number]; workloadPid: number }[] = [];
  const spawn = childProcess.spawn, watchCapture = captureFixtureDirectoryWatches(t, stateRoot);
  let expectedBirth = false;
  childProcess.spawn = ((...args: unknown[]) => {
    assert.equal(expectedBirth, true, "Unexpected dispatch outside the two admitted tool calls");
    const child: childProcess.ChildProcess = Reflect.apply(spawn, childProcess, args);
    const birth = observeFixtureBirth(child);
    child.once("close", () => { closeTimes.set(birth, performance.now()); });
    births.push(birth);
    return child;
  }) as typeof childProcess.spawn;
  syncBuiltinESMExports();
  try {
    await session.bindExtensions({ onError: issue => errors.push(issue.error) });
    assert.equal(original.sessionManager, manager);
    assert.equal(typeof kernel.getDirectRunLauncher(original), "function");
    const call = async (name: string, id: string, args: Record<string, unknown>) => {
      const tool = session.agent.state.tools.find(item => item.name === name);
      assert.ok(tool, `Expected actual active SDK tool ${name}`);
      const toolCall = { type: "toolCall", id, name, arguments: args };
      return runToolCall(toolCall, { tools: [tool], context: { systemPrompt: "", messages: [], tools: [tool] }, assistantMessage: { role: "assistant", content: [toolCall] } });
    };
    const template = "{node} {script} {ready} {gate} {text}";
    const toolName = "fixture_flat_launch";
    const registered = await call("actors_tool_register", "flat-register", { name: toolName, template, async: true,
      description: "Local flat SDK fixture command", defaults: { node: process.execPath, script } });
    assert.equal(registered.isError, false, JSON.stringify(registered.result.content));
    assert.equal(registered.result.details.callable_now, true);
    assert.equal(births.length, 0, "Registration is not invocation");
    const keys = ["spawn", "tool"] as const;
    for (const source of keys) {
      const tool = source === "spawn" ? "actors_spawn" : toolName;
      const run = `via-${source}`, id = `flat-${source}`, text = `Body for ${source} 🌱`;
      const ready = join(root, `${run}-ready`), gate = join(root, `${run}-gate`);
      const args = source === "spawn" ? { as: `run:${run}`, template, values: { node: process.execPath, script, ready, gate, text } }
        : { run_id: run, ready, gate, text };
      const before: number = births.length;
      let response;
      retainToolLaunchFixtureState = true;
      try { expectedBirth = true; response = await call(tool, id, args); }
      finally { expectedBirth = false; }
      assert.equal(response.isError, false, JSON.stringify(response.result.content));
      const meta = response.result.details;
      assert.equal(births.length, before + 1);
      const birth = bindFixtureBirth(births.slice(before), meta.pid);
      assert.deepEqual([meta.run, meta.ownerId, meta.state_dir, meta.launch_source, meta.launch_correlation.tool_call_id],
        [run, owner, join(paths.directory, run), source, id]);
      assert.deepEqual([meta.file_navigation.state, meta.file_navigation.directory, meta.file_navigation.run_instance_id],
        ["available", meta.state_dir, meta.run_instance_id]);
      assert.equal(Object.hasOwn(meta, "launchRun"), false);
      for (let i = 0; i < 500 && !fs.existsSync(ready) && !birth.close; i++) await delay(20);
      const workloadPid = Number(await readFile(ready, "utf8"));
      assert.ok(Number.isSafeInteger(workloadPid) && workloadPid > 0 && workloadPid !== birth.pid);
      assert.equal(readProcessLiveness(workloadPid), "alive");
      await writeFile(gate, "go", { flag: "wx" });
      const outcome = join(meta.state_dir, "result.json");
      await joinFixtureRunners([{ birth, path: outcome }]);
      assert.ok(Number.isFinite(closeTimes.get(birth)));
      assert.equal(readProcessLiveness(workloadPid), "dead");
      settled.push({ birth, workloadPid });
      const accepted = JSON.parse(await readFile(outcome, "utf8"));
      assert.deepEqual([accepted.run_instance_id, accepted.terminal_acceptance, accepted.code], [meta.run_instance_id, "natural", 0]);
      assert.equal(accepted.output.source.path, join(meta.state_dir, "stdout.txt"));
      assert.equal(await readFile(accepted.output.source.path, "utf8"), text);
      if (source === "spawn") {
        assert.ok(meta.next_actions.includes(`actors_inspect run=${run}`));
        const summary = await call("actors_inspect", "flat-spawn-summary", { run });
        assert.equal(summary.isError, false);
        assert.deepEqual([summary.result.details.run, summary.result.details.status, summary.result.details.exit_code], [run, "done", 0]);
        assert.ok(summary.result.details.events.length > 0);
        assert.equal(summary.result.details.files.stdout.path, join(meta.state_dir, "stdout.txt"));
        assert.doesNotMatch(summary.result.content[0].text, /Body for spawn/);
      }
    }
    const ledger = JSON.parse(await readFile(paths.ledgerPath, "utf8"));
    assert.deepEqual(Object.keys(ledger.names).sort(), ["via-spawn", "via-tool"]);
    assert.equal(fs.existsSync(legacy), false);
    const visible = await call("actors_inspect", "flat-list", {});
    assert.equal(visible.isError, false);
    assert.deepEqual(visible.result.details.runs.map((row: Record<string, unknown>) => [row.run, row.status]).sort(), [["via-spawn", "done"], ["via-tool", "done"]]);
    assert.deepEqual(parseDocument(visible.result.content[0].text).toJS(), visible.result.details);
    const invalid = claimRunStateDirectory(join(paths.directory, "partial"), "partial");
    await writeFile(join(invalid, "run.json"), "{broken fixture");
    const partial = await call("actors_inspect", "flat-list-partial", {});
    assert.equal(partial.result.details.partial, true);
    assert.equal(partial.result.details.runs.length, 2);
    assert.equal(await readFile(join(invalid, "run.json"), "utf8"), "{broken fixture");
    const detached = join(root, "old-slot");
    await watchCapture.moveFrame(paths.directory, detached);
    const oldNames = await readFile(join(detached, ".names.json"));
    for (const [tool, args] of [["actors_spawn", { as: "run:must-refuse", template }], [toolName, { run_id: "must-refuse", ready: "no", gate: "no", text: "no" }]] as const) {
      const refused = await call(tool, "flat-revoked", args);
      assert.equal(refused.isError, true);
      assert.match(refused.result.content[0].text, /Flat Run launch session is unavailable or changed/);
    }
    const unadmitted = await call("actors_inspect", "flat-list-revoked", {});
    assert.equal(unadmitted.isError, true);
    assert.match(unadmitted.result.content[0].text, /Runs are unavailable for this session/);
    const unavailable = await call("actors_inspect", "flat-summary-revoked", { run: "via-tool" });
    assert.equal(unavailable.isError, true);
    assert.match(unavailable.result.content[0].text, /Run not found in this session/);
    assert.equal(births.length, 2);
    assert.deepEqual(await readFile(join(detached, ".names.json")), oldNames);
    assert.equal(fs.existsSync(join(detached, "must-refuse")), false);
    assert.equal(fs.existsSync(paths.directory), false);
    assert.equal(fs.existsSync(legacy), false);
    assert.equal(sends, 0); assert.deepEqual(errors, []);
    assert.deepEqual(session.messages, [], "runToolCall exercises real host validation and dispatch, not a model turn or transcript commit");
  } catch (error) {
    if (retainToolLaunchFixtureState) t.diagnostic(`Retaining flat tool launch fixture state: ${root}`);
    throw error;
  } finally {
    try { if (original) kernel.onSessionShutdown("quit", original); }
    finally { childProcess.spawn = spawn; watchCapture.restore(); session.dispose(); }
  }
  await watchCapture.awaitClose(watchCapture.watches);
  assert.equal(settled.length, 2);
  for (const { birth, workloadPid } of settled) {
    requireFreshFixtureAbsence(birth);
    assert.equal(readProcessLiveness(workloadPid), "dead");
  }
  await rm(root, { recursive: true });
  retainToolLaunchFixtureState = false;
});

test("Flat SDK Control refuses actuation without probing either Run route", async t => {
  const sdk = await import("@earendil-works/pi-coding-agent");
  const requireSdk = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const manifest = requireSdk.resolve("@earendil-works/pi-agent-core/package.json");
  const { runToolCall } = await import(new URL(JSON.parse(await readFile(manifest, "utf8")).exports["."].import, pathToFileURL(manifest)).href);
  const root = await mkdtemp(join(agentDir, "flat-control-guard-")), manager = sdk.SessionManager.inMemory(root);
  const owner = manager.getSessionId(), paths = directRunSessionPaths(root, owner)!;
  const settings = sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  let kernel!: ReturnType<typeof createActorExtensionRuntime>, original!: Parameters<typeof kernel.onSessionStart>[0];
  const errors: unknown[] = [];
  const loader = new sdk.DefaultResourceLoader({ cwd: root, agentDir, settingsManager: settings,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [pi => {
      kernel = createActorExtensionRuntime({ ...pi, sendMessage() { assert.fail("No delivery in a predispatch refusal fixture"); } },
        root);
      pi.on("session_start", async (event, ctx) => {
        original = { ...ctx, isIdle: () => false };
        await kernel.onSessionStart(original, event);
      });
      kernel.registerCoreTools();
    }] });
  await loader.reload(); assert.deepEqual(loader.getExtensions().errors, []);
  const { session } = await sdk.createAgentSession({ cwd: root, agentDir, resourceLoader: loader, sessionManager: manager, settingsManager: settings });
  session.prompt = async () => assert.fail("No model requests in this audit");
  const legacyRoot = join(getRunStateRoot(), owner);
  const saved = new Map<string, string>();
  const seed = async (path: string, value: object, flag = "w") => {
    const text = JSON.stringify(value);
    await writeFile(path, text, { flag }); saved.set(path, text);
  };
  const run = "same-name", legacy = join(legacyRoot, run), flat = join(paths.directory, run), flatOnly = join(paths.directory, "flat-only");
  const held = join(root, "held-session"), metadataPath = join(legacy, "run.json");
  let detached = false;
  try {
    await session.bindExtensions({ onError: issue => errors.push(issue.error) });
    assert.equal(original.sessionManager, manager);
    assert.equal(typeof kernel.getDirectRunLauncher(original), "function");
    const call = (name: string, args: Record<string, unknown>) => {
      const tool = session.agent.state.tools.find(item => item.name === name); assert.ok(tool);
      const toolCall = { type: "toolCall", id: `flat-audit-${name}-${String(args.action ?? args.view)}`, name, arguments: args };
      return runToolCall(toolCall, { tools: [tool], context: { systemPrompt: "", messages: [], tools: [tool] }, assistantMessage: { role: "assistant", content: [toolCall] } });
    };
    const control = (action: string, options: Record<string, unknown> = {}, name = "actors_control_apply") => call(name, { target: `run:${run}`, action, ...options });
    const inspect = () => call("actors_inspect", { run });
    session.setActiveToolsByName(["actors_control_apply", "actors_inspect", "message"]);
    for (const [dir, name, id] of [[flat, run, "flat-generation"], [flatOnly, "flat-only", "flat-only-generation"]]) {
      claimRunStateDirectory(dir, name);
      await seed(join(dir, "run.json"), { ownerId: owner, delivery_owner_id: owner, run: name, run_instance_id: id,
        state_dir: dir, outcome_protocol: RUN_OUTCOME_PROTOCOL, control: ["flat-pause"] });
    }
    claimRunStateDirectory(legacy, run);
    // Same logical owner and name, deliberately different generation and declaration. No PID/physical producer.
    // A mismatched recorded directory keeps a guard regression from acting on the old fixture.
    await seed(metadataPath, { ownerId: owner, run, run_instance_id: "legacy-generation",
      state_dir: join(legacyRoot, "guarded-other-slot"), outcome_protocol: RUN_OUTCOME_PROTOCOL, control: ["legacy-pause"] });
    await seed(join(legacy, "result.json"), { run_instance_id: "legacy-generation", code: 0,
      completedAt: "2026-01-01T00:00:00.000Z", terminal_acceptance: "natural" });
    await seed(join(legacy, "endpoint.json"), { type: "named-pipe", path: join(root, "no-transport"), run_instance_id: "legacy-generation" });
    const checked = await inspect(); assert.equal(checked.isError, false);
    assert.equal(checked.result.details.files.directory, flat);
    assert.doesNotMatch(JSON.stringify(checked.result.details), /legacy-pause|legacy-generation/);

    const shared = [getRunStateRoot(), join(root, "no-transport")];
    const unsafe: string[] = [];
    let applying = false;
    const observe = (name: string, target: unknown) => {
      const path = String(target);
      if (applying && (shared.some(base => path === base || path.startsWith(base + sep)) ||
        [paths.directory, held].some(base => path.startsWith(base + sep)))) unsafe.push(`${name}: ${path}`);
    };
    const fileMocks = (["readFileSync", "openSync", "lstatSync", "statSync", "existsSync", "readdirSync", "mkdirSync", "rmSync"] as const).map(name => {
      const original = fs[name] as (...args: unknown[]) => unknown;
      return t.mock.method(fs, name, (...args: unknown[]) => {
        observe(name, args[0]); return Reflect.apply(original, fs, args);
      });
    });
    const forbidden = (operation: string) => () => { unsafe.push(operation); throw new Error(`Unexpected ${operation} in this fixture`); };
    const native = t.mock.method(process, "kill", forbidden("PID probe or signal"));
    const spawn = t.mock.method(childProcess, "spawn", forbidden("native dispatch"));
    const spawnSync = t.mock.method(childProcess, "spawnSync", forbidden("synchronous native dispatch"));
    const connect = t.mock.method(net, "createConnection", forbidden("endpoint connection"));
    syncBuiltinESMExports();
    try {
      const denied = "Control actuation unavailable in isolated flat mode";
      const guarded = async (operation: () => ReturnType<typeof call>) => {
        applying = true;
        try { return await operation(); }
        finally { applying = false; }
      };
      const apply = (action: string, options: Record<string, unknown> = {}, name?: string) => guarded(() => control(action, options, name));
      for (const phase of ["admitted", "revoked"] as const) {
        if (phase === "revoked") {
          fs.renameSync(paths.directory, held); detached = true;
          assert.equal(kernel.getDirectRunLauncher(original), undefined);
          assert.equal(original.sessionManager, manager);
          const refused = await inspect(); assert.equal(refused.isError, true);
          assert.match(refused.result.content[0].text, /Run not found in this session/);
        }
        for (const action of ["review.retry", "review.reset", "unknown"]) {
          const reply = await apply(action, { target: "runtime", verbose: action === "unknown", input: { scope: "tool", note: "do not echo this input" } });
          assert.equal(reply.isError, true, `${phase}: ${action}`);
          const text = reply.result.content[0].text;
          assert.match(text, /^\n[^\n]/u);
          assert.deepEqual(parseDocument(text).toJS(), { target: "runtime", action, result: denied });
          assert.deepEqual(reply.result.details, {});
        }
        const savedCall = await apply("shutdown", { target: "runtime" }, "message");
        assert.equal(savedCall.isError, true);
        assert.deepEqual(parseDocument(savedCall.result.content[0].text).toJS(), { target: "runtime", action: "shutdown", result: denied });
        const malformed = await apply("kill", { target: "run:../invalid" });
        assert.equal(malformed.isError, true);
        assert.match(malformed.result.content[0].text, /invalid control Run target/);
      }
      const long = await apply("pause", { target: `run:${"x".repeat(Limits.RUN_DELIVERY_MODEL_MAX_BYTES)}`, verbose: true });
      assert.equal(long.isError, true);
      const text = long.result.content[0].text;
      assert.ok(Buffer.byteLength(text) <= Limits.RUN_DELIVERY_MODEL_MAX_BYTES);
      assert.deepEqual(parseDocument(text).toJS(), {
        run: "[omitted]", run_omission: { reason: "response_too_large", shown: 0, omitted: 1, total: 1 }, action: "pause",
        result: "Run generation unavailable",
      });
      assert.deepEqual(unsafe, []);
    } finally {
      for (const mock of [...fileMocks, native, spawn, spawnSync, connect]) mock.mock.restore();
      syncBuiltinESMExports();
    }
    for (const [path, text] of saved) {
      const selected: string = detached && path.startsWith(paths.directory + sep) ? held + path.slice(paths.directory.length) : path;
      assert.equal(await readFile(selected, "utf8"), text);
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(session.messages, []);
  } finally {
    // Outgoing shutdown observes the missing original frame; do not resurrect it to make teardown succeed.
    try { if (original) kernel.onSessionShutdown("quit", original); }
    finally {
      session.dispose();
      await rm(legacyRoot, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("Flat SDK launch and shutdown ports follow the exact lifetime without partial-state repair or inferred stop authority", async t => {
  const { planDirectRunSessionSeed } = await import("../lib/async-runs.ts");
  const unavailableInventory = { state: "unavailable", reason: "session_unavailable" };
  const { createAgentSessionRuntime, createAgentSessionServices, createAgentSessionFromServices, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const root = await mkdtemp(join(agentDir, "flat-placement-"));
  const scopes: any[] = [], errors: unknown[] = [];
  let newSessions = 0, primeDir: string | undefined;
  // This fixture accepts pending completion batches only through explicit model-context envelopes.
  // Hold its real SDK contexts busy only across that intentional async-to-manual-ACK window so the
  // background idle debounce cannot race the captured pending bytes.
  let manualCompletionAckWindow = false;
  const factory = async ({ cwd, sessionManager, sessionStartEvent }: any) => {
    const scope: any = { urgent: [] }; scopes.push(scope);
    const reason = sessionStartEvent?.reason;
    if (reason === "new" || reason === "fork") {
      const owner = sessionManager.getSessionId(), seed = planDirectRunSessionSeed(root, owner)!;
      await mkdir(seed.directory);
      const partial = reason === "new" && ++newSessions === 2;
      for (const { path, text } of partial ? seed.files.slice(0, 1) : seed.files) await writeFile(path, text);
      if (reason === "new" && newSessions === 1) {
        const dir = join(seed.directory, "primed-at-start");
        claimRunStateDirectory(dir, "primed-at-start");
        await writeFlatTerminalRun(owner, "primed-at-start", "sdk-attention-prime", dir);
        appendRunTraceEvent(dir, { kind: "checkpoint.prime", summary: "Retained at the SDK lifetime admission", attention: "followup" });
        primeDir = dir;
      }
    }
    const services = await createAgentSessionServices({ cwd, agentDir,
      settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
      resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        extensionFactories: [pi => {
          scope.kernel = createActorExtensionRuntime({ ...pi, sendMessage(message, options) {
            assert.equal(options?.deliverAs, "steer", "fixture transports only the isolated urgent checkpoint");
            scope.urgent.push(message);
          } }, root);
          pi.on("session_start", async (event, ctx) => {
            scope.ctx = ctx; scope.reason = event.reason;
            const sdkIsIdle = typeof ctx.isIdle === "function" ? ctx.isIdle.bind(ctx) : undefined;
            ctx.isIdle = () => manualCompletionAckWindow ? false : sdkIsIdle ? sdkIsIdle() : true;
            const started = scope.kernel.onSessionStart(ctx, event);
            assert.equal(scope.kernel.getDirectRunLauncher(ctx), undefined);
            assert.deepEqual(scope.kernel.readDirectRunInventory(ctx), unavailableInventory);
            await started;
          });
          pi.on("session_shutdown", (event, ctx) => scope.kernel.onSessionShutdown(event.reason, ctx));
        }] } });
    const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, noTools: "all" });
    created.session.prompt = async () => assert.fail("No model requests in a placement-only lifecycle fixture");
    return { ...created, services, diagnostics: services.diagnostics };
  };
  const sdk = await createAgentSessionRuntime(factory, { cwd: agentDir, agentDir,
    sessionManager: SessionManager.create(agentDir, join(agentDir, "flat-placement-sessions")) });
  const bind = async (session: typeof sdk.session) => { await session.bindExtensions({ onError: error => errors.push(error.error) }); };
  sdk.setRebindSession(bind);
  const watchCapture = captureFixtureDirectoryWatches(t, root), nativeWatches = watchCapture.watches;
  try {
    const owner = sdk.session.sessionManager.getSessionId(), legacy = claimRunStateDirectory(join(getRunStateRoot(), owner, "keep-at-startup"), "keep-at-startup");
    const partialStartupDir = directRunSessionPaths(root, owner)!.directory;
    await mkdir(partialStartupDir); // An occupied partial scope must not bootstrap or fall back to legacy.
    const oldMetadata = JSON.stringify({ ownerId: owner, run: "keep-at-startup", run_instance_id: "legacy", state_dir: legacy, pid: 2_000_000_000 });
    await writeFile(join(legacy, "run.json"), oldMetadata);
    await writeFile(join(legacy, "result.json"), '{"code":0,"run_instance_id":"legacy"}');
    fs.utimesSync(legacy, new Date(0), new Date(0));
    const reviewSlots = [["draft-sleep", "launched"], ["tool-review", "lineage_pending"]].map(([slot, phase]) => ({
      directory: join(extensionTempDir, slot), text: JSON.stringify({ phase, fixture: "old review must stay untouched" }),
    }));
    for (const { directory, text } of reviewSlots) {
      await mkdir(directory);
      t.after(() => rm(directory, { recursive: true, force: true }));
      await writeFile(join(directory, "state.json"), text);
      fs.utimesSync(directory, new Date(0), new Date(0));
    }
    const legacyOpens: string[] = [];
    // Session start also ages out finished Runs of other sessions in the flat root, and their emptied directory.
    const expiredSession = directRunSessionPaths(root, "expired-owner")!.directory;
    const expiredRun = claimRunStateDirectory(join(expiredSession, "old-0"), "old-0");
    await writeFile(join(expiredRun, "run.json"), JSON.stringify({ ownerId: "expired-owner", run: "old-0", run_instance_id: "old", state_dir: expiredRun, pid: 0 }));
    for (const entry of fs.readdirSync(expiredRun)) fs.utimesSync(join(expiredRun, entry), new Date(0), new Date(0));
    fs.utimesSync(expiredRun, new Date(0), new Date(0));
    const startupOpen = fs.openSync, startupKill = process.kill;
    let primeReads = 0;
    fs.openSync = ((path, ...args) => {
      if (String(path).startsWith(`${legacy}${sep}`)) legacyOpens.push(String(path));
      if (primeDir && String(path) === join(primeDir, "trace.jsonl")) primeReads++;
      return Reflect.apply(startupOpen, fs, [path, ...args]);
    }) as typeof fs.openSync;
    process.kill = (pid, signal) => {
      if (pid === 2_000_000_000 && signal === 0) throw Object.assign(new Error("controlled absence"), { code: "ESRCH" });
      return startupKill(pid, signal);
    };
    syncBuiltinESMExports();
    try {
      await bind(sdk.session);
      const startup = scopes.at(-1);
      assert.equal(startup.reason, "startup");
      assert.equal(fs.existsSync(expiredSession), false);
      assert.equal(startup.kernel.getDirectRunLauncher(startup.ctx), undefined);
      assert.deepEqual(startup.kernel.readDirectRunInventory(startup.ctx), unavailableInventory);
      assert.deepEqual(fs.readdirSync(partialStartupDir), []);
      for (const { directory, text } of reviewSlots) assert.equal(await readFile(join(directory, "state.json"), "utf8"), text);
      assert.equal((await sdk.newSession()).cancelled, false);
    } finally { fs.openSync = startupOpen; process.kill = startupKill; syncBuiltinESMExports(); }
    assert.equal(await readFile(join(legacy, "run.json"), "utf8"), oldMetadata, "Startup must not retire an old owned Run by age");
    assert.deepEqual(legacyOpens, [], "Neither startup nor outgoing teardown may adopt legacy paths");
    await rm(legacy, { recursive: true, force: true }); // Controlled workload-free record, not a real PID.
    const fresh = scopes.at(-1), ownerId = sdk.session.sessionManager.getSessionId(), manager = fresh.ctx.sessionManager;
    assert.equal(fresh.reason, "new");
    const freshLaunch = fresh.kernel.getDirectRunLauncher({ ...fresh.ctx, sessionManager: manager });
    assert.equal(typeof freshLaunch, "function");
    const copied = { ...fresh.ctx, sessionManager: { getSessionId: () => ownerId } };
    assert.equal(fresh.kernel.getDirectRunLauncher(copied), undefined);
    const paths = directRunSessionPaths(root, ownerId)!;
    assert.equal(primeReads, 1, "SDK admission primes the existing exact-owner Trace before any reservation");
    assert.deepEqual(nativeWatches.map(watch => watch.path), [paths.directory, primeDir]);
    assert.deepEqual(fresh.urgent, []);
    await rm(primeDir!, { recursive: true, force: true }); // Controlled no-process terminal fixture only.
    const navigationContext = { ...fresh.ctx, sessionManager: manager };
    assert.deepEqual(fresh.kernel.readDirectRunInventory(navigationContext), { state: "available", coverage: "observed", runs: [] });
    assert.deepEqual(fs.readdirSync(paths.directory).sort(), [".delivery.json", ".names.json"]);
    const bytes = await readFile(paths.ledgerPath);
    const completed = join(paths.directory, "completed-0");
    claimRunStateDirectory(completed, "completed-0");
    await writeFlatTerminalRun(ownerId, "completed-0", "completed-sdk-generation", completed);
    assert.equal(fresh.kernel.readDirectRunEvidence(navigationContext, "completed-0", { view: "recipe" })?.identity.run, "completed-0");
    assert.equal(fresh.kernel.readDirectRunEvidence(copied, "completed-0", { view: "recipe" }), undefined);
    assert.equal(fresh.kernel.readDirectRunEvidence(copied, "completed-0", { view: "control" }), undefined);
    assert.deepEqual(fresh.kernel.readDirectRunEvidence(navigationContext, "completed-0", { view: "control" })?.journal,
      { state: "absent", bytes: null, retained: 0, partial: false });
    assert.deepEqual(fresh.kernel.readDirectRunInventory(navigationContext, "done"), { state: "available", coverage: "observed",
      runs: [{ run: "completed-0", state_dir: completed, ownerId, run_instance_id: "completed-sdk-generation", status: "done" }] });
    const busy = { ...fresh.ctx, sessionManager: manager, isIdle: () => false, hasPendingMessages: () => false };
    const seedJournal = await readFile(paths.deliveryPath);
    await rm(paths.deliveryPath);
    assert.equal(fresh.kernel.onTurnEnd(completedBoundary(), busy), undefined, "missing journal never bootstraps or adopts legacy state");
    assert.equal(fs.existsSync(paths.deliveryPath), false);
    await writeFile(paths.deliveryPath, seedJournal);
    const checkpoint = appendRunTraceEvent(completed, { kind: "checkpoint.sdk", summary: "Actual SDK lifetime, controlled transport", attention: "steer" });
    assert.equal(fresh.kernel.readDirectRunEvidence(copied, "completed-0", { view: "trace", source: "runtime" }), undefined);
    const checkedTrace = fresh.kernel.readDirectRunEvidence(navigationContext, "completed-0", { view: "trace", source: "runtime", limit: 1 });
    assert.equal(checkedTrace?.state, "observed");
    assert.deepEqual(checkedTrace.items.map((item: { id: string }) => item.id), [checkpoint.id]);
    assert.equal(fresh.urgent.length, 0, "A checked Trace read does not dispatch attention");
    assert.equal(fresh.kernel.onTurnEnd(completedBoundary(), busy), undefined);
    assert.equal(fresh.urgent.length, 1);
    const capturedSteer = observeDirectRunDeliveryJournal(root, ownerId).journal.steers[0]!;
    assert.equal(capturedSteer.event_id, checkpoint.id);
    assert.equal(capturedSteer.phase, "queued");
    fresh.kernel.onContext(fresh.urgent, busy);
    assert.equal(observeDirectRunDeliveryJournal(root, ownerId).journal.steers.length, 0);
    assert.ok(readTraceTail(completed).some(event => event.kind === "delivery.steer_presented" &&
      (event.data as Record<string, unknown>).steer_id === capturedSteer.steer_id));
    manualCompletionAckWindow = true;
    const draft = fresh.kernel.onTurnEnd(completedBoundary(), busy)?.entries?.at(-1);
    assert.ok(draft);
    const directBatch = observeDirectRunDeliveryJournal(root, ownerId).journal.completion_batch!;
    assert.equal(directBatch.phase, "pending");
    assert.equal(directBatch.members[0]?.run_instance_id, "completed-sdk-generation");
    assert.equal(fs.existsSync(join(completed, "terminal-handled.json")), false);
    fresh.kernel.onContext([draft], busy);
    assert.ok(observeDirectRunDeliveryJournal(root, ownerId).journal.receipts.some(receipt => receipt.kind === "completion_batch" && receipt.delivery_id === directBatch.batch_id));
    assert.equal(JSON.parse(await readFile(join(completed, "terminal-handled.json"), "utf8")).run_instance_id, "completed-sdk-generation");
    await rm(completed, { recursive: true, force: true }); // Controlled no-process terminal records only.
    const retainedDir = join(paths.directory, "completed-1");
    claimRunStateDirectory(retainedDir, "completed-1");
    await writeFlatTerminalRun(ownerId, "completed-1", "retained-pending-generation", retainedDir);
    const retained = fresh.kernel.onTurnEnd(completedBoundary(), busy)?.entries?.at(-1);
    assert.ok(retained);
    const retainedBatch = observeDirectRunDeliveryJournal(root, ownerId).journal.completion_batch!;
    assert.equal(retainedBatch.members[0]?.run_instance_id, "retained-pending-generation");
    const directPendingBytes = await readFile(paths.deliveryPath);
    const planted = join(paths.directory, "foreign-0"), controlled = join(paths.directory, "review-0");
    for (const [run, state_dir, owner] of [["review-0", controlled, ownerId], ["foreign-0", planted, `${ownerId}-other`]]) {
      claimRunStateDirectory(state_dir, run);
      // Controlled live PID without a Run fingerprint must never be signalled.
      await writeFile(join(state_dir, "run.json"), JSON.stringify({ run, state_dir, ownerId: owner, run_instance_id: `generation-${run}`, pid: process.pid }));
    }
    sdk.session.sessionManager.appendMessage({ role: "user", content: "Controlled session marker", timestamp: Date.now() });
    const file = sdk.session.sessionManager.getSessionFile()!;
    const kill = process.kill;
    const reached: number[] = [];
    try {
      process.kill = ((pid, signal) => {
        assert.equal(signal, 0, "controlled teardown must not signal an unproven process");
        reached.push(pid);
        return kill(pid, signal);
      }) as typeof process.kill;
      assert.equal((await sdk.newSession()).cancelled, false);
    } finally { process.kill = kill; }
    let closeTimeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([Promise.all(nativeWatches.map(watch => watch.closed)), new Promise((_, reject) => {
        closeTimeout = setTimeout(() => reject(new Error("Actual admitted watcher closure was not observed")), 2_000);
      })]);
    } finally { if (closeTimeout) clearTimeout(closeTimeout); }
    assert.ok(reached.includes(process.pid), "the canonical liveness path was reached");
    const attempt = readTraceTail(controlled).filter(event => event.kind === "run.parent_teardown");
    assert.equal(attempt.length, 1);
    const evidence = attempt[0]!.data as Record<string, unknown>;
    assert.equal(evidence.run_instance_id, "generation-review-0");
    assert.equal(evidence.outcome, "failed");
    assert.match(String(evidence.reason), /unsupported proof/);
    assert.equal(fs.existsSync(join(planted, "trace.jsonl")), false);
    assert.equal(fs.existsSync(join(controlled, "terminal-handled.json")), false);
    const replacement = scopes.at(-1);
    assert.throws(() => freshLaunch({ template: "never-run" }), /session is unavailable or changed/);
    assert.equal(replacement.kernel.getDirectRunLauncher(fresh.ctx), undefined);
    assert.deepEqual(fresh.kernel.readDirectRunInventory(navigationContext), unavailableInventory);
    assert.deepEqual(replacement.kernel.readDirectRunInventory(fresh.ctx), unavailableInventory);
    const nextOwner = sdk.session.sessionManager.getSessionId(), nextSeed = planDirectRunSessionSeed(root, nextOwner)!;
    assert.equal(replacement.reason, "new");
    assert.equal(replacement.kernel.getDirectRunLauncher(replacement.ctx), undefined);
    assert.equal(replacement.kernel.getDirectRunInspector(replacement.ctx), undefined);
    assert.deepEqual(fs.readdirSync(nextSeed.directory), [".names.json"]);
    for (const { path, text } of nextSeed.files.slice(1)) await writeFile(path, text);
    assert.equal(replacement.kernel.getDirectRunLauncher(replacement.ctx), undefined, "Late support cannot admit this same manager");
    assert.deepEqual(replacement.kernel.readDirectRunInventory(replacement.ctx), unavailableInventory);
    assert.equal((await sdk.switchSession(file)).cancelled, false);
    for (const { path, text } of nextSeed.files) assert.equal(await readFile(path, "utf8"), text);
    const resumed = scopes.at(-1);
    assert.equal(resumed.reason, "resume");
    assert.equal(sdk.session.sessionManager.getSessionId(), ownerId);
    assert.notEqual(resumed.ctx.sessionManager, manager);
    const resumedInspector = resumed.kernel.getDirectRunInspector(resumed.ctx);
    const resumedLaunch = resumed.kernel.getDirectRunLauncher(resumed.ctx);
    assert.ok(resumedInspector?.isCurrent() && resumedLaunch);
    assert.equal(resumed.kernel.getDirectRunInspector({ ...resumed.ctx, sessionManager: manager }), undefined);
    const resumedList = resumedInspector.observeList();
    const retainedItem = resumedList.items.find((item: any) => item.runInstanceId === "retained-pending-generation");
    assert.ok(retainedItem);
    const retainedRecipe = resumed.kernel.readDirectRunEvidence(resumed.ctx, "completed-1", { view: "recipe" });
    assert.equal(retainedRecipe?.identity.run, "completed-1");
    assert.deepEqual(retainedRecipe, resumedList.readRecipe(retainedItem));
    assert.equal(resumed.kernel.readDirectRunEvidence(fresh.ctx, "completed-1", { view: "recipe" }), undefined);
    assert.equal(resumed.kernel.readDirectRunEvidence(fresh.ctx, "completed-1", { view: "control" }), undefined);
    assert.equal(resumed.kernel.readDirectRunEvidence(resumed.ctx, "completed-1", { view: "control" })?.scope, "recorded_control");
    assert.deepEqual(fresh.kernel.readDirectRunInventory(fresh.ctx), unavailableInventory);
    assert.deepEqual(resumed.kernel.readDirectRunInventory(fresh.ctx), unavailableInventory);
    assert.deepEqual(resumed.kernel.readDirectRunInventory(resumed.ctx, "done"), { state: "available", coverage: "observed",
      runs: [{ run: "completed-1", state_dir: retainedDir, ownerId, run_instance_id: "retained-pending-generation", status: "done" }] });
    assert.deepEqual(await readFile(paths.ledgerPath), bytes);
    fresh.kernel.onContext([retained], busy);
    resumed.kernel.onContext([], resumed.ctx);
    assert.deepEqual(await readFile(paths.deliveryPath), directPendingBytes, "Admission, old context and a missing envelope never reset or ACK a packet");
    assert.equal(fs.existsSync(join(retainedDir, "terminal-handled.json")), false);
    resumed.kernel.onContext([retained], resumed.ctx); // Controlled exact model-context input, not transcript reconstruction.
    const resumedJournal = observeDirectRunDeliveryJournal(root, ownerId).journal;
    assert.equal(resumedJournal.completion_batch, undefined);
    assert.ok(resumedJournal.receipts.some(receipt => receipt.delivery_id === retainedBatch.batch_id));
    assert.equal(JSON.parse(await readFile(join(retainedDir, "terminal-handled.json"), "utf8")).run_instance_id, "retained-pending-generation");
    manualCompletionAckWindow = false;
    const support = await Promise.all([paths.ledgerPath, paths.deliveryPath].map(async path => [path, await readFile(path)] as const));
    await watchCapture.moveFrame(paths.directory, `${paths.directory}-retired`);
    await mkdir(paths.directory);
    for (const [path, content] of support) await writeFile(path, content);
    assert.equal(resumedInspector.isCurrent(), false);
    assert.deepEqual(resumed.kernel.readDirectRunInventory(resumed.ctx), unavailableInventory);
    assert.equal(resumed.kernel.readDirectRunEvidence(resumed.ctx, "completed-1", { view: "recipe" }), undefined);
    assert.throws(() => resumedLaunch({ template: "never-run", singleton: true }), /session is unavailable or changed/);
    const substituted = join(paths.directory, "review-0");
    claimRunStateDirectory(substituted, "review-0");
    await writeFile(join(substituted, "run.json"), JSON.stringify({ run: "review-0", state_dir: substituted,
      ownerId, run_instance_id: "same-session-substitution", pid: process.pid }));
    const fileBeforeFork = await readFile(file), forkPoint = sdk.session.sessionManager.getLeafId()!;
    assert.equal((await sdk.fork(forkPoint)).cancelled, false);
    const forked = scopes.at(-1), forkOwner = sdk.session.sessionManager.getSessionId();
    assert.equal(forked.reason, "fork");
    assert.notEqual(forkOwner, ownerId);
    assert.deepEqual(forked.kernel.getDirectRunInspector(forked.ctx)?.observeList().items, []);
    assert.equal(typeof forked.kernel.getDirectRunLauncher(forked.ctx), "function");
    assert.deepEqual(JSON.parse(await readFile(directRunSessionPaths(root, forkOwner)!.ledgerPath, "utf8")).names, {});
    assert.equal(fs.existsSync(join(substituted, "trace.jsonl")), false);
    assert.deepEqual(await readFile(file), fileBeforeFork);
    for (const [path, content] of support) assert.deepEqual(await readFile(path), content);
    await witnessMixedFlatRows(t, root, forkOwner, forked);
    assert.deepEqual(errors, []);
  } finally {
    try { await sdk.dispose(); }
    finally { watchCapture.restore(); }
  }
  await watchCapture.awaitClose(nativeWatches);
});

async function witnessMixedFlatRows(t: import("node:test").TestContext, root: string, ownerId: string,
  scope: { kernel: ReturnType<typeof createActorExtensionRuntime>; ctx: any }) {
  const { kernel, ctx } = scope, paths = directRunSessionPaths(root, ownerId)!;
  const launch = kernel.getDirectRunLauncher(ctx);
  assert.ok(launch);
  const script = join(root, "emit.cjs"), ready = join(root, "emitter-ready"), gate = join(root, "emitter-go");
  const text = "# Genuine output 🌍\r\n" + "следующая строка 🌱\r\n".repeat(400) + "COMPLETE_SOURCE_TAIL";
  await writeFile(script, `const fs=require('node:fs'), [ready,gate]=process.argv.slice(2);
const next=ready+'.'+process.pid; fs.writeFileSync(next,String(process.pid)); fs.renameSync(next,ready);
const timer=setInterval(()=>{if(fs.existsSync(gate)){clearInterval(timer);clearTimeout(deadline);process.stdout.write(${JSON.stringify(text)});}},10);
const deadline=setTimeout(()=>{clearInterval(timer);process.exitCode=97;},20000);`);
  // Hold the existing SDK lifetime at a controlled busy boundary; no model or default public route.
  const originalIdle = ctx.isIdle;
  ctx.isIdle = () => false;
  retainNativeFixtureState = true;
  try {
    const capture = captureFixtureBirths(t);
    let meta;
    try { meta = launch({ run_id: "first", template: "{node} {script} {ready} {gate}", values: { node: process.execPath, script, ready, gate } }); }
    finally { capture.restore(); }
    const birth = bindFixtureBirth(capture.births, meta.pid);
    assert.equal(capture.births.length, 1);
    assert.equal(meta.state_dir, join(paths.directory, "first"));
    assert.equal(meta.ownerId, ownerId);
    for (let i = 0; i < 500 && !fs.existsSync(ready) && !birth.close; i++) await delay(20);
    const workloadPid = Number(await readFile(ready, "utf8"));
    assert.ok(Number.isSafeInteger(workloadPid) && workloadPid > 0 && workloadPid !== birth.pid);
    assert.equal(readProcessLiveness(workloadPid), "alive", "the original fixture workload waits at its own gate");
    await writeFile(gate, "go", { flag: "wx" });
    const resultPath = join(meta.state_dir, "result.json");
    await joinFixtureRunners([{ birth, path: resultPath }]);
    assert.equal(readProcessLiveness(workloadPid), "dead");
    const accepted = JSON.parse(await readFile(resultPath, "utf8"));
    assert.equal(accepted.run_instance_id, meta.run_instance_id);
    assert.equal(accepted.terminal_acceptance, "natural");
    const primary = accepted.output;
    assert.ok(primary);
    assert.equal(primary.source.run_instance_id, meta.run_instance_id);
    assert.equal(primary.source.path, join(meta.state_dir, "stdout.txt"));
    assert.equal(await readFile(primary.source.path, "utf8"), text);
    assert.equal(primary.source.sha256, createHash("sha256").update(text).digest("hex"));
    const expected = new Map([[meta.run, meta.run_instance_id]]);
    let companionBound = 0;
    for (let i = 0; i < 64; i++) {
      const run = `r${i}`, generation = `g${i}`, dir = join(paths.directory, run);
      claimRunStateDirectory(dir, run);
      // Timestamp order is fixture data, independent of the observed producer/runner lifetime.
      await writeFlatTerminalRun(ownerId, run, generation, dir, ownerId, new Date(Date.parse(accepted.completedAt) + i + 1).toISOString());
      expected.set(run, generation);
      companionBound += flatCompanionRowBound(run, dir);
    }
    const busy = { ...ctx, hasPendingMessages: () => false };
    const propose = () => kernel.onTurnEnd(completedBoundary(), busy)?.entries?.at(-1);
    const entry = propose();
    assert.ok(entry?.type === "custom_message" && typeof entry.content === "string");
    const batch = observeDirectRunDeliveryJournal(root, ownerId).journal.completion_batch!;
    const source = batch.inventory_source!;
    assert.equal(source.path, join(paths.directory, ".inventories", `inventory-${source.sha256}.json`));
    const bytes = await readFile(source.path);
    assert.equal(bytes.length, source.bytes_total);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), source.sha256);
    const { members } = JSON.parse(bytes.toString("utf8"));
    assert.equal(members.length, 65);
    assert.deepEqual(new Map(members.map((row: any) => [row.run, row.run_instance_id])), expected);
    assert.deepEqual(members[0].primary_text.output.source, primary.source);
    assert.ok(members.slice(1).every((row: any) => row.status === "done" && !row.primary_text && !row.result_diagnostics));
    const headers = freshCoreHeaders(entry.content), first = headers[0];
    assert.equal(headers.length, 64);
    assert.deepEqual(headers.map(row => row.run), members.slice(0, 64).map((row: any) => row.run));
    assert.equal(first.run, meta.run);
    assert.equal(first.kind, undefined);
    assert.equal(first._completion.service.omitted_results, 1);
    assert.equal(first._completion.service.result_inventory.path, `inventory-${source.sha256}.json`);
    const bodyStart = entry.content.indexOf("\n---\n", 4) + 5;
    const [{ body }, ...markers] = first._completion.parts;
    const prefix = entry.content.slice(bodyStart, bodyStart + body);
    const limit = Math.floor(Limits.RUN_COMPLETION_MODEL_MAX_BYTES / 64);
    assert.ok(prefix && text.startsWith(prefix) && prefix.length < text.length && prefix.isWellFormed());
    assert.ok(!(prefix.endsWith("\r") && text[prefix.length] === "\n"));
    assert.ok(Buffer.byteLength(prefix) <= limit);
    const line = prefix.split("\n").length;
    const locator = first.files.flatMap((group: any) => group.entries.map((item: any) => [group.root, item]))
      .find(([, item]: any) => item.continue_from_line !== undefined);
    assert.equal(join(locator[0], locator[1].path), primary.source.path);
    assert.equal(locator[1].continue_from_line, line);
    const cut = `\n[Read from line ${line}]`;
    assert.equal(markers.reduce((sum: number, row: { marker: number }) => sum + row.marker, 0), cut.length);
    assert.equal(entry.content.slice(bodyStart + body, bodyStart + body + cut.length), cut);
    // Full actual service/primary header and bytes, all companion row variants (including
    // the omitted row), plus another worst-case primary share/cut and decimal metadata.
    const maximumLine = text.split("\n").length;
    const extraPrimary = limit + Buffer.byteLength(`\n[Read from line ${maximumLine}]\n    continue_from_line: ${maximumLine}\n    - body: ${limit}\n    - marker: 1\n    - marker: ${cut.length}\n`);
    const upperBound = Buffer.byteLength(entry.content) + companionBound + extraPrimary;
    assert.ok(upperBound < Limits.RUN_COMPLETION_MODEL_MAX_BYTES, `${upperBound} bytes including row 65`);
    const replay = propose();
    assert.ok(replay?.type === "custom_message");
    assert.equal(replay.content, entry.content);
    kernel.onContext([entry], busy);
    const journal = observeDirectRunDeliveryJournal(root, ownerId).journal;
    assert.equal(journal.completion_batch, undefined);
    assert.ok(journal.receipts.some(row => row.delivery_id === batch.batch_id));
    requireFreshFixtureAbsence(birth);
    assert.equal(readProcessLiveness(workloadPid), "dead", "observed workload ESRCH is not whole-scope proof");
    settledMixedBirths = { runner: birth, workloadPid };
    retainNativeFixtureState = false;
    t.diagnostic(`mixed flat SDK: 1 real producer + 64 synthetic companions, ${Buffer.byteLength(entry.content)} bytes (bound ${upperBound})`);
  } catch (error) {
    t.diagnostic(`Mixed flat SDK fixture state retained: ${root}`);
    throw error;
  } finally { ctx.isIdle = originalIdle; }
}

test("Terminal activity animates only observed running Runs independently of delivery", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const ownerId = "terminal-activity", flat = await flatSession(ownerId), harness = runtimeHarness();
  const active = staleContext(ownerId);
  active.context.mode = "tui"; active.context.hasUI = true; active.context.isIdle = () => false;
  const statuses: Array<[string, string | undefined]> = [];
  const painted: string[] = [];
  active.context.ui.theme.fg = (color: string, text: string) => {
    assert.equal(color, "dim", "Use the same semantic color as the Pi footer");
    painted.push(text);
    return `dim(${text})`;
  };
  active.context.ui.setStatus = (key: string, text?: string) => {
    if (text !== undefined) assert.equal(text, `dim(${painted.at(-1)})`);
    statuses.push([key, text]);
  };
  const shown = () => statuses.at(-1)?.[1]?.replace(/^dim\((.*)\)$/u, "$1");
  let current = false;
  const processIdentity = readProcessIdentity(process.pid);
  assert.ok(processIdentity, "Use the current fixture process identity without launching or signalling a Run");
  const seed = async (run: string, extra: Record<string, unknown> = {}, owner = ownerId) => {
    const dir = claimRunStateDirectory(join(directRunSessionPaths(flat.root, owner)!.directory, run), run);
    await writeFile(join(dir, "run.json"), JSON.stringify({ run, ownerId: owner, delivery_owner_id: owner,
      run_instance_id: `generation-${run}`, state_dir: dir, pid: process.pid, process_identity: processIdentity, ...extra }));
  };
  await seed("one");
  await seed("unproven", { process_identity: undefined });
  await seed("ancestral", { delivery_parent: {} });
  await seed("foreign", {}, "foreign-activity");
  await flat.terminal("done", "already-done");
  harness.setActiveContext(active.context);
  try {
    harness.runtime.start(active.context, ownerId, { root: flat.root, isCurrent: () => current });
    assert.deepEqual(statuses, [], "No indicator before physical admission is ready");
    current = true;
    harness.runtime.primeDirectAttention(active.context);
    assert.deepEqual(statuses, [["zz-pi-actors-runs", "dim(▶)"]]);
    const forbid = () => assert.fail("Animation must not scan storage or probe processes");
    const scan = t.mock.method(fs, "readdirSync", forbid);
    const open = t.mock.method(fs, "openSync", forbid);
    const kill = t.mock.method(process, "kill", forbid);
    syncBuiltinESMExports();
    try { t.mock.timers.tick(1_000); }
    finally { scan.mock.restore(); open.mock.restore(); kill.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(shown(), "▷");
    assert.equal(scan.mock.callCount() + open.mock.callCount() + kill.mock.callCount(), 0);

    // A missing delivery journal may block sends, but cannot suppress the observed activity display.
    await rm(flat.paths.deliveryPath);
    await seed("service", { singleton: true });
    harness.reconciliationInput().reconcile();
    assert.equal(shown(), "▶ ▷");
    t.mock.timers.tick(1_000);
    assert.equal(shown(), "▷ ▶");
    await flat.terminal("one", "generation-one");
    harness.reconciliationInput().reconcile();
    assert.equal(shown(), "▶");
    await flat.terminal("service", "generation-service");
    harness.reconciliationInput().reconcile();
    assert.equal(shown(), undefined);
    let writes = statuses.length;
    t.mock.timers.tick(2_000);
    assert.equal(statuses.length, writes, "No timer redraw once the last actor is gone");

    await seed("next");
    harness.reconciliationInput().reconcile();
    assert.equal(shown(), "▶");
    current = false;
    t.mock.timers.tick(1_000);
    assert.equal(shown(), undefined);
    writes = statuses.length;
    t.mock.timers.tick(2_000);
    assert.equal(statuses.length, writes, "An invalidated frame has no more paints");
    assert.equal(harness.sendAttempts(), 0);
    assert.equal(harness.callbackErrors(), 0);
    assert.deepEqual(painted, ["▶", "▷", "▶ ▷", "▷ ▶", "▶", "▶"], "Style each frame, never a cleared status");
  } finally { harness.runtime.close(); }
});

test("Notify prefix coexists with the original one-second animation and clears independently", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 0 });
  t.mock.method(performance, "now", () => Date.now());
  const ownerId = "notify-activity", flat = await flatSession(ownerId), harness = runtimeHarness();
  const active = staleContext(ownerId);
  active.context.mode = "tui"; active.context.hasUI = true;
  const statuses: Array<string | undefined> = [];
  active.context.ui.setStatus = (_key: string, text?: string) => statuses.push(text);
  active.context.ui.theme.fg = (tone: string, text: string) => tone + "(" + text + ")";
  const current = () => statuses.at(-1);
  const seed = async (run: string) => {
    const dir = claimRunStateDirectory(flat.directory(run), run);
    await writeFile(join(dir, "run.json"), JSON.stringify({ run, ownerId, delivery_owner_id: ownerId,
      run_instance_id: "generation-" + run, state_dir: dir, pid: process.pid, process_identity: readProcessIdentity(process.pid) }));
  };
  try {
    flat.start(harness, active.context);
    harness.runtime.setSelfPromptActivity({ phase: "waiting", streak: 7, total: 42 });
    assert.equal(current(), "warning(∞7/42)");
    await seed("one");
    harness.reconciliationInput().reconcile();
    assert.equal(current(), "warning(∞7/42)  dim(▶)");
    t.mock.timers.tick(400);
    harness.runtime.setSelfPromptActivity({ phase: "countdown", deadline: 3400 });
    assert.equal(current(), "dim(!3.0s)  dim(▶)");
    t.mock.timers.tick(100);
    assert.equal(current(), "dim(!2.9s)  dim(▶)");
    t.mock.timers.tick(500);
    assert.equal(current(), "dim(!2.4s)  dim(▷)");
    harness.runtime.setSelfPromptActivity({ phase: "running", streak: 7, total: 42 });
    assert.equal(current(), "dim(∞7/42)  dim(▷)");
    const paints = statuses.length;
    t.mock.timers.tick(100);
    assert.equal(statuses.length, paints, "no countdown timer remains");
    t.mock.timers.tick(900);
    assert.equal(current(), "dim(∞7/42)  dim(▶)");
    await seed("two"); await seed("three");
    harness.reconciliationInput().reconcile();
    assert.equal(current(), "dim(∞7/42)  dim(▶ ▷ ▷)");
    t.mock.timers.tick(1000);
    assert.equal(current(), "dim(∞7/42)  dim(▷ ▶ ▷)");
    harness.runtime.setSelfPromptActivity();
    assert.equal(current(), "dim(▷ ▶ ▷)");
    const extra = ["four", "five", "six", "seven", "eight", "nine"];
    for (const run of extra) await seed(run);
    harness.reconciliationInput().reconcile();
    assert.equal(current(), "dim(▶ ▷ ▷ ▷ ▷ ▷ ▷ ▷ +1)");
    for (const run of ["one", "two", "three", ...extra]) await flat.terminal(run, "generation-" + run);
    harness.runtime.setSelfPromptActivity({ phase: "countdown", deadline: 6000 });
    harness.reconciliationInput().reconcile();
    assert.equal(current(), "dim(!3.0s)");
    harness.runtime.close();
    assert.equal(current(), undefined);
    const closed = statuses.length;
    t.mock.timers.tick(3000);
    assert.equal(statuses.length, closed);
  } finally { harness.runtime.close(); }
});

test("Terminal activity setter failure cannot disable completion", async () => {
  const ownerId = "terminal-activity-fault", flat = await flatSession(ownerId), harness = runtimeHarness();
  const active = staleContext(ownerId);
  active.context.mode = "tui"; active.context.hasUI = true; active.context.isIdle = () => false;
  let attempts = 0;
  active.context.ui.setStatus = () => { attempts++; throw Error("controlled status failure"); };
  const run = "live", dir = claimRunStateDirectory(flat.directory(run), run);
  const processIdentity = readProcessIdentity(process.pid);
  assert.ok(processIdentity);
  await writeFile(join(dir, "run.json"), JSON.stringify({ run, ownerId, delivery_owner_id: ownerId,
    run_instance_id: "generation-live", state_dir: dir, pid: process.pid, process_identity: processIdentity }));
  try {
    flat.start(harness, active.context);
    assert.ok(attempts > 0);
    assert.equal(harness.callbackErrors(), 0);
    await flat.terminal("done", "generation-done");
    const completion = harness.runtime.onTurnEnd(completedBoundary(), active.context);
    assert.equal(completion?.continue, true);
    assert.equal(harness.sendAttempts(), 0);
  } finally { harness.runtime.close(); }
});

test("Headless JSON/print/RPC observation never requires a terminal theme or disables mandatory completions", async () => {
  for (const mode of ["json", "print", "rpc"]) {
    const ownerId = `headless-${mode}`, flat = await flatSession(ownerId);
    const active = staleContext(ownerId); active.context.mode = mode; active.context.hasUI = mode === "rpc";
    active.context.isIdle = () => false; active.context.hasPendingMessages = () => false;
    let themeReads = 0;
    Object.defineProperty(active.context.ui, "theme", { get() { themeReads++; throw Error("Theme not initialized"); } });
    const harness = runtimeHarness();
    try {
      flat.start(harness, active.context);
      harness.reconciliationInput().reconcile();
      harness.watcherOnChange()!();
      await delay(20);
      await flat.terminal("headless-work", `generation-${mode}`);
      const result = harness.runtime.onTurnEnd(completedBoundary(), active.context);
      assert.equal(result?.continue, true); assert.equal(harness.sendAttempts(), 0); assert.equal(harness.callbackErrors(), 0);
      assert.equal(themeReads, 0); assert.equal(active.statusCalls(), 0);
    } finally { harness.runtime.close(); }
  }
});

test("stale delayed watcher updates and retired reconciliation callbacks fail closed", async () => {
  const ownerId = "stale-callbacks", flat = await flatSession(ownerId);
  const watched = staleContext(ownerId), harness = runtimeHarness({ notificationDelayMs: 5 });
  try {
    flat.start(harness, watched.context);
    await flat.terminal("stale-work", "generation-stale");
    harness.watcherOnChange()!();
    watched.makeStale();
    await delay(20);
    assert.equal(harness.sendAttempts(), 0);
    assert.equal(flat.journal().completion_batch, undefined);

    const closes = harness.watcherCloseCalls();
    assert.doesNotThrow(() => harness.reconciliationInput().onError(new Error("reconciliation failed")));
    assert.ok(harness.watcherCloseCalls() > closes);
    assert.equal(harness.callbackErrors(), 1);

    const replacement = staleContext(ownerId);
    replacement.context.isIdle = () => false;
    const retired = harness.reconciliationInput();
    flat.start(harness, replacement.context);
    retired.onError(new Error("Retired callback"));
    assert.equal(harness.callbackErrors(), 1, "retired callback errors cannot close a replacement");
    assert.equal(harness.runtime.isCurrentSessionContext(replacement.context), true);
  } finally { harness.runtime.close(); }
});

test("AX runtime callback and teardown notices preserve original faults and report paths without closure claims", async () => {
  const ownerId = "ax-runtime-notices", flat = await flatSession(ownerId), active = staleContext(ownerId);
  const cause = new Error("Original callback cause");
  const error = new Error("## Failure\r\n\r\n- next: authored · kept", { cause });
  const harness = runtimeHarness({ teardownFailed: true });
  try {
    flat.start(harness, active.context); harness.reconciliationInput().onError(error);
    assert.equal(harness.callbackErrors(), 1); assert.equal(harness.callbackFailures()[0], error);
    assert.equal(error.cause, cause); assert.equal(error.message, "## Failure\r\n\r\n- next: authored · kept");
    assert.ok(harness.watcherCloseCalls() >= 1);
    const notice = active.notifications().find(item => item.message.startsWith("callback:")); assert.ok(notice);
    assert.equal(notice.level, "error");
    assert.equal(notice.message, noticeDocument({ callback: "terminal reconciliation callback", result: "failed",
      diagnostic: "## Failure\r\n\r\n- next: authored · kept" }));
    assert.doesNotMatch(notice.message, /^next:|rollback|no effects|handling: confirmed/mu);
    harness.shutdown("quit", ownerId, active.context);
    assert.deepEqual(harness.teardownInput(), { ownerId, trigger: "session_shutdown:quit" });
    const shutdown = active.notifications().find(item => item.message.startsWith("stage: \"shutdown teardown\"")); assert.ok(shutdown);
    assert.equal(shutdown.level, "warning");
    assert.equal(shutdown.message, noticeDocument({ stage: "shutdown teardown", killed: 0, failed: 1, skipped: 0,
      discovery_failed: 0, basis: "teardown report; not scope closure" }));
  } finally { harness.runtime.close(); }
  // UI reports retain complete selected diagnostics beyond either model-emitter ceiling.
  for (const diagnostic of ["long · ".repeat(12000), "\ud800"]) {
    const context = staleContext(ownerId), runtime = runtimeHarness();
    const fault = new Error(diagnostic);
    try {
      flat.start(runtime, context.context); runtime.reconciliationInput().onError(fault);
      assert.equal(runtime.callbackFailures()[0], fault);
      const notice = context.notifications().find(item => item.message.startsWith("callback:")); assert.ok(notice);
      const document = parseDocument(notice.message); assert.deepEqual(document.errors, []);
      const value = document.toJS();
      if (diagnostic.isWellFormed()) {
        assert.equal(value.diagnostic, diagnostic);
        assert.ok(Buffer.byteLength(notice.message) > 49152);
      } else {
        assert.equal(value.diagnostic, "[unavailable]");
        assert.equal(value.diagnostic_omission.reason, "malformed_selected_text");
      }
    } finally { runtime.runtime.close(); }
  }
});

test("shutdown uses captured owner identity and stale UI notification is no-throw", async () => {
  const flat = await flatSession("session-a"), stale = staleContext();
  const harness = runtimeHarness({ teardownFailed: true });
  flat.start(harness, stale.context);
  stale.makeStale();

  assert.doesNotThrow(() => harness.shutdown("quit", "session-a", stale.context));
  assert.deepEqual(harness.teardownInput(), {
    ownerId: "session-a",
    trigger: "session_shutdown:quit",
  });
  assert.doesNotThrow(() => harness.runtime.close());
});

function transcriptRenderer(type: string) {
  const renderers = new Map<string, any>();
  registerTranscriptRenderers({ registerMessageRenderer: (key: string, value: unknown) => renderers.set(key, value) } as never);
  assert.ok(renderers.has(type));
  return renderers.get(type);
}

test("Notify renderer changes only the terminal label for both delivery modes", async () => {
  const { initTheme } = await import("@earendil-works/pi-coding-agent");
  initTheme("dark", false);
  const render = transcriptRenderer("pi-actors-notify");
  const color = (_name: string, text: string) => text;
  const theme = { fg: color, bg: color, bold: (text: string) => text };
  for (const delivery of ["steer", "followUp"]) {
    const message = Object.freeze({ customType: "pi-actors-notify", content: "**Check CI**", details: Object.freeze({ delivery }) });
    for (const expanded of [true, false]) for (const outputPad of [0, 2]) {
      const lines = render(message, { expanded, outputPad }, theme).render(40).map(stripTerminalSequences);
      assert.deepEqual(lines.map((line: string) => line.trim()).filter(Boolean), ["[actors-notify]", "Check CI"]);
      assert.equal(lines[1].indexOf("[actors-notify]"), outputPad);
    }
  }
  assert.equal(render({ content: [] }, {}, theme), undefined);
});

test("Card renderer isolates bodies and literal service with bounded idempotent spacing", async () => {
  const { initTheme } = await import("@earendil-works/pi-coding-agent");
  const {
  encodeCompletionYamlCarrier,
} = await import("../lib/run-delivery.ts");
  initTheme("dark", false);
  const renderer = transcriptRenderer("pi-actors-run-batch");
  const first = '\uFEFF## Heading\r\n\r\n```text\nfiles: BODY_REF\nfiles_status: BODY_PATH\n<!-- next: body -->\n{"index":99}\n---\nOPEN😀';
  const encoded = encodeCompletionYamlCarrier({ batchId: "TECHNICAL_BATCH", records: [
    { metadata: { index: 7, run: "first", state: "done" }, parts: [{ body: first }, { marker: "\n" }, { marker: "[2 characters omitted]" }] },
    { metadata: { index: 41, run: "peer", state: "failed" }, parts: [{ body: "## PEER_HEADING\n\n**PEER_BOLD**" }] }],
    service: { header_layout: "rooted_files_v4", omitted_results: 2, omitted_states: { failed: 1 }, inventory_warning: "**LITERAL_WARNING**", result_inventory: { path: join(extensionTempDir, "inventory.json") }, other: { keep: true } } });
  assert.equal(encoded.state, "available"); if (encoded.state !== "available") return;
  const message = { content: encoded.text, details: { pi_actors_presentation: { format: "completion_yaml_core_v1", content_sha256: createHash("sha256").update(encoded.text).digest("hex") } } };
  const original = JSON.stringify(message), theme = { fg: (_color: string, text: string) => text };
  const descriptors = Object.getOwnPropertyDescriptors(fs);
  try {
    for (const key of ["readFileSync", "readdirSync", "statSync", "lstatSync"]) Object.defineProperty(fs, key, { ...descriptors[key]!, value: () => assert.fail("Core native presentation must not read sources") });
    syncBuiltinESMExports();
    for (const width of [24, 52, 90, 140]) for (const outputPad of [0, 2]) {
      const component = renderer(message, { expanded: false, outputPad }, theme);
      const lines = component.render(width).map(stripTerminalSequences), text = lines.join("\n");
      assert.ok(lines.every((line: string) => visibleWidth(line) <= width && !/[\r\n]/u.test(line)));
      assert.ok(text.includes("index: 7")); assert.ok(text.includes("index: 41"));
      assert.ok(text.includes("BODY_REF")); assert.ok(text.includes("BODY_PATH"));
      assert.ok(text.includes("PEER_HEADING")); assert.ok(text.includes("PEER_BOLD"));
      assert.doesNotMatch(text, /## PEER_HEADING|\*\*PEER_BOLD\*\*|header_layout|TECHNICAL_BATCH|_completion|Run Batch|Run result/u);
      assert.ok(text.includes("**LITERAL_WARNING**")); assert.ok(text.includes("omitted_results: 2"));
      assert.ok(text.includes("omitted_states:")); assert.ok(text.includes("result_inventory:")); assert.ok(text.includes("other:"));
      assert.doesNotMatch(text, /Expand message/u);
      assert.equal(lines.filter((line: string) => line.trim()).at(-1)?.trim(), "PEER_BOLD");
      assert.ok(!/\n(?: *\n){3}/u.test(text), "Compiler separators must not triple native gaps");
      component.invalidate(); assert.deepEqual(component.render(width).map(stripTerminalSequences), lines);
      for (const expanded of [true, false]) {
        const details = expanded ? message.details : {};
        const full = renderer({ ...message, details }, { expanded, outputPad }, theme).render(width).map(stripTerminalSequences);
        assert.ok(full.every((line: string) => visibleWidth(line) <= width && !/[\r\n]/u.test(line)));
        const literal = full.join("\n");
        assert.ok(literal.includes("TECHNICAL_BATCH")); assert.ok(literal.includes("header_layout"));
        assert.ok(literal.includes("**PEER_BOLD**"));
      }
    }
    assert.equal(JSON.stringify(message), original);
  } finally {
    for (const key of ["readFileSync", "readdirSync", "statSync", "lstatSync"]) Object.defineProperty(fs, key, descriptors[key]!);
    syncBuiltinESMExports();
  }
});

test("Card renderer keeps service-only and explicit body partitions without empty cards", async () => {
  const { initTheme } = await import("@earendil-works/pi-coding-agent");
  const {
  encodeCompletionYamlCarrier,
} = await import("../lib/run-delivery.ts");
  initTheme("dark", false);
  const renderer = transcriptRenderer("pi-actors-run-batch");
  const theme = { fg: (_color: string, text: string) => text };
  for (const parts of [undefined, [], [{ body: "" }], [{ body: " \n" }], [{ body: "**COMPLETE_BODY**" }], [{ marker: "WARNING_ONLY" }]]) {
    // A single shown result needs no display index.
    const encoded = encodeCompletionYamlCarrier({ batchId: "HIDDEN_BATCH_ID", records: parts === undefined ? [] : [{ metadata: { run: "r", state: "done" }, parts }], service: { header_layout: "rooted_files_v4", omitted_results: 9, omitted_states: { killed: 2 }, inventory_warning: "NO_INVENTORY" } });
    assert.equal(encoded.state, "available"); if (encoded.state !== "available") continue;
    const message = { content: encoded.text, details: { pi_actors_presentation: { format: "completion_yaml_core_v1", content_sha256: createHash("sha256").update(encoded.text).digest("hex") } } };
    for (const width of [24, 52, 90, 140]) {
      const component = renderer(message, { expanded: false, outputPad: 2 }, theme);
      const lines = component.render(width).map(stripTerminalSequences), text = lines.join("\n");
      assert.ok(lines.every((line: string) => visibleWidth(line) <= width && !/[\r\n]/u.test(line)));
      assert.ok(text.includes("omitted_results: 9")); assert.ok(text.includes("NO_INVENTORY"));
      assert.equal(text.includes("index:"), false);
      assert.equal(text.includes("---"), !!parts?.length);
      assert.equal(text.includes("WARNING_ONLY"), !!parts?.some(part => "marker" in part));
      assert.doesNotMatch(text, /HIDDEN_BATCH_ID|_completion|Run Batch|Run result|Expand message/u);
      if (parts?.some(part => "body" in part && part.body === "**COMPLETE_BODY**")) {
        assert.equal(lines.filter((line: string) => line.trim()).at(-1)?.trim(), "COMPLETE_BODY");
      }
      component.invalidate(); assert.deepEqual(component.render(width).map(stripTerminalSequences), lines);
    }
  }
  assert.equal(renderer({ content: "---\nordinary prose", details: {} }, { expanded: false, outputPad: 0 }, theme), undefined);
});

function completedBoundary(entries: any[] = []): any {
  return { entries, outcome: "completed", context: { pendingMessages: [] }, turnIndex: 1 };
}

test("Fresh completion renderer separates metadata, Markdown and cut markers without source IO", async () => {
  const { initTheme } = await import("@earendil-works/pi-coding-agent");
  initTheme("dark", false);
  const renderer = transcriptRenderer("pi-actors-run-batch");
  const body = "## Visible heading\n\n**FIRST_BOLD**\n\n```text\nreferences: KEEP_BODY_REFERENCE\nrun_files: KEEP_BODY_LOCATION\n---\nindex: 99\n[7 characters omitted]\n界😀\r\nOPEN_CODE";
  const make = (run: string, text: string, tail: string) => {
    const generation = `generation-${run}`, source = text + tail, shown = [...text].length;
    const stateDir = join(extensionTempDir, "runs", run), hash = createHash("sha256").update(source).digest("hex");
    return { run, run_instance_id: generation, state_dir: join(extensionTempDir, "runs", run), status: "done" as const,
      summary: "Run completed.", terminal_at: "2026-09-01T12:00:00.000Z",
      primary_text: { output: { text_basis: "actor_response" as const, upstream_truncated: false, redacted: false,
        preview: text, bytes_total: Buffer.byteLength(source), shown_bytes: { start: 0, end: Buffer.byteLength(text) },
        chars_shown: shown, chars_total: [...source].length, chars_omitted: [...tail].length, truncated: !!tail,
        source: { path: join(stateDir, "stdout.txt"), run_instance_id: generation, sha256: hash } } } };
  };
  const batch = admitRunCompletionBatch({ members: [make("markdown", body, "TAIL"), make("peer", "**SECOND_BOLD**", "")],
    ownerId: "renderer-frontmatter", tempDir: extensionTempDir });
  const projected = projectRunCompletionBatchPresentation(batch), original = JSON.stringify(batch);
  assert.equal(projected.presentation!.format, "completion_yaml_core_v1");
  const message = { content: projected.content, details: { pi_actors_presentation: projected.presentation } };
  const theme = { fg: (_color: string, text: string) => text };
  const descriptors = Object.getOwnPropertyDescriptors(fs);
  try {
    for (const key of ["readFileSync", "readdirSync", "statSync", "lstatSync"]) Object.defineProperty(fs, key,
      { ...descriptors[key]!, value: () => assert.fail("Rendering cannot read Run state or bodies") });
    syncBuiltinESMExports();
    for (const width of [24, 52, 90, 140]) {
      const component = renderer(message, { expanded: false, outputPad: 0 }, theme);
      const lines = component.render(width).map(stripTerminalSequences), text = lines.join("\n");
      assert.ok(lines.every((line: string) => visibleWidth(line) <= width && !/[\r\n]/u.test(line)));
      assert.match(text, /^index: 0\s*$/mu); assert.match(text, /^index: 1\s*$/mu);
      assert.match(text, /^run: "markdown"\s*$/mu); assert.match(text, /^run: "peer"\s*$/mu);
      assert.ok(text.includes("Visible heading")); assert.doesNotMatch(text, /## Visible heading|\*\*FIRST_BOLD\*\*|\*\*SECOND_BOLD\*\*/u);
      assert.ok(text.includes("FIRST_BOLD")); assert.ok(text.includes("SECOND_BOLD"));
      assert.match(text, /^\[Read from line 12\]\s*$/mu);
      assert.ok(text.includes("[7 characters omitted]")); assert.ok(text.includes("KEEP_BODY_REFERENCE"));
      assert.ok(text.includes("KEEP_BODY_LOCATION")); assert.ok(text.includes("index: 99"));
      assert.equal(text.includes("stdout.txt"), true); assert.ok(text.includes("files:")); assert.equal(text.includes(batch.batch_id), false);
      assert.doesNotMatch(text, /^#0:|^- (?:result|preview):|^Run Batch\s*$|Expand message/mu);
      component.invalidate(); assert.deepEqual(component.render(width).map(stripTerminalSequences), lines);
    }
    for (const details of [{ pi_actors_presentation: { ...projected.presentation, content_sha256: "wrong" } }, {}]) {
      const fallback = renderer({ ...message, details }, { expanded: false, outputPad: 0 }, theme).render(140).map(stripTerminalSequences).join("\n");
      assert.ok(fallback.includes("## Visible heading")); assert.ok(fallback.includes(batch.batch_id));
    }
    const expanded = renderer(message, { expanded: true, outputPad: 0 }, theme).render(140).map(stripTerminalSequences).join("\n");
    assert.ok(expanded.includes("## Visible heading")); assert.ok(expanded.includes(batch.batch_id)); assert.ok(expanded.includes("stdout.txt"));
    assert.equal(message.content, projected.content); assert.equal(JSON.stringify(batch), original);
  } finally {
    for (const key of ["readFileSync", "readdirSync", "statSync", "lstatSync"]) Object.defineProperty(fs, key, descriptors[key]!);
    syncBuiltinESMExports();
  }
});

test("Saved completion batches recover in every phase without resend before the next admission", async () => {
  for (const phase of ["pending", "queued", "presented"] as const) {
    const ownerId = `saved-recovery-${phase}`, run = `saved-${phase}`, generation = `generation-saved-${phase}`;
    const flat = await flatSession(ownerId), stateDir = await flat.terminal(run, generation);
    const timestamp = "2026-09-01T12:02:00.000Z";
    const saved = { batch_id: `batch-${phase}`, created_at: "2026-09-01T12:01:00.000Z", text_budget: 4000,
      members: [{ run, run_instance_id: generation, state_dir: stateDir, status: "done" as const, summary: "Saved value `exact`", terminal_at: "2026-09-01T12:01:00.000Z" }],
      phase, ...(phase !== "pending" ? { queued_at: timestamp } : {}), ...(phase === "presented" ? { presented_at: timestamp } : {}) };
    const content = formatRunCompletionBatchMessage(saved);
    await writeFile(flat.paths.deliveryPath, JSON.stringify({ schema: "run-delivery-v1", owner_id: ownerId, receipts: [], steers: [], completion_batch: saved }));
    const active = staleContext(ownerId); active.context.isIdle = () => false;
    const harness = runtimeHarness();
    try {
      flat.start(harness, active.context);
      if (phase === "pending") {
        const first = harness.runtime.onTurnEnd(completedBoundary(), active.context)!.entries![0] as any;
        assert.equal(first.content, content);
        assert.equal((harness.runtime.onTurnEnd(completedBoundary(), active.context)!.entries![0] as any).content, content);
        harness.runtime.projectContext([first], active.context);
      } else {
        assert.equal(harness.runtime.onTurnEnd(completedBoundary(), active.context), undefined);
      }
      assert.equal(flat.journal().completion_batch, undefined);
      assert.equal(handledGeneration(stateDir), generation);
      assert.equal(harness.sendAttempts(), 0, "Accepted saved packets finalize without resend; pending drafts use the unchanged boundary");
      const freshRun = `fresh-${phase}`, freshGeneration = `fresh-generation-${phase}`;
      await flat.terminal(freshRun, freshGeneration);
      const fresh = harness.runtime.onTurnEnd(completedBoundary(), active.context)!.entries![0] as any;
      const admitted = flat.journal().completion_batch!;
      assert.equal(admitted.members.length, 1); assert.equal(admitted.members[0].run, freshRun); assert.equal(admitted.members[0].run_instance_id, freshGeneration);
      const header = freshCoreHeaders(fresh.content)[0];
      assert.deepEqual([header.index, header.run, header.state], [undefined, freshRun, "done"]);
      assert.equal(header._completion.codec, "completion_yaml_core_v1"); assert.equal(header._completion.batch_id, admitted.batch_id);
      assert.equal((harness.runtime.onTurnEnd(completedBoundary(), active.context)!.entries![0] as any).content, fresh.content);
      assert.equal(harness.sendAttempts(), 0);
      const { details: _details, ...stripped } = fresh;
      harness.runtime.projectContext([stripped], active.context);
      assert.equal(flat.journal().receipts.length, 2);
    } finally { harness.runtime.close(); }
  }
});

test("New terminal admissions capture current-session file locations once and preserve them after source loss", async () => {
  const ownerId = "session-terminal-locations", flat = await flatSession(ownerId), active = staleContext(ownerId);
  active.context.isIdle = () => false;
  const harness = runtimeHarness();
  try {
    flat.start(harness, active.context);
    const run = "terminal-locations", generation = "generation-terminal-locations";
    const directory = await flat.terminal(run, generation);
    await writeFile(join(directory, "context-index.json"), "retired location");
    // A lineage-bound row in the same session is not an admitted flat completion source.
    const lineage = flat.directory("terminal-lineage");
    claimRunStateDirectory(lineage, "terminal-lineage");
    await writeTerminalRun(ownerId, "terminal-lineage", "generation-terminal-lineage", { deliveryOwnerId: ownerId,
      parent: { run, runInstanceId: generation, stateDir: directory } }, lineage, true);
    const entry = harness.runtime.onTurnEnd(completedBoundary(), active.context)!.entries![0] as any;
    const pending = flat.journal().completion_batch!;
    assert.deepEqual(pending.members.map(member => member.run), [run]);
    assert.equal(pending.file_navigation!.length, 1); const locations = pending.file_navigation![0].locations;
    assert.equal(locations.state, "available");
    if (locations.state !== "available") return;
    assert.equal(locations.directory, directory); assert.equal(locations.run_instance_id, generation);
    assert.equal(locations.files.find(file => file.role === "result")!.path, join(directory, "result.json"));
    assert.ok(locations.files.every(file => file.role !== "context_index"));
    assert.doesNotMatch(entry.content, /context-index\.json|context_index/);
    const files = freshCoreHeaders(entry.content)[0].files;
    assert.equal(files.observation, undefined);
    assert.ok(Array.isArray(files));
    const group = files.find((group: any) => group.root === directory); assert.ok(group);
    const paths = new Map([["result.json", "result"], ["steps.json", "execution"]]);
    const decodedFiles = group.entries.filter((item: any) => paths.has(item.path))
      .map(({ path }: any) => ({ role: paths.get(path), path: join(directory, path) }));
    const selected = locations.files.filter(file => file.state === "present" && ["result", "execution"].includes(file.role));
    assert.deepEqual(decodedFiles, selected.map(({ role, path }) => ({ role, path })));
    assert.doesNotMatch(entry.content, /format_hint:|purpose:|run_instance_id:|mutable:|bytes_total:/);
    await rm(join(directory, "result.json"));
    const retry = harness.runtime.onTurnEnd(completedBoundary(), active.context)!.entries![0] as any;
    assert.equal(retry.content, entry.content, "An admitted/proposed packet is never refreshed from current sources");
    const foreign = staleContext("foreign-terminal-locations");
    assert.equal(harness.runtime.onTurnEnd(completedBoundary(), foreign.context), undefined);
    assert.deepEqual(flat.journal().completion_batch!.file_navigation, pending.file_navigation);
  } finally { harness.runtime.close(); }
});

test("active boundaries batch fresh completions without native steering or early acknowledgment", async () => {
  const ownerId = "session-active-boundary", flat = await flatSession(ownerId);
  const active = staleContext(ownerId);
  let idle = false;
  active.context.isIdle = () => idle;
  const harness = runtimeHarness();
  flat.start(harness, active.context);
  const firstDir = await flat.terminal("boundary-first", "boundary-generation-first");
  const secondDir = await flat.terminal("boundary-second", "boundary-generation-second");
  const priorEntry = { type: "custom", customType: "another-extension", data: { keep: true } };
  // No watcher event: the boundary itself must discover the latest durable results.
  const freshContext = { ...active.context };
  const result = harness.runtime.onTurnEnd(completedBoundary([priorEntry]), freshContext)!;
  assert.equal(result.continue, true);
  assert.equal(result.entries!.length, 2);
  assert.equal(result.entries![0], priorEntry);
  const entry = result.entries![1] as any;
  assert.equal(entry.type, "custom_message");
  assert.equal(entry.customType, "pi-actors-run-batch");
  assert.equal(entry.display, true);
  assert.equal(freshCoreHeaders(entry.content).filter(row => Number.isSafeInteger(row.index)).length, 2);
  assert.equal(harness.sendAttempts(), 0);
  assert.equal(flat.journal().completion_batch!.phase, "pending");
  unhandled(firstDir); unhandled(secondDir);

  const thirdDir = await flat.terminal("boundary-third", "boundary-generation-third");
  assert.equal(flat.journal().completion_batch!.members.length, 2);
  const { details: _details, ...modelEntry } = entry;
  harness.runtime.projectContext([modelEntry], freshContext);
  assert.equal(flat.journal().completion_batch, undefined);
  assert.equal(handledGeneration(firstDir), "boundary-generation-first");
  const next = harness.runtime.onTurnEnd(completedBoundary(), freshContext)!;
  assert.equal(freshCoreHeaders((next.entries![0] as any).content)[0].run, "boundary-third");
  assert.match((next.entries![0] as any).content, /boundary-third/);
  harness.runtime.projectContext(next.entries!, freshContext);
  assert.equal(handledGeneration(thirdDir), "boundary-generation-third");
  idle = true;
  assert.equal(harness.runtime.flushCompletionBatch(freshContext), false);
  assert.equal(harness.sendAttempts(), 0);
  harness.runtime.close();
});

test("active completion boundaries refuse unsafe outcomes, native pending input and foreign owners", async () => {
  const ownerId = "session-boundary-guards", flat = await flatSession(ownerId);
  const active = staleContext(ownerId);
  active.context.isIdle = () => false;
  const harness = runtimeHarness();
  flat.start(harness, active.context);
  await flat.terminal("boundary-guarded", "boundary-generation-guarded");
  const event = completedBoundary();
  for (const outcome of ["aborted", "error"]) {
    assert.equal(harness.runtime.onTurnEnd({ ...event, outcome }, active.context), undefined);
  }
  const aborted = new AbortController();
  aborted.abort();
  for (const override of [
    { signal: aborted.signal },
    { hasPendingMessages: () => true },
    { isIdle: () => true },
    { sessionManager: { getSessionId: () => "foreign-owner" } },
  ]) {
    assert.equal(harness.runtime.onTurnEnd(event, { ...active.context, ...override }), undefined);
  }
  assert.equal(harness.runtime.onTurnEnd({
    ...event, context: { pendingMessages: [{ role: "user", content: "native input" }] },
  }, active.context), undefined);
  assert.equal(flat.journal().completion_batch, undefined);
  assert.equal(harness.sendAttempts(), 0);
  assert.ok(harness.runtime.onTurnEnd(event, active.context));
  harness.runtime.close();
  assert.equal(harness.runtime.onTurnEnd(event, active.context), undefined);
});

test("a dropped boundary proposal retries the same immutable batch without acknowledging it", async () => {
  const ownerId = "session-boundary-dropped", flat = await flatSession(ownerId);
  const active = staleContext(ownerId);
  active.context.isIdle = () => false;
  const harness = runtimeHarness();
  flat.start(harness, active.context);
  const stateDir = await flat.terminal("boundary-dropped", "boundary-generation-dropped");
  const first = harness.runtime.onTurnEnd(completedBoundary(), active.context)!;
  // A later extension can replace the draft chain before Pi commits it.
  const retry = harness.runtime.onTurnEnd(completedBoundary(), active.context)!;
  assert.deepEqual(retry, first);
  unhandled(stateDir);
  harness.runtime.projectContext(retry.entries!, active.context);
  assert.equal(harness.runtime.onTurnEnd(completedBoundary(), active.context), undefined);
  assert.equal(harness.sendAttempts(), 0);
  harness.runtime.close();
});

test("long active branches prove pending completion absence instead of stalling delivery", async () => {
  const ownerId = "session-long-branch", flat = await flatSession(ownerId);
  const active = staleContext(ownerId);
  active.context.isIdle = () => false;
  let vacancies = 0;
  const harness = runtimeHarness({ onVacantTurn: () => { vacancies += 1; return undefined; } });
  flat.start(harness, active.context);
  const stateDir = await flat.terminal("long-branch", "generation-long-branch");
  const first = harness.runtime.onTurnEnd(completedBoundary(), active.context)!;
  const entry = first.entries![0] as any;
  assert.equal(flat.journal().completion_batch?.phase, "pending");
  const filler = Array.from({ length: 400 }, (_, index) => ({
    type: "message",
    id: `history-${index}`,
    parentId: index === 0 ? null : `history-${index - 1}`,
    message: { role: "assistant", content: "x".repeat(10_000) },
  }));
  active.setSessionBranch(filler);
  const retry = harness.runtime.onTurnEnd(completedBoundary(), active.context)!;
  assert.deepEqual(retry.entries![0], entry, "proven absence retries the same immutable batch");
  unhandled(stateDir);
  active.setSessionBranch([...filler, { ...entry, id: "committed-draft", parentId: "history-399" }]);
  harness.runtime.projectContext(retry.entries!, active.context);
  assert.equal(flat.journal().completion_batch, undefined);
  assert.equal(handledGeneration(stateDir), "generation-long-branch");
  assert.equal(harness.runtime.onTurnEnd(completedBoundary(), active.context), undefined);
  assert.equal(vacancies, 1, "an accepted completion epoch leaves the next turn vacant for self-prompts");
  harness.runtime.close();
});

test("restart acknowledges a committed boundary entry even when its context callback was missed", async () => {
  for (const strip of [false, true]) {
    const suffix = strip ? "stripped" : "detailed", ownerId = "session-boundary-restart-" + suffix;
    const run = "boundary-restart-" + suffix, generation = "boundary-generation-restart-" + suffix;
    const flat = await flatSession(ownerId);
    const before = staleContext(ownerId); before.context.isIdle = () => false;
    const first = runtimeHarness(); flat.start(first, before.context);
    const stateDir = await flat.terminal(run, generation);
    const proposed = first.runtime.onTurnEnd(completedBoundary(), before.context)!, entry = proposed.entries![0] as any;
    const { details: _details, ...stripped } = entry;
    first.runtime.close();
    unhandled(stateDir);
    // A restarted host supplies a new manager over the same saved branch.
    const after = staleContext(ownerId); after.context.isIdle = () => false;
    after.setSessionBranch([{ ...(strip ? stripped : entry), id: "committed-boundary", parentId: null }]);
    const recovered = runtimeHarness(); flat.start(recovered, after.context);
    assert.equal(recovered.runtime.onTurnEnd(completedBoundary(), after.context), undefined); assert.equal(recovered.sendAttempts(), 0);
    assert.equal(flat.journal().completion_batch, undefined);
    assert.equal(handledGeneration(stateDir), generation);
    after.context.isIdle = () => true; assert.equal(recovered.runtime.flushCompletionBatch(after.context), false);
    recovered.runtime.close();
  }
});

test("uncertain boundary acceptance fails closed instead of resending or marking terminals handled", async () => {
  const ownerId = "session-boundary-uncertain", flat = await flatSession(ownerId);
  const active = staleContext(ownerId);
  active.context.isIdle = () => false;
  const harness = runtimeHarness();
  flat.start(harness, active.context);
  const stateDir = await flat.terminal("boundary-uncertain", "boundary-generation-uncertain");
  const result = harness.runtime.onTurnEnd(completedBoundary(), active.context)!;
  const entry = result.entries![0] as any;
  for (const sessionEntry of [
    { ...entry, content: `${entry.content}\nconflicting output`, id: "conflict", parentId: null },
    { type: "custom", id: "missing-parent", parentId: "unavailable" },
    { ...entry, details: undefined, content: entry.content + "\ntrailing data", id: "broken-record-marker", parentId: null },
    { ...entry, details: undefined, content: entry.content.replace(/^run: /mu, "index: 0\nrun: "), id: "broken-record-heading", parentId: null },
    { ...entry, details: undefined, content: entry.content.replace(`  batch_id: ${JSON.stringify(freshCoreHeaders(entry.content)[0]._completion.batch_id)}`, ""), id: "missing-record-marker", parentId: null },
  ]) {
    active.setSessionBranch([sessionEntry]);
    assert.equal(harness.runtime.onTurnEnd(completedBoundary(), active.context), undefined);
    assert.equal(harness.runtime.onTurnEnd(completedBoundary(), active.context), undefined);
    assert.equal(flat.journal().completion_batch!.phase, "pending");
  }
  const notices = active.notifications().filter(item => item.message.startsWith("\n" + 'batch: '));
  assert.equal(notices.length, 3);
  for (const notice of notices) {
    assert.equal(notice.level, "warning");
    assert.match(notice.message, /^\nbatch: "[^"]+"\nstage: "completion recovery"\nevidence: "(?:conflict|unknown)"\nphase: "pending"\nreason: /u);
    assert.equal(notice.message.startsWith("\n\n"), false);
    // The SDK prepends this literal heading; exercise its native Text layout without patching the host.
    for (const width of [24, 52, 90, 140]) {
      const lines = new Text("Warning: " + notice.message, 1, 0).render(width).map(stripTerminalSequences);
      assert.equal(lines[0]!.trim(), "Warning:");
      // Narrow widths may wrap the hop between the field name and its quoted value.
      assert.ok(lines.join(" ").replaceAll(/\s+/gu, " ").includes('batch: "'));
      assert.ok(lines.every(line => visibleWidth(line) <= width));
    }
  }
  unhandled(stateDir);
  assert.equal(harness.sendAttempts(), 0);
  harness.runtime.close();
});

test("completion batches wait for idle and acknowledge exact accepted generations", async () => {
  const ownerId = "session-batch", flat = await flatSession(ownerId);
  const firstDir = await flat.terminal("batch-first", "generation-first");
  const secondDir = await flat.terminal("batch-second", "generation-second");
  const legacyFailurePath = join(firstDir, "terminal-delivery-failure.json");
  const legacyFailure = Buffer.from('{"attempts":1,"error":"legacy transport failure"}\r\n');
  await writeFile(legacyFailurePath, legacyFailure);
  const active = staleContext(ownerId);
  let idle = false;
  (active.context as any).isIdle = () => idle;
  const harness = runtimeHarness({ deliveryDebounceMs: 5 });
  flat.start(harness, active.context);
  harness.watcherOnChange()!();
  await delay(20);

  assert.equal(harness.sentMessages().length, 0);
  assert.equal(flat.journal().completion_batch, undefined);

  idle = true;
  assert.equal(harness.runtime.flushCompletionBatch(active.context), true);
  assert.equal(harness.sentMessages().length, 1);
  const firstMessage = harness.sentMessages()[0]!.message;
  assert.equal(firstMessage.customType, "pi-actors-run-batch");
  assert.equal(freshCoreHeaders(firstMessage.content).filter(row => Number.isSafeInteger(row.index)).length, 2);
  assert.deepEqual(harness.sentMessages()[0]!.options, {
    deliverAs: "followUp",
    triggerTurn: true,
  });
  assert.equal(handledGeneration(firstDir), "generation-first");
  assert.deepEqual(await readFile(legacyFailurePath), legacyFailure, "Accepting the batch leaves retired sidecar bytes alone");
  assert.doesNotMatch(firstMessage.content, /legacy transport failure/);

  await flat.terminal("batch-second", "generation-second-replacement");
  const modelMessage = { ...firstMessage };
  delete modelMessage.details;
  assert.equal(
    harness.runtime.projectContext([modelMessage, modelMessage], active.context).length,
    1,
  );
  unhandled(secondDir);

  assert.equal(harness.runtime.flushCompletionBatch(active.context), true);
  assert.equal(harness.sentMessages().length, 2);
  const replacementMessage = harness.sentMessages()[1]!.message;
  assert.equal(freshCoreHeaders(replacementMessage.content)[0].run, "batch-second");
  assert.match(replacementMessage.content, /batch-second/);
  harness.runtime.projectContext([replacementMessage], active.context);
  assert.equal(handledGeneration(secondDir), "generation-second-replacement");
  assert.equal(flat.journal().receipts.length, 2);
  harness.runtime.close();
});

test("hot completion acceptance finalizes without context replay", async () => {
  const ownerId = "session-hot-settle", flat = await flatSession(ownerId);
  const stateDir = await flat.terminal("hot-settle", "generation-hot-settle");
  const active = staleContext(ownerId);
  (active.context as any).isIdle = () => true;
  const harness = runtimeHarness({ deliveryDebounceMs: 5 });
  flat.start(harness, active.context);
  await delay(20);
  assert.equal(harness.sentMessages().length, 1);

  assert.equal(handledGeneration(stateDir), "generation-hot-settle");
  assert.equal(flat.journal().completion_batch, undefined);
  assert.deepEqual(active.notifications(), [], "Successful delivery adds no separate acceptance toast");
  assert.equal(flat.journal().receipts.length, 1);
  assert.equal(harness.runtime.flushCompletionBatch(active.context), false);
  assert.equal(harness.sentMessages().length, 1, "Quiet success still durably accepts without resend");
  harness.runtime.close();
});

test("idle completion debounce snapshots one immutable completion epoch", async (t) => {
  const ownerId = "session-idle-epoch", flat = await flatSession(ownerId);
  const active = staleContext(ownerId);
  (active.context as any).isIdle = () => true;
  const harness = runtimeHarness({ deliveryDebounceMs: 500, notificationDelayMs: 1 });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    flat.start(harness, active.context);
    await flat.terminal("idle-first", "generation-idle-first");
    harness.watcherOnChange()!(); t.mock.timers.tick(1);
    assert.equal(harness.sentMessages().length, 0);
    t.mock.timers.tick(100);
    await flat.terminal("idle-second", "generation-idle-second");
    harness.watcherOnChange()!(); t.mock.timers.tick(1);
    t.mock.timers.tick(499); assert.equal(harness.sentMessages().length, 0);
    t.mock.timers.tick(1); assert.equal(harness.sentMessages().length, 1);
    assert.equal(freshCoreHeaders(harness.sentMessages()[0]!.message.content).filter(row => Number.isSafeInteger(row.index)).length, 2);
    harness.runtime.projectContext([harness.sentMessages()[0]!.message], active.context);
  } finally { harness.runtime.close(); t.mock.timers.reset(); }
});

test("idle debounce that fires after work resumes captures no pending completion batch", async (t) => {
  const ownerId = "session-idle-race", flat = await flatSession(ownerId);
  const active = staleContext(ownerId);
  let idle = true;
  (active.context as any).isIdle = () => idle;
  const harness = runtimeHarness({ deliveryDebounceMs: 500, notificationDelayMs: 1 });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    flat.start(harness, active.context);
    await flat.terminal("race-run", "generation-race-run");
    harness.watcherOnChange()!(); t.mock.timers.tick(1);
    idle = false;
    t.mock.timers.tick(500);
    assert.equal(flat.journal().completion_batch, undefined, "busy sessions never admit an undeliverable pending batch");
    assert.equal(harness.sentMessages().length, 0);
    idle = true;
    assert.equal(harness.runtime.flushCompletionBatch(active.context), true);
    assert.equal(harness.sentMessages().length, 1);
    assert.match(harness.sentMessages()[0]!.message.content, /race-run/);
    harness.runtime.projectContext([harness.sentMessages()[0]!.message], active.context);
    assert.equal(flat.journal().completion_batch, undefined);
  } finally { harness.runtime.close(); t.mock.timers.reset(); }
});

test("restart finalizes an accepted queued batch without reformatting or resend", async () => {
  const ownerId = "session-accepted-recovery", flat = await flatSession(ownerId);
  const stateDir = await flat.terminal("accepted-recovery", "generation-accepted-recovery");
  const before = staleContext(ownerId); before.context.isIdle = () => false;
  const first = runtimeHarness(); flat.start(first, before.context);
  assert.ok(first.runtime.onTurnEnd(completedBoundary(), before.context));
  assert.ok(advanceDirectRunCompletionBatch({ batchId: flat.journal().completion_batch!.batch_id, ownerId, tempDir: flat.root }, { kind: "queued" }));
  first.runtime.close();
  const after = staleContext(ownerId);
  (after.context as any).isIdle = () => true;
  const harness = runtimeHarness({ deliveryDebounceMs: 5 });
  flat.start(harness, after.context);
  await delay(20);

  assert.equal(harness.sentMessages().length, 0);
  assert.equal(flat.journal().completion_batch, undefined);
  assert.equal(handledGeneration(stateDir), "generation-accepted-recovery");
  harness.runtime.close();
});

test("pending completion send failures remain durable and retryable", async () => {
  const ownerId = "session-send-failure", flat = await flatSession(ownerId);
  const stateDir = await flat.terminal("batch-send-failure", "generation-send-failure");
  const before = staleContext(ownerId);
  (before.context as any).isIdle = () => true;
  const failing = runtimeHarness({ deliveryDebounceMs: 5, sendFailures: 1 });
  flat.start(failing, before.context);
  await delay(20);
  assert.equal(failing.sendAttempts(), 1);
  assert.equal(failing.callbackErrors(), 1);
  const pending = flat.journal().completion_batch;
  assert.equal(pending?.phase, "pending");
  assert.equal(pending?.attempts, 1);
  assert.match(pending?.last_error ?? "", /simulated completion send failure/);
  unhandled(stateDir);

  const after = staleContext(ownerId);
  (after.context as any).isIdle = () => true;
  const retry = runtimeHarness({ deliveryDebounceMs: 5 });
  flat.start(retry, after.context);
  await delay(20);
  assert.equal(retry.sentMessages().length, 1);
  retry.runtime.projectContext([retry.sentMessages()[0]!.message], after.context);
  assert.equal(handledGeneration(stateDir), "generation-send-failure");
  retry.runtime.close();
});

test("canonical urgent steer preserves checkpoint and whole references inside its byte cap", async () => {
  const ownerId = "session-steer-whole-references", flat = await flatSession(ownerId);
  const stateDir = await flat.terminal("steer-whole-references", "generation-whole-references");
  const paths = (prefix: string) => Array.from({ length: 8 }, (_, index) =>
    "/tmp/steer-refs/" + prefix + index + "/" + Array(35).fill("β".repeat(30)).join("/") + "/result-" + index + ".log");
  const artifacts = paths("artifact-"); const files = paths("file-");
  const event = appendRunTraceEvent(stateDir, { attention: "steer", kind: "checkpoint.blocked",
    summary: "Approval required before migration", data: {
      artifacts: Object.fromEntries(artifacts.map((path, index) => [String(index), path])), run_files: files,
    } });
  const active = staleContext(ownerId); active.context.isIdle = () => false;
  const harness = runtimeHarness();
  try {
    flat.start(harness, active.context);
    harness.reconciliationInput().reconcile();
    assert.equal(harness.sentMessages().length, 1);
    const message = harness.sentMessages()[0]!.message;
    const text = message.content as string;
    assert.ok(Buffer.byteLength(text) <= 16 * 1024);
    assert.equal(Buffer.from(text).toString("utf8"), text);
    const doc = parseDocument(text, { uniqueKeys: true }); assert.deepEqual(doc.errors, []);
    const metadata = doc.toJS();
    assert.equal(metadata.run, "steer-whole-references"); assert.equal(metadata.checkpoint, "Approval required before migration");
    assert.equal(message.details.pi_actors_delivery.event_id, event.id);
    let totalShown = 0; let totalOmitted = 0;
    for (const [label, originals] of [["artifacts", artifacts], ["run_files", files]] as const) {
      const section = metadata[label];
      assert.ok(section !== undefined, "Every optional reference group has explicit coverage");
      const paths = section.paths ?? [];
      assert.deepEqual(paths, originals.slice(0, paths.length));
      const omitted = originals.length - paths.length;
      assert.deepEqual(section, { shown: paths.length, omitted, total: 8, ...(paths.length ? { paths } : {}) });
      totalShown += paths.length; totalOmitted += omitted;
    }
    assert.ok(totalShown > 0 && totalOmitted > 0);
    assert.equal(totalShown + totalOmitted, 16);
    assert.equal(flat.journal().steers[0]?.content, text);
    harness.runtime.projectContext([message], active.context);
    assert.equal(flat.journal().steers.length, 0);
  } finally { harness.runtime.close(); }
});

test("urgent steer send failure remains durable without stopping observation", async () => {
  const ownerId = "session-steer-failure", flat = await flatSession(ownerId);
  const stateDir = await flat.terminal("steer-failure", "generation-steer-failure");
  appendRunTraceEvent(stateDir, { attention: "steer", kind: "checkpoint.blocked", summary: "Retry this steer" });
  const active = staleContext(ownerId);
  active.context.isIdle = () => false;
  active.context.hasPendingMessages = () => false;
  const harness = runtimeHarness({ sendFailures: 1 });
  flat.start(harness, active.context);
  harness.reconciliationInput().reconcile();
  assert.equal(flat.journal().steers[0]?.phase, "pending");
  harness.reconciliationInput().reconcile();

  assert.equal(harness.callbackErrors(), 0);
  assert.equal(harness.sendAttempts(), 2);
  assert.equal(harness.sentMessages().length, 1);
  const steer = flat.journal().steers[0];
  assert.equal(steer?.phase, "queued");
  assert.equal(steer?.attempts, 1);
  assert.match(steer?.last_error ?? "", /simulated completion send failure/);
  harness.runtime.projectContext([harness.sentMessages()[0]!.message], active.context);
  assert.equal(flat.journal().steers.length, 0);
  harness.runtime.close();
});

test("Steer diagnostic clipping hides raw tail counts and preserves existing failure evidence", async () => {
  const diagnostics: string[] = [];
  for (const length of [4, 4000, -1, 0, 240, 241]) {
    const ownerId = "session-steer-diagnostic-" + length, flat = await flatSession(ownerId);
    const stateDir = await flat.terminal("steer-diagnostic", "generation-diagnostic-" + length);
    appendRunTraceEvent(stateDir, { attention: "steer", kind: "checkpoint.blocked", summary: "Checkpoint" });
    const cause = new Error("Original transport cause");
    const message = length < 0 ? "d".repeat(239) + "\ud800tail" : length === 0 ? "## Failure\r\n\r\n- next: authored · keep"
      : length === 240 || length === 241 ? "d".repeat(length) : "d".repeat(239) + "🌍" + "H".repeat(length);
    const error = new Error(message, { cause });
    const active = staleContext(ownerId); active.context.isIdle = () => false;
    const harness = runtimeHarness({ sendFailures: 1, sendError: error });
    try {
      flat.start(harness, active.context);
      harness.reconciliationInput().reconcile();
      const notice = active.notifications().find(item => item.message.includes('stage: "delivery"'));
      assert.ok(notice);
      assert.equal(notice.level, "error");
      assert.match(notice.message, /\nattention: "steer"\nstage: "delivery"\nresult: "request failed"\ndelivery: "unconfirmed"\npresentation: "unconfirmed"/u);
      if (length < 0) {
        assert.ok(notice.message.endsWith('diagnostic: "unavailable"\ndiagnostic_reason: "malformed legacy preview"\ndiagnostic_omission: "[omitted: unknown]"'));
        assert.doesNotMatch(notice.message, /\ud800|�|…/u);
      } else if (length === 0) {
        assert.ok(notice.message.endsWith("diagnostic: " + JSON.stringify(message)));
        assert.doesNotMatch(notice.message, /diagnostic_omission|^next:/mu);
      } else if (length === 240) {
        assert.ok(notice.message.endsWith("diagnostic: " + JSON.stringify(message))); assert.doesNotMatch(notice.message, /diagnostic_omission|…/u);
      } else {
        const prefix = "d".repeat(length === 241 ? 240 : 239);
        assert.ok(notice.message.endsWith("diagnostic: " + JSON.stringify(prefix + "…") + '\ndiagnostic_omission: "[omitted: unknown]"'));
        assert.doesNotMatch(notice.message, /\[omitted: \d+ chars\]/u);
      }
      assert.equal(Buffer.from(notice.message).toString("utf8"), notice.message);
      const retained = flat.journal().steers[0];
      assert.equal(retained?.phase, "pending");
      assert.equal(retained?.attempts, 1);
      assert.equal(retained?.last_error, error.message.replaceAll(/\s+/gu, " ").trim().slice(0, 4096));
      assert.equal(error.message, message); assert.equal(error.cause, cause);
      assert.equal(harness.sendAttempts(), 1);
      if (length === 4 || length === 4000) diagnostics.push(notice.message.slice(notice.message.indexOf("diagnostic:")));
    } finally { harness.runtime.close(); }
  }
  assert.equal(diagnostics[0], diagnostics[1]);
});

test("AX steer diagnostics retain retryable admission and queued recovery without inventing effects or rewriting content", async () => {
  {
    const ownerId = "ax-diagnostic-admission", flat = await flatSession(ownerId);
    const stateDir = await flat.terminal("diagnostic-admission", "generation-admission");
    const event = appendRunTraceEvent(stateDir, { attention: "steer", kind: "checkpoint.blocked", summary: "invalid\ud800checkpoint" });
    const active = staleContext(ownerId); active.context.isIdle = () => false;
    const harness = runtimeHarness();
    try {
      flat.start(harness, active.context);
      harness.reconciliationInput().reconcile(); harness.reconciliationInput().reconcile();
      const notices = active.notifications().filter(item => item.message.includes('stage: "admission"'));
      assert.equal(notices.length, 1); assert.equal(notices[0].level, "warning");
      assert.ok(notices[0].message.startsWith('event: ' + JSON.stringify(event.id) + '\nattention: "steer"\nstage: "admission"\nresult: "remains retryable"\ndiagnostic: "'));
      assert.ok(notices[0].message.includes("Unicode/byte delivery limits"));
      assert.doesNotMatch(notices[0].message, /admission: (?:not applied|refused)|delivery: (?:confirmed|not sent)|handling: confirmed/);
      assert.equal(flat.journal().steers.length, 0); assert.equal(harness.callbackErrors(), 0);
    } finally { harness.runtime.close(); }
  }
  for (const evidence of ["unknown", "conflict"] as const) {
    const ownerId = "ax-diagnostic-recovery-" + evidence, flat = await flatSession(ownerId);
    const stateDir = await flat.terminal("diagnostic-recovery", "generation-" + evidence);
    const event = appendRunTraceEvent(stateDir, { attention: "steer", kind: "checkpoint.blocked", summary: "Checkpoint" });
    const before = staleContext(ownerId); before.context.isIdle = () => false;
    const first = runtimeHarness();
    let exact: any;
    try { flat.start(first, before.context); first.reconciliationInput().reconcile(); exact = first.sentMessages()[0]!.message; }
    finally { first.runtime.close(); }
    const saved = flat.journal().steers[0]; assert.ok(saved);
    const active = staleContext(ownerId); active.context.isIdle = () => false;
    active.setSessionBranch(evidence === "unknown" ? [{ id: "gap", parentId: "missing", type: "message" }]
      : [{ ...exact, content: exact.content + " conflict", id: "conflict", parentId: null, type: "custom_message" }]);
    const recovered = runtimeHarness();
    try {
      flat.start(recovered, active.context);
      const notice = active.notifications().find(item => item.message.includes('stage: "recovery"')); assert.ok(notice);
      assert.equal(notice.level, "warning"); assert.ok(notice.message.startsWith('event: ' + JSON.stringify(event.id) + '\nattention: "steer"\nstage: "recovery"\nevidence: "' + evidence + '"'));
      assert.ok(notice.message.includes('\nphase: "queued"\nreason: '));
      assert.equal(recovered.sendAttempts(), 0); assert.equal(recovered.callbackErrors(), 0);
      assert.deepEqual(flat.journal().steers[0], saved);
      assert.equal(exact.content, saved.content);
    } finally { recovered.runtime.close(); }
  }
});

test("AX steer rollout reuses saved text before new formatting across pending queued and presented recovery", async () => {
  for (const phase of ["pending", "queued", "presented"] as const) {
    const ownerId = "ax-steer-replay-" + phase, run = "ax-steer-" + phase, generation = "generation-ax-steer-" + phase;
    const flat = await flatSession(ownerId), stateDir = await flat.terminal(run, generation);
    const event = appendRunTraceEvent(stateDir, { attention: "steer", kind: "checkpoint.blocked", summary: "invalid\ud800checkpoint" });
    const content = "Run " + run + ": retained older checkpoint\nRun files:\n- Files: `old-partial…";
    const saved = admitDirectRunSteerEnvelope({ content, eventId: event.id, kind: event.kind, level: "warning", occurredAt: event.ts,
      ownerId, run, runInstanceId: generation, stateDir, tempDir: flat.root }, () => true);
    assert.ok(saved);
    const input = { ownerId, steerId: saved.steer_id, tempDir: flat.root };
    if (phase !== "pending") advanceDirectRunSteer(input, { kind: "queued" }, () => true);
    if (phase === "presented") advanceDirectRunSteer(input, { kind: "presented" }, () => true);
    const exact = { type: "custom_message", customType: "pi-actors-run-steer", content, display: false,
      details: { pi_actors_delivery: { kind: "urgent_steer", event_id: event.id, steer_id: saved.steer_id } } };
    const active = staleContext(ownerId); active.context.isIdle = () => false;
    if (phase === "queued") active.setSessionBranch([{ ...exact, id: "saved-" + phase, parentId: null }]);
    const harness = runtimeHarness();
    try {
      flat.start(harness, active.context);
      assert.equal(harness.callbackErrors(), 0); assert.equal(active.notifications().some(item => /remains retryable|conflicts with a different envelope/.test(item.message)), false);
      if (phase === "pending") {
        assert.equal(harness.sentMessages().length, 1); assert.equal(harness.sentMessages()[0].message.content, content);
        assert.equal(flat.journal().steers[0].content, content);
        harness.runtime.projectContext([harness.sentMessages()[0].message], active.context);
      } else if (phase === "queued") {
        assert.equal(harness.sentMessages().length, 0); assert.equal(flat.journal().steers[0].content, content);
        assert.equal(flat.journal().steers[0].phase, "queued", "Session evidence alone waits for exact model context");
        harness.runtime.projectContext([exact], active.context);
      } else assert.equal(harness.sentMessages().length, 0);
      assert.equal(flat.journal().steers.length, 0);
      assert.ok(readTraceTail(stateDir).some(item => item.kind === "delivery.steer_presented" && item.data &&
        typeof item.data === "object" && "event_id" in item.data && item.data.event_id === event.id));
    } finally { harness.runtime.close(); }
  }
});

test("settled delivery accepts a fresh context wrapper of the same manager", async () => {
  const ownerId = "session-context-wrapper", flat = await flatSession(ownerId);
  await flat.terminal("context-wrapper", "generation-context-wrapper");
  const started = staleContext(ownerId);
  started.context.isIdle = () => false;
  const harness = runtimeHarness({ deliveryDebounceMs: 5 });
  flat.start(harness, started.context);

  assert.equal(harness.runtime.flushCompletionBatch({ ...started.context, isIdle: () => true }), true);
  assert.equal(harness.sentMessages().length, 1);
  assert.match(harness.sentMessages()[0]!.message.content, /context-wrapper/);
  harness.runtime.close();
});

test("agent settled flush closes a missed-watcher completion race", {
  skip: process.platform === "win32"
    ? "Node's Windows fs watcher asserts when its watched directory is removed"
    : false,
}, async () => {
  const ownerId = "session-settled-race", root = await mkdtemp(join(agentDir, "flat-settled-"));
  const sent: any[] = [];
  const extension = extensionHarness(root, (message, options) => sent.push({ message, options }));
  const active = staleContext(ownerId);
  (active.context as any).isIdle = () => true;
  await extension.onSessionStart(active.context, newSession);
  const stateDir = join(directRunSessionPaths(root, ownerId)!.directory, "settled-race");
  claimRunStateDirectory(stateDir, "settled-race");
  await writeFlatTerminalRun(ownerId, "settled-race", "generation-settled-race", stateDir);

  extension.onAgentSettled(active.context);
  assert.equal(sent.length, 1);
  assert.match(sent[0].message.content, /settled-race/);
  extension.onContext([sent[0].message], active.context);
  assert.equal(handledGeneration(stateDir), "generation-settled-race");
  extension.onAgentSettled(active.context);
  assert.equal(sent.length, 1);
  extension.onSessionShutdown("quit", active.context);
});

test("Parent shutdown binds fresh wrappers once and refuses retired same-owner lifetimes without native actuation", {
  skip: process.platform === "win32" ? "Node's Windows fs watcher asserts when its watched directory is removed" : false,
}, async (t) => {
  const ownerId = "shutdown-binding", root = await mkdtemp(join(agentDir, "flat-shutdown-"));
  const fault = new Error("Controlled completion callback failure");
  let failSend = false;
  const extension = extensionHarness(root, () => { if (failSend) throw fault; });
  const start = (ctx: any) => extension.onSessionStart(ctx, newSession);
  // Count attempts across every logical session this journey admits.
  const owners = [ownerId, `${ownerId}-b`, `${ownerId}-reentrant`, `${ownerId}-replacement`, `${ownerId}-failure`];
  const directories: string[] = [];
  const seed = (owner: string) => directories.push(seedUnprovenRun(root, owner));
  const attempts = () => directories.flatMap(directory => teardownAttempts(directory));
  refuseSignals(t);
  try {
    const alpha = staleContext(ownerId);
    await start(alpha.context);
    seed(ownerId);
    const foreign = staleContext(ownerId);
    extension.onSessionShutdown("quit", foreign.context);
    extension.onSessionShutdown("quit", { get sessionManager() { throw new Error("Unknown stale wrapper"); } } as never);
    assert.equal(attempts().length, 0, "Equal logical ids and unknown invalidated wrappers cannot identify the current lifetime");
    const fresh = { ...alpha.context };
    extension.onSessionShutdown("quit", fresh);
    assert.deepEqual(attempts().map(row => [row.owner_id, row.trigger, row.outcome]), [[ownerId, "session_shutdown:quit", "failed"]]);
    alpha.makeStale();
    assert.doesNotThrow(() => extension.onSessionShutdown("quit", alpha.context));
    extension.onSessionShutdown("quit", fresh);
    assert.equal(attempts().length, 1, "The lifetime is consumed once");

    const old = staleContext(ownerId), returned = staleContext(ownerId);
    await start(old.context);
    const oldWrapper = { ...old.context };
    await start(staleContext(owners[1]!).context);
    await start(returned.context);
    old.makeStale();
    const retiredCount = attempts().length;
    assert.doesNotThrow(() => extension.onSessionShutdown("quit", old.context));
    extension.onSessionShutdown("quit", oldWrapper);
    assert.equal(attempts().length, retiredCount, "A B A cannot revive an old original context or manager");
    returned.makeStale();
    assert.doesNotThrow(() => extension.onSessionShutdown("quit", returned.context));
    assert.equal(attempts().length, retiredCount + 1, "The current captured context needs no stale getter read");

    await start(oldWrapper);
    extension.onSessionShutdown("quit", oldWrapper);
    assert.equal(attempts().length, retiredCount + 1, "A reused retired manager cannot mint new shutdown authority");

    const reentrant = staleContext(owners[2]!), replacement = staleContext(owners[3]!);
    await start(reentrant.context);
    seed(owners[2]!);
    let nextStart: Promise<void> | undefined;
    extension.onSessionShutdown("quit", { get sessionManager() {
      nextStart = start(replacement.context);
      return reentrant.context.sessionManager;
    } } as never);
    await nextStart;
    seed(owners[3]!);
    assert.equal(attempts().length, retiredCount + 1, "A replacement during wrapper validation withholds the old teardown");
    extension.onSessionShutdown("quit", { ...replacement.context });
    assert.equal(attempts().length, retiredCount + 2);

    const failing = staleContext(owners[4]!);
    failing.context.isIdle = () => true;
    await start(failing.context);
    seed(owners[4]!);
    const terminal = join(directRunSessionPaths(root, owners[4]!)!.directory, "failed-callback");
    claimRunStateDirectory(terminal, "failed-callback");
    await writeFlatTerminalRun(owners[4]!, "failed-callback", "generation-failed-callback", terminal);
    failSend = true;
    assert.throws(() => extension.onAgentSettled(failing.context), error => error === fault);
    await delay(250);
    assert.ok(failing.notifications().some(item => item.message.includes(fault.message)));
    const failedCount = attempts().length;
    extension.onSessionShutdown("reload", { ...failing.context });
    assert.ok(attempts().length > failedCount, "A completion callback failure does not erase the parent shutdown binding");
  } finally {
    failSend = false;
    const cleanup = staleContext(ownerId + "-cleanup");
    await start(cleanup.context);
    extension.onSessionShutdown("quit", cleanup.context);
  }
});

test("Actual SDK shutdown routes each outgoing session through captured-owner teardown without model calls", async (t) => {
  const { createAgentSessionRuntime, createAgentSessionServices, createAgentSessionFromServices, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const root = await mkdtemp(join(agentDir, "flat-sdk-shutdown-"));
  const scopes: any[] = [], errors: unknown[] = [];
  refuseSignals(t);
  const factory = async ({ cwd, sessionManager, sessionStartEvent }: any) => {
    const scope: any = {}; scopes.push(scope);
    const services = await createAgentSessionServices({ cwd, agentDir,
      settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
      resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        extensionFactories: [pi => {
          scope.kernel = createActorExtensionRuntime(pi, root);
          pi.on("session_start", async (event, ctx) => {
            scope.ctx = ctx; scope.ownerId = ctx.sessionManager.getSessionId();
            // A resumed logical session reuses its retained flat directory.
            await scope.kernel.onSessionStart(ctx, event);
          });
          pi.on("session_shutdown", (event, ctx) => {
            assert.notEqual(ctx, scope.ctx, "Actual SDK supplies a fresh shutdown context");
            assert.equal(ctx.sessionManager, scope.ctx.sessionManager);
            const directory = seedUnprovenRun(root, scope.ownerId, `shutdown-${scopes.indexOf(scope)}`);
            scope.kernel.onSessionShutdown(event.reason, ctx);
            assert.deepEqual(teardownAttempts(directory).map(row => [row.owner_id, row.trigger]),
              [[scope.ownerId, "session_shutdown:" + event.reason]]);
            scope.shutdown = event.reason;
          });
        }] } });
    const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, noTools: "all" });
    created.session.prompt = async () => { throw new Error("This shutdown fixture forbids model requests"); };
    return { ...created, services, diagnostics: services.diagnostics };
  };
  const sdk = await createAgentSessionRuntime(factory, { cwd: agentDir, agentDir,
    sessionManager: SessionManager.create(agentDir, join(agentDir, "shutdown-sessions")) });
  const bind = async (session: typeof sdk.session) => { await session.bindExtensions({ onError: error => errors.push(error.error) }); };
  sdk.setRebindSession(bind);
  try {
    await bind(sdk.session);
    assert.equal((await sdk.newSession()).cancelled, false);
    const first = scopes.at(-1), file = sdk.session.sessionManager.getSessionFile()!;
    sdk.session.sessionManager.appendMessage({ role: "user", content: "Controlled shutdown fork point", timestamp: Date.now() });
    const forkPoint = sdk.session.sessionManager.getLeafId()!;
    assert.equal((await sdk.newSession()).cancelled, false);
    assert.equal(first.shutdown, "new");
    const second = scopes.at(-1);
    assert.equal((await sdk.switchSession(file)).cancelled, false);
    assert.equal(second.shutdown, "resume");
    const resumed = scopes.at(-1);
    assert.equal((await sdk.fork(forkPoint)).cancelled, false);
    assert.equal(resumed.shutdown, "fork");
  } finally { await sdk.dispose(); }
  assert.equal(scopes.at(-1).shutdown, "quit");
  assert.deepEqual(errors, [], "SDK-normalized shutdown failures must not disappear behind successful disposal");
});

test("a delayed old-session shutdown cannot close the replacement runtime", {
  skip: process.platform === "win32"
    ? "Node's Windows fs watcher asserts when its watched directory is removed"
    : false,
}, async () => {
  const root = await mkdtemp(join(agentDir, "flat-delayed-shutdown-"));
  const sent: unknown[] = [];
  const extension = extensionHarness(root, message => sent.push(message));
  const alpha = staleContext("session-alpha");
  const beta = staleContext("session-beta");
  beta.context.isIdle = () => true;
  await extension.onSessionStart(alpha.context, newSession);
  await extension.onSessionStart(beta.context, newSession);
  alpha.makeStale();

  assert.doesNotThrow(() => extension.onSessionShutdown("quit", alpha.context));
  const directory = join(directRunSessionPaths(root, "session-beta")!.directory, "beta-run");
  claimRunStateDirectory(directory, "beta-run");
  await writeFlatTerminalRun("session-beta", "beta-run", "generation-beta", directory);
  extension.onAgentSettled(beta.context);
  assert.equal(sent.length, 1);
  extension.onSessionShutdown("quit", beta.context);
});

test("extension shutdown never re-reads an invalidated context", {
  skip: process.platform === "win32"
    ? "Node's Windows fs watcher asserts when its watched directory is removed"
    : false,
}, async () => {
  const extension = extensionHarness(await mkdtemp(join(agentDir, "flat-invalidated-")));
  const stale = staleContext();
  await extension.onSessionStart(stale.context, newSession);
  stale.makeStale();

  assert.doesNotThrow(() => extension.onSessionShutdown("quit", stale.context));
});

test("settled unrecorded completion-send fault preserves Notify and recovers later only from fresh proven absence", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const watch = t.mock.method(fs, "watch", () => ({ on: () => undefined, close: () => undefined }) as unknown as FSWatcher);
  syncBuiltinESMExports();
  const ownerId = "notify-settled-unrecorded-fault";
  let getterReads = 0;
  const original = Object.create(Error.prototype, {
    message: { get() { getterReads += 1; return "PRIVATE_UNRECORDED_COMPLETION_FAULT"; } },
    cause: { get() { getterReads += 1; return new Error("PRIVATE_COMPLETION_CAUSE"); } },
    stack: { get() { getterReads += 1; return "PRIVATE_COMPLETION_STACK"; } },
    toString: { get() { getterReads += 1; return () => "PRIVATE_COMPLETION_STRING"; } },
  });
  const sends: any[] = [];
  let journalPath = "", attempts = 0, runDir = "";
  let unrecordedSend = true;
  let fixture: Awaited<ReturnType<typeof notifyExtensionFixture>> | undefined;
  const rewriteJournal = (mutate: (value: any) => void) => {
    const value = JSON.parse(fs.readFileSync(journalPath, "utf8"));
    mutate(value);
    const tmp = `${journalPath}.fixture.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value));
    fs.renameSync(tmp, journalPath);
  };
  try {
    fixture = await notifyExtensionFixture(ownerId, { send: (message: any) => {
      sends.push(message);
      if (message.customType !== "pi-actors-run-batch") return;
      attempts += 1;
      if (!unrecordedSend) return;
      unrecordedSend = false;
      // Stale the observed journal so the failure cannot be durably recorded, then throw the original fault.
      rewriteJournal(() => undefined);
      throw original;
    } });
    journalPath = directRunSessionPaths(fixture.root, ownerId)!.deliveryPath;
    runDir = join(directRunSessionPaths(fixture.root, ownerId)!.directory, "settled-fault-run");
    const receipt = await fixture.notify({ prompt: "strand probe", delivery: "followUp", delay: 3000 });
    assert.equal(receipt.details.accepted, true);
    fixture.setActiveIdle(true);
    fixture.extension.onAgentSettled(fixture.active.context, false); // arms the 3000ms timer
    fixture.extension.onAgentStart(fixture.active.context);          // onBusy clears that timer
    claimRunStateDirectory(runDir, "settled-fault-run");
    await writeFlatTerminalRun(ownerId, "settled-fault-run", "settled-fault-generation", runDir);
    const ui = fixture.active.context.ui, originalNotify = ui.notify;
    let uiDiagnosticAttempts = 0;
    ui.notify = (message: string, level: string) => {
      uiDiagnosticAttempts += 1;
      originalNotify(message, level);
      throw new Error("controlled settlement diagnostic UI failure");
    };
    try {
      assert.throws(() => fixture!.extension.onAgentSettled(fixture!.active.context, false),
        (error: unknown) => error === original, "the exact original unrecorded send fault escapes onAgentSettled");
    } finally { ui.notify = originalNotify; }
    assert.equal(uiDiagnosticAttempts, 1, "one safe diagnostic is attempted despite the UI fault");
    assert.equal(getterReads, 0, "hostile thrown-value getters are never read");
    assert.equal(attempts, 1, "the failing settlement attempt did not retry inside the failing call");
    assert.equal(sends.some(item => item.customType === "pi-actors-notify"), false, "no self-prompt yet");
    const pending = fixture.pendingBatch();
    assert.equal(pending?.phase, "pending", "unrecorded failure leaves the batch pending");
    assert.equal(pending?.attempts ?? 0, 0, "no failure was recorded");
    const notices = fixture.active.notifications().filter(item => item.message.includes('event: "self-prompt"'));
    assert.equal(notices.length, 1);
    assert.equal(notices[0]!.level, "warning");
    assert.ok(notices[0]!.message.includes('stage: "pre-delivery"'));
    assert.ok(notices[0]!.message.includes('result: "pending; waiting for next clean settlement"'));
    assert.equal(notices[0]!.message.includes("PRIVATE_"), false, "private fault details are not exposed");
    assert.equal(notices[0]!.message.includes("countdown"), false, "waiting is not a countdown");
    assert.equal(fixture.active.notifications().some(item => item.message.includes('stage: "send"')), false);
    t.mock.timers.tick(3000);
    t.mock.timers.tick(60000);
    assert.equal(attempts, 1, "no timer and no retry after the escaped fault");
    assert.equal(sends.some(item => item.customType === "pi-actors-notify"), false, "no countdown wake while waiting");
    const runBatch = sends.find(item => item.customType === "pi-actors-run-batch")!;
    fixture.active.setSessionBranch([{ ...runBatch, id: "conflicting-entry", parentId: null,
      content: `${runBatch.content}\nconflicting` }]);
    assert.doesNotThrow(() => fixture!.extension.onAgentSettled(fixture!.active.context, false));
    assert.equal(attempts, 1, "conflict evidence never replays the unconfirmed completion send");
    assert.equal(fixture.pendingBatch()?.phase, "pending");
    fixture.active.setSessionBranch([{ type: "custom", id: "unidentified-entry", parentId: "unavailable" }]);
    assert.doesNotThrow(() => fixture!.extension.onAgentSettled(fixture!.active.context, false));
    assert.equal(attempts, 1, "unknown evidence never replays the unconfirmed completion send");
    assert.equal(fixture.pendingBatch()?.phase, "pending");
    t.mock.timers.tick(3000);
    const selfPrompts = sends.filter(item => item.customType === "pi-actors-notify");
    assert.equal(selfPrompts.length, 1, "the pending slot survived the escaped fault and wakes once");
    assert.ok(selfPrompts[0]!.content.endsWith("strand probe"));
    assert.equal(attempts, 1, "blocked completion evidence did not replay during the countdown");
    assert.equal(fixture.pendingBatch()?.phase, "pending");
    fixture.active.setSessionBranch([]);
    assert.doesNotThrow(() => fixture!.extension.onAgentSettled(fixture!.active.context, false));
    assert.equal(attempts, 2, "fresh proven absence permits independent later completion recovery");
    assert.equal(fixture.pendingBatch(), undefined, "the recovered completion finalizes after its send");
    assert.equal(handledGeneration(runDir), "settled-fault-generation");
    const nextDir = join(directRunSessionPaths(fixture.root, ownerId)!.directory, "next-epoch");
    claimRunStateDirectory(nextDir, "next-epoch");
    await writeFlatTerminalRun(ownerId, "next-epoch", "next-epoch-generation", nextDir);
    assert.doesNotThrow(() => fixture!.extension.onAgentSettled(fixture!.active.context, false));
    assert.equal(attempts, 3, "the next completion epoch delivers without a pending Notify");
    assert.equal(fixture.pendingBatch(), undefined);
    assert.equal(handledGeneration(nextDir), "next-epoch-generation");
    assert.equal(sends.filter(item => item.customType === "pi-actors-notify").length, 1, "no extra self-prompt was sent");
    assert.equal(sends.filter(item => item.customType === "pi-actors-run-batch").length, 3,
      "one failed attempt, one recovered send and one next-epoch send");
  } finally {
    fixture?.extension.onSessionShutdown("quit", fixture.active.context);
    watch.mock.restore();
    syncBuiltinESMExports();
  }
});

/** Isolated fresh extension-runtime lifetime over one existing flat session root. Host contexts are simulated; journal and runtime are real. */
async function notifyRuntimeLifetime(root: string, ownerId: string, lifetime: {
  branch?: Record<string, unknown>[];
  idle?: boolean;
  reason?: "startup" | "reload";
  onSend?: (message: any, options: any) => void;
} = {}) {
  let idle = lifetime.idle ?? false;
  const definitions = new Map<string, any>();
  let activeTools: string[] = [];
  const sent: Array<{ message: any; options: any }> = [];
  const extension = createActorExtensionRuntime({
    getActiveTools: () => activeTools, getAllTools: () => [...definitions.values()], getThinkingLevel: () => "off",
    registerTool: (definition: any) => definitions.set(definition.name, definition), registerMessageRenderer: () => undefined,
    setActiveTools: (names: string[]) => { activeTools = [...names]; },
    sendMessage: (message: any, options: any) => {
      // The attempt is recorded before the hook: an unconfirmed send still crossed the host boundary.
      sent.push({ message, options });
      lifetime.onSend?.(message, options);
    },
  } as never, root);
  extension.registerCoreTools();
  const active = staleContext(ownerId);
  active.context.isIdle = () => idle;
  active.context.hasPendingMessages = () => false;
  active.setSessionBranch(lifetime.branch ?? []);
  await extension.onSessionStart(active.context, { type: "session_start", reason: lifetime.reason ?? "startup" });
  extension.beforeAgentStart("fixture", [{ name: "actors", filePath: join(process.cwd(), "skills/actors/SKILL.md") }], active.context);
  return {
    extension, active, sent,
    setIdle: (value: boolean) => { idle = value; },
    notify: async (input: Record<string, unknown>) =>
      definitions.get("actors_notify").execute("notify", input, undefined, undefined, active.context),
    inspect: async (input: Record<string, unknown> = {}) =>
      definitions.get("actors_inspect").execute("inspect", input, undefined, undefined, active.context),
  };
}

for (const scenario of ["present", "conflict", "unknown", "absent"] as const) {
  test(`fresh runtime lifetime on the same fixture session after an unrecorded completion-send fault (${scenario})`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const watch = t.mock.method(fs, "watch", () => ({ on: () => undefined, close: () => undefined }) as unknown as FSWatcher);
    syncBuiltinESMExports();
    const root = await mkdtemp(join(agentDir, "notify-fresh-lifetime-"));
    const ownerId = `notify-fresh-lifetime-${scenario}`;
    const paths = directRunSessionPaths(root, ownerId)!;
    const run = "lifetime-run", generation = `lifetime-generation-${scenario}`;
    const runDir = join(paths.directory, run);
    const journal = () => observeDirectRunDeliveryJournal(root, ownerId).journal;
    const original = new Error("PRIVATE_UNRECORDED_COMPLETION_FAULT");
    let attempts = 0, unrecorded = true;
    let first: Awaited<ReturnType<typeof notifyRuntimeLifetime>> | undefined;
    let second: Awaited<ReturnType<typeof notifyRuntimeLifetime>> | undefined;
    let third: Awaited<ReturnType<typeof notifyRuntimeLifetime>> | undefined;
    const rewriteJournal = (mutate: (value: any) => void) => {
      const value = JSON.parse(fs.readFileSync(paths.deliveryPath, "utf8"));
      mutate(value);
      const tmp = `${paths.deliveryPath}.fixture.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(value));
      fs.renameSync(tmp, paths.deliveryPath);
    };
    try {
      first = await notifyRuntimeLifetime(root, ownerId, { onSend: (message: any) => {
        if (message.customType !== "pi-actors-run-batch") return;
        attempts += 1;
        if (!unrecorded) return;
        unrecorded = false;
        // Stale the observed journal leaf so the failure transition cannot commit.
        rewriteJournal(() => undefined);
        throw original;
      } });
      const receipt = await first.notify({ prompt: "lifetime probe", delivery: "followUp", delay: 3000 });
      assert.equal(receipt.details.accepted, true);
      first.setIdle(true);
      first.extension.onAgentSettled(first.active.context, false);
      first.extension.onAgentStart(first.active.context);
      claimRunStateDirectory(runDir, run);
      await writeFlatTerminalRun(ownerId, run, generation, runDir);
      assert.throws(() => first!.extension.onAgentSettled(first!.active.context, false),
        (error: unknown) => error === original, "the exact original unrecorded send fault escapes the first lifetime");
      assert.equal(attempts, 1);
      const pendingBefore = journal().completion_batch;
      assert.equal(pendingBefore?.phase, "pending");
      assert.equal(pendingBefore?.attempts ?? 0, 0, "the completion-send failure was not durably recorded");
      assert.equal(first.sent.filter(item => item.message.customType === "pi-actors-notify").length, 0);
      assert.equal(fs.existsSync(join(runDir, "terminal-handled.json")), false);
      const firstStatus = await first.inspect();
      assert.deepEqual(firstStatus.details.notify, { phase: "pending", delivery: "followUp" },
        "the first lifetime still holds the recoverable Notify slot");
      const attemptedBatch = first.sent.find(item => item.message.customType === "pi-actors-run-batch")!.message;
      const oldCapture = "2020-01-01T00:00:00.000Z";
      rewriteJournal(value => { value.completion_batch.created_at = oldCapture; });
      const savedPending = journal().completion_batch;
      assert.equal(savedPending?.created_at, oldCapture, "the old capture timestamp is a valid saved batch time");
      const savedBatchBytes = Buffer.from(JSON.stringify(savedPending));
      assert.deepEqual(Buffer.from(JSON.stringify(journal().completion_batch)), savedBatchBytes,
        "rewriting only the capture time leaves the saved batch bytes unchanged");
      const branch = scenario === "present"
        ? [{ ...attemptedBatch, id: "present-committed", parentId: null }]
        : scenario === "conflict"
          ? [{ ...attemptedBatch, id: "conflict-committed", parentId: null, content: `${attemptedBatch.content}\nconflicting` }]
          : scenario === "unknown"
            ? [{ type: "custom", id: "unidentified", parentId: "unavailable" }]
            : [];
      first.extension.onSessionShutdown("reload", first.active.context);

      second = await notifyRuntimeLifetime(root, ownerId, { branch, idle: false, reason: "reload" });
      const freshStatus = await second.inspect();
      assert.equal(freshStatus.details.notify, undefined, "a fresh lifetime inherits no pending Notify slot");
      second.setIdle(true);
      assert.doesNotThrow(() => second!.extension.onAgentSettled(second!.active.context, false));
      if (scenario === "present") {
        assert.equal(second.sent.length, 0, "present session evidence finalizes without a completion resend");
        assert.equal(journal().completion_batch, undefined);
        assert.deepEqual(journal().receipts.map(row => row.delivery_id), [pendingBefore!.batch_id],
          "old capture age finalizes only the saved epoch");
        assert.equal(handledGeneration(runDir), generation);
      } else if (scenario === "conflict" || scenario === "unknown") {
        assert.equal(second.sent.length, 0, `${scenario} evidence withholds the unconfirmed completion send`);
        assert.equal(journal().completion_batch?.phase, "pending");
        assert.equal(journal().completion_batch?.batch_id, pendingBefore!.batch_id);
        assert.equal(journal().completion_batch?.attempts ?? 0, 0);
        assert.deepEqual(Buffer.from(JSON.stringify(journal().completion_batch)), savedBatchBytes,
          "blocked old-capture recovery preserves the frozen saved bytes and identity");
        assert.equal(fs.existsSync(join(runDir, "terminal-handled.json")), false);
        const recovery = second.active.notifications().find(item => item.message.includes('stage: "completion recovery"'));
        assert.ok(recovery, `${scenario} evidence reports a completion-recovery diagnostic`);
        assert.equal(recovery.level, "warning");
        assert.ok(recovery.message.includes(`evidence: "${scenario}"`));
        assert.doesNotThrow(() => second!.extension.onAgentSettled(second!.active.context, false));
        assert.equal(second.sent.length, 0, "repeated blocked recovery does not replay the unconfirmed send");
        assert.equal(journal().completion_batch?.phase, "pending");
        assert.deepEqual(Buffer.from(JSON.stringify(journal().completion_batch)), savedBatchBytes);
        // A→B→A historical latest: each observation is recorded in sequence, and the latest must survive resolution/reopen.
        const conflictBranch = [{ ...attemptedBatch, id: "conflict-committed", parentId: null, content: `${attemptedBatch.content}\nconflicting` }];
        const unknownBranch = [{ type: "custom", id: "unidentified", parentId: "unavailable" }];
        const oppositeBranch = scenario === "conflict" ? unknownBranch : conflictBranch;
        const originalEvidenceBranch = scenario === "conflict" ? conflictBranch : unknownBranch;
        second.active.setSessionBranch(oppositeBranch);
        assert.doesNotThrow(() => second!.extension.onAgentSettled(second!.active.context, false));
        assert.equal((await second.inspect()).details.completion_recovery?.evidence,
          scenario === "conflict" ? "unknown" : "conflict", "live recovery follows the latest evidence observation");
        second.active.setSessionBranch(originalEvidenceBranch);
        assert.doesNotThrow(() => second!.extension.onAgentSettled(second!.active.context, false));
        assert.equal((await second.inspect()).details.completion_recovery?.evidence, scenario,
          "A→B→A keeps the latest live evidence");
        assert.equal(journal().completion_batch?.phase, "pending");
        assert.deepEqual(Buffer.from(JSON.stringify(journal().completion_batch)), savedBatchBytes);
        // Resolution finalizes the old batch; a fresh lifetime inherits neither it nor live recovery.
        const resolvedBranch = [{ ...attemptedBatch, id: "resolved-committed", parentId: null }];
        second.active.setSessionBranch(resolvedBranch);
        assert.doesNotThrow(() => second!.extension.onAgentSettled(second!.active.context, false));
        assert.equal(journal().completion_batch, undefined, "present evidence resolves and finalizes the pending batch");
        assert.equal(handledGeneration(runDir), generation);
        assert.equal(second.sent.length, 0, "resolution uses recorded session evidence without replaying the send");
        second.extension.onSessionShutdown("reload", second.active.context);

        third = await notifyRuntimeLifetime(root, ownerId, { branch: resolvedBranch, idle: false, reason: "reload" });
        const reloaded = await third.inspect();
        assert.equal(reloaded.details.notify, undefined, "a fresh lifetime inherits no pending Notify slot");
        assert.equal("completion_recovery" in reloaded.details, false, "a fresh lifetime inherits no live recovery");
        assert.deepEqual(parseDocument(reloaded.content[0].text).toJS(), reloaded.details);
        const reloadedExact = await third.inspect({ run });
        assert.equal("completion_recovery" in reloadedExact.details, false);
      } else {
        assert.equal(second.sent.length, 1, "proven absence permits exactly one fresh retry in the new lifetime");
        const retried = second.sent[0]!.message;
        assert.equal(retried.customType, "pi-actors-run-batch");
        assert.deepEqual(Buffer.from(retried.content), Buffer.from(attemptedBatch.content),
          "old-capture retry replays the frozen packet bytes");
        assert.equal(retried.details?.pi_actors_delivery?.batch_id, pendingBefore!.batch_id);
        assert.equal(journal().completion_batch, undefined);
        assert.deepEqual(journal().receipts.map(row => row.delivery_id), [pendingBefore!.batch_id],
          "old-capture recovery finalizes its saved epoch without creating a new one");
        assert.equal(handledGeneration(runDir), generation);
        assert.doesNotThrow(() => second!.extension.onAgentSettled(second!.active.context, false));
        assert.equal(second.sent.length, 1, "the recovered completion is not sent again");
      }
      t.mock.timers.tick(60000);
      assert.equal(second.sent.some(item => item.message.customType === "pi-actors-notify"), false,
        "no pending Notify from the earlier lifetime wakes in the fresh lifetime");
      assert.equal(third?.sent.some(item => item.message.customType === "pi-actors-notify") ?? false, false,
        "no pending Notify wakes after the reopen either");
      assert.equal(attempts, 1, "the first lifetime attempted the unconfirmed send once");
    } finally {
      third?.extension.onSessionShutdown("quit", third.active.context);
      second?.extension.onSessionShutdown("quit", second.active.context);
      watch.mock.restore();
      syncBuiltinESMExports();
    }
  });
}
