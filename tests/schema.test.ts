/**
 * Auto-tools schema regression tests
 * Covers registry arg declarations, forgiving persisted normalization, and placeholder-derived tool args
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  formatToolArgs,
  getToolArgNames,
  getTemplateArgTypes,
  normalizeRuntimeValues,
  normalizeStoredToolArgDeclarations,
  parseToolArgDeclarations,
} from "../lib/schema.ts";

test("Tool arg declarations parse defaults and reject duplicates", () => {
  const parsed = parseToolArgDeclarations("file, lang=ru, model=voxtral-mini");
  assert.deepEqual(parsed.args, ["file", "lang", "model"]);
  assert.deepEqual(parsed.defaults, { lang: "ru", model: "voxtral-mini" });
  assert.deepEqual(parsed.declarations, ["file", "lang", "model"]);
  assert.deepEqual(parseToolArgDeclarations("file,file"), {
    args: [],
    argTypes: {},
    declarations: [],
    defaults: {},
    error: "Duplicate argument name(s): file",
  });
});

test("Tool arg declarations parse progressive compact types", () => {
  const parsed = parseToolArgDeclarations(
    "file:path, out_dir:path, request_timeout:int=60000, speed:number=1.5, dry_run:bool=true, prompts:array, mode:enum(check,fix)=check",
  );
  assert.deepEqual(parsed.args, [
    "file",
    "out_dir",
    "request_timeout",
    "speed",
    "dry_run",
    "prompts",
    "mode",
  ]);
  assert.deepEqual(parsed.declarations, [
    "file:path",
    "out_dir:path",
    "request_timeout:int",
    "speed:number",
    "dry_run:bool",
    "prompts:array",
    "mode:enum(check,fix)",
  ]);
  assert.deepEqual(parsed.defaults, {
    dry_run: "true",
    mode: "check",
    speed: "1.5",
    request_timeout: "60000",
  });
  assert.deepEqual(parsed.argTypes.mode, {
    kind: "enum",
    values: ["check", "fix"],
  });
});

test("Typed runtime values normalize and reject invalid values", () => {
  const parsed = parseToolArgDeclarations(
    "request_timeout:int, speed:number, dry_run:bool, mode:enum(check,fix), prompts:array",
  );
  assert.deepEqual(
    normalizeRuntimeValues(
      {
        request_timeout: 42,
        speed: 1.5,
        dry_run: false,
        mode: "fix",
        prompts: '["a","b"]',
      },
      parsed.argTypes,
    ),
    {
      request_timeout: "42",
      speed: "1.5",
      dry_run: "false",
      mode: "fix",
      prompts: ["a", "b"],
    },
  );
  assert.throws(
    () => normalizeRuntimeValues({ mode: "delete" }, parsed.argTypes),
    /must be one of: check, fix/,
  );
});

test("Template argument declarations reject conflicting types", () => {
  assert.throws(
    () =>
      getTemplateArgTypes(
        "tool {mode:enum(check,fix)} {mode:int}",
      ),
    /Conflicting argument type for mode/,
  );
});

test("Only free references contribute types across sibling and nested scopes", () => {
  const graph = { template: [
    { defaults: { mode: "1", other: "{input:path}" }, template: "a {mode:int} {other}" },
    { template: [{ defaults: { mode: "true" }, template: "b {mode:bool}" }] },
    { template: "c {mode:path}" },
  ] };
  assert.deepEqual(getToolArgNames(graph), ["input", "mode"]);
  assert.deepEqual(getTemplateArgTypes(graph), { input: { kind: "path" }, mode: { kind: "path" } });
  assert.throws(() => getTemplateArgTypes({ template: [...graph.template, "d {mode:int}"] }),
    /Conflicting argument type for mode/);
});

test("Stored tool arg declarations normalize forgiving input", () => {
  const normalized = normalizeStoredToolArgDeclarations(
    ["file", "lang=en", "lang"],
    { lang: "ru" },
  );
  assert.deepEqual(normalized.args, ["file", "lang"]);
  assert.deepEqual(normalized.defaults, { lang: "ru" });
  assert.equal(normalized.provided, true);
});

test("Tool arg names are derived from placeholders when args are omitted", () => {
  assert.deepEqual(
    getToolArgNames("tool {file} {lang=ru} {model-name=default}"),
    ["file", "lang", "model-name"],
  );
  assert.deepEqual(
    getToolArgNames(
      "tool {file:path} {request_timeout:int=60000} {speed:number=1.5} {mode:enum(check,fix)=check}",
    ),
    ["file", "request_timeout", "speed", "mode"],
  );
  assert.deepEqual(
    getTemplateArgTypes(
      "tool {file:path} {request_timeout:int=60000} {speed:number=1.5} {mode:enum(check,fix)=check}",
    ),
    {
      file: { kind: "path" },
      speed: { kind: "number" },
      request_timeout: { kind: "int" },
      mode: { kind: "enum", values: ["check", "fix"] },
    },
  );
  // A ternary condition stays a truthiness test: it never declares a bool argument type.
  assert.deepEqual(
    getTemplateArgTypes("tool {file:path} {all?--all:}"),
    { file: { kind: "path" } },
  );
  assert.deepEqual(
    getToolArgNames({
      recover: "cleanup {work_dir}",
      template: "run {scope}",
    }),
    ["scope", "work_dir"],
  );
  assert.deepEqual(getToolArgNames("tool {target??default}"), ["target"]);
  assert.deepEqual(
    getToolArgNames({ timeout: "{timeout_ms}", template: "tool {file}" }),
    ["file", "timeout_ms"],
  );
  assert.deepEqual(
    getTemplateArgTypes({ when: "enabled", template: "run" }),
    { enabled: { kind: "bool" } },
  );
  assert.equal(formatToolArgs([]), "none");
  assert.equal(formatToolArgs(["file", "lang"]), "file, lang");
});
