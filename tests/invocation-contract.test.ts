import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { normalizeControlRequest } from "../lib/control.ts";
import { createSpawnToolDefinition } from "../lib/tools-spawn.ts";
import { createInspectToolDefinition } from "../lib/tools-inspect.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const maintainedExtensions = new Set([".json", ".md", ".mjs", ".ts"]);

function filesUnder(path: string): string[] {
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    const child = join(path, entry.name);
    if (entry.isDirectory()) return filesUnder(child);
    return entry.isFile() && maintainedExtensions.has(extname(entry.name)) ? [child] : [];
  });
}

function maintainedInvocationFiles(): string[] {
  return [
    join(root, "AGENTS.md"),
    join(root, "README.md"),
    join(root, "index.ts"),
    ...["docs", "lib", "scripts", "skills"]
      .flatMap((dir) => filesUnder(join(root, dir))),
  ];
}

test("Maintained invocation guidance uses complete current inspect and Control shapes", () => {
  const sources = maintainedInvocationFiles().map((path) => ({
    path,
    source: readFileSync(path, "utf8"),
  }));
  const combined = sources.map(({ source }) => source).join("\n");
  assert.doesNotMatch(combined, /new tool is immediately callable/);
  for (const expected of [
    "actors_inspect run=<name>",
    'launch_kind: "spawn"',
    'launch_kind: "tool"',
    "callable_now",
    "actors_control_apply target=run:<id> action=kill",
  ]) {
    assert.ok(combined.includes(expected), `Missing canonical invocation: ${expected}`);
  }
  for (const { path, source } of sources) {
    // Guidance never offers Controls that this release refuses.
    if (/[\\/](?:docs|skills)[\\/]|README\.md$/.test(path)) {
      assert.doesNotMatch(source, /actors_control_apply target=(?:runtime\b|run:\S+ action=(?:archive|prune)\b)/, path);
    }
    assert.doesNotMatch(source, /body\.scope/);
    // Current operating guidance; design records keep their historical invocations.
    if (/[\\/](?:skills|lib)[\\/]|README\.md$|docs[\\/](?:inspection|capability-memory|tool-registry|recipe-library|async-runs|actor-inspector)\.md$/.test(path)) {
      assert.doesNotMatch(source, /actors_inspect target=/, path);
    }
    assert.doesNotMatch(source, /actors_inspect target=run:[^\s`"']+ view=(?:artifacts|messages|turns|communications)/);
  }
});

test("Canonical Control requests pass the real normalizer", () => {
  assert.deepEqual(
    normalizeControlRequest({ action: "kill", target: "run:demo" }),
    { action: "kill", target: "run:demo" },
  );
});

test("Maintained public examples pass current schemas", () => {
  const spawn = createSpawnToolDefinition();
  const readme = readFileSync(join(root, "README.md"), "utf8");
  const requestBlock = readme.match(/```json\s+(\{\s+"target": "run:player"[\s\S]*?\})\s+```/);
  assert.ok(requestBlock);
  const control = normalizeControlRequest(JSON.parse(requestBlock[1]));
  assert.equal(control.target, "run:player");
  assert.equal(control.action, "pause");
  for (const params of [
    { as: "run:demo", template: "sleep 30" },
    { recipe: "project-work/repo-health", values: { repo: "/work/project", model: "provider/model" } },
    { as: "run:test", template: "make test" },
  ]) {
    const unknown = Object.keys(params).filter((key) => !Object.hasOwn(spawn.parameters.properties, key));
    assert.deepEqual(unknown, []);
    assert.equal(spawn.parameters.required.every((key: string) => Object.hasOwn(params, key)), true);
  }
});

test("Canonical inspect examples pass the real dispatcher", async () => {
  const inspect = createInspectToolDefinition();
  const context = { sessionManager: { getSessionId: () => "session-a" },
    readDirectInventory: () => ({ state: "available", coverage: "observed", runs: [] }) };
  assert.deepEqual((await inspect.execute("call", {}, undefined, undefined, context)).details, { runs: [] });
  await assert.rejects(inspect.execute("call", { run: "demo" }, undefined, undefined, context), /Run not found in this session/);
});
