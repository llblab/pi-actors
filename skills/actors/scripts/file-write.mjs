#!/usr/bin/env node

/** Write piped text to the caller's path with an explicit mode: the deterministic file sink for Recipe pipelines. */

import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

function fail(message) {
  console.error(message);
  process.exit(1);
}

const [target, mode = "create"] = process.argv.slice(2);
if (!target) fail("A file path is required.");
if (!["create", "overwrite", "append"].includes(mode)) fail(`Invalid write mode: ${mode}`);
const path = resolve(target.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
try {
  const content = readFileSync(0, "utf8");
  mkdirSync(dirname(path), { recursive: true });
  if (mode === "append") appendFileSync(path, content);
  // Exclusive creation: a file that appeared meanwhile is never replaced.
  else writeFileSync(path, content, { flag: mode === "create" ? "wx" : "w" });
  console.log(JSON.stringify({ path, mode, bytes: statSync(path).size, written: true }, null, 2));
} catch (error) {
  fail(error?.code === "EEXIST" && mode === "create" ? `File already exists: ${path}` : error instanceof Error ? error.message : String(error));
}
