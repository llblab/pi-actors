/**
 * Path helper regression tests
 * Covers agent directory, config, recipe root, and extension temp path resolution
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test from "node:test";

import {
  directRunSessionPaths,
  getAgentDir,
  getConfigPath,
  getExtensionTmpDir,
  getRecipeDraftRoot,
  getRecipeRoot,
  getRunStateRoot,
  isDirectRunSessionKey,
  runSessionDirectoryKey,
} from "../lib/paths.ts";

test("Agent dir defaults to the user pi agent directory", () => {
  assert.equal(getAgentDir({}), join(homedir(), ".pi", "agent"));
});

test("Agent dir honors PI_CODING_AGENT_DIR", () => {
  assert.equal(
    getAgentDir({ PI_CODING_AGENT_DIR: "./agent" }),
    resolve("./agent"),
  );
});

test("Config path points to the tool registry under the agent dir", () => {
  assert.equal(getConfigPath("/agent"), join("/agent", "tool-registry.json"));
});

test("Extension tmp dir lives under the pi agent tmp tree", () => {
  assert.equal(getExtensionTmpDir("/agent"), join("/agent", "tmp", "pi-actors"));
});

test("Run state root lives under the extension tmp dir", () => {
  assert.equal(getRunStateRoot("/agent"), join("/agent", "tmp", "pi-actors", "runs"));
});

test("Direct session paths use an exact opaque owner key without touching disk", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-direct-paths-"));
  try {
    const owners = ["session-a", "Session-a", " session-a ", "../absolute/name", "runs", "delivery", ".runtime", "C:\\other\\user", "café", "cafe\u0301", "x".repeat(4096)];
    const directories = new Set<string>();
    for (const owner of owners) {
      const key = createHash("sha256").update(owner).digest("hex").slice(0, 16);
      const directory = join(root, key);
      const paths = directRunSessionPaths(root, owner);
      assert.deepEqual(paths, { directory,
        ledgerPath: join(directory, ".names.json"), deliveryPath: join(directory, ".delivery.json") });
      assert.equal(isDirectRunSessionKey(basename(paths!.directory)), true);
      directories.add(paths!.directory);
    }
    assert.equal(directories.size, owners.length);
    for (const owner of [undefined, null, {}, 1, "", " \t\n", "_unowned", " _UNOWNED ", "\ud800", "\ud801", "x".repeat(4097)]) {
      assert.equal(directRunSessionPaths(root, owner), undefined);
    }
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Direct session keys exclude shared, legacy and malformed entries", () => {
  const key = "ab".repeat(8);
  for (const entry of ["runs", "delivery", "names", "index.json", "teardown", "outputs", "draft-sleep", "tool-review", "archived", "preserved-artifacts", ".runtime", "_unowned",
    key.toUpperCase(), "aB".repeat(8), "ab".repeat(32), `s-${key}`, `${key}.`, `${key}\n`, `${key}/child`, `../${key}`, `${key.slice(0, -1)}`]) {
    assert.equal(isDirectRunSessionKey(entry), false, entry);
  }
});

test("A default Run socket address fits the Unix limit for ordinary home directories", () => {
  const home = `/Users/${"u".repeat(26)}`;
  const socket = join(getExtensionTmpDir(join(home, ".pi", "agent")), runSessionDirectoryKey("session"), "music-player-0", "playback.sock");
  if (process.platform !== "win32") assert.ok(Buffer.byteLength(socket) <= 103, `${Buffer.byteLength(socket)} ${socket}`);
});

test("Recipe root lives under the agent dir", () => {
  assert.equal(getRecipeRoot("/agent"), join("/agent", "recipes"));
});

test("Recipe draft root lives below the recipe root", () => {
  assert.equal(getRecipeDraftRoot("/agent"), join("/agent", "recipes", "drafts"));
});
