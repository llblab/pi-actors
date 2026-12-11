/** Mirrors lib/command-templates.ts; related contracts share this owner while retaining their fixtures and hooks. */
import assert from "node:assert/strict";
import {
  join,
  resolve,
} from "node:path";
import {
  tmpdir,
} from "node:os";
import test from "node:test";
import {
  type TestContext,
  describe,
} from "node:test";
import {
  assertProfileToolsAllowlistSupported,
  assertValidCommandTemplateEnv,
  assertValidCommandTemplateProfile,
  assertValidCommandTemplateResultExtract,
  buildCommandTemplateInvocation,
  execCommandTemplate,
  expandCommandTemplateConfigs,
  getCommandTemplateRiskLabels,
  getCommandTemplateWarnings,
  PROTECTED_DELIVERY_ENV_KEYS,
  resolveCommandTemplateScriptInvocation,
  resolveInheritedDefaultReferences,
  shouldRunCommandTemplateNode,
  splitCommandTemplate,
  type CommandTemplateExecResult,
} from "../lib/command-templates.ts";
import {
  type ChildProcess,
} from "node:child_process";
import fs from "node:fs";
import {
  existsSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  syncBuiltinESMExports,
} from "node:module";
import {
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";

// Await each contract group so environment restoration and teardown finish before the next group builds.
await describe("Command templates", { concurrency: false }, async () => {
/**
 * Command-template regression tests
 * Covers shell-free splitting, executable expansion, defaults, inline placeholder resolution, and composition expansion
 */



test("Command templates split shell-like words without invoking a shell", () => {
  assert.deepEqual(
    splitCommandTemplate("tool 'literal words' --name hello\\ world"),
    ["tool", "literal words", "--name", "hello world"],
  );
  assert.deepEqual(
    splitCommandTemplate("C:\\Program\\ Files\\node.exe --version"),
    ["C:\\Program Files\\node.exe", "--version"],
  );
});

test("Command templates accept shorthand string configs", () => {
  const invocation = buildCommandTemplateInvocation(
    "./tts --text {text} --lang {lang=ru}",
    { text: "hello world" },
    "/work",
  );
  assert.deepEqual(invocation, {
    command: resolve("/work", "tts"),
    args: ["--text", "hello world", "--lang", "ru"],
  });
});

test("Command templates infer portable script interpreters", () => {
  const node = buildCommandTemplateInvocation("./worker.mjs --mode check", {}, "/work");
  assert.deepEqual(node, {
    command: process.execPath,
    args: [resolve("/work", "worker.mjs"), "--mode", "check"],
  });
  const seen: string[] = [];
  const deno = resolveCommandTemplateScriptInvocation(
    { command: "/work/worker.js", args: ["value"] },
    (name) => {
      seen.push(name);
      return name === "deno" ? "/runtime/deno" : undefined;
    },
  );
  assert.deepEqual(seen, ["node", "bun", "deno"]);
  assert.deepEqual(deno, {
    command: "/runtime/deno",
    args: ["run", "/work/worker.js", "value"],
  });
  const seenBun: string[] = [];
  resolveCommandTemplateScriptInvocation(
    { command: "/work/worker.mjs", args: [] },
    (name) => {
      seenBun.push(name);
      return name === "bun" ? "/runtime/bun" : undefined;
    },
  );
  assert.deepEqual(seenBun, ["node", "bun"]);
  assert.deepEqual(
    resolveCommandTemplateScriptInvocation(
      { command: "/work/task.sh", args: ["value"] },
      (name) => name === "bash" ? "/runtime/bash" : undefined,
    ),
    { command: "/runtime/bash", args: ["/work/task.sh", "value"] },
  );
});

test("Command template arrays inherit only top-level args and defaults", () => {
  const steps = expandCommandTemplateConfigs({
    template: [
      "tts --text {text} --lang {lang} --out {mp3}",
      {
        template: "ffmpeg -i {mp3} {ogg} {codec}",
        defaults: { codec: "opus" },
        timeout: 123,
      },
    ],
    args: ["text", "lang", "mp3", "ogg"],
    defaults: { lang: "en" },
    output: "ogg",
    timeout: 999,
  });
  assert.deepEqual(steps, [
    {
      template: "tts --text {text} --lang {lang} --out {mp3}",
      args: ["text", "lang", "mp3", "ogg"],
      defaults: { lang: "en" },
      retry: undefined,
    },
    {
      template: "ffmpeg -i {mp3} {ogg} {codec}",
      args: ["text", "lang", "mp3", "ogg"],
      defaults: { lang: "en", codec: "opus" },
      timeout: 123,
      retry: undefined,
    },
  ]);
});

test("Command template child defaults can reference inherited defaults", () => {
  const steps = expandCommandTemplateConfigs({
    defaults: { model: "parent-model", reviewer_model: "reviewer-model" },
    template: [
      { defaults: { model: "{model}" }, template: "echo {model}" },
      { defaults: { model: "{reviewer_model}" }, template: "echo {model}" },
    ],
  });
  assert.equal(steps[0].defaults?.model, "parent-model");
  assert.equal(steps[1].defaults?.model, "reviewer-model");
});

test("Command template child defaults can reference runtime values", () => {
  const resolved = resolveInheritedDefaultReferences(
    { lenses: "{lenses}", lens: "{lenses[index]}" },
    { lenses: ["parent"], index: 0 },
    { lenses: ["runtime"], index: 0 },
  );
  assert.deepEqual(resolved?.lenses, ["runtime"]);
  assert.equal(resolved?.lens, "runtime");
});

test("Template composition expansion preserves retry and failure on step objects", () => {
  const steps = expandCommandTemplateConfigs({
    template: [
      "scan --path {dir}",
      {
        template: "lint --strict {dir}",
        retry: 3,
        failure: "root",
      },
      {
        template: "deploy {dir}",
        failure: "root",
        timeout: 60000,
      },
    ],
    args: ["dir"],
    defaults: { dir: "./src" },
  });
  assert.deepEqual(steps, [
    {
      template: "scan --path {dir}",
      args: ["dir"],
      defaults: { dir: "./src" },
      retry: undefined,
    },
    {
      template: "lint --strict {dir}",
      args: ["dir"],
      defaults: { dir: "./src" },
      retry: 3,
      failure: "root",
    },
    {
      template: "deploy {dir}",
      args: ["dir"],
      defaults: { dir: "./src" },
      failure: "root",
      timeout: 60000,
      retry: undefined,
    },
  ]);
});

test("Command template repeat expands numbered defaults", () => {
  const steps = expandCommandTemplateConfigs({
    repeat: 3,
    template:
      "render page{_(index+1)}.html prev=page{_(prev+1)}.html next=page{_(next+1)}.html raw={index}/{repeat}",
  });
  assert.equal(steps.length, 3);
  assert.deepEqual(
    {
      index: steps[0].defaults?.index,
      next: steps[0].defaults?.next,
      prev: steps[0].defaults?.prev,
      repeat: steps[0].defaults?.repeat,
      _index: steps[0].defaults?._index,
      __index: steps[0].defaults?.__index,
      _prev: steps[0].defaults?._prev,
      _next: steps[0].defaults?._next,
    },
    {
      index: "0",
      next: "1",
      prev: "2",
      repeat: "3",
      _index: "00",
      __index: "000",
      _prev: "02",
      _next: "01",
    },
  );
  const invocation = buildCommandTemplateInvocation(steps[0], {}, "/work");
  assert.deepEqual(invocation.args, [
    "page01.html",
    "prev=page03.html",
    "next=page02.html",
    "raw=0/3",
  ]);
  assert.deepEqual(buildCommandTemplateInvocation(steps[2], {}, "/work").args, [
    "page03.html",
    "prev=page02.html",
    "next=page01.html",
    "raw=2/3",
  ]);
});

test("Command templates detect high-risk trusted executable shapes", () => {
  const config = {
    template: [
      "bash -c {script}",
      "node -e {code}",
      "python3 -Ic {code}",
      "rm -rf {work_dir}",
    ],
  };
  const warnings = getCommandTemplateWarnings(config);
  assert.equal(warnings.length, 4);
  assert.match(warnings[0], /bash/);
  assert.match(warnings[1], /eval/);
  assert.match(warnings[2], /code-eval/);
  assert.match(warnings[3], /removes filesystem paths/);
  assert.equal(
    warnings.every((warning) => /Mitigation:/.test(warning)),
    true,
  );
  assert.deepEqual(getCommandTemplateRiskLabels(config), [
    "risk.shell",
    "risk.eval",
    "risk.destructive_fs",
  ]);
  assert.match(
    getCommandTemplateWarnings("bash -lc {script}").join("\n"),
    /shell command strings/,
  );
  assert.deepEqual(getCommandTemplateRiskLabels("/work/task.sh"), ["risk.shell"]);
});

test("Command templates classify advisory risk labels deterministically", () => {
  assert.deepEqual(
    getCommandTemplateRiskLabels({
      template: [
        "cp {source} /etc/target",
        "curl https://example.test/{token}",
        "npm publish",
        "tail -f /tmp/app.log",
        "systemctl restart demo.service",
      ],
    }),
    [
      "risk.broad_fs_write",
      "risk.external_side_effect",
      "risk.secret_touching",
      "risk.network",
      "risk.long_running",
      "risk.platform_specific",
    ],
  );
});

test("Command templates resolve typed inline placeholders", () => {
  const invocation = buildCommandTemplateInvocation(
    "tool {file:path} {request_timeout:int=60000} {speed:number=1.5} {mode:enum(check,fix)=check}",
    { file: "/tmp/a.txt" },
    "/work",
  );
  assert.deepEqual(invocation.args, ["/tmp/a.txt", "60000", "1.5", "check"]);
});

test("Command templates resolve ternary placeholders", () => {
  const enabled = buildCommandTemplateInvocation(
    "validate recipes {all?--all:}",
    { all: true },
    "/work",
  );
  const disabled = buildCommandTemplateInvocation(
    "validate recipes {all?--all:}",
    { all: false },
    "/work",
  );
  assert.deepEqual(enabled.args, ["recipes", "--all"]);
  assert.deepEqual(disabled.args, ["recipes"]);
});

test("Command templates omit empty words from native argv even when quoted", async () => {
  const template = {
    template: "{node} -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- first \"{maybe}\" {all?--all:} '' --value={maybe} last",
    defaults: { maybe: "", all: false },
  };
  for (const [values, expected] of [
    [{}, ["first", "--value=", "last"]],
    [{ maybe: "two words", all: true }, ["first", "two words", "--all", "--value=two words", "last"]],
  ] as const) {
    const { command, args } = buildCommandTemplateInvocation(template, { node: process.execPath, ...values }, process.cwd());
    const result = await execCommandTemplate(command, args, { timeout: 5000 });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), expected);
  }
});

test("Command templates resolve nullish coalescing placeholders", () => {
  const missing = buildCommandTemplateInvocation(
    "deploy {env??dev} {region??local}",
    { region: "" },
    "/work",
  );
  const provided = buildCommandTemplateInvocation(
    "deploy {env??dev} {region??local}",
    { env: "prod", region: "eu" },
    "/work",
  );
  assert.deepEqual(missing.args, ["dev", "local"]);
  assert.deepEqual(provided.args, ["prod", "eu"]);
});

test("Command templates resolve defaults and inline placeholder defaults", () => {
  const invocation = buildCommandTemplateInvocation(
    {
      template: "./tts --text {text} --lang {lang=ru} --rate {rate}",
      defaults: { rate: "+30%" },
    },
    { text: "hello world" },
    "/work",
  );
  assert.deepEqual(invocation, {
    command: resolve("/work", "tts"),
    args: ["--text", "hello world", "--lang", "ru", "--rate", "+30%"],
  });
});

test("Command templates resolve embedded recursive defaults", () => {
  const invocation = buildCommandTemplateInvocation(
    {
      defaults: {
        repo: "/repo",
        docs_dir: "docs",
        directory: "{repo}/{docs_dir}",
      },
      template: "find {directory}",
    },
    {},
    "/work",
    { missingLabel: "test" },
  );
  assert.deepEqual(invocation, {
    command: "find",
    args: ["/repo/docs"],
  });
});

test("Command templates resolve array-index placeholders and recursive defaults", () => {
  const invocation = buildCommandTemplateInvocation(
    {
      defaults: { prompt: "{prompts[index]}" },
      template: "subagent {prompt}",
    },
    { index: "1", prompts: ["left", "right"] },
    "/work",
  );
  assert.deepEqual(invocation.args, ["right"]);
});

test("Command template execution writes stdin without invoking a shell", async () => {
  const result = await execCommandTemplate(
    process.execPath,
    [
      "-e",
      "process.stdin.on('data', data => process.stdout.write(String(data).toUpperCase()))",
    ],
    { stdin: "hello" },
  );
  assert.deepEqual(result, {
    stdout: "HELLO",
    stderr: "",
    code: 0,
    killed: false,
    stdoutBytes: 5,
    stderrBytes: 0,
  });
});

test("Command template capture directories retain every retry stream", async () => {
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "pi-actors-command-evidence-"));
  const counter = join(root, "counter.txt");
  await writeFile(counter, "0");
  try {
    const script = `
      const fs = require("fs");
      const path = ${JSON.stringify(counter)};
      const attempt = Number(fs.readFileSync(path, "utf8")) + 1;
      fs.writeFileSync(path, String(attempt));
      process.stdout.write("out-" + attempt);
      process.stderr.write("err-" + attempt);
      if (attempt === 1) process.exit(1);
    `;
    const result = await execCommandTemplate(process.execPath, ["-e", script], {
      captureDir: root,
      retry: 2,
    });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "out-2");
    assert.equal(result.stderr, "err-2");
    assert.equal(
      await readFile(join(root, "attempt-001", "stdout.log"), "utf8"),
      "out-1",
    );
    assert.equal(
      await readFile(join(root, "attempt-001", "stderr.log"), "utf8"),
      "err-1",
    );
    assert.equal(
      await readFile(join(root, "attempt-002", "stdout.log"), "utf8"),
      "out-2",
    );
    assert.equal(
      await readFile(join(root, "attempt-002", "stderr.log"), "utf8"),
      "err-2",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Command template execution bounds tails and spills complete streams", async () => {
  const result = await execCommandTemplate(
    process.execPath,
    [
      "-e",
      "process.stdout.write('A'.repeat(4096)); process.stderr.write('B'.repeat(3072))",
    ],
    { captureLimitBytes: 256 },
  );
  assert.equal(Buffer.byteLength(result.stdout), 256);
  assert.equal(Buffer.byteLength(result.stderr), 256);
  assert.equal(result.stdoutBytes, 4096);
  assert.equal(result.stderrBytes, 3072);
  assert.equal(result.stdoutTruncated, true);
  assert.equal(result.stderrTruncated, true);
  assert.equal(typeof result.stdoutFile, "string");
  assert.equal(typeof result.stderrFile, "string");
  const { readFile, rm } = await import("node:fs/promises");
  const { dirname } = await import("node:path");
  assert.equal((await readFile(result.stdoutFile!, "utf8")).length, 4096);
  assert.equal((await readFile(result.stderrFile!, "utf8")).length, 3072);
  await rm(dirname(result.stdoutFile!), { recursive: true, force: true });
});

