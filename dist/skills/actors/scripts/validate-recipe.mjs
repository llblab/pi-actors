#!/usr/bin/env node

/**
 * Template recipe validator CLI.
 *
 * Owns CLI parsing and report formatting directly. Recipe parsing remains in
 * the reusable recipe-reference domain.
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function packageRoot() {
  return dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
}

async function importRuntimeModule(name) {
  const root = packageRoot();
  const localCompiled = join(root, "lib", `${name}.js`);
  const installedCompiled = join(root, "dist", "lib", `${name}.js`);
  const source = join(root, "lib", `${name}.ts`);
  const module = existsSync(localCompiled)
    ? localCompiled
    : root.includes(`${sep}node_modules${sep}`) && existsSync(installedCompiled)
      ? installedCompiled
      : source;
  return await import(pathToFileURL(module).href);
}

const {
  createActiveSkillRecipeContext,
  readRawRecipeConfig,
  readResolvedRecipeConfig,
} = await importRuntimeModule("recipes-references");

const skillsDir = join(packageRoot(), "skills");
const packageSkillContext = createActiveSkillRecipeContext(
  existsSync(skillsDir)
    ? readdirSync(skillsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => ({
          name: entry.name,
          baseDir: join(skillsDir, entry.name),
        }))
    : [],
);

export function validateRecipeUsage() {
  return `Usage:
  validate-recipe.mjs <recipe-file-or-dir> [--all] [--skills] [--qa] [--summary]

Validates one template Recipe file or all direct *.json/*.md files in a directory with --all. Use --skills on a Skills root to validate every direct <skill>/recipes component and reject nested files or duplicate stems. Add --qa for shipped-component capability checks, where diagnostics and warnings fail validation. Add --summary for compact CLI output.`;
}

function expandPath(value) {
  return resolve(String(value).replace(/^~(?=\/|$)/, process.env.HOME ?? homedir()));
}

function templateKind(template) {
  if (typeof template === "string") return "leaf";
  if (Array.isArray(template)) return "sequence";
  if (template && typeof template === "object") {
    const node = template;
    if (typeof node.template === "string") return "leaf";
    if (Array.isArray(node.template))
      return node.parallel === true ? "parallel" : "sequence";
    if (node.parallel === true) return "parallel";
    return "object";
  }
  return "unknown";
}

function recipeFiles(target, all) {
  if (!existsSync(target)) throw new Error(`Recipe path not found: ${target}`);
  const stat = statSync(target);
  if (stat.isFile()) return [target];
  if (!stat.isDirectory())
    throw new Error(`Recipe path is not a file or directory: ${target}`);
  if (!all) throw new Error("Directory validation requires --all.");
  return readdirSync(target)
    .filter((file) => file.endsWith(".json") || file.endsWith(".md"))
    .sort((a, b) => a.localeCompare(b))
    .map((file) => resolve(target, file));
}

function nestedRecipeFiles(root) {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) return nestedRecipeFiles(path);
    return entry.isFile() && /\.(?:json|md)$/.test(entry.name) ? [path] : [];
  });
}

function scanSkillRecipes(target) {
  if (!existsSync(target) || !statSync(target).isDirectory())
    throw new Error(`Skills root is not a directory: ${target}`);
  const skills = readdirSync(target, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));
  const files = [];
  const failures = [];
  for (const skill of skills) {
    const recipeDir = join(target, skill.name, "recipes");
    if (!existsSync(recipeDir)) continue;
    const direct = readdirSync(recipeDir, { withFileTypes: true });
    const byStem = new Map();
    const singletonFiles = [];
    for (const entry of direct) {
      const path = join(recipeDir, entry.name);
      if (entry.isDirectory()) {
        for (const nested of nestedRecipeFiles(path)) {
          failures.push({
            file: nested,
            ok: false,
            error: `Nested Skill Recipe files are not allowed: ${relative(recipeDir, nested)}`,
          });
        }
        continue;
      }
      if (!entry.isFile() || !/\.(?:json|md)$/.test(entry.name)) continue;
      files.push(path);
      if (readRawRecipeConfig(path)?.singleton === true) singletonFiles.push(path);
      const stem = basename(entry.name, extname(entry.name));
      const previous = byStem.get(stem);
      if (previous) {
        failures.push({
          file: path,
          ok: false,
          error: `Skill Recipe stem collision: ${skill.name}/${stem} has both ${extname(previous)} and ${extname(path)} files`,
        });
      } else byStem.set(stem, path);
    }
    if (singletonFiles.length > 1) {
      failures.push({
        file: recipeDir,
        ok: false,
        error: `Skill ${skill.name} declares more than one singleton Recipe: ${singletonFiles.map((file) => basename(file)).join(", ")}`,
      });
    }
  }
  let skillContext = packageSkillContext;
  try {
    skillContext = createActiveSkillRecipeContext(
      skills.map((entry) => ({ name: entry.name, baseDir: join(target, entry.name) })),
    );
  } catch (error) {
    failures.push({
      file: target,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return {
    files: files.sort((a, b) => a.localeCompare(b)),
    failures,
    skillContext,
  };
}

function collectStrings(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) value.forEach((item) => collectStrings(item, out));
  else if (value && typeof value === "object")
    Object.values(value).forEach((item) => collectStrings(item, out));
  return out;
}

function collectTemplateStrings(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) value.forEach((item) => collectTemplateStrings(item, out));
  else if (value && typeof value === "object") {
    collectTemplateStrings(value.template, out);
    collectTemplateStrings(value.recover, out);
  }
  return out;
}

function hasPlatformNote(config) {
  return /linux|macos|darwin|windows|win32|unix|wsl|cross-platform|portable/i.test(
    typeof config.description === "string" ? config.description : "",
  );
}

/** Supported Recipe fields; `mailbox` keeps its own dedicated removal diagnostic. */
const RECIPE_KEYS = new Set([
  "accept_output",
  "args",
  "artifacts",
  "async",
  "concurrency",
  "control",
  "cwd",
  "defaults",
  "delay",
  "description",
  "disabled",
  "env",
  "failure",
  "imports",
  "label",
  "min_successful",
  "output",
  "parallel",
  "profile",
  "recover",
  "repeat",
  "result_extract",
  "retire_when",
  "retry",
  "singleton",
  "stdin",
  "template",
  "timeout",
  "values",
  "when",
]);

