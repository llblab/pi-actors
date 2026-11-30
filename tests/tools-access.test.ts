/** Mirrors tools-access.ts: current-context ownership and optional post-launch location handoff. */
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { directRunSessionPaths } from "../lib/paths.ts";
import * as Access from "../lib/tools-access.ts";
import { claimRunStateDirectory } from "./fixtures/run-directory.ts";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), "pi-actors-tools-access-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = directRunSessionPaths(root, "session-a")!;
  fs.mkdirSync(paths.directory);
  const directory = claimRunStateDirectory(join(paths.directory, "locations"), "locations");
  const meta = { run: "locations", run_instance_id: "generation-a", ownerId: "session-a", state_dir: directory,
    values: { token: "SOURCE_ONLY_NOT_A_NAVIGATION_FIELD" } };
  fs.writeFileSync(join(directory, "run.json"), JSON.stringify(meta));
  return { meta, directory, ctx: { readRunReceiptSession: () => "session-a" } };
}

test("Session access requires the actual context session and keeps ownership guards explicit", () => {
  assert.equal(Access.getContextSessionId(undefined), undefined);
  assert.equal(Access.getContextSessionId({ sessionManager: { getSessionId: () => "actual" } }), "actual");
  assert.throws(() => Access.requireContextSessionId({}, "run:example"), { reason: "session_unavailable" });
  const ctx = { sessionManager: { getSessionId: () => "actual" } }, status = { ownerId: "actual" };
  assert.equal(Access.assertRunStatusAccessibleToContext("example", status, ctx), status);
  assert.throws(() => Access.assertRunStatusAccessibleToContext("example", { ownerId: "other" }, ctx), { reason: "session_mismatch" });
  assert.throws(() => Access.assertRunStatusAccessibleToContext("example", {}, ctx), { reason: "session_mismatch" });
});

test("Launch handoff refuses an absent port without entering the launcher and keeps option observation order", () => {
  const seen: string[] = [], cause = Symbol("selected launch refusal");
  const params = new Proxy({}, { get() { return assert.fail("The handoff must not evaluate launch parameters"); } });
  const context = (selected?: Access.ToolRunLaunchContext["launchRun"]) => ({
    get cwd() { seen.push("cwd"); return "/controlled"; },
    get recipeResolutionContext() { seen.push("skills"); return undefined; },
    get launchRun() { seen.push("port"); return selected; },
  });
  assert.throws(() => Access.launchToolRun(params, context()), /Flat Run launch session is unavailable or changed/);
  assert.deepEqual(seen, ["cwd", "skills", "port"]);
  seen.length = 0;
  assert.throws(() => Access.launchToolRun(params, context((actual, cwd, options) => {
    seen.push("launch");
    assert.equal(actual, params);
    assert.equal(cwd, "/controlled");
    assert.deepEqual(options, { skillContext: undefined });
    throw cause;
  })), error => error === cause);
  assert.deepEqual(seen, ["cwd", "skills", "port", "launch"]);
});

test("Post-launch navigation projects exact current-session files without source-body fields", t => {
  const f = fixture(t), before = fs.readFileSync(join(f.directory, "run.json"));
  const value = Access.readRunFileNavigationForContext(f.meta, f.ctx);
  assert.equal(value.state, "available");
  if (value.state !== "available") return;
  assert.equal(value.directory, f.directory); assert.equal(value.run_instance_id, "generation-a");
  assert.equal(value.files.find(file => file.role === "metadata")?.path, join(f.directory, "run.json"));
  assert.doesNotMatch(JSON.stringify(value), /SOURCE_ONLY|token|values/);
  assert.deepEqual(fs.readFileSync(join(f.directory, "run.json")), before);
  assert.ok(Object.isFrozen(value));
});

test("Post-launch navigation refuses ownerless, foreign, copied and stale-generation selection", t => {
  const f = fixture(t);
  assert.deepEqual(Access.readRunFileNavigationForContext(f.meta, {}), { state: "unavailable", reason: "session_unavailable" });
  assert.deepEqual(Access.readRunFileNavigationForContext(f.meta, { readRunReceiptSession: () => "new-copy" }),
    { state: "unavailable", reason: "session_mismatch" });
  assert.deepEqual(Access.readRunFileNavigationForContext({ ...f.meta, run_instance_id: "stale" }, f.ctx),
    { state: "unavailable", reason: "identity_mismatch" });
  assert.deepEqual(Access.readRunFileNavigationForContext({ ...f.meta, state_dir: undefined }, f.ctx),
    { state: "unavailable", reason: "identity_unavailable" });
});

test("Post-launch navigation discards paths when the actual recipient changes during observation", t => {
  const f = fixture(t); let calls = 0;
  const value = Access.readRunFileNavigationForContext(f.meta, { readRunReceiptSession: () => ++calls === 1 ? "session-a" : "session-b" });
  assert.deepEqual(value, { state: "unavailable", reason: "session_changed" });
  assert.equal(calls, 2); assert.ok(!JSON.stringify(value).includes(f.directory));
});

test("Absent or revoked host-bound receipt does not fall back to a logical ID or select the directory", () => {
  let lookups = 0;
  const status = new Proxy({}, { getOwnPropertyDescriptor() { lookups++; throw new Error("No source selection"); } });
  const ctx = { get sessionManager(): never { lookups++; throw new Error("No fallback to the copied context"); } };
  assert.deepEqual(Access.readRunFileNavigationForContext(status, ctx), { state: "unavailable", reason: "session_unavailable" });
  const revoked = Object.create(ctx, { readRunReceiptSession: { value: () => undefined } });
  assert.deepEqual(Access.readRunFileNavigationForContext(status, revoked), { state: "unavailable", reason: "session_changed" });
  assert.equal(lookups, 0);
});

test("Optional post-launch navigation bounds stale-context errors without failing committed work or exposing causes", t => {
  const f = fixture(t);
  const value = Access.readRunFileNavigationForContext(f.meta, { readRunReceiptSession: () => { throw new Error("PRIVATE_CONTEXT_CAUSE"); } });
  assert.deepEqual(value, { state: "unavailable", reason: "navigation_unavailable" });
  assert.ok(Object.isFrozen(value)); assert.doesNotMatch(JSON.stringify(value), /PRIVATE_CONTEXT_CAUSE/);
  assert.equal(fs.existsSync(join(f.directory, "run.json")), true);
});