test("Command template capture preserves UTF-8 across chunks and bounded tails", async () => {
  const result = await execCommandTemplate(
    process.execPath,
    [
      "-e",
      `const bytes = Buffer.from("🙂🙂");
       process.stdout.write(bytes.subarray(0, 2));
       setTimeout(() => process.stdout.write(bytes.subarray(2)), 20);`,
    ],
    { captureLimitBytes: 5 },
  );
  assert.equal(result.stdout, "🙂");
  assert.equal(result.stdout.includes("�"), false);
  assert.equal(result.stdoutBytes, 8);
  assert.equal(result.stdoutTruncated, true);
  const { readFile, rm } = await import("node:fs/promises");
  const { dirname } = await import("node:path");
  assert.equal(await readFile(result.stdoutFile!, "utf8"), "🙂🙂");
  await rm(dirname(result.stdoutFile!), { recursive: true, force: true });
});

test("Command template timeout escalates when SIGTERM is ignored", async () => {
  const startedAt = Date.now();
  const result = await execCommandTemplate(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
    { timeout: 500, killGrace: 10 },
  );
  assert.equal(result.killed, true);
  assert.notEqual(result.code, 0);
  assert.ok(Date.now() - startedAt < 2000);
});

test("Command template timeout terminates descendants retaining stdio", async () => {
  if (process.platform === "win32") return;
  const startedAt = Date.now();
  const script = `
    const { spawn } = require("node:child_process");
    spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
  `;
  const result = await execCommandTemplate(process.execPath, ["-e", script], {
    timeout: 100,
    killGrace: 10,
  });
  assert.equal(result.killed, true);
  assert.notEqual(result.code, 0);
  assert.ok(Date.now() - startedAt < 2000);
});

