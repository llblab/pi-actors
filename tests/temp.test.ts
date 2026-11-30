/**
 * Extension temp-directory tests
 * Covers stale cleanup without system tmp coupling
 */

import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, stat, symlink, utimes, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  cleanupStaleToolOutputs,
  prepareExtensionTempDir,
} from "../lib/temp.ts";
import { runSessionDirectoryKey, TOOL_OUTPUT_TEMP_ENTRY } from "../lib/paths.ts";

test("Temp expiry removes only stale tool-output files and directories", async () => {
  const root = join(
    tmpdir(),
    `pi-actors-temp-${process.pid}-${Date.now()}`,
  );
  const draftSlot = join(root, "draft-sleep");
  const output = join(root, TOOL_OUTPUT_TEMP_ENTRY);
  const toolSlot = join(root, "tool-review");
  const deliveryDir = join(root, "delivery");
  const runsDir = join(root, "runs");
  try {
    await mkdir(output, { recursive: true });
    await mkdir(deliveryDir, { recursive: true });
    await mkdir(runsDir, { recursive: true });
    await writeFile(draftSlot, "old but protected");
    await writeFile(join(output, "nested.txt"), "old");
    await writeFile(join(deliveryDir, "projection.json"), "old but protected");
    await writeFile(join(runsDir, "run.json"), "old but protected");
    await writeFile(toolSlot, "fresh");
    const now = Date.now();
    const old = new Date(now - 2000);
    for (const path of [draftSlot, output, deliveryDir, runsDir]) await utimes(path, old, old);
    assert.equal(await cleanupStaleToolOutputs(root, 1000, now), 1);
    await assert.rejects(stat(output), { code: "ENOENT" });
    assert.equal(await readFile(draftSlot, "utf8"), "old but protected");
    assert.equal((await stat(deliveryDir)).isDirectory(), true);
    assert.equal((await stat(runsDir)).isDirectory(), true);
    assert.equal(await readFile(toolSlot, "utf8"), "fresh");
    await writeFile(output, "temporary");
    await utimes(output, new Date(now), new Date(now));
    assert.equal(await cleanupStaleToolOutputs(root, 1000, now), 0);
    await utimes(output, old, old);
    assert.equal(await cleanupStaleToolOutputs(root, 1000, now), 1);
    await assert.rejects(stat(output), { code: "ENOENT" });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Startup temp expiry leaves aged review records and Run storage intact", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-temp-session-"));
  const session = runSessionDirectoryKey("01234567-89ab-4cde-8fab-0123456789ab");
  const now = Date.now();
  const old = new Date(now - 2000);
  const retained = [
    [session, ".names.json"],
    [session, ".delivery.json"],
    [session, "build-0", "run.json"],
    ["legacy-or-shared", "keep.json"],
    ["delivery", "old", "projection.json"],
    ["runs", "old", "run.json"],
    ["draft-sleep", "state.json"],
    ["draft-sleep", "batches", "retained", "journal.json"],
    ["tool-review", "state.json"],
    ["tool-review", "batches", "retained", "approved.json"],
  ];
  try {
    for (const components of retained) {
      const path = join(root, ...components);
      await mkdir(join(root, ...components.slice(0, -1)), { recursive: true });
      await writeFile(path, JSON.stringify(components));
    }
    for (const entry of new Set(retained.map(([name]) => name!))) await utimes(join(root, entry), old, old);
    const transient = join(root, TOOL_OUTPUT_TEMP_ENTRY);
    await mkdir(transient);
    await utimes(transient, old, old);
    assert.equal(await prepareExtensionTempDir(root, 1000), 1);
    await assert.rejects(stat(transient), { code: "ENOENT" });
    for (const components of retained) {
      assert.equal(await readFile(join(root, ...components), "utf8"), JSON.stringify(components));
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Extension temp expiry does not follow a named slot redirected to another directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-temp-alias-"));
  try {
    const target = join(root, "session");
    const alias = join(root, TOOL_OUTPUT_TEMP_ENTRY);
    await mkdir(target);
    await writeFile(join(target, "keep.json"), "unchanged");
    await symlink(target, alias, "junction");
    const now = Date.now() + 2000;
    assert.equal(await cleanupStaleToolOutputs(root, 1000, now), 0);
    assert.equal((await lstat(alias)).isSymbolicLink(), true);
    assert.equal(await readFile(join(target, "keep.json"), "utf8"), "unchanged");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Extension temp preparation creates directory", async () => {
  const root = join(
    tmpdir(),
    `pi-actors-temp-prepare-${process.pid}-${Date.now()}`,
  );
  try {
    await prepareExtensionTempDir(root);
    assert.equal((await stat(root)).isDirectory(), true);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
