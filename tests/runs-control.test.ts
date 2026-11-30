/** Mirrors lib/runs-control.ts: immediate identity revalidation and fail-closed process-group fallback. */
import assert from "node:assert/strict";
import test from "node:test";
import { signalOwnedRunProcess } from "../lib/runs-control.ts";
import type { RunProcessIdentity } from "../lib/runs-process.ts";

const identity: RunProcessIdentity = {
  command: "node async-runner.mjs /runs/demo",
  cwd: "/repo",
  platform: "linux",
  start_time: "100",
};

test("Process control revalidates identity immediately before signaling", () => {
  let signals = 0;
  assert.throws(
    () => signalOwnedRunProcess(123, "SIGKILL", identity, {
      killProcess: (() => {
        signals += 1;
        return true;
      }) as typeof process.kill,
      runtimePlatform: "linux",
      verifyIdentity: () => ({ status: "owner_mismatch", valid: false }),
    }),
    /identity changed before signaling: owner mismatch/,
  );
  assert.equal(signals, 0);
});

test("A guarded signal refuses after identity proof and before each native dispatch", () => {
  const noSelection = Object.assign(new Error("selection changed"), { code: "ESRCH" });
  for (const phase of ["initial", "fallback", "windows-retry"] as const) {
    const order: string[] = [];
    const windows = phase === "windows-retry";
    let checks = 0;
    assert.throws(() => signalOwnedRunProcess(123, "SIGTERM", identity, {
      runtimePlatform: windows ? "win32" : "linux",
      verifyIdentity: () => { order.push("proof"); return { status: "valid", valid: true }; },
      beforeDispatch() {
        order.push("selection");
        if (++checks === (phase === "initial" ? 1 : 2)) throw noSelection;
      },
      killProcess(pid) {
        order.push(`pid:${pid}`);
        throw Object.assign(new Error("native group absent"), { code: "ESRCH" });
      },
      spawnProcess: (() => { order.push("taskkill"); return { status: 1 }; }) as unknown as typeof import("node:child_process").spawnSync,
    }), error => error === noSelection);
    assert.deepEqual(order, phase === "initial" ? ["proof", "selection"] : windows
      ? ["proof", "selection", "taskkill", "selection"] : ["proof", "selection", "pid:-123", "proof", "selection"]);
  }
});

test("Process-group ESRCH alone permits exact-process fallback", () => {
  const targets: number[] = [];
  const result = signalOwnedRunProcess(123, "SIGTERM", identity, {
    killProcess: ((pid: number) => {
      targets.push(pid);
      if (pid < 0) {
        const error = new Error("group absent") as NodeJS.ErrnoException;
        error.code = "ESRCH";
        throw error;
      }
      return true;
    }) as typeof process.kill,
    runtimePlatform: "linux",
    verifyIdentity: () => ({ status: "valid", valid: true }),
  });
  assert.deepEqual(targets, [-123, 123]);
  assert.deepEqual(result, { signalTarget: "process" });
});

test("Exact-pid fallback revalidates identity after group ESRCH", () => {
  const targets: number[] = [];
  let proofs = 0;
  assert.throws(
    () => signalOwnedRunProcess(123, "SIGKILL", identity, {
      killProcess: ((pid: number) => {
        targets.push(pid);
        const error = new Error("group absent") as NodeJS.ErrnoException;
        error.code = "ESRCH";
        throw error;
      }) as typeof process.kill,
      runtimePlatform: "linux",
      verifyIdentity: () => {
        proofs += 1;
        return proofs === 1
          ? { status: "valid", valid: true }
          : { status: "owner_mismatch", valid: false };
      },
    }),
    /identity changed before pid fallback: owner mismatch/,
  );
  assert.deepEqual(targets, [-123]);
  assert.equal(proofs, 2);
});

test("Process-group authorization errors fail closed without pid fallback", () => {
  const targets: number[] = [];
  assert.throws(
    () => signalOwnedRunProcess(123, "SIGKILL", identity, {
      killProcess: ((pid: number) => {
        targets.push(pid);
        const error = new Error("not permitted") as NodeJS.ErrnoException;
        error.code = "EPERM";
        throw error;
      }) as typeof process.kill,
      runtimePlatform: "linux",
      verifyIdentity: () => ({ status: "valid", valid: true }),
    }),
    /not permitted/,
  );
  assert.deepEqual(targets, [-123]);
});

function captureSignalFailure(operation: () => void): unknown {
  try { operation(); } catch (error) { return error; }
  assert.fail("Expected signal operation to throw");
}

test("Process-group transport preserves each sole thrown value without a fallback", () => {
  const originalAggregate = new AggregateError([undefined, new Error("private nested cause")], "private original aggregate");
  const opaque = { get message() { return assert.fail("Do not read error.message"); }, [Symbol.toPrimitive]() { assert.fail("Do not coerce the thrown value"); } };
  for (const original of [undefined, null, false, 0, -0, NaN, 2n, "ESRCH", Symbol("private fault"), originalAggregate, opaque]) {
    const order: string[] = [];
    const error = captureSignalFailure(() => signalOwnedRunProcess(123, "SIGTERM", identity, {
      runtimePlatform: "linux",
      verifyIdentity: () => { order.push("proof"); return { status: "valid", valid: true }; },
      beforeDispatch() { order.push("guard"); },
      killProcess(pid, signal) { order.push(`${pid}:${signal}`); throw original; },
    }));
    assert.ok(Object.is(error, original), "Only the original value may surface");
    assert.deepEqual(order, ["proof", "guard", "-123:SIGTERM"]);
  }
});

