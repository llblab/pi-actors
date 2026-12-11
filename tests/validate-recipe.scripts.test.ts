/**
 * Recipe validator script regression tests
 * Covers file and directory validation for template recipe JSON/Markdown definitions.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";

const execFileAsync = promisify(execFile);
const script = fileURLToPath(new URL("../skills/actors/scripts/validate-recipe.mjs", import.meta.url));
const nodeArgs = ["--experimental-strip-types", script];

test("validate-recipe validates one recipe file", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-validate-recipe-"));
  try {
    const file = join(root, "recipe.json");
    await writeFile(
      file,
      JSON.stringify({
        args: ["name:string"],
        control: ["continue"],
        template: "echo {name}",
      }),
    );
    const { stdout } = await execFileAsync(process.execPath, [...nodeArgs, file]);
    const report = JSON.parse(stdout);
    assert.equal(report.ok, true);
    assert.equal(report.total, 1);
    assert.equal(report.results[0].name, "recipe");
    assert.deepEqual(report.results[0].control, ["continue"]);
    assert.equal(report.results[0].template, "leaf");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validate-recipe rejects invalid Recipe Control declarations", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-validate-recipe-"));
  try {
    const file = join(root, "bad-control.json");
    await writeFile(file, JSON.stringify({ control: ["kill"], template: "echo bad" }));
    await assert.rejects(
      execFileAsync(process.execPath, [...nodeArgs, file]),
      (error: unknown) => {
        const report = JSON.parse((error as { stdout?: string }).stdout ?? "");
        assert.match(report.results[0].error, /runtime-reserved.*kill/);
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validate-recipe fails invalid recipe files", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-validate-recipe-"));
  try {
    const file = join(root, "bad.json");
    await writeFile(file, JSON.stringify({ name: "bad" }));
    await assert.rejects(
      execFileAsync(process.execPath, [...nodeArgs, file]),
      (error: unknown) => {
        const stdout = (error as { stdout?: string }).stdout ?? "";
        const report = JSON.parse(stdout);
        assert.equal(report.ok, false);
        assert.equal(report.failed, 1);
        assert.match(report.results[0].error, /template/i);
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validate-recipe rejects top-level Recipe names in favor of filename identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-validate-recipe-"));
  try {
    const file = join(root, "actual.json");
    await writeFile(file, JSON.stringify({ name: "declared", template: "echo bad" }));
    await assert.rejects(
      execFileAsync(process.execPath, [...nodeArgs, file]),
      (error: unknown) => {
        const report = JSON.parse((error as { stdout?: string }).stdout ?? "");
        assert.match(report.results[0].error, /Recipe\.name was removed in pi-actors 0\.46/);
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validate-recipe validates recipe directories with --all", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-validate-recipe-"));
  try {
    await mkdir(join(root, "recipes"));
    await writeFile(join(root, "recipes", "a.json"), JSON.stringify({ template: "echo a" }));
    await writeFile(join(root, "recipes", "b.json"), JSON.stringify({ template: ["echo b", "wc -c"] }));
    await writeFile(join(root, "recipes", "c.md"), "---\ndescription: Markdown\n---\n\n```template\necho c\n```\n");
    const { stdout } = await execFileAsync(process.execPath, [...nodeArgs, join(root, "recipes"), "--all"]);
    const report = JSON.parse(stdout);
    assert.equal(report.ok, true);
    assert.equal(report.total, 3);
    assert.deepEqual(report.results.map((result: { ok: boolean }) => result.ok), [true, true, true]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validate-recipe qa accepts component Recipes without optional descriptions", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-validate-recipe-qa-"));
  try {
    await mkdir(join(root, "recipes"));
    await writeFile(
      join(root, "recipes", "worker.json"),
      JSON.stringify({
        async: true,
        artifacts: { report: "{state_dir}/report.md" },
        template: "echo ok",
      }),
    );
    const { stdout } = await execFileAsync(process.execPath, [
      ...nodeArgs,
      join(root, "recipes"),
      "--all",
      "--qa",
    ]);
    const report = JSON.parse(stdout);
    assert.equal(report.ok, true);
    assert.equal(report.results[0].qa.ok, true);
    assert.deepEqual(report.results[0].qa.warnings, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validate-recipe Skill QA validates direct filesystem identities and imports", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-validate-skills-"));
  try {
    await mkdir(join(root, "alpha", "recipes"), { recursive: true });
    await mkdir(join(root, "beta", "recipes"), { recursive: true });
    await writeFile(
      join(root, "alpha", "recipes", "parent.json"),
      JSON.stringify({ imports: { child: "beta/task" }, template: "{child}" }),
    );
    await writeFile(join(root, "beta", "recipes", "task.json"), JSON.stringify({ template: "echo ok" }));
    const { stdout } = await execFileAsync(process.execPath, [
      ...nodeArgs,
      root,
      "--skills",
      "--qa",
    ]);
    const report = JSON.parse(stdout);
    assert.equal(report.ok, true);
    assert.equal(report.total, 2);
    assert.deepEqual(report.results.map((result: { name: string }) => result.name), ["parent", "task"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validate-recipe Skill QA rejects nested Recipes and duplicate stems precisely", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-validate-skills-"));
  try {
    await mkdir(join(root, "sample", "recipes", "nested"), { recursive: true });
    await writeFile(join(root, "sample", "recipes", "task.json"), JSON.stringify({ template: "echo json" }));
    await writeFile(join(root, "sample", "recipes", "task.md"), "```template\necho markdown\n```\n");
    await writeFile(join(root, "sample", "recipes", "nested", "child.json"), JSON.stringify({ template: "echo nested" }));
    await assert.rejects(
      execFileAsync(process.execPath, [...nodeArgs, root, "--skills", "--qa"]),
      (error: unknown) => {
        const report = JSON.parse((error as { stdout?: string }).stdout ?? "");
        const errors = report.results.map((result: { error?: string }) => result.error ?? "").join("\n");
        assert.match(errors, /Nested Skill Recipe files are not allowed: nested[/\\]child\.json/);
        assert.match(errors, /Skill Recipe stem collision: sample\/task has both \.json and \.md files/);
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validate-recipe Skill QA admits at most one async singleton per Skill", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-validate-singletons-"));
  try {
    await mkdir(join(root, "sample", "recipes"), { recursive: true });
    await writeFile(
      join(root, "sample", "recipes", "first.json"),
      JSON.stringify({ async: true, singleton: true, template: "echo first" }),
    );
    await writeFile(
      join(root, "sample", "recipes", "second.json"),
      JSON.stringify({ singleton: true, template: "echo second" }),
    );
    await assert.rejects(
      execFileAsync(process.execPath, [...nodeArgs, root, "--skills", "--qa"]),
      (error: unknown) => {
        const report = JSON.parse((error as { stdout?: string }).stdout ?? "");
        const errors = report.results
          .map((result: { error?: string; qa?: { diagnostics?: string[] } }) => [
            result.error ?? "",
            ...(result.qa?.diagnostics ?? []),
          ].join("\n"))
          .join("\n");
        assert.match(errors, /more than one singleton Recipe: first\.json, second\.json/);
        assert.match(errors, /singleton: requires async: true/);
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validate-recipe Skill QA rejects removed prefixes and unknown Skill identities", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-validate-skills-"));
  try {
    await mkdir(join(root, "sample", "recipes"), { recursive: true });
    for (const [name, target] of [["std", "std:task"], ["skill", "skill:sample/task"], ["unknown", "missing/task"]]) {
      await writeFile(
        join(root, "sample", "recipes", `${name}.json`),
        JSON.stringify({ imports: { child: target }, template: "{child}" }),
      );
    }
    await assert.rejects(
      execFileAsync(process.execPath, [...nodeArgs, root, "--skills", "--qa"]),
      (error: unknown) => {
        const report = JSON.parse((error as { stdout?: string }).stdout ?? "");
        const errors = report.results.map((result: { error?: string }) => result.error ?? "").join("\n");
        assert.match(errors, /std: Recipe references were removed in pi-actors 0\.46/);
        assert.match(errors, /skill: Recipe references were removed in pi-actors 0\.46/);
        assert.match(errors, /Active Skill Recipe not found: missing\/task/);
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validate-recipe Skill QA rejects missing {skill_dir} helper targets", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-validate-skills-"));
  try {
    await mkdir(join(root, "sample", "recipes"), { recursive: true });
    await writeFile(join(root, "sample", "SKILL.md"), "# Sample\n");
    await writeFile(
      join(root, "sample", "recipes", "task.json"),
      JSON.stringify({ template: "{skill_dir}/scripts/missing.mjs" }),
    );
    await assert.rejects(
      execFileAsync(process.execPath, [...nodeArgs, root, "--skills", "--qa"]),
      (error: unknown) => {
        const report = JSON.parse((error as { stdout?: string }).stdout ?? "");
        assert.match(report.results[0].qa.diagnostics.join("\n"), /referenced Skill helper not found: scripts\/missing\.mjs/);
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validate-recipe qa fails exact shipped Recipe diagnostics", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-validate-recipe-qa-"));
  try {
    await mkdir(join(root, "recipes"));
    await writeFile(
      join(root, "recipes", "bad-worker.json"),
      JSON.stringify({
        async: true,
        artifacts: { report: "/home/user/report.md" },
        template: "node scripts/missing.mjs",
      }),
    );
    await assert.rejects(
      execFileAsync(process.execPath, [
        ...nodeArgs,
        join(root, "recipes"),
        "--all",
        "--qa",
      ]),
      (error: unknown) => {
        const stdout = (error as { stdout?: string }).stdout ?? "";
        const report = JSON.parse(stdout);
        const diagnostics = report.results[0].qa.diagnostics.join("\n");
        assert.deepEqual(report.results[0].qa.warnings, []);
        assert.match(diagnostics, /artifacts.report: must not use a machine-local absolute path/);
        assert.match(diagnostics, /helper scripts must be referenced through \{skill_dir\}\/scripts/);
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validate-recipe QA rejects unknown Recipe and command-template keys", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-validate-recipe-keys-"));
  try {
    await mkdir(join(root, "recipes"));
    await writeFile(
      join(root, "recipes", "top.json"),
      JSON.stringify({ template: "echo ok", working_dir: "/tmp" }),
    );
    await writeFile(
      join(root, "recipes", "nested.json"),
      JSON.stringify({
        template: ["echo first", { extract_result: { from: "stdout" }, template: "echo second" }],
      }),
    );
    await assert.rejects(
      execFileAsync(process.execPath, [
        ...nodeArgs,
        join(root, "recipes"),
        "--all",
        "--qa",
      ]),
      (error: unknown) => {
        const report = JSON.parse((error as { stdout?: string }).stdout ?? "");
        const diagnostics = new Map<string, string>(
          report.results.map((result: { name: string; qa?: { diagnostics?: string[] } }) => [
            result.name,
            (result.qa?.diagnostics ?? []).join("\n"),
          ]),
        );
        assert.match(diagnostics.get("top") ?? "", /recipe: unknown key "working_dir"/);
        assert.match(
          diagnostics.get("nested") ?? "",
          /template\[1\]: unknown key "extract_result"/,
        );
        return true;
      },
    );
    // Supported declarative keys stay clean, including result_extract and a when comparison.
    const clean = join(root, "recipes", "clean.json");
    await writeFile(
      clean,
      JSON.stringify({
        args: ["profile:string=pi"],
        result_extract: { from: "file", format: "text", path: "{state_dir}/final.md" },
        template: [
          { when: "profile == pi", template: "echo pi" },
          { when: "profile != pi", template: "echo other" },
        ],
      }),
    );
    const { stdout } = await execFileAsync(process.execPath, [
      ...nodeArgs,
      "--qa",
      clean,
    ]);
    const report = JSON.parse(stdout);
    assert.equal(report.ok, true);
    assert.deepEqual(report.results[0].qa.diagnostics, []);
    assert.deepEqual(report.results[0].qa.warnings, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validate-recipe QA rejects literal credential env values and accepts null unsets", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-validate-recipe-"));
  try {
    const secretFile = join(root, "secret-env.json");
    await writeFile(
      secretFile,
      JSON.stringify({
        env: { MY_API_KEY: "sk-literal-secret" },
        template: "echo ok",
      }),
    );
    await assert.rejects(
      execFileAsync(process.execPath, [...nodeArgs, "--qa", secretFile]),
      (error: unknown) => {
        const report = JSON.parse((error as { stdout?: string }).stdout ?? "");
        assert.equal(report.ok, false);
        assert.equal(report.failed, 1);
        assert.match(
          report.results[0].qa.diagnostics.join("\n"),
          /env\.MY_API_KEY/,
        );
        return true;
      },
    );

    const nestedFile = join(root, "nested-secret-env.json");
    await writeFile(
      nestedFile,
      JSON.stringify({
        template: [{ env: { PASSWORD: "literal-value" }, template: "echo x" }],
      }),
    );
    await assert.rejects(
      execFileAsync(process.execPath, [...nodeArgs, "--qa", nestedFile]),
      (error: unknown) => {
        const report = JSON.parse((error as { stdout?: string }).stdout ?? "");
        assert.equal(report.ok, false);
        assert.match(
          report.results[0].qa.diagnostics.join("\n"),
          /env\.PASSWORD/,
        );
        return true;
      },
    );

    const cleanFile = join(root, "clean-env.json");
    await writeFile(
      cleanFile,
      JSON.stringify({
        env: { OPENAI_API_KEY: null, MY_TOKEN: "{token_value}", CI: "1" },
        template: "echo ok",
      }),
    );
    const { stdout } = await execFileAsync(
      process.execPath,
      [...nodeArgs, "--qa", cleanFile],
    );
    const clean = JSON.parse(stdout);
    assert.equal(clean.ok, true);
    assert.equal(clean.failed, 0);
    assert.deepEqual(clean.results[0].qa.diagnostics, []);
    assert.deepEqual(clean.results[0].qa.warnings, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validate-recipe QA requires explicit timeouts on external_harness profiles", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-validate-recipe-profile-"));
  const profile = { kind: "external_harness", harness: "antigravity", binary: "agy" };
  try {
    const write = async (name: string, recipe: Record<string, unknown>) => {
      const file = join(root, name);
      await writeFile(file, JSON.stringify(recipe));
      return file;
    };
    const run = async (file: string) => {
      try {
        const { stdout } = await execFileAsync(process.execPath, [...nodeArgs, "--qa", file]);
        return { ok: true, diagnostics: [] as string[] };
      } catch (error) {
        const report = JSON.parse((error as { stdout?: string }).stdout ?? "");
        return { ok: false, diagnostics: report.results[0].qa.diagnostics as string[] };
      }
    };
    // A timeout on the profile node itself satisfies the guard.
    const onNode = await write("on-node.json", {
      profile,
      timeout: 600000,
      template: { profile, timeout: 600000, template: "agy --prompt {task}" },
    });
    const nodeReport = await run(onNode);
    assert.equal(nodeReport.ok, true);
    assert.deepEqual(nodeReport.diagnostics, []);
    // An enclosing node's timeout also covers the profiled branch.
    const onParent = await write("on-parent.json", {
      timeout: 600000,
      template: [{ profile, template: "agy --prompt {task}" }],
    });
    const parentReport = await run(onParent);
    assert.equal(parentReport.ok, true);
    assert.deepEqual(parentReport.diagnostics, []);
    // No timeout anywhere fails QA.
    const missing = await write("missing-timeout.json", {
      profile,
      template: "agy --prompt {task}",
    });
    const missingReport = await run(missing);
    assert.equal(missingReport.ok, false);
    assert.match(
      missingReport.diagnostics.join("\n"),
      /profile: external_harness recipes must declare an explicit timeout/,
    );
    // Non-native auth_mode is refused by admission before QA can run; admission owns the rejection.
    const authFile = await write("bad-auth.json", {
      profile: { ...profile, auth_mode: "api_key" },
      timeout: 600000,
      template: "agy --prompt {task}",
    });
    await assert.rejects(
      execFileAsync(process.execPath, [...nodeArgs, "--qa", authFile]),
      (error: unknown) => {
        const report = JSON.parse((error as { stdout?: string }).stdout ?? "");
        assert.match(report.results[0].error, /profile\.auth_mode must be "native"/);
        return true;
      },
    );
    // Multi-branch profile sequences must declare failure: "root" or "branch" explicitly.
    const multiMissingFailure = await write("multi-missing-failure.json", {
      args: ["profile:enum(pi,agy)=pi", "task:string"],
      template: [
        {
          label: "pi",
          when: "profile == pi",
          profile: { kind: "builtin", harness: "pi", binary: "pi" },
          template: "pi -p {task}",
        },
        {
          label: "agy",
          when: "profile == agy",
          timeout: 600000,
          profile,
          template: "agy -p {task}",
        },
      ],
    });
    const multiMissingReport = await run(multiMissingFailure);
    assert.equal(multiMissingReport.ok, false);
    assert.match(
      multiMissingReport.diagnostics.join("\n"),
      /profile: multi-branch profile recipes must declare failure: "root" or "branch"/,
    );
    const multiWithFailure = await write("multi-with-failure.json", {
      args: ["profile:enum(pi,agy)=pi", "task:string"],
      template: [
        {
          label: "pi",
          when: "profile == pi",
          failure: "root",
          profile: { kind: "builtin", harness: "pi", binary: "pi" },
          template: "pi -p {task}",
        },
        {
          label: "agy",
          when: "profile == agy",
          failure: "root",
          timeout: 600000,
          profile,
          template: "agy -p {task}",
        },
      ],
    });
    const multiOkReport = await run(multiWithFailure);
    assert.equal(multiOkReport.ok, true);
    assert.deepEqual(multiOkReport.diagnostics, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