test("Command template retry succeeds on second attempt", async () => {
  const counterFile = join(tmpdir(), `ct-retry-${process.pid}.txt`);
  const { writeFileSync, readFileSync, unlinkSync } = await import("node:fs");
  writeFileSync(counterFile, "0");
  const script = `
    const fs = require("fs");
    const p = ${JSON.stringify(counterFile)};
    let n = parseInt(fs.readFileSync(p, "utf8"));
    n++;
    fs.writeFileSync(p, String(n));
    if (n < 2) process.exit(1);
  `;
  const result = await execCommandTemplate(process.execPath, ["-e", script], {
    retry: 2,
    killGrace: 10,
  });
  assert.equal(result.code, 0);
  assert.equal(readFileSync(counterFile, "utf8").trim(), "2");
  unlinkSync(counterFile);
});

test("Command template retries keep high-volume captures bounded", async () => {
  const counterFile = join(tmpdir(), `ct-capture-retry-${process.pid}.txt`);
  const { writeFileSync, unlinkSync } = await import("node:fs");
  const { dirname } = await import("node:path");
  const { readFile, rm } = await import("node:fs/promises");
  writeFileSync(counterFile, "0");
  const script = `
    const fs = require("fs");
    const p = ${JSON.stringify(counterFile)};
    const n = Number(fs.readFileSync(p, "utf8")) + 1;
    fs.writeFileSync(p, String(n));
    process.stdout.write(String(n).repeat(4096));
    if (n < 2) process.exit(1);
  `;
  const result = await execCommandTemplate(process.execPath, ["-e", script], {
    captureLimitBytes: 128,
    retry: 2,
  });
  assert.equal(result.code, 0);
  assert.equal(Buffer.byteLength(result.stdout), 128);
  assert.equal(result.stdoutBytes, 4096);
  assert.equal(result.stdoutTruncated, true);
  assert.equal((await readFile(result.stdoutFile!, "utf8")).length, 4096);
  unlinkSync(counterFile);
  await rm(dirname(result.stdoutFile!), { recursive: true, force: true });
});

