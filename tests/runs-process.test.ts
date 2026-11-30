/**
 * Cross-platform run process identity regression tests.
 * Covers identity capture and conservative liveness.
 */

import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";

import { captureRunProcessIdentity, captureSpawnedRunProcessIdentity, isAlive, readProcessIdentity, runProcessIdentityDigest, readProcessLiveness, type RunProcessIdentity, verifyRunProcessIdentity } from "../lib/runs-process.ts";
import { readActiveOwnedRunState } from "../lib/runs-start.ts";

test("Windows UTF8 producers precede output and preserve exact identities without legacy aliases", (t) => {
  const encoding = "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false, $true);";
  const commands: string[] = [];
  let row = { ProcessId: 42, CreationDate: "/Date(0)/", ExecutablePath: "C:\\node.exe", CommandLine: "" };
  const hook = t.mock.method(childProcess, "spawnSync", (_file: string, args: string[], options: Record<string, unknown>) => {
    const command = args[3]!;
    commands.push(command);
    assert.equal(options.encoding, "utf8");
    assert.equal(command.split(encoding).length, 2);
    assert.ok(command.indexOf(encoding) < command.indexOf("ConvertTo-Json"));
    const json = JSON.stringify(row);
    return { status: 0, signal: null, stdout: Buffer.from(json, "utf8").toString("utf8") };
  });
  syncBuiltinESMExports();
  try {
    for (const text of ['ascii "quoted" \\ segment', '漢字😀 "quoted" \\ segment', 'e\u0301É\r\nα']) {
      row = { ...row, CommandLine: text };
      const expected: RunProcessIdentity = { platform: "win32", start_time: row.CreationDate, command: `${row.ExecutablePath}\n${text}` };
      const scalar = readProcessIdentity(42, "win32")!;
      assert.deepEqual(scalar, expected);
      assert.equal(runProcessIdentityDigest(scalar), runProcessIdentityDigest(expected));
      const saved = Object.freeze({ ...expected, command: expected.command.replace(/漢字😀/u, "???") });
      const bytes = JSON.stringify(saved);
      if (saved.command !== expected.command) {
        assert.notEqual(runProcessIdentityDigest(saved), runProcessIdentityDigest(scalar));
        assert.deepEqual(verifyRunProcessIdentity(42, saved, "win32", () => scalar, () => true), { status: "owner_mismatch", valid: false });
        assert.deepEqual(verifyRunProcessIdentity(42, saved, "win32", () => undefined, () => true), { status: "unsupported_proof", valid: false });
      }
      assert.equal(JSON.stringify(saved), bytes);
    }
    assert.equal(commands.length, 3);
  } finally { hook.mock.restore(); syncBuiltinESMExports(); }
});

test("Windows scalar acquisitions stay fresh and preserve decoding and exact spawn failures", (t) => {
  let calls = 0; let value: unknown; let fault: unknown; let throws = false;
  const hook = t.mock.method(childProcess, "spawnSync", (file: string, args: string[], options: unknown) => {
    calls++;
    assert.equal(file, "powershell.exe");
    assert.deepEqual(args, ["-NoProfile", "-NonInteractive", "-Command",
      '$p = Get-CimInstance Win32_Process -Property CreationDate,ExecutablePath,CommandLine -Filter "ProcessId = 43"; if ($null -eq $p) { exit 3 }; [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false, $true); $p | Select-Object CreationDate,ExecutablePath,CommandLine | ConvertTo-Json -Compress']);
    assert.deepEqual(options, { encoding: "utf8", windowsHide: true });
    if (throws) throw fault;
    return value;
  });
  syncBuiltinESMExports();
  try {
    for (const date of ["first", "second"]) {
      value = { status: 0, stdout: JSON.stringify({ CreationDate: date, ExecutablePath: " C:\\node.exe ", CommandLine: " node\r\nα  " }) };
      const before = calls;
      assert.deepEqual(readProcessIdentity(43, "win32"), { platform: "win32", start_time: date, command: "C:\\node.exe \n node\r\nα" });
      assert.equal(calls, before + 1);
    }
    for (const fields of [{}, { ExecutablePath: null, CommandLine: false }, { ExecutablePath: 17, CommandLine: null }]) {
      value = { status: 0, stdout: JSON.stringify({ CreationDate: "", ...fields }) };
      assert.deepEqual(readProcessIdentity(43, "win32"), { platform: "win32", start_time: "", command: "" });
    }
    for (const stdout of ["[", "{}", "null", "[]", '{"CreationDate":null}', '{"CreationDate":17}']) {
      value = { status: 0, stdout }; assert.equal(readProcessIdentity(43, "win32"), undefined);
    }
    for (const status of [1, 3, null, undefined]) {
      value = { status, stdout: '{"CreationDate":"valid"}' };
      assert.equal(readProcessIdentity(43, "win32"), undefined);
    }
    // Scalar status-zero behavior intentionally does not adopt shared error/signal guards.
    value = { status: 0, error: new Error("synthetic"), signal: "SIGTERM", stdout: '{"CreationDate":"valid"}' };
    assert.equal(readProcessIdentity(43, "win32")?.start_time, "valid");
    throws = true;
    for (fault of [undefined, null, false, 0, "", {}]) {
      const before = calls;
      assert.throws(() => readProcessIdentity(43, "win32"), error => error === fault);
      assert.equal(calls, before + 1);
    }
  } finally { hook.mock.restore(); syncBuiltinESMExports(); }
});

