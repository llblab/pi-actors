/** Flat Run evidence and generation fencing across real launches. */
import "./test-environment.mjs";

import assert from "node:assert/strict";
import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import * as AsyncRuns from "../lib/async-runs.ts";
import { readProcessLiveness } from "../lib/runs-process.ts";
import { startFixtureRun } from "./fixtures/flat-launch.ts";
import { readTraceTail } from "./fixtures/trace-tail.ts";

const owner = "run-kernel-dogfood-owner";

async function settled(meta: AsyncRuns.AsyncRunMeta, expected: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (AsyncRuns.getRunStatus(meta.state_dir).status === expected && readProcessLiveness(meta.pid) === "dead") return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`${meta.run} did not settle as ${expected}`);
}

const missing = (path: string): Promise<boolean> => access(path).then(() => false, () => true);

test("A one-shot Run keeps only its own evidence files", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-kernel-dogfood-"));
  let done = false;
  try {
    const meta = startFixtureRun(root, { run_id: "one-shot", ownerId: owner,
      template: `${process.execPath} -e "console.log('RUN_KERNEL_DOGFOOD_OK')"` }, process.cwd());
    await settled(meta, "done");
    const kinds = readTraceTail(meta.state_dir).map((event) => event.kind);
    assert.ok(kinds.includes("run.start"));
    assert.match(await readFile(join(meta.state_dir, "stdout.txt"), "utf8"), /RUN_KERNEL_DOGFOOD_OK/);
    const files = await readdir(meta.state_dir);
    for (const removed of ["communication.json", "events.jsonl", "inbox.jsonl", "messages.jsonl", "outbox.jsonl", "room.json",
      "controls.jsonl", "endpoint.json", "evidence"]) {
      assert.equal(files.includes(removed), false, `${removed} must not be created`);
    }
    done = true;
  } finally { if (done) await rm(root, { recursive: true, force: true }); }
});

test("A restarted singleton rejects Control for its previous generation", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-kernel-dogfood-"));
  const launched: AsyncRuns.AsyncRunMeta[] = [];
  let done = false;
  try {
    const skill = join(root, "replacement");
    const recipe = join(skill, "recipes", "service.json");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(skill, "recipes"), { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "---\nname: replacement\ndescription: Test singleton generations.\n---\n");
    await writeFile(recipe, JSON.stringify({ async: true, singleton: true, control: ["pause"],
      template: `${process.execPath} -e "setTimeout(() => {}, 10000)"` }));
    const launch = () => {
      const meta = startFixtureRun(root, { file: recipe, ownerId: owner }, process.cwd());
      launched.push(meta);
      return meta;
    };
    const first = launch();
    AsyncRuns.killRun(first.state_dir, { ownerId: owner, runInstanceId: first.run_instance_id });
    await settled(first, "killed");
    const second = launch();
    assert.equal(second.state_dir, first.state_dir);
    assert.notEqual(second.run_instance_id, first.run_instance_id);
    await assert.rejects(
      AsyncRuns.sendRunControl(second.state_dir, { action: "pause", run_instance_id: first.run_instance_id }, { ownerId: owner }),
      (error: any) => error?.reason === "generation_mismatch",
    );
    assert.equal(await missing(join(second.state_dir, "controls.jsonl")), true);
    assert.equal(await missing(join(second.state_dir, "endpoint.json")), true);
    AsyncRuns.killRun(second.state_dir, { ownerId: owner, runInstanceId: second.run_instance_id });
    await settled(second, "killed");
    done = true;
  } finally {
    const live = launched.filter((meta) => readProcessLiveness(meta.pid) !== "dead");
    for (const meta of live) {
      try { AsyncRuns.killRun(meta.state_dir, { ownerId: owner, runInstanceId: meta.run_instance_id }); } catch { /* retained below */ }
    }
    if (done) await rm(root, { recursive: true, force: true });
  }
});
