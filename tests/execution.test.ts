/**
 * Registered tool execution regression tests
 * Covers command-template execution payloads, command expansion, and failure propagation
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  execCommandTemplate,
  type CommandTemplateResultExtract,
} from "../lib/command-templates.ts";
import { executeRegisteredTool } from "../lib/execution.ts";
import * as Limits from "../lib/limits.ts";
import type { RegisteredTool } from "../lib/config.ts";
import {
  createActiveSkillRecipeContext,
  readResolvedRecipeConfig,
} from "../lib/recipes-references.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const nativeWorkRoot = resolve("/work");

function normalizeWorkCommand(command: string): string {
  if (command === nativeWorkRoot) return "/work";
  if (command.startsWith(`${nativeWorkRoot}${sep}`)) {
    return `/work/${command.slice(nativeWorkRoot.length + 1).replaceAll(sep, "/")}`;
  }
  return command;
}

function normalizeWorkCommandLine(command: string): string {
  const quoted = command.match(/^'([^']+)'(.*)$/s);
  if (quoted) return `${normalizeWorkCommand(quoted[1])}${quoted[2]}`;
  const separator = command.indexOf(" ");
  if (separator < 0) return normalizeWorkCommand(command);
  return `${normalizeWorkCommand(command.slice(0, separator))}${command.slice(separator)}`;
}

const tool: RegisteredTool = {
  name: "transcribe",
  description: "Transcribe audio",
  template: "~/bin/transcribe {file} {lang}",
  args: ["file", "lang"],
  defaults: { lang: "ru" },
};

test("Registered tool execution expands command and returns formatted payload", async () => {
  const calls: Array<{
    command: string;
    args: string[];
    retry?: number;
    timeout?: number;
  }> = [];
  const result = await executeRegisteredTool(
    tool,
    { file: "/tmp/a b.ogg" },
    async (command, args, options) => {
      calls.push({
        command,
        args,
        retry: options?.retry,
        timeout: options?.timeout,
      });
      return { stdout: "text", stderr: "", code: 0, killed: false };
    },
    "/work",
  );
  assert.deepEqual(calls, [
    {
      command: join(homedir(), "bin/transcribe"),
      args: ["/tmp/a b.ogg", "ru"],
      retry: undefined,
      timeout: undefined,
    },
  ]);
  assert.deepEqual(result.content, [{ type: "text", text: "\ntext" }]);
  assert.equal(result.details.tool, "transcribe");
  assert.equal(
    result.details.command,
    `${process.platform === "win32" ? `'${join(homedir(), "bin/transcribe")}'` : join(homedir(), "bin/transcribe")} '/tmp/a b.ogg' ru`,
  );
  assert.equal(result.details.truncated, false);
});

test("Registered tool execution requires an exact review evidence marker line", async () => {
  const reviewTool: RegisteredTool = {
    ...tool,
    template: {
      accept_output: "review_evidence",
      template: "./review",
    },
  };
  for (const stdout of [
    "ACTOR_REVIEW_RESULT_BOGUS\nreport",
    "prefix ACTOR_REVIEW_RESULT\nreport",
    "report\nACTOR_REVIEW_RESULT",
  ]) {
    await assert.rejects(
      executeRegisteredTool(
        reviewTool,
        {},
        async () => ({ stdout, stderr: "", code: 0, killed: false }),
        "/work",
      ),
      /review evidence rejected: missing ACTOR_REVIEW_RESULT marker/,
    );
  }
  const accepted = await executeRegisteredTool(
    reviewTool,
    {},
    async () => ({
      stdout: "\n  \n ACTOR_REVIEW_RESULT \nreport",
      stderr: "",
      code: 0,
      killed: false,
    }),
    "/work",
  );
  assert.match(accepted.content[0].text, /ACTOR_REVIEW_RESULT/);
});

test("Registered tool execution accepts large marked evidence from the complete capture", async () => {
  const bytes = 1_100_000;
  const result = await executeRegisteredTool(
    {
      ...tool,
      template: {
        accept_output: "review_evidence",
        template: `${process.execPath} -e "process.stdout.write(['ACTOR_REVIEW_RESULT','X'.repeat(${bytes})].join(String.fromCharCode(10)))"`,
      },
    },
    {},
    (command, args, options) =>
      execCommandTemplate(command, args, {
        ...options,
        captureLimitBytes: 128,
      }),
    process.cwd(),
  );
  assert.equal(result.details.code, 0);
  assert.equal(result.details.stdoutTruncated, true);
  assert.equal(result.details.stdoutBytes, bytes + 20);
  assert.equal(result.content[0].text.length < 256, true);
  assert.doesNotMatch(result.content[0].text, /ACTOR_REVIEW_RESULT/);
});

test("Registered tool execution passes actor recipe context to leaves", async () => {
  const contexts: unknown[] = [];
  await executeRegisteredTool(
    {
      name: "recipe_context_tool",
      description: "Run with actor context",
      template: {
        actorRecipeContext: { name: "entry", file: "/recipes/entry.json" },
        template: [
          "echo entry",
          {
            actorRecipeContext: { name: "child", file: "/recipes/child.json" },
            template: "echo child",
          },
        ],
      },
      args: [],
      defaults: {},
    },
    {},
    async (_command, _args, options) => {
      contexts.push(options?.actorRecipeContext);
      return { stdout: "ok", stderr: "", code: 0, killed: false };
    },
    "/work",
  );
  assert.deepEqual(contexts, [
    { name: "entry", file: "/recipes/entry.json" },
    { name: "child", file: "/recipes/child.json" },
  ]);
});

test("Registered tool execution normalizes typed runtime values", async () => {
  const calls: string[][] = [];
  await executeRegisteredTool(
    {
      name: "check_tool",
      description: "Run checker",
      template: "check {request_timeout} {speed} {dry_run} {mode}",
      args: ["request_timeout", "speed", "dry_run", "mode"],
      defaults: {},
      argTypes: {
        dry_run: { kind: "bool" },
        speed: { kind: "number" },
        mode: { kind: "enum", values: ["check", "fix"] },
        request_timeout: { kind: "int" },
      },
    },
    { request_timeout: 60, speed: 1.5, dry_run: false, mode: "fix" },
    async (_command, args) => {
      calls.push(args);
      return { stdout: "ok", stderr: "", code: 0, killed: false };
    },
    "/work",
  );
  assert.deepEqual(calls, [["60", "1.5", "false", "fix"]]);
});

test("Registered tool execution lets runtime values override inherited default references", async () => {
  const calls: string[][] = [];
  await executeRegisteredTool(
    {
      ...tool,
      template: {
        defaults: { file: "default.txt" },
        template: [
          {
            defaults: { target: "{file}" },
            template: "tail {target}",
          },
        ],
      },
    },
    { file: "/tmp/events.jsonl" },
    async (_command, args) => {
      calls.push(args);
      return { stdout: "ok", stderr: "", code: 0, killed: false };
    },
    "/work",
  );
  assert.deepEqual(calls, [["/tmp/events.jsonl"]]);
});

test("Registered tool execution runs template sequences with previous stdout as stdin", async () => {
  const calls: Array<{
    command: string;
    args: string[];
    stdin?: string;
    retry?: number;
    timeout?: number;
  }> = [];
  const result = await executeRegisteredTool(
    {
      ...tool,
      template: [
        "./first {file}",
        { template: "./second {lang=ru}", timeout: 123 },
      ],
    },
    { file: "/tmp/a.ogg" },
    async (command, args, options) => {
      command = normalizeWorkCommand(command);
      calls.push({
        command,
        args,
        stdin: options?.stdin,
        retry: options?.retry,
        timeout: options?.timeout,
      });
      return {
        stdout: command.endsWith("first") ? "first out" : "second out",
        stderr: "",
        code: 0,
        killed: false,
      };
    },
    "/work",
  );
  assert.deepEqual(calls, [
    {
      command: "/work/first",
      args: ["/tmp/a.ogg"],
      stdin: undefined,
      retry: undefined,
      timeout: undefined,
    },
    {
      command: "/work/second",
      args: ["ru"],
      stdin: "first out",
      retry: undefined,
      timeout: 123,
    },
  ]);
  assert.deepEqual(result.content, [{ type: "text", text: "\nsecond out" }]);
});

test("Registered tool execution exposes final spill metadata", async () => {
  const result = await executeRegisteredTool(
    { ...tool, template: "./noisy" },
    {},
    async () => ({
      stdout: "tail",
      stderr: "warn",
      code: 0,
      killed: false,
      stdoutBytes: 4096,
      stderrBytes: 4,
      stdoutFile: "/tmp/noisy-stdout.log",
      stdoutTruncated: true,
    }),
    "/work",
  );
  assert.equal(result.details.stdoutBytes, 4096);
  assert.equal(result.details.stdoutCapturedBytes, 4);
  assert.equal(result.details.stdoutTruncated, true);
  assert.equal(result.details.fullOutputPath, "/tmp/noisy-stdout.log");
});

test("Registered tool execution rejects truncated pipeline stdin", async () => {
  const calls: string[] = [];
  await assert.rejects(
    executeRegisteredTool(
      { ...tool, template: ["./noisy", "./consumer"] },
      {},
      async (command) => {
        calls.push(normalizeWorkCommand(command));
        return {
          stdout: "tail",
          stderr: "",
          code: 0,
          killed: false,
          stdoutBytes: 4096,
          stdoutFile: "/tmp/noisy-stdout.log",
          stdoutTruncated: true,
        };
      },
      "/work",
    ),
    /incomplete pipeline stdin.*capture path unreadable: \/tmp\/noisy-stdout\.log/,
  );
  assert.deepEqual(calls, ["/work/noisy"]);
});

test("Registered tool execution delivers complete spilled sequential stdout downstream", async () => {
  const bytes = 1_100_000;
  const noisy = `${process.execPath} -e "process.stdout.write('Y'.repeat(${bytes}))"`;
  const consumer = `${process.execPath} -e "let n=0;process.stdin.on('data',d=>n+=d.length);process.stdin.on('end',()=>console.log('BYTE_COUNT='+n))"`;
  const result = await executeRegisteredTool(
    { ...tool, template: [noisy, consumer] },
    {},
    (command, args, options) =>
      execCommandTemplate(command, args, {
        ...options,
        captureLimitBytes: 128,
      }),
    process.cwd(),
  );
  assert.match(result.content[0].text, new RegExp(`BYTE_COUNT=${bytes}`));
  assert.equal(result.details.stdoutTruncated, undefined);
  assert.equal(result.content[0].text.length < 256, true);
});

test("Registered tool execution skips nodes when when guard is false", async () => {
  const calls: string[] = [];
  const result = await executeRegisteredTool(
    {
      ...tool,
      template: [
        "first",
        { when: "enabled", template: "skip" },
        { when: "!enabled", template: "fallback" },
        "last",
      ],
    },
    { enabled: false },
    async (command, _args, options) => {
      calls.push(`${command}:${options?.stdin ?? ""}`);
      return { stdout: command, stderr: "", code: 0, killed: false };
    },
    "/work",
  );
  assert.deepEqual(calls, ["first:", "fallback:first", "last:fallback"]);
  assert.deepEqual(result.content, [{ type: "text", text: "\nlast" }]);
});

test("Registered tool execution keeps stdin and results across skipped when branches", async () => {
  const calls: Array<{ command: string; stdin: string | undefined }> = [];
  const result = await executeRegisteredTool(
    {
      ...tool,
      args: [],
      defaults: {},
      template: {
        defaults: { profile: "agy" },
        template: [
          { when: "profile == pi", template: "pi-branch" },
          { when: "{profile} == agy", template: "agy-branch" },
          { when: "profile != agy", template: "never" },
        ],
      },
    },
    {},
    async (command, _args, options) => {
      calls.push({ command, stdin: options?.stdin });
      return { stdout: `${command}-output`, stderr: "", code: 0, killed: false };
    },
    "/work",
  );
  // The skipped first step produced no stdin and the skipped last step left the answer alone.
  assert.deepEqual(calls, [{ command: "agy-branch", stdin: undefined }]);
  assert.deepEqual(result.content, [{ type: "text", text: "\nagy-branch-output" }]);
  assert.equal(result.details.command, "agy-branch");
  assert.equal(result.details.code, 0);
});

test("Registered tool execution reports a fully skipped when sequence as empty success", async () => {
  const result = await executeRegisteredTool(
    {
      ...tool,
      args: [],
      defaults: {},
      template: {
        defaults: { profile: "pi" },
        template: [
          { when: "profile == agy", template: "agy-branch" },
          { when: "profile != pi", template: "other-branch" },
        ],
      },
    },
    {},
    async () => {
      throw new Error("no command may run");
    },
    "/work",
  );
  assert.equal(result.details.code, 0);
  assert.deepEqual(result.content, [{ type: "text", text: "\n(no output)" }]);
});

test("Registered tool execution extracts a declared JSON envelope final answer", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-actors-extract-json-"));
  try {
    const script = join(root, "agy.mjs");
    writeFileSync(
      script,
      'process.stdout.write(JSON.stringify({ status: "SUCCESS", response: "CLEAN ANSWER", usage: { total_tokens: 7 } }));',
    );
    const result = await executeRegisteredTool(
      {
        ...tool,
        args: [],
        defaults: {},
        template: {
          result_extract: {
            from: "stdout",
            format: "json",
            ok_values: ["SUCCESS"],
            status_path: "status",
            text_path: "response",
          },
          template: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`,
        },
      },
      {},
      (command, args, options) =>
        execCommandTemplate(command, args, {
          ...options,
          captureDir: root,
          captureName: "step-1",
        }),
      root,
    );
    assert.deepEqual(result.content, [{ type: "text", text: "\nCLEAN ANSWER" }]);
    assert.equal(result.details.stdoutBytes, Buffer.byteLength("CLEAN ANSWER"));
    assert.equal(result.details.code, 0);
    // The raw stream keeps its usage envelope next to the clean answer.
    assert.match(
      readFileSync(join(root, "step-1.stdout.txt"), "utf8"),
      /"status":"SUCCESS"/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Registered tool execution fails closed on declared result_extract errors", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-actors-extract-errors-"));
  const envelope = (value: unknown) =>
    `process.stdout.write(${JSON.stringify(JSON.stringify(value))});`;
  try {
    const cases: Array<{
      body: string;
      extract: CommandTemplateResultExtract;
      message: RegExp;
      name: string;
      reason: string;
    }> = [
      {
        body: envelope({ response: "partial", status: "TIMEOUT" }),
        extract: {
          from: "stdout",
          format: "json",
          ok_values: ["SUCCESS"],
          status_path: "status",
          text_path: "response",
        },
        message: /status "TIMEOUT" is not in ok_values/,
        name: "status",
        reason: "result_extract_status",
      },
      {
        body: envelope({ is_error: true, result: "partial" }),
        extract: {
          error_path: "is_error",
          format: "json",
          from: "stdout",
          text_path: "result",
        },
        message: /error_path "is_error" reported true/,
        name: "error-flag",
        reason: "result_extract_error",
      },
      {
        body: envelope({ error: "quota exhausted", result: "partial" }),
        extract: {
          error_path: "error",
          format: "json",
          from: "stdout",
          text_path: "result",
        },
        message: /"quota exhausted"/,
        name: "error-text",
        reason: "result_extract_error",
      },
      {
        body: 'process.stdout.write("not json");',
        extract: { format: "json", from: "stdout", text_path: "response" },
        message: /JSON output is malformed/,
        name: "malformed",
        reason: "result_extract_failed",
      },
      {
        body: envelope(["answer"]),
        extract: { format: "json", from: "stdout", text_path: "0" },
        message: /JSON output is not an object/,
        name: "array",
        reason: "result_extract_failed",
      },
      {
        body: envelope({ response: { nested: 1 } }),
        extract: { format: "json", from: "stdout", text_path: "response" },
        message: /text_path "response" did not resolve to a string/,
        name: "text-path",
        reason: "result_extract_failed",
      },
    ];
    for (const item of cases) {
      const script = join(root, `${item.name}.mjs`);
      writeFileSync(script, item.body);
      await assert.rejects(
        () =>
          executeRegisteredTool(
            {
              ...tool,
              args: [],
              defaults: {},
              template: {
                result_extract: item.extract,
                template: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`,
              },
            },
            {},
            (command, args, options) => execCommandTemplate(command, args, options),
            root,
          ),
        (error: unknown) => {
          const failure = error as Error & {
            details?: { code?: number; failureReason?: string };
          };
          assert.equal(failure.details?.code, 1, item.name);
          assert.equal(failure.details?.failureReason, item.reason, item.name);
          assert.match(failure.message, item.message, item.name);
          return true;
        },
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Registered tool execution fails closed for single-active when-dispatched root branches and multi-branch result_extract errors", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-actors-when-fail-closed-"));
  try {
    // A multi-branch when-dispatched root sequence where only one branch executes fails closed even without explicit failure: "root".
    await assert.rejects(
      () =>
        executeRegisteredTool(
          {
            ...tool,
            args: ["profile"],
            defaults: {},
            template: [
              { label: "pi", when: "profile == pi", template: "pi-branch" },
              { label: "agy", when: "profile == agy", template: "agy-branch" },
              { label: "glm", when: "profile == glm", template: "glm-branch" },
            ],
          },
          { profile: "agy" },
          async () => ({
            code: 1,
            killed: false,
            stderr: "429 usage limit reached",
            stdout: "",
          }),
          root,
        ),
      (error: any) => {
        assert.equal(error.details.code, 1);
        assert.match(error.message, /429 usage limit reached/);
        assert.equal(error.details.nonCriticalFailures, undefined);
        return true;
      },
    );

    // Explicit failure: "continue" on the branch still preserves fail-open behavior.
    const optedIn = await executeRegisteredTool(
      {
        ...tool,
        args: ["profile"],
        defaults: {},
        template: [
          { label: "pi", when: "profile == pi", template: "pi-branch" },
          {
            failure: "continue",
            label: "agy",
            when: "profile == agy",
            template: "agy-branch",
          },
        ],
      },
      { profile: "agy" },
      async () => ({
        code: 1,
        killed: false,
        stderr: "soft failure",
        stdout: "",
      }),
      root,
    );
    assert.equal(optedIn.details.code, 0);
    assert.equal(optedIn.details.nonCriticalFailures?.length, 1);

    // A result_extract failure in a multi-step sequence fails closed by default even when a later step would run.
    const timeoutScript = join(root, "timeout.mjs");
    writeFileSync(
      timeoutScript,
      'process.stdout.write(JSON.stringify({ status: "TIMEOUT", response: "partial" }));',
    );
    const executedCommands: string[] = [];
    await assert.rejects(
      () =>
        executeRegisteredTool(
          {
            ...tool,
            args: [],
            defaults: {},
            template: [
              {
                label: "agy",
                result_extract: {
                  format: "json",
                  from: "stdout",
                  ok_values: ["SUCCESS"],
                  status_path: "status",
                  text_path: "response",
                },
                template: `${JSON.stringify(process.execPath)} ${JSON.stringify(timeoutScript)}`,
              },
              {
                label: "after",
                template: `${JSON.stringify(process.execPath)} -e "process.stdout.write('should-not-run')"`,
              },
            ],
          },
          {},
          (command, args, options) => {
            executedCommands.push(command);
            return execCommandTemplate(command, args, options);
          },
          root,
        ),
      (error: any) => {
        assert.equal(error.details.code, 1);
        assert.equal(error.details.failureReason, "result_extract_status");
        assert.match(error.message, /status "TIMEOUT" is not in ok_values/);
        return true;
      },
    );
    assert.equal(executedCommands.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Registered tool execution extracts a declared result file", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-actors-extract-file-"));
  try {
    writeFileSync(join(root, "final.md"), "# Final\nclean file answer\n");
    const result = await executeRegisteredTool(
      {
        ...tool,
        args: [],
        defaults: {},
        template: {
          result_extract: { format: "text", from: "file", path: "{answer_file}" },
          template: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
        },
      },
      { answer_file: join(root, "final.md") },
      (command, args, options) => execCommandTemplate(command, args, options),
      root,
    );
    assert.deepEqual(result.content, [
      { type: "text", text: "\n# Final\nclean file answer" },
    ]);
    assert.equal(result.details.stdoutBytes, Buffer.byteLength("# Final\nclean file answer\n"));
    const relative = await executeRegisteredTool(
      {
        ...tool,
        args: [],
        defaults: {},
        template: {
          result_extract: { from: "file", path: "final.md" },
          template: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
        },
      },
      {},
      (command, args, options) => execCommandTemplate(command, args, options),
      root,
    );
    assert.deepEqual(relative.content, result.content);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Registered tool execution fails closed on unusable declared result files", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-actors-extract-file-errors-"));
  try {
    writeFileSync(join(root, "final.md"), "answer");
    writeFileSync(join(root, "invalid-utf8.txt"), Buffer.from([0xff, 0xfe, 0xfd]));
    const symlinked = join(root, "linked.md");
    if (process.platform !== "win32") symlinkSync(join(root, "final.md"), symlinked);
    const cases = [
      { message: /file is missing or unreadable/, path: join(root, "absent.md") },
      { message: /not a regular file/, path: root },
      ...(process.platform === "win32"
        ? []
        : [{ message: /not a regular file/, path: symlinked }]),
      { message: /not valid UTF-8/, path: join(root, "invalid-utf8.txt") },
    ];
    for (const item of cases) {
      await assert.rejects(
        () =>
          executeRegisteredTool(
            {
              ...tool,
              args: [],
              defaults: {},
              template: {
                result_extract: { from: "file", path: item.path },
                template: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
              },
            },
            {},
            (command, args, options) => execCommandTemplate(command, args, options),
            root,
          ),
        (error: unknown) => {
          const failure = error as Error & {
            details?: { code?: number; failureReason?: string };
          };
          assert.equal(failure.details?.code, 1);
          assert.equal(failure.details?.failureReason, "result_extract_failed");
          assert.match(failure.message, item.message);
          return true;
        },
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Registered tool execution runs nested object template values", async () => {
  const calls: string[][] = [];
  await executeRegisteredTool(
    {
      ...tool,
      template: {
        defaults: { message: "hello" },
        template: {
          defaults: { text: "{message}" },
          template: "echo {text}",
        },
      },
    },
    {},
    async (_command, args) => {
      calls.push(args);
      return { stdout: "ok", stderr: "", code: 0, killed: false };
    },
    "/work",
  );
  assert.deepEqual(calls, [["hello"]]);
});

test("Registered tool execution repeats nested object template nodes", async () => {
  const calls: string[][] = [];
  await executeRegisteredTool(
    {
      ...tool,
      template: {
        repeat: "{items.length}",
        template: {
          defaults: { item: "{items[index]}" },
          template: "echo {item}",
        },
      },
    },
    { items: ["left", "right"] },
    async (_command, args) => {
      calls.push(args);
      return { stdout: "ok", stderr: "", code: 0, killed: false };
    },
    "/work",
  );
  assert.deepEqual(calls, [["left"], ["right"]]);
});

test("Registered tool execution repeats template nodes", async () => {
  const result = await executeRegisteredTool(
    {
      name: "repeat",
      description: "repeat test",
      args: [],
      defaults: {},
      template: {
        parallel: true,
        repeat: 3,
        template: `${process.execPath} -e "console.log(process.argv[1])" page{_(index+1)}-of-{repeat}`,
      },
    },
    {},
    async (_command, args) => ({
      stdout: `${args.at(-1)}\n`,
      stderr: "",
      code: 0,
      killed: false,
    }),
    process.cwd(),
  );
  const text = result.content[0].text;
  assert.match(text, /page01-of-3/);
  assert.match(text, /page02-of-3/);
  assert.match(text, /page03-of-3/);
  assert.equal(result.details.branches?.length, 3);
});

test("Registered tool execution rejects excessive parallel fanout", async () => {
  const cfg: RegisteredTool = {
    args: [],
    defaults: {},
    description: "fanout cap test",
    name: "fanout-cap",
    template: {
      parallel: true,
      repeat: 65,
      template: `${process.execPath} -e "console.log('x')"`,
    },
  };
  await assert.rejects(
    () =>
      executeRegisteredTool(
        cfg,
        {},
        async () => ({
          code: 0,
          killed: false,
          stderr: "",
          stdout: "",
        }),
        process.cwd(),
      ),
    /parallel fanout 65 exceeds limit 64/,
  );
});

test("Registered tool execution repeats template nodes from array length", async () => {
  const result = await executeRegisteredTool(
    {
      name: "prompt_fanout",
      description: "prompt fanout",
      args: ["prompts"],
      defaults: {},
      argTypes: { prompts: { kind: "array" } },
      template: {
        parallel: true,
        repeat: "{prompts.length}",
        template: "subagent {prompts[index]}",
      },
    },
    { prompts: ["left", "right", "third"] },
    async (_command, args) => ({
      stdout: `${args[0]}\n`,
      stderr: "",
      code: 0,
      killed: false,
    }),
    process.cwd(),
  );
  const text = result.content[0].text;
  assert.match(text, /left/);
  assert.match(text, /right/);
  assert.match(text, /third/);
  assert.equal(result.details.branches?.length, 3);
});

test("Registered tool execution runs nested parallel template nodes", async () => {
  const calls: Array<{ command: string; stdin?: string }> = [];
  const result = await executeRegisteredTool(
    {
      ...tool,
      template: [
        "./prepare {file}",
        {
          parallel: true,
          template: [
            { label: "gpt", timeout: 120000, template: "./review-gpt {file}" },
            {
              label: "kimi",
              timeout: 120000,
              template: "./review-kimi {file}",
            },
          ],
        },
        "./merge {file}",
      ],
    },
    { file: "/tmp/a.ogg" },
    async (command, _args, options) => {
      command = normalizeWorkCommand(command);
      calls.push({ command, stdin: options?.stdin });
      if (command.endsWith("prepare"))
        return { stdout: "prepared", stderr: "", code: 0, killed: false };
      if (command.endsWith("review-gpt"))
        return { stdout: "gpt", stderr: "", code: 0, killed: false };
      if (command.endsWith("review-kimi"))
        return { stdout: "kimi", stderr: "", code: 0, killed: false };
      return {
        stdout: `merged:\n${options?.stdin}`,
        stderr: "",
        code: 0,
        killed: false,
      };
    },
    "/work",
  );
  assert.deepEqual(calls, [
    { command: "/work/prepare", stdin: undefined },
    { command: "/work/review-gpt", stdin: "prepared" },
    { command: "/work/review-kimi", stdin: "prepared" },
    {
      command: "/work/merge",
      stdin:
        "--- branch: gpt status: done ---\ngpt\n--- branch: kimi status: done ---\nkimi",
    },
  ]);
  assert.deepEqual(result.content, [
    {
      type: "text",
      text: "\nmerged:\n--- branch: gpt status: done ---\ngpt\n--- branch: kimi status: done ---\nkimi",
    },
  ]);
  assert.deepEqual(result.details.softQuorum, {
    coverage: 1,
    degraded: false,
    done: 2,
    expected: 2,
    failed: 0,
    usable: true,
  });
});

test("Registered tool execution caps parallel branch concurrency", async () => {
  let active = 0;
  let maxActive = 0;
  await executeRegisteredTool(
    {
      ...tool,
      template: {
        parallel: true,
        concurrency: 2,
        repeat: 5,
        template: "./branch {index}",
      },
    },
    {},
    async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      return { stdout: "ok", stderr: "", code: 0, killed: false };
    },
    "/work",
  );
  assert.equal(maxActive, 2);
});

test("Registered tool execution delivers complete spilled parallel stdout downstream", async () => {
  const bytes = 1_100_000;
  const noisy = `${process.execPath} -e "process.stdout.write('X'.repeat(${bytes}))"`;
  const consumer = `${process.execPath} -e "let n=0;process.stdin.on('data',d=>n+=d.filter(b=>b===88).length);process.stdin.on('end',()=>console.log('X_COUNT='+n))"`;
  const result = await executeRegisteredTool(
    {
      ...tool,
      template: [
        {
          parallel: true,
          template: [noisy, noisy],
        },
        consumer,
      ],
    },
    {},
    (command, args, options) =>
      execCommandTemplate(command, args, {
        ...options,
        captureLimitBytes: 128,
      }),
    process.cwd(),
  );
  assert.match(result.content[0].text, new RegExp(`X_COUNT=${bytes * 2}`));
  assert.equal(result.details.branches?.length, 2);
  assert.equal(
    result.details.branches?.every(
      (branch) => branch.stdoutTruncated && branch.stdoutBytes === bytes,
    ),
    true,
  );
  assert.equal(result.details.stdoutTruncated, undefined);
});

test("Registered tool execution reports degraded soft quorum without aborting", async () => {
  const result = await executeRegisteredTool(
    {
      ...tool,
      template: [
        {
          parallel: true,
          template: [
            { label: "ok", timeout: 120000, template: "./ok {file}" },
            { label: "bad", timeout: 120000, template: "./bad {file}" },
          ],
        },
        "./merge {file}",
      ],
    },
    { file: "/tmp/a.ogg" },
    async (command, _args, options) => {
      if (command.endsWith("bad"))
        return {
          stdout: "",
          stderr: "provider balance exhausted",
          code: 1,
          killed: false,
        };
      if (command.endsWith("merge"))
        return {
          stdout: String(options?.stdin),
          stderr: "",
          code: 0,
          killed: false,
        };
      return { stdout: "ok output", stderr: "", code: 0, killed: false };
    },
    "/work",
  );
  assert.match(result.content[0].text, /branch: bad status: failed/);
  assert.deepEqual(result.details.softQuorum, {
    coverage: 0.5,
    degraded: true,
    done: 1,
    expected: 2,
    failed: 1,
    usable: true,
  });
});

test("Registered tool execution fails branch fanout when every branch is unusable", async () => {
  await assert.rejects(
    () =>
      executeRegisteredTool(
        {
          ...tool,
          template: [
            {
              failure: "branch",
              parallel: true,
              template: [
                { label: "empty", template: "./empty {file}" },
                { label: "bad", template: "./bad {file}" },
              ],
            },
          ],
        },
        { file: "/tmp/a.ogg" },
        async (command) => {
          if (command.endsWith("bad"))
            return { stdout: "", stderr: "boom", code: 1, killed: false };
          return { stdout: "", stderr: "", code: 0, killed: false };
        },
        "/work",
      ),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /all parallel branches failed or produced empty output/);
      const details = (error as Error & { details?: any }).details;
      assert.equal(details?.failureReason, "all_branches_unusable");
      assert.deepEqual(details?.softQuorum, {
        coverage: 0.5,
        degraded: true,
        done: 1,
        expected: 2,
        failed: 1,
        usable: false,
      });
      const empty = details?.branches?.find((branch: any) => branch.label === "empty");
      const bad = details?.branches?.find((branch: any) => branch.label === "bad");
      assert.equal(empty?.failureReason, "empty_output");
      assert.equal(empty?.stdoutBytes, 0);
      assert.equal(empty?.stderrBytes, 0);
      assert.equal(bad?.failureReason, "nonzero_exit");
      assert.equal(bad?.stderrBytes, Buffer.byteLength("boom"));
      return true;
    },
  );
});

function composedTool(file: string, root: string): RegisteredTool {
  const skillContext = createActiveSkillRecipeContext(["actors", "swarm", "project-work"].map(name => ({
    name, baseDir: join(__dirname, "..", "skills", name),
  })));
  const recipe = readResolvedRecipeConfig(join(__dirname, "..", "skills", file + ".json"), [], {
    skillContext, recipeRoot: root, includeActorRecipeContext: true,
  })!;
  return { ...tool, template: recipe.template, defaults: recipe.defaults as Record<string, string>, args: recipe.args ?? [] };
}

test("Profile voting binds each member, keeps synthesis separate and rejects invalid lists before dispatch", async t => {
  const root = mkdtempSync(join(tmpdir(), "vote-profiles-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  writeFileSync(join(root, "subagent.json"), JSON.stringify({
    imports: { pi: "swarm/harness-pi" },
    args: ["profile:enum(a,b)=a", "prompt:string", "tools:string=", "cwd:path=."],
    template: ["a", "b"].map(id => ({
      name: "pi", when: "profile == " + id, failure: "branch",
      values: { model: "test/" + id, thinking: "high", tools: "{tools}", prompt: "{prompt}" },
    })),
  }));
  for (const name of ["quorum-review", "subagent-quorum"]) {
    const cfg = composedTool("swarm/recipes/" + name, root);
    const calls: string[] = [];
    const run = (values: Record<string, unknown>) => executeRegisteredTool(cfg,
      { prompt: "vote now", current_model: "outer/model", current_thinking: "low", ...values },
      async (_, args) => {
        calls.push(args[args.indexOf("--model") + 1]);
        return { code: 0, stdout: "ACTOR_REVIEW_RESULT\nok", stderr: "", killed: false };
      }, root);
    for (const invalid of [{}, { profiles: [] }, { profiles: ["a", "missing"] },
      { profiles: ["a"], models: ["test/a"] }, { profiles: [null] }, { models: ["fake/a"] }])
      await assert.rejects(run(invalid), /profile|repeat list/);
    assert.deepEqual(calls, []);
    await run({ profiles: ["b", "a", "b"] });
    assert.deepEqual(calls.slice(0, 3).sort(), ["test/a", "test/b", "test/b"]);
    assert.deepEqual(calls.slice(3), name === "quorum-review" ? ["test/a", "test/a", "test/a"] : []);
  }
  const legacy: string[] = [];
  await executeRegisteredTool(composedTool("swarm/recipes/subagent-quorum", join(root, "absent")),
    { prompt: "vote now", models: ["test/one", "test/two"], current_model: "outer/model", current_thinking: "low" },
    async (_, args) => {
      legacy.push(args[args.indexOf("--model") + 1]);
      return { code: 0, stdout: "ok", stderr: "", killed: false };
    }, root);
  assert.deepEqual(legacy.sort(), ["test/one", "test/two"]);
  const projects = ["repo-health", "run-ops", "docs-maintenance", "release-summary", "release-readiness"];
  for (const name of projects) {
    const calls: string[] = [];
    const cfg = composedTool("project-work/recipes/" + name, root);
    await executeRegisteredTool(cfg, { version: "1.0.0", current_model: "outer/model", current_thinking: "low",
      ...(name === "release-readiness"
        ? { reviewer_profile: "b", verifier_profile: "b", merger_profile: "b", judge_profile: "b" }
        : { profile: "b" }) },
    async (cmd, args) => {
      if (cmd === "pi") calls.push(args[args.indexOf("--model") + 1]);
      return { code: 0, stdout: args.join(" ").includes("Preflight check") ? "ACTOR_PREFLIGHT_OK" : "ACTOR_REVIEW_RESULT\nok",
        stderr: "", killed: false };
    }, root);
    assert.ok(calls.length > 0 && calls.every(id => id === "test/b"), name + ": " + calls);
  }
});

test("Text stages deny tools by default, support allowlists, and reject false preflight success", async t => {
  const root = mkdtempSync(join(tmpdir(), "text-stages-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  for (const stage of ["preflight", "merge", "judge", "normalize"]) {
    const cfg = composedTool("swarm/recipes/subagent-" + stage, root);
    for (const tools of ["", "none", "read,grep"]) {
      let count = 0;
      await executeRegisteredTool(cfg, { ...cfg.defaults, tools, input: "a", inputs: "b", report: "c", current_model: "fake/test",
        current_thinking: "low" }, async (_, args) => {
        count++;
        assert.equal(args.includes("--no-tools"), tools !== "read,grep", stage + ": " + args);
        assert.equal(args.includes("--tools"), tools === "read,grep");
        return { code: 0, stdout: stage === "preflight" ? "ACTOR_PREFLIGHT_OK" : "ACTOR_REVIEW_RESULT\nok", stderr: "", killed: false };
      }, root);
      assert.equal(count, 1);
    }
  }
  const calls: string[] = [];
  await assert.rejects(executeRegisteredTool(createReviewCoordinatorTool(), reviewCoordinatorValues, async (_, args) => {
    assert.ok(args.includes("--no-tools"));
    assert.match(args.join(" "), /Reply exactly: ACTOR_PREFLIGHT_OK/);
    calls.push(args.join(" "));
    return { code: 0, stdout: "ACTOR_PREFLIGHT_OK-ish", stderr: "", killed: false };
  }, root), /missing ACTOR_PREFLIGHT_OK/);
  assert.ok(calls.length === 4 && calls.every(text => text.includes("Preflight check")));
});

function createReviewCoordinatorTool(): RegisteredTool {
  const swarmDir = join(__dirname, "..", "skills", "swarm");
  const recipe = readResolvedRecipeConfig(
    join(swarmDir, "recipes", "subagent-review-coordinator.json"),
    [],
    {
      skillContext: createActiveSkillRecipeContext([
        { name: "swarm", baseDir: swarmDir },
      ]),
    },
  )!;
  return {
    name: "review_coordinator_test",
    description: "Review coordinator fixture",
    args: recipe.args ?? [],
    defaults: recipe.defaults as Record<string, string>,
    template: recipe.template,
  };
}

const reviewCoordinatorValues = {
  claim: "The scope is ready.",
  evidence_policy: "Cite evidence.",
  judge_model: "fake-judge",
  lenses: ["correctness", "security"],
  merge_policy: "Preserve degraded evidence.",
  merger_model: "fake-merger",
  min_successful_reviewers: 1,
  output_format: "Markdown.",
  reviewer_concurrency: "",
  subagent_ttl_ms: 600000,
  reviewer_model: "fake-reviewer",
  risk_policy: "Preserve risks.",
  scope: "repo",
  thinking: "medium",
  tools: "",
  verifier_model: "fake-verifier",
};

function getPromptText(args: readonly string[]): string {
  return args.join(" ");
}

test("Review coordinator preflight fails before reviewer fanout", async () => {
  const calls: string[] = [];
  await assert.rejects(
    () =>
      executeRegisteredTool(
        createReviewCoordinatorTool(),
        reviewCoordinatorValues,
        async (_command, args) => {
          const prompt = getPromptText(args);
          calls.push(prompt);
          if (prompt.includes("Preflight check for stage reviewer")) {
            return {
              stdout: "",
              stderr: "404 model not found",
              code: 7,
              killed: false,
            };
          }
          return { stdout: "ACTOR_PREFLIGHT_OK", stderr: "", code: 0, killed: false };
        },
        "/work",
      ),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /404 model not found/);
      return true;
    },
  );
  assert.equal(
    calls.some((prompt) => prompt.includes("Review repo through this lens")),
    false,
  );
  assert.deepEqual(
    calls.map((prompt) => prompt.match(/Preflight check for stage ([^\s.]+)/)?.[1]).sort(),
    ["judge", "merger", "reviewer", "verifier"],
  );
});

async function runReviewCoordinatorWithReviewerOutcomes(
  reviewerOutcomes: Array<boolean | string>,
  minSuccessful = 1,
): Promise<{ calls: string[]; resultText?: string; rejected?: unknown }> {
  const calls: string[] = [];
  let reviewerIndex = 0;
  try {
    const result = await executeRegisteredTool(
      createReviewCoordinatorTool(),
      {
        ...reviewCoordinatorValues,
        lenses: reviewerOutcomes.map((_ok, index) => `lens-${index + 1}`),
        min_successful_reviewers: minSuccessful,
      },
      async (_command, args, options) => {
        const prompt = getPromptText(args);
        calls.push(prompt);
        if (prompt.includes("Preflight check for stage")) {
          return { stdout: "ACTOR_PREFLIGHT_OK", stderr: "", code: 0, killed: false };
        }
        if (prompt.includes("Review repo through this lens")) {
          const outcome = reviewerOutcomes[reviewerIndex] ?? false;
          reviewerIndex += 1;
          if (typeof outcome === "string") {
            return { stdout: outcome, stderr: "", code: 0, killed: false };
          }
          return outcome
            ? { stdout: `ACTOR_REVIEW_RESULT\nreviewer ${reviewerIndex} evidence`, stderr: "", code: 0, killed: false }
            : { stdout: "", stderr: `reviewer ${reviewerIndex} unavailable`, code: 2, killed: false };
        }
        return {
          stdout: `ACTOR_REVIEW_RESULT\nstage output\n${options?.stdin ?? ""}`,
          stderr: "",
          code: 0,
          killed: false,
        };
      },
      "/work",
    );
    return { calls, resultText: result.content[0]?.text };
  } catch (error) {
    return { calls, rejected: error };
  }
}

test("Review coordinator fails with insufficient reviewer evidence before verifier and merger", async () => {
  const result = await runReviewCoordinatorWithReviewerOutcomes([false, false], 1);
  assert(result.rejected instanceof Error);
  assert.match(result.rejected.message, /parallel branch quorum not met/);
  assert.equal(
    result.calls.some((prompt) => prompt.includes("Verify this claim")),
    false,
  );
  assert.equal(
    result.calls.some((prompt) => prompt.includes("Merge these subagent outputs")),
    false,
  );
  assert.equal(
    (result.rejected as Error & { details?: any }).details?.failureReason,
    "parallel_quorum_not_met",
  );
});

test("Review coordinator rejects code-zero placeholder evidence before verifier and merger", async () => {
  const placeholder = "Waiting for the output format.";
  const result = await runReviewCoordinatorWithReviewerOutcomes([placeholder, placeholder], 1);
  assert(result.rejected instanceof Error);
  assert.match(result.rejected.message, /parallel branch quorum not met/);
  assert.match(result.rejected.message, /missing ACTOR_REVIEW_RESULT marker/);
  assert.match(result.rejected.message, /Waiting for the output format/);
  assert.equal(
    result.calls.some((prompt) => prompt.includes("Verify this claim")),
    false,
  );
  assert.equal(
    result.calls.some((prompt) => prompt.includes("Merge these subagent outputs")),
    false,
  );
});

test("Review coordinator preserves degraded accepted and rejected reviewer evidence", async () => {
  const result = await runReviewCoordinatorWithReviewerOutcomes([true, "Go ahead—provide the target format."], 1);
  assert.equal(result.rejected, undefined);
  assert.match(result.resultText ?? "", /parallel_status: degraded/);
  assert.match(result.resultText ?? "", /reviewer 1 evidence/);
  assert.match(result.resultText ?? "", /rejected_stdout: Go ahead—provide the target format/);
  assert.match(result.resultText ?? "", /missing ACTOR_REVIEW_RESULT marker/);
  assert.equal(
    result.calls.some((prompt) => prompt.includes("Verify this claim")),
    true,
  );
  assert.equal(
    result.calls.some((prompt) => prompt.includes("Normalize this subagent output")),
    true,
  );
});

test("Review coordinator marks complete reviewer evidence when quorum succeeds", async () => {
  const result = await runReviewCoordinatorWithReviewerOutcomes([true, true], 2);
  assert.equal(result.rejected, undefined);
  assert.match(result.resultText ?? "", /parallel_status: complete/);
});

test("Review coordinator starts reviewer fanout only after preflight passes", async () => {
  const preflightStages = new Set<string>();
  let firstReviewerCall = -1;
  let callCount = 0;
  await executeRegisteredTool(
    createReviewCoordinatorTool(),
    reviewCoordinatorValues,
    async (_command, args) => {
      callCount += 1;
      const prompt = getPromptText(args);
      const stage = prompt.match(/Preflight check for stage ([^\s.]+)/)?.[1];
      if (stage) {
        preflightStages.add(stage);
        return { stdout: "ACTOR_PREFLIGHT_OK", stderr: "", code: 0, killed: false };
      }
      if (prompt.includes("Review repo through this lens")) {
        if (firstReviewerCall === -1) firstReviewerCall = callCount;
        assert.deepEqual([...preflightStages].sort(), [
          "judge",
          "merger",
          "reviewer",
          "verifier",
        ]);
      }
      return { stdout: `ACTOR_REVIEW_RESULT\nok ${callCount}`, stderr: "", code: 0, killed: false };
    },
    "/work",
  );
  assert.ok(firstReviewerCall > 4, `first reviewer call ${firstReviewerCall}`);
});

test("Registered tool execution throws formatted command failures", async () => {
  await assert.rejects(
    executeRegisteredTool(
      tool,
      { file: "/tmp/a.ogg" },
      async () => ({
        stdout: "partial",
        stderr: "boom",
        code: 1,
        killed: false,
      }),
      "/work",
    ),
    /\n---\nexit_code: 1\nkilled: false\n---\nstderr:\nboom\n\nstdout:\npartial/,
  );
});

test("Registered tool execution exposes high-risk template warnings", async () => {
  const result = await executeRegisteredTool(
    {
      ...tool,
      template: "bash -c {script}",
      args: ["script"],
    },
    { script: "echo ok" },
    async () => ({ stdout: "ok", stderr: "", code: 0, killed: false }),
    "/work",
  );
  assert.match(result.details.templateWarnings?.[0] ?? "", /bash/);
});

test("Registered tool execution passes retry into template steps", async () => {
  const calls: Array<{ command: string; retry?: number }> = [];
  await executeRegisteredTool(
    {
      ...tool,
      template: [{ template: "./flaky {file}", retry: 3 }],
    },
    { file: "/tmp/a.ogg" },
    async (command, _args, options) => {
      command = normalizeWorkCommand(command);
      calls.push({ command, retry: options?.retry });
      return { stdout: "ok", stderr: "", code: 0, killed: false };
    },
    "/work",
  );
  assert.deepEqual(calls, [{ command: "/work/flaky", retry: 3 }]);
});

test("Registered tool execution resolves timeout from runtime values", async () => {
  const calls: Array<{ timeout?: number }> = [];
  await executeRegisteredTool(
    {
      ...tool,
      template: {
        args: ["timeout_ms:int"],
        timeout: "{timeout_ms}",
        template: "./slow {file}",
      },
    },
    { file: "/tmp/a.ogg", timeout_ms: 123 },
    async (_command, _args, options) => {
      calls.push({ timeout: options?.timeout });
      return { stdout: "ok", stderr: "", code: 0, killed: false };
    },
    "/work",
  );
  assert.deepEqual(calls, [{ timeout: 123 }]);
});

test("delay-only bindings resolve before dispatch and cancellation during the wait prevents launch", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: string[] = [];
  const run = (delay: string | number, values = {}, signal?: AbortSignal) =>
    executeRegisteredTool({ ...tool, args: ["wait_ms"], defaults: {}, template: { delay, template: "echo ready" } },
      values, async command => {
        calls.push(command);
        return { stdout: "ready", stderr: "", code: 0, killed: false };
      }, "/work", signal);
  for (const delay of [60000, "{wait_ms}"]) {
    const pending = run(delay, { wait_ms: 60000 });
    t.mock.timers.tick(59999);
    await Promise.resolve();
    assert.equal(calls.length, 0);
    t.mock.timers.tick(1);
    await pending;
    assert.deepEqual(calls.splice(0), ["echo"]);
  }
  await run(0);
  assert.deepEqual(calls.splice(0), ["echo"]);
  await assert.rejects(run("{wait_ms}"), /Missing delay/);
  await assert.rejects(run("{wait_ms}", { wait_ms: -1 }), /non-negative/);
  const controller = new AbortController();
  const cancelled = run(60000, {}, controller.signal);
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.deepEqual(calls, []);
});

test("Registered tool execution waits before delayed leaf steps", async () => {
  const startedAt = Date.now();
  const calls: Array<{ command: string; elapsed: number; timeout?: number }> =
    [];
  await executeRegisteredTool(
    {
      ...tool,
      template: [{ delay: 20, timeout: 123, template: "./slow-start {file}" }],
    },
    { file: "/tmp/a.ogg" },
    async (command, _args, options) => {
      command = normalizeWorkCommand(command);
      calls.push({
        command,
        elapsed: Date.now() - startedAt,
        timeout: options?.timeout,
      });
      return { stdout: "ok", stderr: "", code: 0, killed: false };
    },
    "/work",
  );
  assert.equal(calls[0].command, "/work/slow-start");
  assert.equal(calls[0].timeout, 123);
  assert.ok(calls[0].elapsed >= 15, `elapsed ${calls[0].elapsed}`);
});

test("Registered tool execution waits before delayed sequence nodes", async () => {
  const startedAt = Date.now();
  const calls: Array<{ command: string; elapsed: number }> = [];
  await executeRegisteredTool(
    {
      ...tool,
      template: [
        {
          delay: 20,
          template: ["./first {file}", "./second {file}"],
        },
      ],
    },
    { file: "/tmp/a.ogg" },
    async (command) => {
      command = normalizeWorkCommand(command);
      calls.push({ command, elapsed: Date.now() - startedAt });
      return {
        stdout: command.endsWith("first") ? "one" : "two",
        stderr: "",
        code: 0,
        killed: false,
      };
    },
    "/work",
  );
  assert.deepEqual(
    calls.map((call) => call.command),
    ["/work/first", "/work/second"],
  );
  assert.ok(calls[0].elapsed >= 15, `elapsed ${calls[0].elapsed}`);
});

test("Registered tool execution applies parallel branch delays independently", async () => {
  const startedAt = Date.now();
  const calls: Array<{ command: string; elapsed: number }> = [];
  await executeRegisteredTool(
    {
      ...tool,
      template: [
        {
          parallel: true,
          template: [
            { label: "fast", template: "./fast {file}" },
            { delay: 20, label: "slow", template: "./slow {file}" },
          ],
        },
      ],
    },
    { file: "/tmp/a.ogg" },
    async (command) => {
      command = normalizeWorkCommand(command);
      calls.push({ command, elapsed: Date.now() - startedAt });
      return {
        stdout: command.endsWith("fast") ? "fast" : "slow",
        stderr: "",
        code: 0,
        killed: false,
      };
    },
    "/work",
  );
  const fast = calls.find((call) => call.command === "/work/fast")!;
  const slow = calls.find((call) => call.command === "/work/slow")!;
  assert.ok(
    slow.elapsed - fast.elapsed >= 15,
    `${fast.elapsed} -> ${slow.elapsed}`,
  );
});

test("Registered tool execution continues after non-critical composition failures", async () => {
  const calls: string[] = [];
  const result = await executeRegisteredTool(
    {
      ...tool,
      template: ["./scan {file}", "./transcribe {file}"],
    },
    { file: "/tmp/a.ogg" },
    async (command) => {
      command = normalizeWorkCommand(command);
      calls.push(command);
      if (command === "/work/scan")
        return { stdout: "", stderr: "skip", code: 1, killed: false };
      return { stdout: "text", stderr: "", code: 0, killed: false };
    },
    "/work",
  );
  assert.deepEqual(calls, ["/work/scan", "/work/transcribe"]);
  assert.deepEqual(result.content, [{ type: "text", text: "\ntext" }]);
  assert.deepEqual(result.details.nonCriticalFailures?.map((failure) => ({
    ...failure,
    command: normalizeWorkCommandLine(failure.command),
  })), [
    { code: 1, command: "/work/scan /tmp/a.ogg", killed: false },
  ]);
});

test("Registered tool execution aborts on root composition failures", async () => {
  const calls: string[] = [];
  await assert.rejects(
    executeRegisteredTool(
      {
        ...tool,
        template: [
          { template: "./scan {file}", failure: "root" },
          "./transcribe {file}",
        ],
      },
      { file: "/tmp/a.ogg" },
      async (command) => {
        command = normalizeWorkCommand(command);
        calls.push(command);
        return { stdout: "", stderr: "fatal", code: 1, killed: false };
      },
      "/work",
    ),
    /\n---\nexit_code: 1\nkilled: false\n---\nstderr:\nfatal/,
  );
  assert.deepEqual(calls, ["/work/scan"]);
});

test("Registered tool execution stops a failed branch without cancelling siblings", async () => {
  const calls: string[] = [];
  const result = await executeRegisteredTool(
    {
      ...tool,
      template: [
        {
          parallel: true,
          template: [
            {
              failure: "branch",
              label: "agent-a",
              template: [
                "./work-a {file}",
                "./validate-a {file}",
                "./commit-a {file}",
              ],
            },
            { label: "agent-b", template: "./work-b {file}" },
          ],
        },
        "./merge {file}",
      ],
    },
    { file: "/tmp/a.ogg" },
    async (command, _args, options) => {
      command = normalizeWorkCommand(command);
      calls.push(command);
      if (command === "/work/validate-a")
        return { stdout: "", stderr: "invalid", code: 2, killed: false };
      if (command === "/work/merge")
        return {
          stdout: String(options?.stdin),
          stderr: "",
          code: 0,
          killed: false,
        };
      return {
        stdout: command.endsWith("work-b") ? "b" : "a",
        stderr: "",
        code: 0,
        killed: false,
      };
    },
    "/work",
  );
  assert.equal(calls.includes("/work/commit-a"), false);
  assert.equal(calls.at(-1), "/work/merge");
  assert.deepEqual(
    new Set(calls),
    new Set([
      "/work/work-a",
      "/work/work-b",
      "/work/validate-a",
      "/work/merge",
    ]),
  );
  assert.match(result.content[0].text, /branch: agent-a status: failed/);
  assert.match(result.content[0].text, /branch: agent-b status: done/);
  assert.equal(
    result.details.branches?.find((branch) => branch.label === "agent-a")
      ?.status,
    "failed",
  );
  assert.deepEqual(result.details.softQuorum, {
    coverage: 0.5,
    degraded: true,
    done: 1,
    expected: 2,
    failed: 1,
    usable: true,
  });
});

test("Registered tool execution retries a sequence with recover between attempts", async () => {
  const calls: string[] = [];
  let validationAttempts = 0;
  const result = await executeRegisteredTool(
    {
      ...tool,
      template: [
        {
          failure: "branch",
          recover: "./reset {file}",
          retry: 2,
          template: ["./write {file}", "./validate {file}"],
        },
        "./publish {file}",
      ],
    },
    { file: "/tmp/a.ogg" },
    async (command) => {
      command = normalizeWorkCommand(command);
      calls.push(command);
      if (command === "/work/validate") {
        validationAttempts += 1;
        if (validationAttempts === 1)
          return { stdout: "", stderr: "bad", code: 1, killed: false };
      }
      return {
        stdout: command.endsWith("publish") ? "published" : "ok",
        stderr: "",
        code: 0,
        killed: false,
      };
    },
    "/work",
  );
  assert.deepEqual(calls, [
    "/work/write",
    "/work/validate",
    "/work/reset",
    "/work/write",
    "/work/validate",
    "/work/publish",
  ]);
  assert.deepEqual(result.content, [{ type: "text", text: "\npublished" }]);
  assert.deepEqual(result.details.nonCriticalFailures?.map((failure) => ({
    ...failure,
    command: normalizeWorkCommandLine(failure.command),
  })), [
    { code: 1, command: "/work/validate /tmp/a.ogg", killed: false },
  ]);
});

test("Registered tool execution stops retries when recover fails", async () => {
  const calls: string[] = [];
  await assert.rejects(
    executeRegisteredTool(
      {
        ...tool,
        template: [
          {
            failure: "branch",
            recover: "./reset {file}",
            retry: 2,
            template: ["./write {file}", "./validate {file}"],
          },
        ],
      },
      { file: "/tmp/a.ogg" },
      async (command) => {
        command = normalizeWorkCommand(command);
        calls.push(command);
        if (command === "/work/reset")
          return { stdout: "", stderr: "reset failed", code: 3, killed: false };
        if (command === "/work/validate")
          return { stdout: "", stderr: "bad", code: 1, killed: false };
        return { stdout: "ok", stderr: "", code: 0, killed: false };
      },
      "/work",
    ),
    /\n---\nexit_code: 3\nkilled: false\n---\nstderr:\nreset failed/,
  );
  assert.deepEqual(calls, ["/work/write", "/work/validate", "/work/reset"]);
});

test("Registered command formatting preserves a genuine UTF-8 replacement-character tail and complete capture", async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-actors-output-unicode-")); const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent"); let childPid: number | undefined; let childClosed = false;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    if (childPid && !childClosed) throw Error("Captured fixture command exit remains unproven; retaining state");
    rmSync(root, { recursive: true, force: true });
  });
  const tail = "\uFFFD\uFFFD" + "x".repeat(Limits.TOOL_OUTPUT_MAX_BYTES - 6); const content = "prefix-" + tail;
  const script = join(root, "emit.cjs"); writeFileSync(script, `process.stdout.write(${JSON.stringify(content)});`);
  const result = await executeRegisteredTool({ ...tool, name: "unicode-tail", template: "{node} {script}", args: ["node", "script"], defaults: {} },
    { node: process.execPath, script }, (command, args, options) => execCommandTemplate(command, args, { ...options, captureDir: join(root, "captures"),
      admitSpawn: start => { const child = start(); childPid = child.pid; child.once("close", () => { childClosed = true; }); return child; },
    }), root);
  assert.ok(childPid); assert.equal(childClosed, true); assert.equal(result.details.code, 0);
  assert.equal(result.details.truncated, true);
  assert.equal(result.details.stdoutBytes, Buffer.byteLength(content)); assert.equal(result.details.stdoutCapturedBytes, Buffer.byteLength(content));
  assert.ok(result.content[0].text.startsWith(`\n${tail}\n\n[Output truncated: `));
  const saved = result.details.fullOutputPath; assert.ok(typeof saved === "string"); assert.ok(saved.startsWith(root + sep));
  assert.equal(readFileSync(saved, "utf8"), content);
});

test("Final response selection is kernel-only pre-format successful output, never launch metadata or replay", async () => {
  const cfg: RegisteredTool = { name: "response", description: "fixture", template: { template: "launch-private-command" }, args: [], defaults: {} };
  for (const truncated of [false, true]) {
    let calls = 0, selected = 0;
    const answer = "REAL RESULT 🌍\r\n" + "X".repeat(60 * 1024);
    await executeRegisteredTool(cfg, { onFinalResponseSelected: "actor data is not a callback" }, async () => {
      calls++; return { code: 0, killed: false, stdout: answer, stderr: "", stdoutTruncated: truncated };
    }, tmpdir(), undefined, { onFinalResponseSelected(text, upstream) {
      selected++; assert.equal(text, answer); assert.equal(upstream, truncated);
    } });
    assert.equal(calls, 1); assert.equal(selected, 1);
  }
  for (const template of [["LAUNCH_PREPARE", "LAUNCH_FINAL"], { parallel: true, template: ["LAUNCH_A", "LAUNCH_B"] },
    { template: "LAUNCH_RETRY", retry: 2 }] as RegisteredTool["template"][]) {
    let calls = 0, selected = 0;
    const retriedLeaf = !Array.isArray(template) && template && typeof template === "object" && "retry" in template;
    await executeRegisteredTool({ ...cfg, template }, {}, async () => {
      calls++; return { code: 0, killed: false, stdout: "FINAL ACTOR RESPONSE", stderr: "" };
    }, tmpdir(), undefined, { onFinalResponseSelected(text) {
      selected++; assert.ok(text.includes("FINAL ACTOR RESPONSE")); assert.doesNotMatch(text, /LAUNCH_/);
    } });
    assert.equal(calls, retriedLeaf ? 1 : 2); assert.equal(selected, 1);
  }
  let branch = 0;
  await executeRegisteredTool({ ...cfg, template: { parallel: true, min_successful: 1, template: ["bad", "good"] } }, {}, async () =>
    ++branch === 1 ? { code: 7, killed: false, stdout: "", stderr: "X".repeat(2000) }
      : { code: 0, killed: false, stdout: "GOOD ANSWER", stderr: "" }, tmpdir(), undefined,
    { onFinalResponseSelected(text, upstream) { assert.ok(text.includes("GOOD ANSWER")); assert.equal(upstream, true); } });
  let calls = 0; const failure = Error("response publication refusal");
  await assert.rejects(executeRegisteredTool(cfg, {}, async () => {
    calls++; return { code: 0, killed: false, stdout: "answer", stderr: "" };
  }, tmpdir(), undefined, { onFinalResponseSelected() { throw failure; } }), error => error === failure);
  assert.equal(calls, 1);
  await assert.rejects(executeRegisteredTool(cfg, {}, async () => ({ code: 7, killed: false, stdout: "partial", stderr: "failed" }),
    tmpdir(), undefined, { onFinalResponseSelected() { assert.fail("Failure text is not a successful response"); } }));
});

test("Primary command selection is an explicit kernel-only pre-format port, not a composition or actor-value permission", async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-actors-primary-selection-")); const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; rmSync(root, {recursive:true, force:true}); });
  const cfg: RegisteredTool = { name: "selection", description: "fixture", template: "fixture", args: [], defaults: {} };
  const raw = { code: 0, killed: false, stdout: "X".repeat(60 * 1024), stderr: "" }; let selected = 0;
  const { existsSync } = await import("node:fs");
  const result = await executeRegisteredTool(cfg, { visible: true }, async () => raw, root, undefined, {
    onPrimaryCommandSelected(value) { selected++; assert.equal(value, raw); assert.equal(existsSync(join(root, "tmp", "pi-actors", "outputs")), false); },
  });
  assert.equal(selected, 1); assert.equal(result.details.truncated, true);
  const legacy = join(root, "tmp", "pi-actors", "outputs");
  assert.equal(existsSync(legacy), false);
  let diagnostic = "";
  await assert.rejects(executeRegisteredTool(cfg, {}, async () => ({ ...raw, code: 2, stderr: "unique reason" }), root, undefined, {
    onRunDiagnostic(text) { diagnostic = text; },
  }), (error: any) => {
    assert.equal(error.details.fullOutputPath, undefined);
    assert.doesNotMatch(error.message, /unique reason|Full output saved/);
    return true;
  });
  assert.ok(diagnostic.endsWith("stderr:\nunique reason\n\nstdout:\n" + raw.stdout));
  assert.equal(existsSync(legacy), false);
  for (const template of [["fixture"], { template: "fixture" }] as RegisteredTool["template"][]) {
    await executeRegisteredTool({ ...cfg, template }, {}, async () => ({ ...raw, stdout: "short" }), root, undefined, {
      onPrimaryCommandSelected: () => assert.fail("Unadmitted composition called the primary publication port"),
    });
  }
  await assert.rejects(executeRegisteredTool(cfg, {}, async () => ({ ...raw, stdout: "short", code: 3 }), root, undefined, {
    onPrimaryCommandSelected: () => assert.fail("Failure stderr is outside primary stdout selection"),
  }));
});

test("Registered tool execution resolves declarative cwd relative, absolute and home", async () => {
  const base = mkdtempSync(join(tmpdir(), "pi-actors-exec-cwd-"));
  const sub = join(base, "sub");
  mkdirSync(sub, { recursive: true });
  const filePath = join(base, "plain-file.txt");
  writeFileSync(filePath, "x");
  const observed: Array<string | undefined> = [];
  const run = (template: RegisteredTool["template"], params: Record<string, unknown> = {}) =>
    executeRegisteredTool(
      { ...tool, template },
      params,
      async (_command, _args, options) => {
        observed.push(options?.cwd);
        return { stdout: "ok", stderr: "", code: 0, killed: false };
      },
      base,
    );
  try {
    await run({ cwd: "sub", template: "echo hello" });
    assert.equal(observed.at(-1), sub);
    await run({ cwd: sub, template: "echo hello" });
    assert.equal(observed.at(-1), sub);
    await run({ cwd: "{workdir}", template: "echo hello" }, { workdir: "sub" });
    assert.equal(observed.at(-1), sub);
    await run({ cwd: "~", template: "echo hello" });
    assert.equal(observed.at(-1), homedir());
    await run({ cwd: "sub", template: ["echo one", "echo two"] });
    assert.deepEqual(observed.slice(-2), [sub, sub]);
    await assert.rejects(
      () => run({ cwd: "missing", template: "echo hello" }),
      /Command template cwd is not an existing directory/,
    );
    await assert.rejects(
      () => run({ cwd: "plain-file.txt", template: "echo hello" }),
      /Command template cwd is not an existing directory/,
    );
    await assert.rejects(
      () => run({ cwd: "{absent}", template: "echo hello" }, {}),
      /Missing command template cwd value: absent/,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("Registered tool execution overrides pipe stdin with declarative node stdin", async () => {
  const stdinSeen: Array<string | undefined> = [];
  const exec = async (_command: string, _args: string[], options?: { stdin?: string }) => {
    stdinSeen.push(options?.stdin);
    return { stdout: "out", stderr: "", code: 0, killed: false };
  };
  await executeRegisteredTool({ ...tool, template: ["echo one", "echo two"] }, {}, exec, "/work");
  assert.deepEqual(stdinSeen, [undefined, "out"]);
  stdinSeen.length = 0;
  await executeRegisteredTool(
    { ...tool, template: ["echo one", { stdin: "{text}", template: "consume" }] },
    { text: "explicit-input" },
    exec,
    "/work",
  );
  assert.deepEqual(stdinSeen, [undefined, "explicit-input"]);
});

test("Registered tool execution threads env overlays with inheritance and null unsets", async () => {
  const envs: Array<Record<string, string | null> | undefined> = [];
  const exec = async (
    _command: string,
    _args: string[],
    options?: { env?: Record<string, string | null> },
  ) => {
    envs.push(options?.env);
    return { stdout: "ok", stderr: "", code: 0, killed: false };
  };
  await executeRegisteredTool(
    {
      ...tool,
      template: {
        env: { A: "root", B: "root", C: "root" },
        template: [
          { label: "override", env: { B: "step", C: null }, template: "echo b" },
          { label: "inherit", template: "echo c" },
        ],
      },
    },
    {},
    exec,
    "/work",
  );
  assert.deepEqual(envs, [
    { A: "root", B: "step", C: null },
    { A: "root", B: "root", C: "root" },
  ]);
  envs.length = 0;
  await executeRegisteredTool(
    {
      ...tool,
      template: {
        env: { A: "root" },
        parallel: true,
        template: [
          { env: { A: "left" }, template: "echo left" },
          { env: { B: "b" }, template: "echo right" },
        ],
      },
    },
    {},
    exec,
    "/work",
  );
  assert.deepEqual(envs, [{ A: "left" }, { A: "root", B: "b" }]);
  envs.length = 0;
  await executeRegisteredTool(
    { ...tool, template: { env: { X: "leaf" }, template: "echo leaf" } },
    {},
    exec,
    "/work",
  );
  assert.deepEqual(envs, [{ X: "leaf" }]);
  envs.length = 0;
  await executeRegisteredTool(
    {
      ...tool,
      template: { env: { R: "repeated" }, repeat: 2, template: "echo {index}" },
    },
    {},
    exec,
    "/work",
  );
  assert.deepEqual(envs, [{ R: "repeated" }, { R: "repeated" }]);
  await assert.rejects(
    () =>
      executeRegisteredTool(
        {
          ...tool,
          template: {
            env: { PI_ACTORS_DELIVERY_OWNER_ID: "spoof" },
            template: "echo never",
          },
        },
        {},
        exec,
        "/work",
      ),
    /kernel delivery lineage/,
  );
});