test("Command template retry exhausts attempts and surfaces last failure", async () => {
  const result = await execCommandTemplate(
    process.execPath,
    ["-e", "process.exit(3)"],
    { retry: 3, killGrace: 10 },
  );
  assert.notEqual(result.code, 0);
  assert.equal(result.killed, false);
});

test("Command template retry default is 1 (no retry)", async () => {
  const result = await execCommandTemplate(
    process.execPath,
    ["-e", "process.exit(1)"],
    { killGrace: 10 },
  );
  assert.notEqual(result.code, 0);
});

test("Command templates leave timeout disabled by default", async () => {
  const result = await execCommandTemplate(
    process.execPath,
    ["-e", "setTimeout(() => {}, 100);"],
    { killGrace: 10 },
  );
  assert.equal(result.killed, false);
  assert.equal(result.code, 0);
});

test("Command templates report missing required placeholders", () => {
  assert.throws(
    () => buildCommandTemplateInvocation("tool {missing}", {}, "/work"),
    /Missing command template value: missing/,
  );
});

test("Command template when guards compare exact values", () => {
  const values = {
    empty: "",
    expected: "pi",
    profile: "agy-neon-high",
  };
  // Equality and inequality across a bare arg, its placeholder, and literal spellings.
  assert.equal(shouldRunCommandTemplateNode("profile == agy-neon-high", values), true);
  assert.equal(shouldRunCommandTemplateNode("profile==agy-neon-high", values), true);
  assert.equal(shouldRunCommandTemplateNode('{profile} == "agy-neon-high"', values), true);
  assert.equal(shouldRunCommandTemplateNode("profile == 'pi'", values), false);
  assert.equal(shouldRunCommandTemplateNode("profile != pi", values), true);
  assert.equal(shouldRunCommandTemplateNode("profile != agy-neon-high", values), false);
  assert.equal(shouldRunCommandTemplateNode("{profile} != {expected}", values), true);
  assert.equal(shouldRunCommandTemplateNode("{profile} == {expected}", values), false);
  // Undeclared names compare as empty text rather than throwing.
  assert.equal(shouldRunCommandTemplateNode("missing == ''", values), true);
  assert.equal(shouldRunCommandTemplateNode('{missing} == ""', values), true);
  assert.equal(shouldRunCommandTemplateNode("missing != \"\"", values), false);
  assert.equal(shouldRunCommandTemplateNode("{empty} == ''", values), true);
  // Legacy truthiness is unchanged.
  assert.equal(shouldRunCommandTemplateNode(undefined, values), true);
  assert.equal(shouldRunCommandTemplateNode(true, values), true);
  assert.equal(shouldRunCommandTemplateNode(false, values), false);
  assert.equal(shouldRunCommandTemplateNode("profile", values), true);
  assert.equal(shouldRunCommandTemplateNode("!profile", values), false);
  assert.equal(shouldRunCommandTemplateNode("{profile}", values), true);
  assert.equal(shouldRunCommandTemplateNode("{empty}", values), false);
  assert.equal(shouldRunCommandTemplateNode("", values), false);
  assert.equal(shouldRunCommandTemplateNode("!missing", values), true);
});