const runner = "/agent/pi-actors/scripts/async-runner.mjs";
const stateDir = "/agent/tmp/pi-actors/runs/review";

function identity(runtimePlatform: NodeJS.Platform, startTime = "100"): RunProcessIdentity {
  return {
    command: `node ${runner} ${stateDir}`,
    ...(runtimePlatform === "linux" ? { cwd: "/work" } : {}),
    platform: runtimePlatform,
    start_time: startTime,
  };
}

for (const runtimePlatform of ["linux", "darwin", "win32"] as const) {
  test(`Run process identity rejects reused pids on ${runtimePlatform}`, () => {
    const expected = identity(runtimePlatform);
    const valid = verifyRunProcessIdentity(
      42,
      expected,
      runtimePlatform,
      () => expected,
      () => true,
    );
    assert.deepEqual(valid, { status: "valid", valid: true });
    const reused = verifyRunProcessIdentity(
      42,
      expected,
      runtimePlatform,
      () => identity(runtimePlatform, "200"),
      () => true,
    );
    assert.deepEqual(reused, { status: "owner_mismatch", valid: false });
  });
}

test("Run process identity distinguishes dead and unsupported proofs", () => {
  assert.deepEqual(
    verifyRunProcessIdentity(42, identity("linux"), "linux", () => undefined, () => false),
    { status: "dead_pid", valid: false },
  );
  assert.deepEqual(
    verifyRunProcessIdentity(42, undefined, "darwin", () => undefined, () => true),
    { status: "unsupported_proof", valid: false },
  );
});

test("Run process identity capture validates runner command and cwd", () => {
  const expected = identity("linux");
  assert.deepEqual(
    captureRunProcessIdentity(42, "/work", stateDir, runner, "linux", () => expected),
    expected,
  );
  assert.equal(
    captureRunProcessIdentity(42, "/other", stateDir, runner, "linux", () => expected),
    undefined,
  );
  assert.equal(
    captureRunProcessIdentity(42, "/work", "/wrong", runner, "linux", () => expected),
    undefined,
  );
});

test("Fresh-spawn capture waits for missing or empty argv without inventing a command", () => {
  for (const runtimePlatform of ["linux", "darwin", "win32"] as const) {
    for (const first of [undefined, { ...identity(runtimePlatform), command: "" }]) {
      let clock = 0;
      let reads = 0;
      const expected = identity(runtimePlatform);
      const result = captureSpawnedRunProcessIdentity(
        { pid: 42, exitCode: null, signalCode: null }, "/work", stateDir, runner, {
          runtimePlatform, now: () => clock, wait: (ms) => { clock += ms; },
          readIdentity: () => reads++ === 0 ? first : expected,
        },
      );
      assert.deepEqual(result, expected);
      assert.notEqual(result, expected);
      assert.equal(reads, 2);
      assert.ok(clock > 0);
    }
  }
});

