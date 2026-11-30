/** Mirrors lib/runs-outcomes.ts: result classification, output descriptors and checked outcome reads. */
import "./test-environment.mjs";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { RUN_STREAM_SOURCE_MAX_BYTES } from "../lib/execution-files.ts";
import { COMPACT_PREVIEW_CHARS } from "../lib/limits.ts";
import { decodeRunPrimaryTextBinding, describeRunOutput, observeRunOutcomeMetadata } from "../lib/runs-outcomes.ts";

test("Checked outcome metadata distinguishes absence from invalid, oversized, and aliased leaves", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-outcome-metadata-"));
  const file = join(root, "result.json");
  const read = (max = 512) => observeRunOutcomeMetadata(root, "selected", max);
  try {
    const absent = read();
    if (absent.state !== "absent") assert.fail("Expected checked absence");
    assert.equal(absent.unchanged(), true);
    const valid = { code: 0, completedAt: "2026-02-01T00:00:00.000Z", terminal_acceptance: "natural", run_instance_id: "selected" };
    const bytes = JSON.stringify(valid);
    await writeFile(file, bytes);
    assert.equal(absent.unchanged(), false);
    assert.equal(read(Buffer.byteLength(bytes) - 1).state, "unavailable");
    const observation = read(Buffer.byteLength(bytes));
    if (observation.state !== "observed") assert.fail("Expected checked metadata");
    assert.deepEqual(observation.outcome, { code: 0, recorded_at: valid.completedAt, terminal_status: "done" });
    assert.ok(Object.isFrozen(observation.outcome));
    assert.equal(observation.unchanged(), true);
    const alias = join(root, "result-link");
    await link(file, alias);
    assert.equal(read().state, "unavailable");
    assert.equal(observation.unchanged(), false);
    await rm(alias);
    await writeFile(file, JSON.stringify({ ...valid, terminal_acceptance: "other" }));
    assert.equal(read().state, "unavailable");
    // A valid JSON prefix and lossy decoding of an ignored field are both insufficient.
    for (const invalid of [Buffer.concat([Buffer.from(bytes.slice(0, -1) + ',"unused":"'), Buffer.from([0xff]), Buffer.from('"}')]), bytes + '\n?']) {
      await writeFile(file, invalid);
      assert.equal(read().state, "unavailable");
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Run output descriptors bind the exact file bytes and name why a stream has no body", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-output-"));
  try {
    const path = join(root, "stdout.txt");
    const text = `﻿🌍 token: 5 items\r\n${"x".repeat(COMPACT_PREVIEW_CHARS)}\nAuthorization: Bearer abc.def`;
    await writeFile(path, text);
    const binding = describeRunOutput(path, "generation-a");
    assert.deepEqual(decodeRunPrimaryTextBinding(root, "generation-a", binding), binding);
    assert.ok(binding.output);
    assert.equal(binding.output.source.sha256, createHash("sha256").update(text).digest("hex"));
    assert.equal(binding.output.bytes_total, Buffer.byteLength(text));
    assert.equal(binding.output.chars_total, [...text].length);
    assert.equal(binding.output.chars_shown, COMPACT_PREVIEW_CHARS);
    assert.equal(binding.output.preview, [...text].slice(0, COMPACT_PREVIEW_CHARS).join(""));
    assert.equal(binding.output.redacted, false);
    assert.equal(binding.output.text_basis, undefined);
    const response = describeRunOutput(path, "generation-a", { upstream_truncated: true });
    assert.equal(response.output?.text_basis, "actor_response");
    assert.equal(response.output?.upstream_truncated, true);

    const unavailable = async (reason: string, file = path) =>
      assert.deepEqual(describeRunOutput(file, "generation-a"), { output: null, output_unavailable: reason });
    await unavailable("no_primary_text", join(root, "missing.txt"));
    await writeFile(path, "");
    await unavailable("no_primary_text");
    await writeFile(path, Buffer.from([0x66, 0xff, 0x66]));
    await unavailable("output_not_text");
    await writeFile(path, Buffer.alloc(RUN_STREAM_SOURCE_MAX_BYTES + 1, 0x61));
    await unavailable("response_too_large");
    await mkdir(join(root, "folder"));
    await unavailable("source_unavailable", join(root, "folder"));
    if (process.platform !== "win32") {
      await writeFile(join(root, "target.txt"), "linked");
      await symlink(join(root, "target.txt"), join(root, "link.txt"));
      await unavailable("source_unavailable", join(root, "link.txt"));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