test("Command template result_extract admits only complete explicit shapes", () => {
  assert.deepEqual(
    assertValidCommandTemplateResultExtract({ from: "stdout" }),
    { from: "stdout", format: "text" },
  );
  assert.deepEqual(
    assertValidCommandTemplateResultExtract({
      error_path: "is_error",
      format: "json",
      from: "stdout",
      ok_values: ["SUCCESS"],
      status_path: "status",
      text_path: "response.nested.text",
    }),
    {
      error_path: "is_error",
      format: "json",
      from: "stdout",
      ok_values: ["SUCCESS"],
      status_path: "status",
      text_path: "response.nested.text",
    },
  );
  assert.deepEqual(
    assertValidCommandTemplateResultExtract({
      format: "text",
      from: "file",
      path: "{state_dir}/final.md",
    }),
    { format: "text", from: "file", path: "{state_dir}/final.md" },
  );
  for (const invalid of [
    null,
    undefined,
    [],
    "stdout",
    { from: "stdin" },
    { from: "file" },
    { from: "file", path: "" },
    { from: "stdout", path: "final.md" },
    { from: "stdout", format: "yaml" },
    { from: "stdout", format: "json" },
    { from: "stdout", format: "json", text_path: "" },
    { from: "stdout", format: "json", text_path: "a..b" },
    { from: "stdout", format: "json", text_path: "__proto__.text" },
    { from: "stdout", format: "json", text_path: "constructor" },
    { from: "stdout", format: "json", text_path: "text", error_path: "a.prototype.b" },
    { from: "stdout", text_path: "response" },
    { from: "stdout", ok_values: ["SUCCESS"] },
    { from: "stdout", format: "text", status_path: "status" },
    { from: "stdout", format: "json", text_path: "r", status_path: "status" },
    { from: "stdout", format: "json", text_path: "r", ok_values: ["SUCCESS"] },
    { from: "stdout", format: "json", text_path: "r", status_path: "s", ok_values: [] },
    { from: "stdout", format: "json", text_path: "r", status_path: "s", ok_values: [1] },
    { from: "stdout", format: "json", text_path: "r", ok_values: "SUCCESS" },
    { from: "stdout", extract_result: true },
    { from: "stdout", unknown: true },
  ]) {
    assert.throws(() => assertValidCommandTemplateResultExtract(invalid));
  }
});

});

await describe("Native attempt management", { concurrency: false }, async () => {


async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-managed-native-"));
  let child: ChildProcess | undefined;
  let exit: Promise<unknown[]> | undefined;
  t.after(async () => {
    if (child) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exit;
    }
    await rm(root, { recursive: true, force: true });
  });
  const retain = (process: ChildProcess) => {
    child = process;
    exit = new Promise((resolve) => process.once("exit", (...args) => resolve(args)));
    return process;
  };
  return { root, retain };
}

test("Admission sees a managed process with its stream and exit handlers attached", async (t) => {
  const { root, retain } = await fixture(t);
  let observed = false;
  const result = await execCommandTemplate(process.execPath, ["-e", "console.log('managed output')"], {
    captureDir: join(root, "captures"),
    admitSpawn: (start) => {
      const child = retain(start());
      observed = true;
      assert.equal(child.stdout!.listenerCount("data") > 0, true);
      assert.equal(child.stderr!.listenerCount("data") > 0, true);
      assert.equal(child.listenerCount("error") > 0, true);
      assert.equal(child.listenerCount("close") > 0, true);
      return child;
    },
  });
  assert.equal(result.code, 0);
  assert.equal(observed, true);
  assert.match(result.stdout, /managed output/);
});

test("Admission failure after spawn keeps complete streams and native exit, rejects once and never retries", async (t) => {
  const { root, retain } = await fixture(t);
  const primary = Object.freeze(new Error("admission failed after native start"));
  const secondary = Object.freeze(new Error("completion observer rejected"));
  let completions = 0;
  let exitCode: number | null | undefined;
  await assert.rejects(() => execCommandTemplate(process.execPath, ["-e", "console.log('retained stdout');console.error('retained stderr');process.exit(7)"], {
    retry: 3, captureDir: join(root, "captures"),
    admitSpawn: (start) => { retain(start()); throw primary; },
    onAttemptComplete: (receipt) => { completions++; exitCode = receipt.nativeExitCode; throw secondary; },
  }), (error) => error === primary);
  assert.equal(completions, 1);
  assert.equal(exitCode, 7);
  assert.match(await readFile(join(root, "captures", "attempt-001", "stdout.log"), "utf8"), /retained stdout/);
  assert.match(await readFile(join(root, "captures", "attempt-001", "stderr.log"), "utf8"), /retained stderr/);
  assert.equal(existsSync(join(root, "captures", "attempt-002")), false);
});

test("Capture preparation failure occurs before any native process is created", async (t) => {
  const { root, retain } = await fixture(t);
  const blocked = join(root, "not-a-directory");
  await writeFile(blocked, "preserved");
  let native: ChildProcess | undefined;
  await assert.rejects(() => execCommandTemplate(process.execPath, ["-e", "console.log('must not run')"], {
    captureDir: blocked,
    admitSpawn: (start) => { native = retain(start()); return native; },
  }));
  assert.equal(native, undefined);
  assert.equal(await readFile(blocked, "utf8"), "preserved");
});

test("Denied admission never creates captures or invokes the settled observer", async (t) => {
  const { root } = await fixture(t);
  const primary = new Error("not admitted");
  await assert.rejects(() => execCommandTemplate(process.execPath, [], {
    captureDir: join(root, "captures"),
    admitSpawn: () => { throw primary; },
    onAttemptComplete: () => assert.fail("Denied attempt became settled"),
  }), (error) => error === primary);
  assert.equal(existsSync(join(root, "captures")), false);
});