test("Fresh-spawn capture never launders a known contradiction or changed birth into authority", () => {
  const expected = identity("linux");
  for (const first of [
    { ...expected, command: "node unrelated.js" },
    { ...expected, command: "", cwd: "/other" },
    { ...expected, platform: "darwin" as const },
    { ...expected, start_time: "" },
  ]) {
    let reads = 0;
    assert.equal(captureSpawnedRunProcessIdentity(
      { pid: 42, exitCode: null, signalCode: null }, "/work", stateDir, runner, {
        runtimePlatform: "linux", readIdentity: () => { reads++; return first; },
        wait: () => assert.fail("A known contradiction was retried"),
      },
    ), undefined);
    assert.equal(reads, 1);
  }
  let reads = 0;
  let clock = 0;
  assert.equal(captureSpawnedRunProcessIdentity(
    { pid: 42, exitCode: null, signalCode: null }, "/work", stateDir, runner, {
      runtimePlatform: "linux", now: () => clock, wait: (ms) => { clock += ms; },
      readIdentity: () => reads++ === 0 ? { ...expected, command: "" } : { ...expected, start_time: "200" },
    },
  ), undefined);
  assert.equal(reads, 2);
});

test("Fresh-spawn acquisition stays unproven within bounded time and attempt budgets", () => {
  for (const frozenClock of [false, true]) {
    let clock = 0;
    let reads = 0;
    const result = captureSpawnedRunProcessIdentity(
      { pid: 42, exitCode: null, signalCode: null }, "/work", stateDir, runner, {
        now: () => clock, wait: (ms) => { if (!frozenClock) clock += ms; },
        readIdentity: () => { reads++; return undefined; },
      },
    );
    assert.equal(result, undefined);
    assert.equal(reads, 101);
    assert.equal(clock, frozenClock ? 0 : 500);
  }
});

test("Invalid or already-exited fresh children never reach identity probes", () => {
  for (const child of [
    { pid: undefined, exitCode: null, signalCode: null },
    { pid: 0, exitCode: null, signalCode: null },
    { pid: -42, exitCode: null, signalCode: null },
    { pid: 1.5, exitCode: null, signalCode: null },
    { pid: 42, exitCode: 0, signalCode: null },
    { pid: 42, exitCode: null, signalCode: "SIGKILL" as const },
  ]) {
    assert.equal(captureSpawnedRunProcessIdentity(child, "/work", stateDir, runner, {
      readIdentity: () => assert.fail("An unowned/exited target was probed"),
      wait: () => assert.fail("An unowned/exited target was retried"),
    }), undefined);
  }
});

function probeError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error("Synthetic process probe failure"), { code });
}

test("Process liveness needs ESRCH for absence, not merely a failed probe", () => {
  assert.equal(readProcessLiveness(42, (pid, signal) => {
    assert.equal(pid, 42);
    assert.equal(signal, 0);
    return true;
  }), "alive");
  assert.equal(readProcessLiveness(42, () => false), "unknown");
  assert.equal(readProcessLiveness(42, () => { throw probeError("ESRCH"); }), "dead");
  for (const code of ["EPERM", "EACCES", "EIO", "EINTR", "ERR_INVALID_ARG_VALUE"]) {
    assert.equal(readProcessLiveness(42, () => { throw probeError(code); }), "unknown");
  }
  assert.equal(readProcessLiveness(42, () => { throw null; }), "unknown");
});
test("Invalid process identities never probe pid zero, groups, or noninteger targets", () => {
  for (const pid of [0, -42, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(readProcessLiveness(pid, () => assert.fail("Invalid pid was probed")), "unknown");
  }
});

test("Unknown liveness retains the active-state guard instead of authorizing restart", (t) => {
  t.mock.method(process, "kill", () => { throw probeError("EPERM"); });
  assert.equal(isAlive(2_000_000_000), true);
  assert.deepEqual(verifyRunProcessIdentity(
    2_000_000_000, identity(process.platform), process.platform, () => undefined,
  ), { status: "unsupported_proof", valid: false });
  assert.throws(() => readActiveOwnedRunState(
    stateDir,
    (path) => path.endsWith("run.json")
      ? { pid: 2_000_000_000, process_identity: identity(process.platform), run: "review" }
      : undefined,
    runner,
  ), /identity proof is unavailable/);
});
