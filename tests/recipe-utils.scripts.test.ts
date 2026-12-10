/**
 * Helper-backed recipe utility regression tests
 * Covers script utilities used by packaged recipe-library recipes.
 */

import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import type { SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";

const execFileAsync = promisify(execFile);
const fileWriteScript = fileURLToPath(
  new URL("../skills/actors/scripts/file-write.mjs", import.meta.url),
);
const projectScript = fileURLToPath(
  new URL("../skills/project-work/scripts/project-utils.mjs", import.meta.url),
);
const actorScript = fileURLToPath(
  new URL("../skills/actors/scripts/run-utils.mjs", import.meta.url),
);
const ghWatchScript = fileURLToPath(
  new URL("../skills/project-work/scripts/gh-watch.mjs", import.meta.url),
);

function runScript(
  args: string[],
  options: SpawnSyncOptionsWithStringEncoding,
) {
  return args[0] === "file-write"
    ? spawnSync(process.execPath, [fileWriteScript, ...args.slice(1)], options)
    : spawnSync(process.execPath, [projectScript, ...args], options);
}

function runScriptAsync(args: string[]) {
  return execFileAsync(process.execPath, [projectScript, ...args]);
}

function runActorScriptAsync(args: string[]) {
  return execFileAsync(process.execPath, [actorScript, ...args]);
}

async function writeRun(
  root: string,
  run: string,
  phase: string,
  session = "session-a",
): Promise<void> {
  const dir = join(root, session, run);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "run.json"),
    JSON.stringify({
      run,
      status: "running",
      recipe: "demo",
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  await writeFile(
    join(dir, "steps.json"),
    JSON.stringify({ status: phase, updated_at: "2026-01-01T00:00:01.000Z" }),
  );
  if (phase === "done") {
    await writeFile(
      join(dir, "result.json"),
      JSON.stringify({ code: 0, completedAt: "2026-01-01T00:00:02.000Z" }),
    );
  }
}

test("project-utils package-summary emits bounded package metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-recipe-utils-"));
  try {
    const file = join(root, "package.json");
    await writeFile(
      file,
      JSON.stringify({
        name: "demo",
        version: "1.2.3",
        type: "module",
        files: ["index.ts", "recipes"],
        scripts: { test: "node --test", build: "tsc" },
        dependencies: { zod: "latest" },
        devDependencies: { typescript: "latest" },
      }),
    );
    const { stdout } = await runScriptAsync(["package-summary", file]);
    const summary = JSON.parse(stdout);
    assert.equal(summary.name, "demo");
    assert.equal(summary.version, "1.2.3");
    assert.deepEqual(summary.scripts, ["build", "test"]);
    assert.equal(summary.dependencyCount, 1);
    assert.equal(summary.devDependencyCount, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("project-utils skill-summary emits packaged skill metadata evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-recipe-utils-"));
  try {
    const packageFile = join(root, "package.json");
    const skillFile = join(root, "SKILL.md");
    await writeFile(packageFile, JSON.stringify({ version: "1.2.3" }));
    await writeFile(
      skillFile,
      `---\nname: demo\ndescription: Demo skill guide\nmetadata:\n  version: 1.2.3\n---\n\n# Demo\n\n## Use\n`,
    );
    const { stdout } = await runScriptAsync(["skill-summary", skillFile, packageFile]);
    const summary = JSON.parse(stdout);
    assert.equal(summary.name, "demo");
    assert.equal(summary.version, "1.2.3");
    assert.equal(summary.versionMatchesPackage, true);
    assert.deepEqual(summary.frontmatterExtraColonLines, []);
    assert.deepEqual(summary.headings, ["# Demo", "## Use"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file-write writes stdin with an explicit mode", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-recipe-utils-"));
  try {
    const file = join(root, "nested", "report.md");
    const created = runScript(["file-write", file, "create"], {
      encoding: "utf8",
      input: "# Report\n",
    });
    assert.equal(created.status, 0, created.stderr);
    assert.equal(await readFile(file, "utf8"), "# Report\n");
    const duplicate = runScript(["file-write", file, "create"], {
      encoding: "utf8",
      input: "again",
    });
    assert.notEqual(duplicate.status, 0);
    assert.match(duplicate.stderr, /File already exists/);
    assert.equal(await readFile(file, "utf8"), "# Report\n");
    const appended = runScript(["file-write", file, "append"], {
      encoding: "utf8",
      input: "More\n",
    });
    assert.equal(appended.status, 0, appended.stderr);
    assert.equal(await readFile(file, "utf8"), "# Report\nMore\n");
    const replaced = runScript(["file-write", file, "overwrite"], { encoding: "utf8", input: "Again\n" });
    assert.equal(replaced.status, 0, replaced.stderr);
    assert.deepEqual(JSON.parse(replaced.stdout), { path: file, mode: "overwrite", bytes: 6, written: true });
    for (const args of [[], [file, "replace"]]) assert.notEqual(runScript(["file-write", ...args], { encoding: "utf8", input: "x" }).status, 0);
    assert.equal(await readFile(file, "utf8"), "Again\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("actor run-utils requires a non-empty root for both reports", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-recipe-utils-"));
  try {
    for (const command of ["run-summary", "run-ops-snapshot"]) {
      for (const args of [[], [""]]) {
        const result = spawnSync(process.execPath, [actorScript, command, ...args], {
          encoding: "utf8", cwd: root, env: { ...process.env, HOME: root },
        });
        assert.equal(result.error, undefined);
        assert.equal(result.status, 1);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /A non-empty <state-root> is required\./);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("actor run-utils snapshot combines Runs, Trace, and recommendations", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-recipe-utils-"));
  try {
    await writeRun(root, "active", "running");
    await writeRun(root, "failed", "failed");
    const traceFile = join(root, "session-a", "active", "trace.jsonl");
    await writeFile(traceFile, `${JSON.stringify({ id: "trace-1", kind: "demo", summary: "Demo", ts: new Date().toISOString() })}\n`);
    const { stdout } = await runActorScriptAsync(["run-ops-snapshot", root, "5", "1", "active"]);
    const snapshot = JSON.parse(stdout);
    assert.equal(snapshot.runs.length, 2);
    assert.equal(snapshot.inspectedRun, "active");
    assert.equal(snapshot.trace[0].kind, "demo");
    assert.deepEqual(snapshot.recommendations.map((item: { run: string; suggested_inspect: unknown }) => [item.run, item.suggested_inspect])
      .sort(), [["active", { run: "active" }], ["failed", { run: "failed" }]]);
    const unselected = JSON.parse((await runActorScriptAsync(["run-ops-snapshot", root, "5", "1"])).stdout);
    assert.equal(unselected.inspectedRun, ""); assert.deepEqual(unselected.trace, []);
    assert.equal(Object.hasOwn(unselected, "trace_unavailable"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("actor run-utils snapshot resolves Runs inside session namespaces without guessing a shared name", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-recipe-utils-"));
  try {
    await writeRun(root, "solo", "running", "session-a");
    await writeRun(root, "review-0", "failed", "session-a");
    await writeRun(root, "review-0", "done", "session-b");
    const oldFile = join(root, "review-0", "run.json");
    const oldBytes = '{"run":"review-0","status":"running"}\n';
    await mkdir(join(root, "review-0")); await writeFile(oldFile, oldBytes);
    await writeFile(join(root, "run.json"), oldBytes);
    await writeRun(join(root, "session-a"), "too-deep", "running", "extra");
    const trace = (session: string, run: string, kind: string) =>
      writeFile(join(root, session, run, "trace.jsonl"), `${JSON.stringify({ id: kind, kind, summary: kind, ts: new Date().toISOString() })}\n`);
    await trace("session-a", "solo", "solo-event");
    await trace("session-b", "review-0", "b-event");
    const rows = JSON.parse((await runActorScriptAsync(["run-summary", root])).stdout);
    assert.deepEqual(rows.map((row: { run: string; session?: string }) => `${row.session}/${row.run}`).sort(),
      ["session-a/review-0", "session-a/solo", "session-b/review-0"]);
    const solo = JSON.parse((await runActorScriptAsync(["run-ops-snapshot", root, "5", "1", "solo"])).stdout);
    assert.equal(solo.trace[0].kind, "solo-event");
    const shared = JSON.parse((await runActorScriptAsync(["run-ops-snapshot", root, "5", "1", "review-0"])).stdout);
    assert.deepEqual(shared.trace, []);
    assert.equal(shared.trace_unavailable, "ambiguous_run_name");
    assert.deepEqual([...shared.trace_candidate_sessions].sort(), ["session-a", "session-b"]);
    assert.equal(await readFile(oldFile, "utf8"), oldBytes);
    assert.equal(await readFile(join(root, "run.json"), "utf8"), oldBytes);
    const exact = JSON.parse((await runActorScriptAsync(["run-ops-snapshot", root, "5", "1", "session-b/review-0"])).stdout);
    assert.equal(exact.trace[0].kind, "b-event");
    const extra = JSON.parse((await runActorScriptAsync(["run-ops-snapshot", root, "5", "1", "session-b/review-0/extra"])).stdout);
    assert.deepEqual(extra.trace, []);
    assert.equal(extra.trace_unavailable, "run_not_in_report");
    assert.equal(shared.recommendations.some((item: { session?: string; reason: string }) =>
      item.session === "session-a" && item.reason === "terminal-failed"), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("actor run-utils never opens orphan Trace when no Run row matches", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-recipe-utils-"));
  try {
    const session = join(root, "session-a");
    for (const name of ["orphan", "invalid"]) {
      const dir = join(session, name);
      await mkdir(dir, { recursive: true });
      if (name === "invalid") await writeFile(join(dir, "run.json"), "{broken");
      await writeFile(join(dir, "trace.jsonl"), '{"kind":"unselected-event"}\n');
      const { stdout } = await runActorScriptAsync(["run-ops-snapshot", root, "80", "60", `session-a/${name}`]);
      const snapshot = JSON.parse(stdout);
      assert.deepEqual(snapshot.trace, []);
      assert.equal(snapshot.trace_unavailable, "run_not_in_report");
      assert.equal(Object.hasOwn(snapshot, "trace_candidate_sessions"), false);
      assert.equal(snapshot.runs.some((row: { status: string }) => row.status === "invalid-json"), name === "invalid");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("actor run-utils summary reads live progress status over static run status", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-recipe-utils-"));
  try {
    await writeRun(root, "finished", "done");
    await writeRun(root, "active", "running");
    const { stdout } = await runActorScriptAsync(["run-summary", root]);
    const rows = JSON.parse(stdout);
    assert.equal(
      rows.find((row: { run: string }) => row.run === "finished")?.status,
      "done",
    );
    assert.equal(
      rows.find((row: { run: string }) => row.run === "active")?.status,
      "running",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("gh-watch suppresses intermediate --watch ticks, prints only final summary, and preserves exit status", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-gh-watch-"));
  const binDir = join(root, "bin");
  const logFile = join(root, "calls.jsonl");
  try {
    await mkdir(binDir, { recursive: true });
    const fakeGhLogic = join(binDir, "fake-gh.mjs");
    await writeFile(fakeGhLogic, `
      import { appendFileSync } from "node:fs";
      const args = process.argv.slice(2);
      appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n");
      if (args.includes("--watch") || args[1] === "watch") {
        process.stdout.write("Refreshing checks status every 30 seconds.\\n".repeat(400));
        if (process.env.FAKE_GH_FAIL === "1") {
          process.stderr.write("watch saw failure\\n");
          process.exit(1);
        }
        process.exit(0);
      }
      process.stdout.write("FINAL SUMMARY: " + args.join(" ") + "\\n");
    `);
    if (process.platform === "win32") {
      await writeFile(join(binDir, "gh.cmd"), `@echo off\r\n"${process.execPath}" "${fakeGhLogic}" %*\r\n`);
    } else {
      const shim = join(binDir, "gh");
      await writeFile(shim, `#!/bin/sh\nexec "${process.execPath}" "${fakeGhLogic}" "$@"\n`);
      await chmod(shim, 0o755);
    }
    const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
    const env = { ...process.env, [pathKey]: `${binDir}${delimiter}${process.env[pathKey] ?? ""}` };

    const prPass = spawnSync(process.execPath, [ghWatchScript, "pr", "404", "--interval", "15"], { encoding: "utf8", env });
    assert.equal(prPass.status, 0, prPass.stderr);
    assert.equal(prPass.stdout, "FINAL SUMMARY: pr checks 404\n");
    assert.doesNotMatch(prPass.stdout, /Refreshing checks/);

    const runFail = spawnSync(
      process.execPath,
      [ghWatchScript, "run", "98765", "--interval", "20", "--repo", "owner/repo"],
      { encoding: "utf8", env: { ...env, FAKE_GH_FAIL: "1" } },
    );
    assert.equal(runFail.status, 1);
    assert.equal(runFail.stdout, "FINAL SUMMARY: run view 98765 --repo owner/repo\n");
    assert.match(runFail.stderr, /watch saw failure/);
    assert.doesNotMatch(runFail.stdout, /Refreshing checks/);

    const calls = (await readFile(logFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(calls, [
      ["pr", "checks", "404", "--watch", "--interval", "15"],
      ["pr", "checks", "404"],
      ["run", "watch", "98765", "--interval", "20", "--exit-status", "--repo", "owner/repo"],
      ["run", "view", "98765", "--repo", "owner/repo"],
    ]);

    for (const bad of [[], ["pr"], ["pr", "404", "--interval", "0"], ["run", "1", "--unknown"]]) {
      const invalid = spawnSync(process.execPath, [ghWatchScript, ...bad], { encoding: "utf8", env });
      assert.equal(invalid.status, 1);
      assert.equal(invalid.stdout, "");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