test("Spawn admission cannot duplicate, skip, or substitute the managed factory", async (t) => {
  for (const mode of ["duplicate", "skip", "substitute"]) {
    const { root, retain } = await fixture(t);
    const marker = join(root, "started");
    let completed = 0;
    const message = mode === "duplicate" ? /only once/ : mode === "skip" ? /must invoke/ : /must return/;
    await assert.rejects(() => execCommandTemplate(process.execPath, ["-e", `require('node:fs').appendFileSync(${JSON.stringify(marker)},'once\\n')`], {
      retry: 3,
      admitSpawn: (start) => {
        if (mode === "skip") return {} as ChildProcess;
        retain(start());
        if (mode === "duplicate") start();
        return {} as ChildProcess;
      },
      onAttemptComplete: () => { completed++; },
    }), message);
    assert.equal(completed, mode === "skip" ? 0 : 1);
    if (mode === "skip") assert.equal(existsSync(marker), false);
    else assert.equal(await readFile(marker, "utf8"), "once\n");
  }
});

test("A retained factory expires when admission returns or throws without starting", async (t) => {
  for (const throws of [false, true]) {
    const { root, retain } = await fixture(t);
    const primary = new Error("admission closed");
    let saved: (() => ChildProcess) | undefined;
    let completed = 0;
    await assert.rejects(() => execCommandTemplate(process.execPath, ["-e", "console.log('late child must not run')"], {
      captureDir: join(root, "captures"),
      admitSpawn: (start) => { saved = start; if (throws) throw primary; return {} as ChildProcess; },
      onAttemptComplete: () => { completed++; },
    }), (error) => throws ? error === primary : /must invoke/.test(String(error)));
    assert.ok(saved);
    assert.throws(() => retain(saved!()), /admission window is closed/);
    assert.equal(completed, 0);
    assert.equal(existsSync(join(root, "captures")), false);
  }
});

test("Complete captures keep the raw stdout bytes behind the clipped memory tail", async t => {
  for (const bytes of [Buffer.from("\uFEFFHEAD🌍" + "x".repeat(2048) + "TAIL\uFFFD"), Buffer.from([0xff, ...Buffer.from("prefix-tail")])]) {
    const { root, retain } = await fixture(t);
    const result = await execCommandTemplate(process.execPath, ["-e", `const bytes=Buffer.from(${JSON.stringify([...bytes])});process.stdout.write(bytes.subarray(0,2));setTimeout(()=>process.stdout.write(bytes.subarray(2)),10)`], {
      captureDir: join(root, "captures"), captureLimitBytes: 8, admitSpawn: (start) => retain(start()),
    });
    assert.equal(result.stdoutTruncated, true);
    assert.deepEqual(await readFile(result.stdoutFile!), bytes);
  }
});

test("Capture-write failures drain both streams, retain bounded tails, and cannot replace an earlier error", async (t) => {
  const { root, retain } = await fixture(t);
  const primary = new Error("earlier admission failure");
  let receipt: Readonly<CommandTemplateExecResult> | undefined;
  await assert.rejects(() => execCommandTemplate(process.execPath, ["-e", "process.stdout.write('stdout-prefix→tail\\n');process.stderr.write('stderr-prefix→tail\\n');process.exit(7)"], {
    retry: 3, captureLimitBytes: 8, captureDir: join(root, "captures"),
    admitSpawn: (start) => {
      retain(start());
      for (const name of ["stdout", "stderr"]) {
        const file = join(root, "captures", "attempt-001", `${name}.log`);
        rmSync(file); mkdirSync(file);
      }
      throw primary;
    },
    onAttemptComplete: ({ result, nativeExitCode }) => { receipt = result; assert.equal(nativeExitCode, 7); },
  }), (error) => error === primary);
  assert.ok(receipt);
  assert.equal(receipt.stdoutCaptureIncomplete, true);
  assert.equal(receipt.stderrCaptureIncomplete, true);
  assert.equal(receipt.stdoutFile, undefined);
  assert.equal(receipt.stderrFile, undefined);
  assert.equal(receipt.stdout, "→tail\n");
  assert.equal(receipt.stderr, "→tail\n");
  assert.equal(receipt.stdoutTruncated, true);
  assert.equal(existsSync(join(root, "captures", "attempt-002")), false);
});

test("A capture-only failure preserves its error and separates observed from retained file bytes", async (t) => {
  const { root, retain } = await fixture(t);
  const first = join(root, "first-ack");
  const second = join(root, "second-ack");
  const stdout = join(root, "captures", "attempt-001", "stdout.log");
  const primary = Object.assign(new Error("injected capture append failure"), { code: "EIO" });
  const original = fs.appendFileSync;
  let writes = 0;
  fs.appendFileSync = ((path, ...args) => {
    if (String(path) === stdout) {
      writes++;
      if (writes === 2) { writeFileSync(second, ""); throw primary; }
      const result = original(path, ...args);
      writeFileSync(first, "");
      return result;
    }
    return original(path, ...args);
  }) as typeof fs.appendFileSync;
  syncBuiltinESMExports();
  let receipt: Readonly<CommandTemplateExecResult> | undefined;
  try {
    await assert.rejects(() => execCommandTemplate(process.execPath, ["-e", `const fs=require('node:fs');
      const wait=p=>new Promise(r=>{const t=setInterval(()=>{if(fs.existsSync(p)){clearInterval(t);r()}},1)});
      (async()=>{process.stdout.write('first\\n');await wait(${JSON.stringify(first)});process.stdout.write('second\\n');
      await wait(${JSON.stringify(second)});process.stdout.write('tail\\n');process.exitCode=7})()`], {
      retry: 3, captureLimitBytes: 8, captureDir: join(root, "captures"), timeout: 5000,
      admitSpawn: (start) => retain(start()),
      onAttemptComplete: ({ result, nativeExitCode }) => { receipt = result; assert.equal(nativeExitCode, 7); },
    }), (error) => error === primary);
  } finally { fs.appendFileSync = original; syncBuiltinESMExports(); }
  assert.ok(receipt);
  assert.equal(receipt.stdoutCaptureIncomplete, true);
  assert.equal(receipt.stdoutBytes, Buffer.byteLength("first\nsecond\ntail\n"));
  assert.equal(receipt.stdoutFileBytes, Buffer.byteLength("first\n"));
  assert.equal(receipt.stdoutFile, stdout);
  assert.equal(await readFile(stdout, "utf8"), "first\n");
  assert.match(receipt.stdout, /tail\n$/);
  assert.equal(writes, 2);
  assert.equal(existsSync(join(root, "captures", "attempt-002")), false);
});

