import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { mutationLockPath } from "../lib/file-state.ts";
import * as Limits from "../lib/limits.ts";
import {
  appendRunControlInStateDir,
  claimRunControlByIdInStateDir,
  claimRunControlInStateDir,
  processRunControlsInStateDir,
  readRunControlJournalFromStateDir,
  runControlsFile,
  updateRunControlStatusInStateDir,
} from "../lib/runs-controls.ts";
import { readControlRecords } from "./fixtures/control-records.ts";

const admissionWorker = fileURLToPath(
  new URL("./fixtures/control-admission-worker.ts", import.meta.url),
);

function runAdmissionWorker(stateDir: string, worker: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      "--experimental-strip-types",
      admissionWorker,
      stateDir,
      String(worker),
    ], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve(true);
      else if (code === 2 && stderr.includes("control_backpressure")) resolve(false);
      else reject(new Error(`Control worker exited ${code}: ${stderr}`));
    });
  });
}

async function runAdmissionWorkers(
  stateDir: string,
  count: number,
  concurrency = 12,
): Promise<boolean[]> {
  const results = new Array<boolean>(count);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(count, concurrency) }, async () => {
      while (next < count) {
        const worker = next;
        next += 1;
        results[worker] = await runAdmissionWorker(stateDir, worker);
      }
    }),
  );
  return results;
}