test("Process-group fallback-code inspection preserves both faults in order and never falls back", () => {
  const inspectionAggregate = new AggregateError(["private nested observation"], "private observation aggregate");
  for (const inspection of [undefined, null, "private observation", inspectionAggregate]) {
    const order: string[] = [];
    const nested = [new Error("private transport fault"), false];
    const original = new AggregateError(nested, "private transport aggregate");
    const inherited = Object.create(Object.getPrototypeOf(original), { code: { get() {
      assert.equal(this, original, "Observe the ordinary property exactly as before");
      order.push("code"); throw inspection;
    } } });
    Object.setPrototypeOf(original, inherited);
    const error = captureSignalFailure(() => signalOwnedRunProcess(123, "SIGKILL", identity, {
      runtimePlatform: "linux",
      verifyIdentity: () => { order.push("proof"); return { status: "valid", valid: true }; },
      beforeDispatch() { order.push("guard"); },
      killProcess(pid) { order.push(String(pid)); throw original; },
    }));
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause, original);
    assert.deepEqual(error.errors, [original, inspection]);
    assert.equal(error.errors[0], original);
    assert.equal(error.errors[1], inspection);
    assert.deepEqual(original.errors, nested);
    for (const field of ["cause", "errors"]) assert.equal(Object.getOwnPropertyDescriptor(error, field)?.enumerable, false);
    assert.equal(JSON.stringify(error), "{}");
    assert.doesNotMatch(error.message, /private/);
    assert.deepEqual(order, ["proof", "guard", "-123", "code"]);
  }
});

test("Process-group ESRCH is inspected once; exact-PID transport remains outside that catch", () => {
  const order: string[] = [];
  const group = { get code() { order.push("group-code"); return "ESRCH"; } };
  const fallback = { get code() { return assert.fail("The exact-PID throw is not classified by the group catch"); } };
  const error = captureSignalFailure(() => signalOwnedRunProcess(123, "SIGKILL", identity, {
    runtimePlatform: "linux",
    verifyIdentity: () => { order.push("proof"); return { status: "valid", valid: true }; },
    beforeDispatch() { order.push("guard"); },
    killProcess(pid) { order.push(String(pid)); throw pid < 0 ? group : fallback; },
  }));
  assert.equal(error, fallback);
  assert.deepEqual(order, ["proof", "guard", "-123", "group-code", "proof", "guard", "123"]);
});

test("Windows process-tree signaling tolerates exit after identity validation", () => {
  let proofs = 0;
  const result = signalOwnedRunProcess(123, "SIGTERM", identity, {
    runtimePlatform: "win32",
    spawnProcess: (() => ({
      pid: 0,
      output: [],
      signal: null,
      status: 128,
      stderr: "ERROR: The process \"123\" not found.",
      stdout: "",
    })) as unknown as typeof import("node:child_process").spawnSync,
    verifyIdentity: () => {
      proofs += 1;
      return proofs === 1
        ? { status: "valid", valid: true }
        : { status: "dead_pid", valid: false };
    },
  });
  assert.deepEqual(result, {
    args: ["/PID", "123", "/T"],
    command: "taskkill",
    signalTarget: "processTree",
  });
  assert.equal(proofs, 2);
});

test("Windows process-tree signaling for force Kill never retries and distinguishes entry from the return", () => {
  const guardFault = Object.assign(new Error("selection changed"), { code: "ESRCH" });
  const transportFault = new Error("native transport threw after entry");
  const tree = { args: ["/PID", "123", "/T", "/F"], command: "taskkill", signalTarget: "processTree" };
  for (const scenario of ["identity-refused", "guard-refused", "transport-threw", "nonzero-absent", "nonzero-live", "zero"] as const) {
    const observations: string[] = [];
    let proofs = 0;
    const stop = () => signalOwnedRunProcess(123, "SIGKILL", identity, {
      runtimePlatform: "win32",
      verifyIdentity(pid, expected, platform) {
        assert.equal(pid, 123);
        assert.equal(expected, identity);
        assert.equal(platform, "win32");
        observations.push("proof");
        if (++proofs === 1 && scenario === "identity-refused") return { status: "owner_mismatch", valid: false };
        return proofs > 1 && scenario === "nonzero-absent"
          ? { status: "dead_pid", valid: false } : { status: "valid", valid: true };
      },
      beforeDispatch() {
        observations.push("guard");
        if (scenario === "guard-refused") throw guardFault;
      },
      killProcess() { return assert.fail("Windows force Kill must not fall back to a PID signal"); },
      spawnProcess: ((command: string, args: string[], options: unknown) => {
        observations.push("transport");
        assert.deepEqual([command, args, options], [tree.command, tree.args, { encoding: "utf8" }]);
        if (scenario === "transport-threw") throw transportFault;
        return { status: scenario === "zero" ? 0 : 128, stderr: "controlled nonzero taskkill" };
      }) as unknown as typeof import("node:child_process").spawnSync,
    });
    if (scenario === "identity-refused") assert.throws(stop, /identity changed before signaling: owner mismatch/);
    else if (scenario === "guard-refused") assert.equal(captureSignalFailure(stop), guardFault);
    else if (scenario === "transport-threw") assert.equal(captureSignalFailure(stop), transportFault);
    else if (scenario === "nonzero-live") assert.throws(stop, /controlled nonzero taskkill/);
    else assert.deepEqual(stop(), tree);
    const expected = ["proof"];
    if (scenario !== "identity-refused") expected.push("guard");
    if (scenario !== "identity-refused" && scenario !== "guard-refused") expected.push("transport");
    if (scenario === "nonzero-absent" || scenario === "nonzero-live") expected.push("proof");
    assert.deepEqual(observations, expected, scenario);
  }
});