test("An error on an already-live process handle is not accepted as native exit", async (t) => {
  const { root, retain } = await fixture(t);
  const primary = new Error("live process error, not exit");
  let completions = 0;
  await assert.rejects(() => execCommandTemplate(process.execPath, ["-e", "console.log('still managed');process.exit(7)"], {
    retry: 3, captureDir: join(root, "captures"),
    admitSpawn: (start) => { const child = retain(start()); child.emit("error", primary); return child; },
    onAttemptComplete: ({ result, nativeExitCode }) => {
      completions++; assert.equal(nativeExitCode, 7); assert.match(result.stdout, /still managed/);
    },
  }), (error) => error === primary);
  assert.equal(completions, 1);
});

test("Normal retries admit each attempt and spawn errors fabricate no native exit", async (t) => {
  const { root } = await fixture(t);
  const marker = join(root, "count");
  const attempts: number[] = [];
  const result = await execCommandTemplate(process.execPath, ["-e", `const fs=require('node:fs');const p=${JSON.stringify(marker)};
    const n=fs.existsSync(p)?Number(fs.readFileSync(p,'utf8'))+1:1;fs.writeFileSync(p,String(n));process.exit(n<3?7:0);`], {
    retry: 3,
    admitSpawn: (start) => start(), onAttemptComplete: ({ attempt }) => { attempts.push(attempt); },
  });
  assert.equal(result.code, 0);
  assert.deepEqual(attempts, [1, 2, 3]);
  let unknownBirth = false;
  let unknownExit = false;
  const failed = await execCommandTemplate(join(root, "missing-executable"), [], {
    admitSpawn: (start) => { const child = start(); unknownBirth = child.pid === undefined; return child; },
    onAttemptComplete: (receipt) => { unknownExit = !Object.hasOwn(receipt, "nativeExitCode"); },
  });
  assert.equal(failed.code, 1);
  assert.equal(unknownBirth, true);
  assert.equal(unknownExit, true);
});


test("Command template env validation fails closed on malformed overlays", () => {
  assert.deepEqual(assertValidCommandTemplateEnv({}), {});
  assert.deepEqual(assertValidCommandTemplateEnv({ A: "x", B: null }), { A: "x", B: null });
  assert.throws(() => assertValidCommandTemplateEnv("PATH=/x"), /plain object/);
  assert.throws(() => assertValidCommandTemplateEnv(["A=b"]), /plain object/);
  assert.throws(() => assertValidCommandTemplateEnv(null), /plain object/);
  assert.throws(() => assertValidCommandTemplateEnv({ "": "x" }), /variable name/);
  assert.throws(() => assertValidCommandTemplateEnv({ "A=B": "x" }), /variable name/);
  assert.throws(() => assertValidCommandTemplateEnv({ "A\0B": "x" }), /variable name/);
  assert.throws(
    () => assertValidCommandTemplateEnv(JSON.parse('{"__proto__":"x"}')),
    /variable name/,
  );
  assert.throws(() => assertValidCommandTemplateEnv({ NUM: 5 }), /string or null/);
  assert.throws(() => assertValidCommandTemplateEnv({ FLAG: false }), /string or null/);
});

test("Command template env refuses protected delivery lineage keys", async () => {
  for (const key of PROTECTED_DELIVERY_ENV_KEYS) {
    assert.throws(
      () => assertValidCommandTemplateEnv({ [key]: "spoof" }),
      /kernel delivery lineage/,
    );
    assert.throws(
      () => assertValidCommandTemplateEnv({ [key]: null }),
      /kernel delivery lineage/,
    );
  }
  await assert.rejects(
    () =>
      execCommandTemplate(process.execPath, ["-e", "console.log('never')"], {
        env: { PI_ACTORS_DELIVERY_OWNER_ID: "spoof" },
      }),
    /kernel delivery lineage/,
  );
});

test("Command template execution applies env overlays with null unsets", async () => {
  const previousSet = process.env.PI_ACTORS_TEST_ENV_SET;
  const previousUnset = process.env.PI_ACTORS_TEST_ENV_UNSET;
  process.env.PI_ACTORS_TEST_ENV_UNSET = "ambient";
  try {
    const script =
      "process.stdout.write(JSON.stringify({set: process.env.PI_ACTORS_TEST_ENV_SET, unset: typeof process.env.PI_ACTORS_TEST_ENV_UNSET}))";
    const result = await execCommandTemplate(process.execPath, ["-e", script], {
      env: {
        PI_ACTORS_TEST_ENV_SET: "marker-value",
        PI_ACTORS_TEST_ENV_UNSET: null,
      },
    });
    assert.equal(result.code, 0);
    assert.deepEqual(JSON.parse(result.stdout), {
      set: "marker-value",
      unset: "undefined",
    });
  } finally {
    if (previousSet === undefined) delete process.env.PI_ACTORS_TEST_ENV_SET;
    else process.env.PI_ACTORS_TEST_ENV_SET = previousSet;
    if (previousUnset === undefined) delete process.env.PI_ACTORS_TEST_ENV_UNSET;
    else process.env.PI_ACTORS_TEST_ENV_UNSET = previousUnset;
  }
});