const RECIPE_KEYS_WITH_OWN_DIAGNOSTIC = new Set(["mailbox"]);

/** Supported command-template node fields, including import nodes and template-placeholder args. */
const COMMAND_TEMPLATE_KEYS = new Set([
  "accept_output",
  "actorRecipeContext",
  "args",
  "concurrency",
  "cwd",
  "defaults",
  "delay",
  "env",
  "failure",
  "label",
  "min_successful",
  "pipeline_prompt",
  "tools_default",
  "name",
  "output",
  "parallel",
  "profile",
  "recover",
  "repeat",
  "result_extract",
  "retry",
  "stdin",
  "template",
  "timeout",
  "values",
  "when",
]);

/** QA guard: a misspelled declarative field must never silently no-op. */
function validateKnownRecipeKeys(config) {
  const diagnostics = [];
  for (const key of Object.keys(config)) {
    if (RECIPE_KEYS.has(key) || RECIPE_KEYS_WITH_OWN_DIAGNOSTIC.has(key)) continue;
    diagnostics.push(`recipe: unknown key ${JSON.stringify(key)}`);
  }
  const visit = (value, path) => {
    if (typeof value === "string") return;
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index}]`));
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const key of Object.keys(value)) {
      if (!COMMAND_TEMPLATE_KEYS.has(key))
        diagnostics.push(`${path}: unknown key ${JSON.stringify(key)}`);
    }
    visit(value.template, `${path}.template`);
    visit(value.recover, `${path}.recover`);
  };
  // The resolver validates the complete native effect before QA.
  if (!config.template?.native && config.template?.notify !== true) visit(config.template, "template");
  visit(config.recover, "recover");
  return diagnostics;
}

function validateArtifactDeclarations(config) {
  const diagnostics = [];
  const artifacts = config.artifacts;
  if (artifacts === undefined) return diagnostics;
  if (!artifacts || typeof artifacts !== "object" || Array.isArray(artifacts)) {
    diagnostics.push("artifacts: must be an object of named artifact paths");
    return diagnostics;
  }
  for (const [name, value] of Object.entries(artifacts)) {
    const path = typeof value === "string" ? value : value?.path;
    if (typeof path !== "string" || !path.trim())
      diagnostics.push(`artifacts.${name}: must declare a non-empty path`);
    if (typeof path === "string" && /^\/home\//.test(path))
      diagnostics.push(`artifacts.${name}: must not use a machine-local absolute path`);
  }
  return diagnostics;
}

function validateHelperPaths(file, config) {
  const diagnostics = [];
  const skillDir = dirname(dirname(file));
  for (const template of collectTemplateStrings(config.template)) {
    if (/(^|\s)(?:node\s+)?scripts\/[\w.-]+\.mjs/.test(template))
      diagnostics.push("template: Skill helper scripts must be referenced through {skill_dir}/scripts");
    for (const match of template.matchAll(/\{skill_dir\}\/([^\s"']+)/g)) {
      const target = match[1].replace(/[),;]+$/, "");
      if (!existsSync(join(skillDir, target)))
        diagnostics.push(`template: referenced Skill helper not found: ${target}`);
    }
  }
  return diagnostics;
}

function validatePortablePaths(config) {
  const diagnostics = [];
  for (const value of collectStrings(config)) {
    if (/^(?:\/home\/|\/Users\/|[A-Za-z]:[\\/])/.test(value))
      diagnostics.push(`recipe: must not use a machine-local absolute path: ${value}`);
  }
  return diagnostics;
}

const CREDENTIAL_LIKE_ENV_KEY =
  /(?:secret|token|password|passwd|credential|api[_-]?key|private[_-]?key)/i;

/** QA guard: Recipes must never bake literal credential values into env; null unsets and placeholders are clean. */
function validateEnvSecrets(config) {
  const diagnostics = [];
  const visit = (value) => {
    if (typeof value === "string") return;
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== "object") return;
    const env = value.env;
    if (env && typeof env === "object" && !Array.isArray(env)) {
      for (const [key, entry] of Object.entries(env)) {
        if (entry === null || entry === undefined) continue;
        if (typeof entry !== "string") continue;
        if (/^\{[^{}]*\}$/.test(entry.trim())) continue;
        if (CREDENTIAL_LIKE_ENV_KEY.test(key))
          diagnostics.push(
            `env.${key}: credential-like env key must use null (unset) or a placeholder value, not a literal secret`,
          );
      }
    }
    visit(value.template);
    visit(value.recover);
  };
  visit(config);
  return diagnostics;
}

/** QA guard: external-harness profiles must declare an explicit timeout and stay on native auth, and multi-branch profile sequences must fail closed explicitly. */
function validateActorProfiles(config) {
  const diagnostics = [];
  const checkProfile = (profile, timeout, failure, inMultiBranchSequence) => {
    if (!profile || typeof profile !== "object") return;
    if (inMultiBranchSequence && failure !== "root" && failure !== "branch")
      diagnostics.push(
        'profile: multi-branch profile recipes must declare failure: "root" or "branch" so branch failures fail closed',
      );
    if (profile.kind !== "external_harness") return;
    if (timeout === undefined)
      diagnostics.push("profile: external_harness recipes must declare an explicit timeout");
    if (profile.auth_mode !== undefined && profile.auth_mode !== "native")
      diagnostics.push('profile: external_harness auth_mode must be "native"');
  };
  checkProfile(config.profile, config.timeout, config.failure, false);
  const visit = (value, inheritedTimeout, inheritedFailure, inMultiBranchSequence, isParallelParent = false) => {
    if (typeof value === "string") return;
    if (Array.isArray(value)) {
      const multi = isParallelParent ? false : inMultiBranchSequence || value.length > 1;
      value.forEach((item) => visit(item, inheritedTimeout, inheritedFailure, multi, false));
      return;
    }
    if (!value || typeof value !== "object") return;
    const timeout = value.timeout !== undefined ? value.timeout : inheritedTimeout;
    const failure = value.failure !== undefined ? value.failure : inheritedFailure;
    checkProfile(value.profile, timeout, failure, inMultiBranchSequence);
    const isParallel = value.parallel === true;
    visit(value.template, timeout, failure, isParallel ? false : inMultiBranchSequence, isParallel);
    visit(value.recover, timeout, failure, false, false);
  };
  visit(
    config.template,
    config.timeout,
    config.failure,
    false,
    config.parallel === true,
  );
  return diagnostics;
}

function qaDiagnostics(file, config) {
  const diagnostics = [];
  const warnings = [];
  if (config.mailbox !== undefined)
    diagnostics.push("recipe.mailbox was removed; use control actions and Trace events");
  if (config.singleton === true && config.async !== true)
    diagnostics.push("singleton: requires async: true");
  diagnostics.push(...validateKnownRecipeKeys(config));
  diagnostics.push(...validateArtifactDeclarations(config));
  diagnostics.push(...validatePortablePaths(config));
  diagnostics.push(...validateHelperPaths(file, config));
  diagnostics.push(...validateEnvSecrets(config));
  diagnostics.push(...validateActorProfiles(config));
  const platformSpecificTemplate = collectTemplateStrings(config.template).some(
    (template) =>
      /(^|\s)(?:systemctl|launchctl|osascript|powershell|pwsh|cmd\.exe|apt|apt-get|dnf|yum|brew|pacman|apk)(\s|$)/i.test(
        template,
      ),
  );
  if (platformSpecificTemplate && !hasPlatformNote(config))
    diagnostics.push("platform: platform-specific templates must document platform scope");
  return { diagnostics, warnings };
}

function qaOk(qaReport) {
  return qaReport.diagnostics.length === 0 && qaReport.warnings.length === 0;
}

function validateFile(
  file,
  qa = false,
  skillContext = packageSkillContext,
  recipeRoot = undefined,
) {
  try {
    const rawConfig = readRawRecipeConfig(file);
    const config = readResolvedRecipeConfig(file, [], {
      ...(recipeRoot ? { recipeRoot } : {}),
      skillContext,
    });
    if (!config?.template)
      throw new Error("Recipe must define a non-empty template.");
    const expectedName = basename(file, extname(file));
    if (config.name !== expectedName)
      throw new Error(`Recipe identity mismatch: expected ${expectedName}, received ${config.name ?? "<none>"}`);
    const qaReport = qa ? qaDiagnostics(file, rawConfig) : { diagnostics: [], warnings: [] };
    return {
      file,
      ok: qaOk(qaReport),
      name: config.name ?? "",
      async: Boolean(config.async),
      singleton: Boolean(config.singleton),
      args: Array.isArray(config.args) ? config.args : [],
      defaults:
        config.defaults && typeof config.defaults === "object"
          ? Object.keys(config.defaults).sort()
          : [],
      imports:
        config.imports && typeof config.imports === "object"
          ? Object.keys(config.imports).sort()
          : [],
      control: Array.isArray(config.control) ? config.control : undefined,
      ...(qa
        ? {
            qa: {
              ok: qaOk(qaReport),
              diagnostics: qaReport.diagnostics,
              warnings: qaReport.warnings,
            },
          }
        : {}),
      template: config.native?.operation ?? templateKind(config.template),
    };
  } catch (error) {
    return {
      file,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function validateRecipes(argv) {
  const targetArg = argv.find((arg) => !arg.startsWith("-"));
  const all = argv.includes("--all");
  const skills = argv.includes("--skills");
  const qa = argv.includes("--qa");
  if (!targetArg || argv.includes("--help") || argv.includes("-h")) {
    return { help: true, ok: Boolean(targetArg), usage: validateRecipeUsage() };
  }
  const target = expandPath(targetArg);
  const scan = skills
    ? scanSkillRecipes(target)
    : { files: recipeFiles(target, all), failures: [], skillContext: packageSkillContext };
  const skillQaRecipeRoot = skills
    ? join(target, ".qa-empty-user-recipes")
    : undefined;
  const results = [
    ...scan.failures,
    ...scan.files.map((file) =>
      validateFile(file, qa, scan.skillContext, skillQaRecipeRoot),
    ),
  ];
  const failed = results.filter((result) => !result.ok).length;
  return {
    ok: failed === 0,
    total: results.length,
    passed: results.length - failed,
    failed,
    results,
  };
}

function summarizeReport(report) {
  const results = Array.isArray(report.results) ? report.results : [];
  return {
    ok: report.ok,
    total: report.total,
    passed: report.passed,
    failed: report.failed,
    diagnostics: results.reduce(
      (total, result) => total + (result.qa?.diagnostics?.length ?? 0),
      0,
    ),
    warnings: results.reduce(
      (total, result) => total + (result.qa?.warnings?.length ?? 0),
      0,
    ),
    failed_files: results
      .filter((result) => !result.ok)
      .map((result) => ({
        file: result.file,
        ...(result.error ? { error: result.error } : {}),
        ...(result.qa?.diagnostics?.length
          ? { diagnostics: result.qa.diagnostics }
          : {}),
        ...(result.qa?.warnings?.length
          ? { warnings: result.qa.warnings }
          : {}),
      })),
  };
}

try {
  const argv = process.argv.slice(2);
  const report = validateRecipes(argv);
  if (report.help) console.error(report.usage);
  else console.log(JSON.stringify(argv.includes("--summary") ? summarizeReport(report) : report, null, 2));
  process.exit(report.ok ? 0 : 1);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