test("Run Control journal appends canonical generation-bound records", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-controls-"));
  try {
    const record = appendRunControlInStateDir(root, {
      action: "pause",
      input: { reason: "operator" },
      run_instance_id: "generation-a",
    });
    assert.equal(record.status, "queued");
    assert.equal(typeof record.id, "string");
    assert.equal(typeof record.queued_at, "string");
    assert.deepEqual(readControlRecords(root), [record]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Run Control journal distinguishes empty regular files from zero-sized nonregular descriptors", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-controls-descriptor-"));
  try {
    assert.deepEqual(readRunControlJournalFromStateDir(root), { diagnostics: [], records: [] });
    await writeFile(runControlsFile(root), "");
    assert.deepEqual(readRunControlJournalFromStateDir(root), { diagnostics: [], records: [] });
    const originalFstat = fs.fstatSync;
    const nonregular = fs.statSync(root);
    Object.defineProperty(nonregular, "size", { value: 0 });
    assert.equal(nonregular.isDirectory(), true);
    let descriptor: number | undefined;
    // Model a successful Windows directory open with size0 without relying on host directory-size semantics.
    const mocked = t.mock.method(fs, "fstatSync", ((fd: number) => {
      descriptor = fd;
      return nonregular;
    }) as typeof fs.fstatSync);
    syncBuiltinESMExports();
    let journal: ReturnType<typeof readRunControlJournalFromStateDir>;
    try { journal = readRunControlJournalFromStateDir(root); }
    finally { mocked.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(typeof descriptor, "number");
    assert.throws(() => originalFstat(descriptor!), { code: "EBADF" });
    assert.deepEqual(journal.records, []);
    assert.equal(journal.diagnostics.length, 1);
    assert.match(journal.diagnostics[0]!.message, /not a regular file/);
    await rm(runControlsFile(root));
    await mkdir(runControlsFile(root));
    assert.equal(readRunControlJournalFromStateDir(root).diagnostics.length > 0, true);
    assert.throws(() => appendRunControlInStateDir(root, { action: "pause", run_instance_id: "generation-a" }),
      (error: unknown) => (error as Record<string, unknown>).reason === "control_journal_integrity");
    assert.equal((await stat(runControlsFile(root))).isDirectory(), true);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Run Control exact-id claims stay fenced to one generation", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-controls-"));
  try {
    const first = appendRunControlInStateDir(root, {
      action: "pause",
      run_instance_id: "generation-a",
    });
    const second = appendRunControlInStateDir(root, {
      action: "resume",
      run_instance_id: "generation-a",
    });
    assert.equal(claimRunControlByIdInStateDir(root, "generation-b", second.id), undefined);
    assert.equal(claimRunControlByIdInStateDir(root, "generation-a", "missing"), undefined);
    const claimed = claimRunControlByIdInStateDir(root, "generation-a", second.id);
    assert.equal(claimed?.id, second.id);
    assert.equal(claimed?.status, "claimed");
    assert.equal(typeof claimed?.claimed_at, "string");
    assert.equal(claimRunControlInStateDir(root, "generation-a")?.id, first.id);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Run Control delivery evidence never regresses claimed or terminal state", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-controls-"));
  try {
    const deliveredFirst = appendRunControlInStateDir(root, {
      action: "pause",
      run_instance_id: "generation-a",
    });
    updateRunControlStatusInStateDir(root, deliveredFirst.id, "delivered");
    assert.equal(claimRunControlInStateDir(root, "generation-a")?.status, "claimed");
    assert.equal(
      updateRunControlStatusInStateDir(
        root,
        deliveredFirst.id,
        "failed",
        { error: "late transport failure" },
        ["queued", "delivered"],
      ),
      false,
    );
    updateRunControlStatusInStateDir(root, deliveredFirst.id, "handled");
    const handledFirst = appendRunControlInStateDir(root, {
      action: "resume",
      run_instance_id: "generation-a",
    });
    assert.equal(claimRunControlInStateDir(root, "generation-a")?.id, handledFirst.id);
    updateRunControlStatusInStateDir(root, handledFirst.id, "handled");
    updateRunControlStatusInStateDir(root, handledFirst.id, "delivered");
    const handled = readControlRecords(root).find(
      (control) => control.id === handledFirst.id,
    )!;
    assert.equal(handled.status, "handled");
    assert.equal(typeof handled.delivered_at, "string");
    assert.equal(typeof handled.claimed_at, "string");
    assert.equal(typeof handled.handled_at, "string");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Run Control processing bounds UTF-8 failure text", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-controls-"));
  try {
    appendRunControlInStateDir(root, { action: "pause", run_instance_id: "generation-a" });
    appendRunControlInStateDir(root, { action: "revise", run_instance_id: "generation-a" });
    const oversized = "💥".repeat(Limits.RUN_CONTROL_ERROR_MAX_BYTES);
    const result = await processRunControlsInStateDir(
      root,
      "generation-a",
      (control) => {
        if (control.action === "revise") throw new Error(oversized);
      },
      2,
    );
    assert.deepEqual(result, { claimed: 2, failed: 1, handled: 1 });
    const records = readControlRecords(root);
    assert.equal(records[0]?.status, "handled");
    assert.equal(records[1]?.status, "failed");
    assert.ok(Buffer.byteLength(records[1]!.error!) <= Limits.RUN_CONTROL_ERROR_MAX_BYTES);
    assert.ok(Buffer.byteLength(records[1]!.error!) >= Limits.RUN_CONTROL_ERROR_MAX_BYTES - 3);
    assert.match(records[1]!.error!, /… \[truncated\]$/);
    assert.doesNotMatch(records[1]!.error!, /�/);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Run Control compaction keeps every active record and a bounded terminal tail", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-controls-"));
  try {
    for (let index = 0; index < Limits.RUN_CONTROL_TERMINAL_LIMIT + 5; index += 1) {
      const record = appendRunControlInStateDir(root, {
        action: "status",
        run_instance_id: "generation-a",
      });
      claimRunControlInStateDir(root, "generation-a");
      updateRunControlStatusInStateDir(root, record.id, "handled");
    }
    const active = appendRunControlInStateDir(root, {
      action: "pause",
      run_instance_id: "generation-a",
    });
    const records = readControlRecords(root);
    assert.equal(records.length, Limits.RUN_CONTROL_TERMINAL_LIMIT + 1);
    assert.equal(records.some((record) => record.id === active.id), true);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Run Control admission is atomic at the exact pending limit", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-controls-race-"));
  try {
    const results = await runAdmissionWorkers(
      root,
      Limits.RUN_CONTROL_PENDING_LIMIT + 12,
    );
    assert.equal(results.filter(Boolean).length, Limits.RUN_CONTROL_PENDING_LIMIT);
    assert.equal(results.filter((value) => !value).length, 12);
    const journal = readRunControlJournalFromStateDir(root);
    assert.equal(journal.diagnostics.length, 0);
    assert.equal(journal.records.length, Limits.RUN_CONTROL_PENDING_LIMIT);
    assert.ok((await stat(runControlsFile(root))).size <= Limits.RUN_CONTROL_JOURNAL_MAX_BYTES);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Run Control terminal completion frees one deterministic admission slot", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-controls-capacity-"));
  try {
    const records = Array.from({ length: Limits.RUN_CONTROL_PENDING_LIMIT }, (_, index) =>
      appendRunControlInStateDir(root, {
        action: "pause",
        input: { index },
        run_instance_id: "generation-a",
      }));
    assert.throws(
      () => appendRunControlInStateDir(root, {
        action: "pause",
        run_instance_id: "generation-a",
      }),
      (error: unknown) => {
        assert.equal((error as Record<string, unknown>).reason, "control_backpressure");
        return true;
      },
    );
    updateRunControlStatusInStateDir(root, records[0]!.id, "claimed");
    updateRunControlStatusInStateDir(root, records[0]!.id, "handled");
    const admitted = appendRunControlInStateDir(root, {
      action: "resume",
      run_instance_id: "generation-a",
    });
    assert.equal(admitted.status, "queued");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Run Control concurrent consumers free capacity without duplicate claims", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-controls-consumers-"));
  try {
    const records = Array.from({ length: Limits.RUN_CONTROL_PENDING_LIMIT }, (_, index) =>
      appendRunControlInStateDir(root, {
        action: "pause", input: { index }, run_instance_id: "generation-a",
      }));
    const claimed = (await Promise.all(Array.from({ length: 8 }, () =>
      processRunControlsInStateDir(root, "generation-a", () => {}, 8))))
      .reduce((total, result) => total + result.handled, 0);
    assert.equal(claimed, Limits.RUN_CONTROL_PENDING_LIMIT);
    const terminal = readControlRecords(root);
    assert.equal(terminal.length, records.length);
    assert.equal(new Set(terminal.map(({ id }) => id)).size, records.length);
    assert.equal(terminal.every(({ status }) => status === "handled"), true);
    const admitted = await Promise.all(Array.from({ length: Limits.RUN_CONTROL_PENDING_LIMIT },
      (_, index) => runAdmissionWorker(root, 1_000 + index)));
    assert.equal(admitted.every(Boolean), true);
    assert.equal(readControlRecords(root)
      .filter(({ status }) => status === "queued").length, Limits.RUN_CONTROL_PENDING_LIMIT);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Run Control admission fails closed for malformed, stale, and oversized journals", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-controls-integrity-"));
  try {
    for (const [content, integrity] of [
      ["{bad json}\n", "malformed"],
      [`${JSON.stringify({ id: "bad", status: "queued" })}\n`, "invalid_record"],
      ...["constructor", "__proto__", "Handled", ["queued"]].map(status => [
        `${JSON.stringify({ id: "bad-status", action: "pause", run_instance_id: "generation-a", status, queued_at: "bad timestamp" })}\n`, "invalid_record",
      ] as const),
      [`${JSON.stringify({ id: "stale", action: "pause", run_instance_id: "generation-b", status: "queued", queued_at: new Date().toISOString() })}\n`, "generation_mismatch"],
    ] as const) {
      await writeFile(runControlsFile(root), content);
      assert.throws(
        () => appendRunControlInStateDir(root, {
          action: "pause",
          run_instance_id: "generation-a",
        }),
        (error: unknown) => {
          assert.equal((error as Record<string, unknown>).reason, "control_journal_integrity");
          assert.equal((error as Record<string, unknown>).integrity_reason, integrity);
          return true;
        },
      );
      assert.equal(await readFile(runControlsFile(root), "utf8"), content);
    }
    const oversized = Buffer.alloc(Limits.RUN_CONTROL_JOURNAL_MAX_BYTES + 1, 0x61);
    await writeFile(runControlsFile(root), oversized);
    assert.throws(
      () => appendRunControlInStateDir(root, {
        action: "pause",
        run_instance_id: "generation-a",
      }),
      (error: unknown) => {
        assert.equal((error as Record<string, unknown>).integrity_reason, "journal_bytes");
        return true;
      },
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Run Control worst-case canonical state stays below the journal cap", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-controls-bound-"));
  try {
    for (let index = 0; index < Limits.RUN_CONTROL_TERMINAL_LIMIT; index += 1) {
      const record = appendRunControlInStateDir(root, {
        action: "x".repeat(Limits.CONTROL_ACTION_MAX_LENGTH),
        input: "x".repeat(Limits.CONTROL_INPUT_MAX_BYTES - 2),
        run_instance_id: "g".repeat(128),
      });
      claimRunControlByIdInStateDir(root, "g".repeat(128), record.id);
      updateRunControlStatusInStateDir(root, record.id, "failed", {
        error: "e".repeat(Limits.RUN_CONTROL_ERROR_MAX_BYTES + 1),
      }, ["claimed"]);
    }
    for (let index = 0; index < Limits.RUN_CONTROL_PENDING_LIMIT; index += 1) {
      appendRunControlInStateDir(root, {
        action: "x".repeat(Limits.CONTROL_ACTION_MAX_LENGTH),
        input: "x".repeat(Limits.CONTROL_INPUT_MAX_BYTES - 2),
        run_instance_id: "g".repeat(128),
      });
    }
    const size = (await stat(runControlsFile(root))).size;
    assert.ok(size < Limits.RUN_CONTROL_JOURNAL_MAX_BYTES, `${size}`);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Run Control transitions fail closed for invalid journals", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-controls-invalid-"));
  try {
    const record = appendRunControlInStateDir(root, {
      action: "pause", run_instance_id: "generation-a",
    });
    for (const content of [
      "{bad json}\n",
      `${JSON.stringify({ ...record, status: "mystery" })}\n`,
    ]) {
      await writeFile(runControlsFile(root), content);
      assert.equal(claimRunControlByIdInStateDir(root, "generation-a", record.id), undefined);
      assert.equal(updateRunControlStatusInStateDir(root, record.id, "failed"), false);
      assert.equal((await stat(runControlsFile(root))).size, Buffer.byteLength(content));
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Run Control journal reclaims a stale lock before admission", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-controls-"));
  try {
    const lock = mutationLockPath(runControlsFile(root));
    await mkdir(lock, { recursive: true });
    await writeFile(join(lock, "owner.json"),
      `${JSON.stringify({ pid: 2_147_483_647, token: "abandoned" })}\n`);
    const record = appendRunControlInStateDir(root, {
      action: "pause",
      run_instance_id: "generation-a",
    });
    assert.deepEqual(readControlRecords(root), [record]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