test("Command template env overlays mark secret-touching values, not null unsets", () => {
  assert.deepEqual(
    getCommandTemplateRiskLabels({
      template: "node --version",
      env: { OPENAI_API_KEY: "sk-literal-value" },
    }),
    ["risk.secret_touching"],
  );
  assert.deepEqual(
    getCommandTemplateRiskLabels({
      template: "node --version",
      env: { OPENAI_API_KEY: null },
    }),
    [],
  );
  assert.deepEqual(
    getCommandTemplateRiskLabels({
      template: "node --version",
      env: { CI: "1", NO_COLOR: "1" },
    }),
    [],
  );
});

test("Command template execution feeds large UTF-8 CRLF stdin beyond argv limits", async () => {
  const line = "\u{1F30D} stdin payload line for declarative transport";
  const stdin = `${line}\r\n`.repeat(3000);
  assert.ok(Buffer.byteLength(stdin) > 128 * 1024);
  const script = `
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => {
      const buf = Buffer.concat(chunks);
      let crlf = 0;
      for (let i = 0; i + 1 < buf.length; i += 1)
        if (buf[i] === 13 && buf[i + 1] === 10) crlf += 1;
      process.stdout.write(JSON.stringify({ bytes: buf.length, crlf }));
    });
  `;
  const result = await execCommandTemplate(process.execPath, ["-e", script], {
    stdin,
  });
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout), {
    bytes: Buffer.byteLength(stdin),
    crlf: 3000,
  });
});

test("Command template profiles validate declarative actor metadata fail closed", () => {
  const valid = {
    kind: "external_harness",
    harness: "antigravity",
    binary: "agy",
    harness_version: "1.5.27",
    model: "gemini-4-neon-high",
    reasoning: "high",
    capabilities: ["research", "execution"],
    isolation: "sandbox",
    auth_mode: "native",
    check_command: "agy usage --output-format json",
  };
  assert.deepEqual(assertValidCommandTemplateProfile(valid), valid);
  assert.deepEqual(
    assertValidCommandTemplateProfile({ kind: "builtin", harness: "pi" }),
    { kind: "builtin", harness: "pi" },
  );
  for (const [label, value] of [
    ["non-object", "profile"],
    ["array", [{ kind: "builtin", harness: "pi" }]],
    ["unknown key", { kind: "builtin", harness: "pi", extra: 1 }],
    ["invalid kind", { kind: "daemon", harness: "pi" }],
    ["missing kind", { harness: "pi" }],
    ["empty harness", { kind: "builtin", harness: " " }],
    ["non-string harness", { kind: "builtin", harness: 7 }],
    ["empty binary", { kind: "builtin", harness: "pi", binary: "" }],
    ["empty model", { kind: "builtin", harness: "pi", model: " \t" }],
    ["empty capabilities", { kind: "builtin", harness: "pi", capabilities: [] }],
    ["non-string capabilities", { kind: "builtin", harness: "pi", capabilities: ["ok", 1] }],
    ["invalid auth_mode", { kind: "external_harness", harness: "pi", auth_mode: "api_key" }],
  ] as const) {
    assert.throws(() => assertValidCommandTemplateProfile(value), Error, label);
  }
});

test("Command template external-harness profiles add network and external side-effect risk", () => {
  const profile = { kind: "external_harness" as const, harness: "antigravity" };
  // The canonical label order keeps external_side_effect ahead of network.
  assert.deepEqual(
    getCommandTemplateRiskLabels({ profile, template: "echo ok" }),
    ["risk.external_side_effect", "risk.network"],
  );
  const nested = {
    profile: { kind: "builtin" as const, harness: "pi" },
    template: [{ profile, template: "agy --prompt {task}" }],
  };
  assert.deepEqual(getCommandTemplateRiskLabels(nested), [
    "risk.external_side_effect",
    "risk.network",
  ]);
  assert.deepEqual(getCommandTemplateRiskLabels("echo ok"), []);
});

test("Command template profiles validate supports_tools_allowlist and fail closed on unsupported non-empty tools", () => {
  const noTools = assertValidCommandTemplateProfile({
    kind: "external_harness",
    harness: "antigravity",
    supports_tools_allowlist: false,
  });
  assert.equal(noTools.supports_tools_allowlist, false);
  assert.throws(
    () =>
      assertValidCommandTemplateProfile({
        kind: "external_harness",
        harness: "antigravity",
        supports_tools_allowlist: "no",
      }),
    /supports_tools_allowlist must be a boolean/,
  );
  assert.doesNotThrow(() =>
    assertProfileToolsAllowlistSupported(noTools, { tools: "" }, "ext-sandbox"),
  );
  assert.doesNotThrow(() =>
    assertProfileToolsAllowlistSupported(noTools, {}, "ext-sandbox"),
  );
  assert.throws(
    () =>
      assertProfileToolsAllowlistSupported(
        noTools,
        { tools: "read,grep" },
        "ext-sandbox",
      ),
    /does not support a tools allowlist/,
  );
  const withTools = assertValidCommandTemplateProfile({
    kind: "builtin",
    harness: "pi",
    supports_tools_allowlist: true,
  });
  assert.doesNotThrow(() =>
    assertProfileToolsAllowlistSupported(withTools, { tools: "read" }, "pi"),
  );
});

});
