/**
 * Command-template async run lifecycle facade.
 * Owns: launch, state observation, listing, and message/control facade methods while runs-* subdomains own narrower run internals.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { Document } from "yaml";

import {
  assertProfileToolsAllowlistSupported,
  type CommandTemplateActorProfile,
  type CommandTemplateFailureScope,
  type CommandTemplateValue,
} from "./command-templates.ts";
import { acquireFileMutationLock, mutationLockPath, withFileMutationLock, writeJsonAtomic, writeTextAtomic } from "./file-state.ts";
import {
  CURRENT_MODEL_VALUE_KEY,
  CURRENT_THINKING_VALUE_KEY,
  collectReferencedPlaceholderNames,
  describeActiveActorProfile,
  describeCurrentPolicyProvenance,
  pruneActiveTemplateNodes,
  type CurrentPolicyProvenance,
} from "./model-context.ts";
import { RUN_LAUNCH_REQUEST_BODY_MAX_BYTES, RUN_LAUNCH_REQUEST_MAX, RUN_RECORD_READ_MAX_BYTES } from "./limits.ts";
import * as Paths from "./paths.ts";
import { encodeEmptyRunDeliveryJournal, observeDirectOrdinaryRunDeliveryJournal } from "./run-delivery.ts";
import * as RunDeliveryLineage from "./run-delivery-lineage.ts";
import { normalizeRecipeControl, readControlInputs, controlInputMismatch, type ControlInputMode } from "./recipe-control.ts";
import * as RecipesReferences from "./recipes-references.ts";
import * as Schema from "./schema.ts";
import {
  isRunLaunchRequestFile,
  resolveArtifactPaths,
  runLaunchRequestFileName,
  shadowsCanonicalRunFile,
  type RunArtifactDeclaration,
} from "./runs-artifacts.ts";
import { observeNamedRunIdentity, readRunIdentity } from "./runs-identity.ts";
import { assertLaunchRunNameSyntax, encodeDirectRunNameLedger, isDirectRunName, observeDirectRunNameLedger, recipeStem, reserveDirectRunName } from "./runs-naming.ts";
import { RUN_OUTCOME_PROTOCOL } from "./runs-outcomes.ts";
import {
  markTerminalHandled,
  signalOwnedRunProcess,
  writeCheckedRunControlEvidence,
  type DirectRunStopTarget,
  type RunProcessSignalPlan,
} from "./runs-control.ts";
import { claimFreshDirectRunDirectory, observeDirectDirectoryFrame, observeDirectRunSessionDirectories, observeDirectRunSessionVacancy, observeOwnedRunStateDirectory } from "./runs-ownership.ts";
import { captureSpawnedRunProcessIdentity, verifyRunProcessIdentity, type RunProcessIdentity } from "./runs-process.ts";
import * as RunsStart from "./runs-start.ts";
import { appendGuardedRunKillTrace, appendGuardedRunTeardownTrace, appendRunTraceEvent, LAUNCH_REQUEST_EVENT_KIND, recordGuardedRunSteerPresentation } from "./runs-trace.ts";
import * as RunsIndex from "./runs-index.ts";
import * as RunsParentTeardown from "./runs-parent-teardown.ts";
import {
  deliverRunControl,
  observeRunControlEndpoint,
  type DeliverRunControlOptions,
  type DeliverRunControlRequest,
} from "./runs-control-delivery.ts";
import { buildRunStatus, type AsyncRunStatus } from "./runs-status.ts";
import { observeOptionalStateJson, readJsonFileResilient } from "./state-readers.ts";


export type AsyncRunLaunchSource = "spawn" | "tool";

export interface AsyncRunControlEndpoint {
  path: string;
  type: "fifo" | "named-pipe";
}

function normalizeRunTransportContext(
  value: unknown,
): Record<string, string | number | boolean> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const normalized: Record<string, string | number | boolean> = {};
  for (const [key, item] of Object.entries(
    value as Record<string, unknown>,
  ).slice(0, 16)) {
    const safeKey = key.trim().slice(0, 64);
    if (!safeKey) continue;
    if (typeof item === "string") {
      normalized[safeKey] = item.trim().slice(0, 256);
      continue;
    }
    if (typeof item === "number" && Number.isFinite(item)) {
      normalized[safeKey] = item;
      continue;
    }
    if (typeof item === "boolean") normalized[safeKey] = item;
  }
  return Object.keys(normalized).length ? normalized : undefined;
}

export interface AsyncRunStartParams {
  async?: boolean;
  control_endpoint?: AsyncRunControlEndpoint;
  file?: string;
  launch_source?: AsyncRunLaunchSource;
  lifecycleHooks?: {
    onLockContention?(): void;
  };
  launch_correlation?: {
    correlation_id?: string;
    tool_call_id?: string;
  };
  name?: string;
  ownerId?: string;
  /** Internal per-work-item identity that may re-enter its own Run name after a terminal generation. */
  reenter?: boolean;
  run_id?: string;
  singleton?: boolean;
  singleton_run_id?: string;
  singleton_recipe_id?: string;
  state_dir?: string;
  tool?: string;
  template?: CommandTemplateValue;
  args?: string[];
  defaults?: Record<string, unknown>;
  recipe_dir?: string;
  skill_dir?: string;
  parallel?: boolean;
  concurrency?: number | string;
  min_successful?: number | string;
  label?: string;
  when?: boolean | string;
  timeout?: number | string;
  delay?: number | string;
  accept_output?: "review_evidence" | "preflight";
  output?: string;
  artifacts?: Record<string, RunArtifactDeclaration>;
  control?: string[];
  control_inputs?: RecipesReferences.TemplateRecipeConfig["control_inputs"];
  notification_policy?: "normal" | "silent";
  retire_when?: "children_terminal";
  retry?: number | string;
  failure?: CommandTemplateFailureScope;
  recover?: CommandTemplateValue;
  transport_context?: Record<string, unknown>;
  repeat?: number;
  values?: Record<string, unknown>;
  policy_values?: Record<string, unknown>;
  actor_context?: boolean | string;
  cwd?: string;
}

export type { AsyncRunStatus } from "./runs-status.ts";

/** Recorded in `run.json`; names the Run-directory layout contract. */
const RUN_STATE_SCHEMA = "run-kernel-v1" as const;

export interface AsyncRunMeta {
  createdAt: string;
  started_at?: string;
  cwd: string;
  launch_kind?: AsyncRunLaunchSource;
  launch_source?: AsyncRunLaunchSource;
  launch_correlation?: {
    correlation_id?: string;
    tool_call_id?: string;
  };
  ownerId?: string;
  pid: number;
  recipe?: string;
  recipe_file?: string;
  draft_recipe?: string;
  run: string;
  run_instance_id: string;
  state_dir: string;
  state_schema: typeof RUN_STATE_SCHEMA;
  outcome_protocol?: typeof RUN_OUTCOME_PROTOCOL;
  status: AsyncRunStatus;
  tool?: string;
  template: CommandTemplateValue;
  values: Record<string, unknown>;
  artifacts?: Record<string, RunArtifactDeclaration>;
  control?: string[];
  control_inputs?: RecipesReferences.TemplateRecipeConfig["control_inputs"];
  control_endpoint?: AsyncRunControlEndpoint;
  delivery_owner_id?: string;
  model_policy?: CurrentPolicyProvenance;
  notification_policy?: "normal" | "silent";
  process_identity?: RunProcessIdentity;
  profile?: CommandTemplateActorProfile;
  recipe_context_records?: RecipesReferences.TemplateRecipeContextRecord[];
  reused?: boolean;
  singleton?: boolean;
  singleton_recipe_id?: string;
  singleton_values?: Record<string, unknown>;
  transport_context?: Record<string, unknown>;
}


function packageRoot(): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  if (
    basename(moduleDir) === "lib" &&
    basename(dirname(moduleDir)) === "dist"
  ) {
    return dirname(dirname(moduleDir));
  }
  return dirname(moduleDir);
}

const PACKAGE_ROOT = packageRoot();
const RUNNER_PATH = join(PACKAGE_ROOT, "scripts", "async-runner.mjs");

function asyncRunnerArgv(stateDir: string): string[] {
  return existsSync(join(PACKAGE_ROOT, "dist", "lib", "execution.js"))
    ? [RUNNER_PATH, stateDir]
    : ["--experimental-strip-types", RUNNER_PATH, stateDir];
}

export type { RunArtifactDeclaration } from "./runs-artifacts.ts";

function resolveRunTemplate(params: AsyncRunStartParams): {
  template: CommandTemplateValue;
} {
  if (!params.template) throw new Error("spawn requires recipe or template.");
  const envelope: Record<string, unknown> = {};
  for (const key of [
    "args",
    "defaults",
    "parallel",
    "concurrency",
    "min_successful",
    "label",
    "when",
    "timeout",
    "delay",
    "accept_output",
    "output",
    "retry",
    "failure",
    "recover",
    "repeat",
  ] as const) {
    if (params[key] !== undefined) envelope[key] = params[key];
  }
  if (Object.keys(envelope).length === 0) return { template: params.template };
  if (typeof params.template === "object" && !Array.isArray(params.template)) {
    return { template: { ...envelope, ...params.template } };
  }
  return { template: { ...envelope, template: params.template } };
}

/**
 * Only a caller-chosen name or a singleton identity is exact; a Recipe name is merely the stem of an
 * allocated `<stem>-<ordinal>` name, so two launches of one Recipe never share a Run address.
 */
function launchNameIntent(caller: AsyncRunStartParams, resolved: AsyncRunStartParams) {
  const requested = typeof caller.run_id === "string" ? caller.run_id.trim() : "";
  const recipe = [resolved.file, resolved.name, requested, resolved.run_id]
    .find(value => typeof value === "string" && value.trim().length > 0) ?? "run";
  assertLaunchRunNameSyntax(requested || resolved.run_id);
  return { requested, recipe };
}

export interface AsyncRunStartOptions {
  recipeRoot?: string;
  skillContext?: RecipesReferences.ActiveSkillRecipeContext;
  /** Kernel-only: save an on-the-fly template as a draft before publication, so the Run records where its definition lives. */
  captureDraftRecipe?: (launch: Readonly<{ run: string; values: Record<string, unknown>; artifacts?: Record<string, unknown> }>) => string;
}

function resolveRecipeFile(
  file: string,
  cwd: string,
  options: AsyncRunStartOptions,
): string {
  const path = RecipesReferences.resolveRecipeReferencePath(
    file,
    cwd,
    options.skillContext,
    options.recipeRoot,
  );
  if (path) return path;
  throw new Error(
    `Recipe reference not found. Use <skill>/<recipe>, user/<recipe>, or an explicit .json/.md file path: ${file}`,
  );
}

function readRecipeFile(
  file: string,
  cwd: string,
  options: AsyncRunStartOptions,
): AsyncRunStartParams {
  const path = resolveRecipeFile(file, cwd, options);
  const raw = RecipesReferences.readRawRecipeConfig(path);
  const includeActorRecipeContext =
    raw?.actor_context !== false && raw?.actor_context !== "off";
  const config = RecipesReferences.readResolvedRecipeConfig(path, [], {
    includeActorRecipeContext,
    recipeRoot: options.recipeRoot,
    skillContext: options.skillContext,
  });
  if (!config) {
    throw new Error(`Template recipe must define template: ${path}`);
  }
  if (config.native) throw new Error(config.native.operation === "notify"
    ? "notify requires a registered tool; it cannot start a Run. Use the installed self-prompt tool, or see Install Notify in the actors Skill."
    : "Protected core Recipes cannot start a Run");
  if (config.disabled === true) {
    throw new Error(`Template recipe is disabled: ${path}`);
  }
  return {
    ...(config as AsyncRunStartParams),
    file: path,
    ...(includeActorRecipeContext ? {} : { actor_context: false }),
  };
}

function getRunIdFromFile(file: string | undefined): string | undefined {
  if (!file) return undefined;
  const name = basename(file, extname(file));
  return name || undefined;
}

function resolveStartParams(
  params: AsyncRunStartParams,
  cwd: string,
  options: AsyncRunStartOptions,
): AsyncRunStartParams {
  RecipesReferences.assertCommandGraph(params.template);
  if (!params.file) return params;
  const fileParams = readRecipeFile(params.file, cwd, options);
  const singleton = fileParams.singleton === true;
  if (singleton && fileParams.async !== true) {
    throw new Error("singleton Recipes must declare async: true");
  }
  if (singleton && (!fileParams.singleton_run_id || !fileParams.singleton_recipe_id)) {
    throw new Error("singleton Recipes must resolve one active Skill-owned singleton identity");
  }
  const singletonRun = singleton ? fileParams.singleton_run_id : undefined;
  if (singletonRun && params.run_id && params.run_id !== singletonRun) {
    throw new Error(
      `singleton Recipe run identity is run:${singletonRun}; received run:${params.run_id}`,
    );
  }
  return {
    ...fileParams,
    ...params,
    control_inputs: params.control === undefined ? fileParams.control_inputs : params.control_inputs,
    ...(singleton ? { singleton: true } : {}),
    run_id:
      singletonRun ||
      params.run_id ||
      fileParams.run_id ||
      fileParams.name ||
      getRunIdFromFile(fileParams.file),
    values: {
      ...(fileParams.values ?? {}),
      ...(params.values ?? {}),
      ...(fileParams.recipe_dir
        ? { recipe_dir: fileParams.recipe_dir }
        : {}),
      ...(fileParams.skill_dir ? { skill_dir: fileParams.skill_dir } : {}),
    },
  };
}

function readJson(path: string): Record<string, unknown> | undefined {
  return readJsonFileResilient<Record<string, unknown> | undefined>(
    path,
    undefined,
  ).value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isFalsyValue(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return true;
  const normalized = String(value).trim().toLowerCase();
  return (
    normalized === "" ||
    normalized === "0" ||
    normalized === "false" ||
    normalized === "no"
  );
}

function stringReferencesPlaceholder(
  value: string,
  placeholder: string,
): boolean {
  return new RegExp(`\\{\\s*${placeholder}\\s*\\}`).test(value);
}

function collectUnresolvedCurrentPlaceholderReferences(
  value: unknown,
  values: Record<string, unknown>,
  placeholder: string,
  valueKey: string,
  referencedNames?: Set<string>,
  path = "template",
  refs: string[] = [],
): string[] {
  if (typeof value === "string") {
    if (
      stringReferencesPlaceholder(value, placeholder) &&
      isFalsyValue(values[valueKey])
    ) {
      refs.push(path);
    }
    return refs;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      collectUnresolvedCurrentPlaceholderReferences(
        item,
        values,
        placeholder,
        valueKey,
        referencedNames,
        `${path}[${index}]`,
        refs,
      ),
    );
    return refs;
  }
  if (!isRecord(value)) return refs;
  for (const [key, child] of Object.entries(value)) {
    if (key === "defaults" && isRecord(child)) {
      for (const [defaultKey, defaultValue] of Object.entries(child)) {
        if (referencedNames && !referencedNames.has(defaultKey)) continue;
        if (
          typeof defaultValue === "string" &&
          stringReferencesPlaceholder(defaultValue, placeholder) &&
          (isFalsyValue(values[defaultKey]) ||
            (typeof values[defaultKey] === "string" &&
              stringReferencesPlaceholder(values[defaultKey], placeholder))) &&
          isFalsyValue(values[valueKey])
        ) {
          refs.push(`${path}.defaults.${defaultKey}`);
        }
      }
      continue;
    }
    if (key === "profile") continue;
    collectUnresolvedCurrentPlaceholderReferences(
      child,
      values,
      placeholder,
      valueKey,
      referencedNames,
      `${path}.${key}`,
      refs,
    );
  }
  return refs;
}

function assertCurrentPlaceholderReferencesResolved(
  template: CommandTemplateValue,
  defaults: Record<string, unknown> | undefined,
  values: Record<string, unknown>,
  modelPolicy: CurrentPolicyProvenance,
): void {
  const activeTemplate = pruneActiveTemplateNodes(template, values);
  const referencedNames = collectReferencedPlaceholderNames(
    activeTemplate,
    defaults,
  );
  const checks = [
    {
      label: "model",
      placeholder: "current_model",
      valueKey: CURRENT_MODEL_VALUE_KEY,
    },
    {
      label: "thinking level",
      placeholder: "current_thinking",
      valueKey: CURRENT_THINKING_VALUE_KEY,
    },
  ];
  for (const check of checks) {
    const refs = collectUnresolvedCurrentPlaceholderReferences(
      activeTemplate,
      values,
      check.placeholder,
      check.valueKey,
      referencedNames,
    );
    if (defaults) {
      collectUnresolvedCurrentPlaceholderReferences(
        { defaults },
        values,
        check.placeholder,
        check.valueKey,
        referencedNames,
        "recipe",
        refs,
      );
    }
    if (refs.length === 0) continue;
    throw Object.assign(
      new Error(
        `Template recipe requires the current Pi ${check.label} for inheritance, but no current ${check.label} was available. Pass explicit values or launch from a Pi session with a selected ${check.label}. unresolved=${refs.slice(0, 4).join(",")}`,
      ),
      { model_policy: modelPolicy },
    );
  }
}

/** Initial support bytes for the isolated layout. Inert data only: no reads, vacancy, writes or launch admission. */
export function planDirectRunSessionSeed(root: string, ownerId: string): Readonly<{
  directory: string;
  files: readonly Readonly<{ path: string; text: string }>[];
}> | undefined {
  const paths = isAbsolute(root) && resolve(root) === root ? Paths.directRunSessionPaths(root, ownerId) : undefined;
  if (!paths) return undefined;
  return Object.freeze({ directory: paths.directory, files: Object.freeze([
    Object.freeze({ path: paths.ledgerPath, text: encodeDirectRunNameLedger(ownerId) }),
    Object.freeze({ path: paths.deliveryPath, text: encodeEmptyRunDeliveryJournal(ownerId) }),
  ]) });
}

/** Admit an intact existing support set; never bootstrap or retain mutable support-file stamps as the session lifetime. */
export function observeRetainedDirectRunSession(root: string, ownerId: string, sessionIsCurrent: () => boolean):
  Readonly<{ frame(): boolean; unchanged(): boolean }> | undefined {
  try {
    if (sessionIsCurrent() !== true) return undefined;
    const directories = observeDirectRunSessionDirectories(root, ownerId);
    if (directories.state !== "observed") return undefined;
    const { unchanged } = directories;
    const current = () => sessionIsCurrent() === true && unchanged();
    if (!current()) return undefined;
    const names = observeDirectRunNameLedger(directories.paths.ledgerPath, ownerId);
    if (!names || !current()) return undefined;
    const delivery = observeDirectOrdinaryRunDeliveryJournal(root, ownerId, unchanged);
    if (!delivery || !current()) return undefined;
    const stillIntact = () => current() && names.unchanged() && delivery.unchanged() && unchanged();
    return stillIntact() ? Object.freeze({ frame: unchanged, unchanged: stillIntact }) : undefined;
  } catch { return undefined; }
}

/** Cooperative first-use admission under the canonical root lock. The caller owns the original SDK lifetime. */
export function admitDirectRunSession(root: string, ownerId: string, sessionIsCurrent: () => boolean): ReturnType<typeof observeRetainedDirectRunSession> {
  try {
    if (sessionIsCurrent() !== true) return undefined;
    const seed = planDirectRunSessionSeed(root, ownerId);
    const parent = seed && observeDirectDirectoryFrame(root);
    if (!seed || !parent) return undefined;
    const current = () => sessionIsCurrent() === true && parent.unchanged();
    const expectedLockPath = mutationLockPath(root);
    if (!current()) return undefined;
    const admitted = withFileMutationLock(root, () => {
      if (!current()) return undefined;
      const vacancy = observeDirectRunSessionVacancy(root, ownerId);
      if (vacancy.state === "occupied") return observeRetainedDirectRunSession(root, ownerId, current);
      if (vacancy.state !== "absent" || !current() || !vacancy.unchanged()) return undefined;
      mkdirSync(seed.directory);
      if (!current()) return undefined;
      const child = observeDirectDirectoryFrame(seed.directory);
      if (!child) return undefined;
      const created = () => current() && child.unchanged();
      for (const { path, text } of seed.files) {
        if (!created()) return undefined;
        writeFileSync(path, text, { flag: "wx" });
      }
      return observeRetainedDirectRunSession(root, ownerId, created);
    }, { expectedLockPath, onBeforeLockPublish() {
      if (!current()) throw new Error("Flat Run session changed before initialization lock publication");
    } });
    return current() && admitted?.unchanged() ? admitted : undefined;
  } catch { return undefined; }
}

interface DirectSessionLaunch {
  readonly root: string;
  readonly ownerId: string;
  readonly sessionIsCurrent: () => boolean;
}

function directLaunchLineage(ownerId: string): RunDeliveryLineage.RunDeliveryLineage {
  const lineage = RunDeliveryLineage.inheritedRunDeliveryLineage(ownerId);
  if (!lineage || lineage.delivery_parent || lineage.delivery_owner_id !== ownerId) {
    throw new Error("Flat Run launch cannot join inherited delivery lineage: this process runs inside an Actor, and only a coordinator Pi session can launch Runs. " +
      "Do not retry; report the needed work to the coordinator.");
  }
  return lineage;
}

export interface NestedLaunchReceipt {
  result: "forwarded_to_coordinator" | "already_forwarded";
  launched: false;
  request: string;
}

/**
 * An Actor cannot launch Runs. Its valid request is recorded once on its own Run as an urgent checkpoint, which
 * the coordinator receives and decides on. `undefined` means this process is not inside an Actor.
 */
export function forwardNestedLaunchRequest(ownerId: string | undefined, params: AsyncRunStartParams, cwd: string,
  options: AsyncRunStartOptions = {}, toolValues?: Record<string, unknown>): NestedLaunchReceipt | undefined {
  const lineage = RunDeliveryLineage.inheritedRunDeliveryLineage(ownerId);
  const parent = lineage?.delivery_parent;
  if (!lineage || !parent || lineage.delivery_owner_id === ownerId) return undefined;
  // The Actor's own mistakes come back to it; only a launchable request reaches the coordinator.
  resolveRunTemplate(resolveStartParams(params, cwd, options));
  if (params.file) resolveRecipeFile(params.file, cwd, options);
  const refuse = (reason: string): never => {
    throw new Error(`Launch request was not forwarded: ${reason} Nothing was started. ` +
      "Do not retry; report the needed work in your final answer.");
  };
  const identity = observeNamedRunIdentity(parent.state_dir, parent.run, lineage.delivery_owner_id);
  if (identity.state !== "available" || identity.identity.run_instance_id !== parent.run_instance_id) {
    return refuse("this Actor's own Run could not be verified.");
  }
  if (identity.direct_attention !== "normal") return refuse("this Actor's Run does not send checkpoints to its coordinator.");
  // What the Actor asked for; runtime-injected model values would only repeat the Actor's own session.
  const values = { ...(toolValues ?? params.values) };
  delete values[CURRENT_MODEL_VALUE_KEY];
  delete values[CURRENT_THINKING_VALUE_KEY];
  const request = params.tool ? { tool: params.tool, as: params.run_id, values }
    : { recipe: params.file, template: params.template, as: params.run_id, values, artifacts: params.artifacts };
  const selected = Object.fromEntries(Object.entries(request).filter(([, value]) => value !== undefined &&
    !(value && typeof value === "object" && Object.keys(value).length === 0)));
  const content = `${JSON.stringify(selected, null, 2)}\n`;
  const id = createHash("sha256").update(content).digest("hex").slice(0, 16);
  const label = typeof selected.tool === "string" ? `tool ${selected.tool}`
    : typeof selected.recipe === "string" ? `Recipe ${selected.recipe}` : "an inline template";
  const receipt = (result: NestedLaunchReceipt["result"]): NestedLaunchReceipt => ({ result, launched: false, request: label });
  const path = join(parent.state_dir, runLaunchRequestFileName(id));
  if (existsSync(path)) return receipt("already_forwarded");
  if (readdirSync(parent.state_dir).filter(isRunLaunchRequestFile).length >= RUN_LAUNCH_REQUEST_MAX) {
    return refuse(`this Run already forwarded ${RUN_LAUNCH_REQUEST_MAX} launch requests.`);
  }
  try { writeFileSync(path, content, { flag: "wx" }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return receipt("already_forwarded");
    throw error;
  }
  try {
    appendRunTraceEvent(parent.state_dir, {
      kind: LAUNCH_REQUEST_EVENT_KIND,
      attention: "steer",
      summary: `This Actor asks to launch ${label}. Nothing was started; you decide whether to launch it.`,
      data: { request: launchRequestPreview(selected), run_files: [path] },
    });
  } catch (error) {
    // An unrecorded request must stay repeatable.
    rmSync(path, { force: true });
    throw error;
  }
  return receipt("forwarded_to_coordinator");
}

/** The coordinator decides from the request itself: show as much of it as one checkpoint holds, with an exact gap. */
function launchRequestPreview(request: Record<string, unknown>): string {
  let shown = "", bytes = 0, omitted = 0;
  for (const point of new Document(request).toString({ lineWidth: 0 }).trimEnd().toWellFormed()) {
    bytes += Buffer.byteLength(point);
    if (bytes <= RUN_LAUNCH_REQUEST_BODY_MAX_BYTES) shown += point; else omitted++;
  }
  return omitted ? `${shown}\n[${omitted} characters omitted]` : shown;
}

function reserveDirectLaunch(caller: AsyncRunStartParams, resolved: AsyncRunStartParams, direct: DirectSessionLaunch) {
  if (resolved.state_dir !== undefined || resolved.reenter === true ||
    resolved.retire_when !== undefined || resolved.ownerId !== direct.ownerId) {
    throw new Error("Flat Run launch requires an ordinary fresh Run in its bound session");
  }
  if (direct.sessionIsCurrent() !== true) throw new Error("Flat Run launch session is unavailable or changed");
  directLaunchLineage(direct.ownerId);
  const directories = observeDirectRunSessionDirectories(direct.root, direct.ownerId);
  if (directories.state !== "observed") throw new Error("Flat Run launch session directories are unavailable");
  const sessionIsCurrent = () => direct.sessionIsCurrent() === true && directories.unchanged();
  const assertSession = () => { if (!sessionIsCurrent()) throw new Error("Flat Run launch session is unavailable or changed"); };
  const { requested, recipe } = launchNameIntent(caller, resolved);
  // A singleton keeps one address per session: its Recipe's name, taken over by each later execution.
  const request: Parameters<typeof reserveDirectRunName>[3] = resolved.singleton === true
    ? { kind: "reenter", name: resolved.singleton_run_id ?? recipeStem(recipe) }
    : requested ? { kind: "explicit", name: requested } : { kind: "auto", stem: recipeStem(recipe) };
  const reservation = reserveDirectRunName(direct.root, direct.ownerId, recipe, request, { sessionIsCurrent });
  if (reservation.state === "refused") {
    throw new Error(reservation.reason === "run_name_taken"
      ? `Run name run:${requested} was already used in this session; choose another name or omit it.`
      : `Flat Run name reservation failed: ${reservation.reason}`);
  }
  assertSession();
  return { reservation, assertSession };
}

function spawnDirectRunner(stderr: string, recheck: () => void,
  launch: (fd: number) => ChildProcess): { child: ChildProcess; cleanupErrors: unknown[] } {
  const fds: number[] = [], cleanupErrors: unknown[] = [];
  let failed = false, failure: unknown;
  try {
    recheck();
    fds.push(openSync(stderr, "ax"));
    recheck();
    return { child: launch(fds[0]!), cleanupErrors };
  } catch (error) { failed = true; failure = error; throw error; }
  finally {
    for (const fd of fds) { try { closeSync(fd); } catch (error) { cleanupErrors.push(error); } }
    if (failed && cleanupErrors.length) throw new AggregateError([failure, ...cleanupErrors], "Flat Run launch and capture cleanup failed", { cause: failure });
  }
}

/** The slot must hold this session's own finished execution of the same singleton Recipe, or only its claim. */
function assertReplaceableSingletonSlot(stateDir: string, run: string, startParams: AsyncRunStartParams): void {
  const metaPath = join(stateDir, "run.json");
  const meta = readJson(metaPath);
  if (meta ? meta.ownerId !== startParams.ownerId || meta.run !== run || meta.singleton !== true ||
      meta.singleton_recipe_id !== startParams.singleton_recipe_id : existsSync(metaPath)) {
    throw new Error(`Singleton Recipe ${startParams.singleton_recipe_id} cannot start: run:${run} in this session holds another or unreadable Run.`);
  }
  RunsStart.assertNoActiveRunState(stateDir, readJson, RUNNER_PATH);
}

const FLAT_SINGLETON_EXECUTION_KEYS: readonly string[] = ["run_id", "state_dir", "trace_file"];

/** Values that identify a flat singleton's startup contract; per-execution address values never do. */
function flatSingletonValues(startParams: AsyncRunStartParams): Record<string, unknown> {
  const argSpec = Schema.parseToolArgDeclarationList(startParams.args ?? []);
  if (argSpec.error) throw new Error(argSpec.error);
  const values = Schema.normalizeRuntimeValues({
    ...argSpec.defaults, ...(startParams.defaults || {}), ...(startParams.values || {}),
    run_id: "singleton-probe", state_dir: "singleton-probe", trace_file: "singleton-probe",
  }, argSpec.argTypes);
  return Object.fromEntries([...argSpec.args].filter(key => !FLAT_SINGLETON_EXECUTION_KEYS.includes(key)).map(key => [key, values[key]]));
}

/**
 * Service-wide admission under one root-scoped lock: an active same-Recipe singleton elsewhere refuses, a compatible
 * active one in this session is returned, anything else starts the next execution. Never claims a directory itself.
 */
function withFlatSingletonAdmission(resolved: AsyncRunStartParams, direct: DirectSessionLaunch,
  launch: () => AsyncRunMeta): AsyncRunMeta {
  const recipeId = resolved.singleton_recipe_id;
  if (!recipeId) throw new Error("singleton Recipes must resolve one active Skill-owned singleton identity");
  if (direct.sessionIsCurrent() !== true) throw new Error("Flat Run launch session is unavailable or changed");
  const release = acquireFileMutationLock(join(direct.root, ".singleton", encodeURIComponent(recipeId)));
  try {
    const own = Paths.directRunSessionPaths(direct.root, direct.ownerId)?.directory;
    let sessions: string[];
    try { sessions = readdirSync(direct.root).filter(name => Paths.isDirectRunSessionKey(name)).sort(); }
    catch (error) { if ((error as NodeJS.ErrnoException)?.code === "ENOENT") sessions = []; else throw error; }
    for (const session of sessions) {
      const directory = join(direct.root, session);
      let runs: string[];
      try { runs = readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory() && isDirectRunName(entry.name)).map(entry => entry.name).sort(); }
      catch (error) { if ((error as NodeJS.ErrnoException)?.code === "ENOENT") continue; throw error; }
      for (const run of runs) {
        const stateDir = join(directory, run);
        const meta = readJson(join(stateDir, "run.json"));
        if (!meta || meta.singleton !== true || meta.singleton_recipe_id !== recipeId) continue;
        // Pending stop, identity mismatch or an unreadable owner fail closed; a terminal or dead runner is not a live service.
        const active = RunsStart.readActiveOwnedRunState(stateDir, readJson, RUNNER_PATH);
        if (!active) continue;
        if (directory !== own || active.ownerId !== direct.ownerId) {
          throw new Error(`Singleton Recipe ${recipeId} is already running for another logical session: ${String(active.run ?? run)}. `
            + "Control it from its owning session or stop it before starting a second service.");
        }
        if (!isDeepStrictEqual(active.singleton_values ?? {}, flatSingletonValues(resolved)) ||
            !isDeepStrictEqual(active.control ?? [], resolved.control ?? []) ||
            !isDeepStrictEqual(active.control_inputs, resolved.control_inputs)) {
          throw new Error(`Active singleton Run ${String(active.run ?? run)} has incompatible Recipe identity, owner, startup values or Control contract. `
            + "Stop it before changing singleton configuration.");
        }
        const slot = readRunIdentity(stateDir, { run, ownerId: direct.ownerId, run_instance_id: String(active.run_instance_id) });
        if (slot.state !== "available" || active.run !== run || active.state_dir !== stateDir || direct.sessionIsCurrent() !== true || !slot.unchanged()) {
          throw new Error("Active singleton Run could not be bound to this session");
        }
        return { ...(active as unknown as AsyncRunMeta),
          ...(resolved.launch_source ? { launch_kind: resolved.launch_source, launch_source: resolved.launch_source } : {}),
          ...(resolved.launch_correlation ? { launch_correlation: resolved.launch_correlation } : {}),
          reused: true };
      }
    }
    return launch();
  } finally { release(); }
}

/** Kernel-only launch into an admitted session. */
export function startDirectSessionRun(params: AsyncRunStartParams, cwd: string, direct: DirectSessionLaunch, options: AsyncRunStartOptions = {}): AsyncRunMeta {
  if (direct.sessionIsCurrent() !== true || (params.ownerId !== undefined && params.ownerId !== direct.ownerId)) {
    throw new Error("Flat Run launch session is unavailable or changed");
  }
  return startRunInternal({ ...params, ownerId: direct.ownerId }, cwd, options, direct);
}

function startRunInternal(
  params: AsyncRunStartParams,
  cwd: string,
  options: AsyncRunStartOptions,
  direct: DirectSessionLaunch,
): AsyncRunMeta {
  const resolvedParams = resolveStartParams(params, cwd, options);
  const launch = () => startResolvedRun(resolvedParams, params, cwd, options, direct);
  return resolvedParams.singleton === true ? withFlatSingletonAdmission(resolvedParams, direct, launch) : launch();
}

function startResolvedRun(resolvedParams: AsyncRunStartParams, params: AsyncRunStartParams, cwd: string, options: AsyncRunStartOptions,
  direct: DirectSessionLaunch): AsyncRunMeta {
  const flat = reserveDirectLaunch(params, resolvedParams, direct);
  const { name: run, state_dir: stateDir } = flat.reservation;
  const startParams = { ...resolvedParams, run_id: run };
  const resolved = resolveRunTemplate(startParams);
  const recipeFile = startParams.file
    ? resolveRecipeFile(startParams.file, cwd, options)
    : undefined;
  const argSpec = Schema.parseToolArgDeclarationList(startParams.args ?? []);
  if (argSpec.error) throw new Error(argSpec.error);
  const declaredArgs = new Set(argSpec.args);
  for (const key of Object.keys(startParams.defaults ?? {})) {
    if (declaredArgs.size > 0 && !declaredArgs.has(key))
      throw new Error(`Unknown Recipe default argument: ${key}`);
  }
  const values = Schema.normalizeRuntimeValues(
    {
      ...argSpec.defaults,
      ...(startParams.defaults || {}),
      ...(startParams.values || {}),
      run_id: run,
      state_dir: stateDir,
      trace_file: join(stateDir, "trace.jsonl"),
    },
    argSpec.argTypes,
  );
  const runtimeTemplate =
    resolved.template &&
    typeof resolved.template === "object" &&
    !Array.isArray(resolved.template)
      ? {
          ...resolved.template,
          defaults: {
            ...(resolved.template.defaults ?? {}),
            ...values,
          },
        }
      : resolved.template;
  const modelPolicy = describeCurrentPolicyProvenance({
    defaults: startParams.defaults,
    resolvedValues: values,
    template: resolved.template,
    values: startParams.policy_values ?? startParams.values ?? {},
  });
  const activeProfile = describeActiveActorProfile({
    defaults: startParams.defaults,
    template: resolved.template,
    values,
  });
  assertProfileToolsAllowlistSupported(
    activeProfile,
    { ...(startParams.defaults ?? {}), ...values },
  );
  assertCurrentPlaceholderReferencesResolved(
    resolved.template,
    startParams.defaults,
    values,
    modelPolicy,
  );
  const singletonValues = Object.fromEntries(
    [...declaredArgs].filter((key) => !FLAT_SINGLETON_EXECUTION_KEYS.includes(key)).map((key) => [key, values[key]]),
  );
  const declaredArtifacts = resolveArtifactPaths(startParams.artifacts, { ...(startParams.defaults || {}), ...values });
  for (const declaration of Object.values(declaredArtifacts ?? {})) {
    const path = typeof declaration === "string" ? declaration : declaration.path;
    if (shadowsCanonicalRunFile(path, stateDir, cwd)) {
      throw new Error(`Run artifact declaration shadows a canonical Run file: ${path}`);
    }
  }
  flat.assertSession();
  const releaseStartLock = RunsStart.acquireStateStartLock(stateDir, {
    onContention: startParams.lifecycleHooks?.onLockContention,
  });
  try {
    // Only a singleton returns to an existing slot; service state it keeps there survives the next execution.
    const retained = startParams.singleton === true && existsSync(stateDir);
    if (retained) assertReplaceableSingletonSlot(stateDir, run, startParams);
    // Serialize birth (but not the runner launch) with empty-session expiry. The slot lock is already held.
    const directDirectory = retained
      ? observeOwnedRunStateDirectory(stateDir, run, flat.assertSession)
      : withFileMutationLock(direct.root, () => claimFreshDirectRunDirectory(stateDir, run, flat.assertSession),
        { expectedLockPath: mutationLockPath(direct.root) });
    const assertDirectFrame = () => {
      if (!directDirectory()) throw new Error("Flat Run launch directory or session changed");
    };
    const writeState = (path: string, value: unknown, exclusive = true) => {
      const content = `${JSON.stringify(value, null, 2)}\n`;
      assertDirectFrame();
      writeTextAtomic(path, content, { createParent: false, exclusive, onBeforeReplace: assertDirectFrame });
    };
    // The runner process itself prints only diagnostics; both of its streams go to the error file.
    const stderr = join(stateDir, "stderr.txt");
    const recipe = startParams.name || getRunIdFromFile(recipeFile);
    const includeActorRecipeContext =
      startParams.actor_context !== false &&
      startParams.actor_context !== "off";
    const recipeContextRecords =
      recipeFile && includeActorRecipeContext
        ? RecipesReferences.buildRecipeContextRecords(
            recipeFile,
            options.skillContext,
            options.recipeRoot,
          ).map((record, index) =>
            index === 0 &&
            startParams.launch_source === "tool" &&
            record.source_kind === "explicit_file_recipe"
              ? {
                  ...record,
                  logical_reference: record.name,
                  source_kind: "user_registry_capability" as const,
                }
              : record,
          )
        : undefined;
    const argv = asyncRunnerArgv(stateDir);
    const transportContext = normalizeRunTransportContext(
      startParams.transport_context,
    );
    const artifacts = declaredArtifacts;
    const runInstanceId = randomUUID();
    const deliveryLineage = directLaunchLineage(direct.ownerId);
    const meta: AsyncRunMeta = {
      createdAt: new Date().toISOString(),
      cwd,
      ...(startParams.launch_source
        ? {
            launch_kind: startParams.launch_source,
            launch_source: startParams.launch_source,
          }
        : {}),
      ...(startParams.launch_correlation
        ? { launch_correlation: startParams.launch_correlation } : {}),
      ...(startParams.ownerId ? { ownerId: startParams.ownerId } : {}),
      pid: 0,
      ...(recipe ? { recipe } : {}),
      ...(recipeFile ? { recipe_file: recipeFile } : {}),
      run,
      run_instance_id: runInstanceId,
      state_dir: stateDir,
      state_schema: RUN_STATE_SCHEMA,
    outcome_protocol: RUN_OUTCOME_PROTOCOL,
      status: "running",
      ...(startParams.tool ? { tool: startParams.tool } : {}),
      template: runtimeTemplate,
      values,
      model_policy: modelPolicy,
      ...(activeProfile ? { profile: activeProfile } : {}),
      ...(artifacts ? { artifacts } : {}),
      ...(startParams.control ? { control: startParams.control } : {}),
      ...(startParams.control_inputs ? { control_inputs: startParams.control_inputs } : {}),
      ...(startParams.control_endpoint
        ? { control_endpoint: startParams.control_endpoint }
        : {}),
      delivery_owner_id: deliveryLineage.delivery_owner_id,
      ...(startParams.notification_policy === "silent"
        ? { notification_policy: "silent" as const }
        : {}),
      ...(recipeContextRecords && recipeContextRecords.length > 0
        ? { recipe_context_records: recipeContextRecords }
        : {}),
      ...(startParams.singleton === true
        ? {
            singleton: true,
            singleton_recipe_id: startParams.singleton_recipe_id,
            singleton_values: singletonValues,
          }
        : {}),
      ...(transportContext
        ? { transport_context: transportContext } : {}),
    };
    // Finish fallible metadata assembly before clearing retained evidence or opening captures.
    if (options.captureDraftRecipe) {
      meta.draft_recipe = options.captureDraftRecipe({ run, values, ...(artifacts ? { artifacts } : {}) });
    }
    directLaunchLineage(direct.ownerId);
    assertDirectFrame();
    if (retained) RunsStart.prepareStateDirForStart(stateDir, readJson, RUNNER_PATH);
    // A retained singleton slot replaces the finished generation's record; every other launch creates it.
    writeState(join(stateDir, "run.json"), meta, !retained);
    writeState(join(stateDir, "steps.json"), {
      version: 1,
      run: meta.run,
      run_instance_id: meta.run_instance_id,
      status: "starting",
      model_policy: modelPolicy,
      ...(activeProfile ? { profile: activeProfile } : {}),
      active_subagents: 0,
      completed: 0,
      failures: [],
      commands: [],
      updated_at: new Date().toISOString(),
    });
    const launchRunner = (fd: number) => spawn(process.execPath, argv, {
      cwd,
      detached: true,
      env: RunDeliveryLineage.runDeliveryChildEnv(deliveryLineage, {
        run,
        run_instance_id: runInstanceId,
        state_dir: stateDir,
      }),
      stdio: ["ignore", fd, fd],
    });
    const flatSpawn = spawnDirectRunner(stderr, assertDirectFrame, launchRunner);
    const child = flatSpawn.child;
    meta.pid = child.pid ?? 0;
    const processIdentity = captureSpawnedRunProcessIdentity(
      child,
      cwd,
      stateDir,
      RUNNER_PATH,
    );
    if (processIdentity) meta.process_identity = processIdentity;
    writeState(join(stateDir, "run.json"), meta, false);
    appendRunTraceEvent(stateDir, {
      kind: "run.start",
      summary: `Run ${run} started`,
      data: {
        pid: meta.pid,
        run_instance_id: meta.run_instance_id,
      },
    });
    child.unref();
    const cleanup = flatSpawn.cleanupErrors;
    if (cleanup.length === 1) throw cleanup[0];
    if (cleanup.length > 1) throw new AggregateError(cleanup, "Flat Run capture cleanup failed after launch", { cause: cleanup[0] });
    return meta;
  } finally {
    releaseStartLock();
  }
}

/** Status of the Run in an absolute Run directory. The caller owns session selection and source fences. */
export function getRunStatus(stateDir: string): Record<string, unknown> {
  const meta = readJson(join(stateDir, "run.json"));
  if (!meta) throw new Error(`Run not found: ${stateDir}`);
  return buildRunStatus(stateDir, meta, readJson);
}

export type {
  ParentRunTeardownAttempt,
  ParentRunTeardownDiscoveryFailure,
  ParentRunTeardownResult,
} from "./runs-parent-teardown.ts";

function recordParentTeardownAttempt(attempt: RunsParentTeardown.ParentRunTeardownAttempt, options: { trigger?: string },
  observe: (stateDir: string) => Record<string, unknown>, isCurrent: () => boolean): void {
  const current = observe(attempt.stateDir);
  if (!attempt.runInstanceId || current.run_instance_id !== attempt.runInstanceId) {
    throw new Error("run generation changed before teardown evidence");
  }
  const input = {
    summary: `Parent teardown ${attempt.outcome}`,
    data: { outcome: attempt.outcome, owner_id: attempt.ownerId, reason: attempt.reason,
      run: attempt.run, run_instance_id: attempt.runInstanceId, trigger: options.trigger ?? "parent_shutdown" },
    ...(attempt.outcome === "failed" ? { level: "error" as const } : {}),
  };
  appendGuardedRunTeardownTrace(attempt.stateDir, input, isCurrent);
}

/** Session shutdown; the caller consumes the exact session lifetime before invoking the canonical stop owner. */
export function teardownDirectSessionRuns(root: string, ownerId: string, isCurrentShutdown: () => boolean,
  options: { trigger?: string } = {}): RunsParentTeardown.ParentRunTeardownResult {
  type ObservedRun = RunsIndex.DirectRunDirectoryDiscovery["runs"][number];
  const rows = new Map<string, ObservedRun>();
  const assertScope = () => {
    if (isCurrentShutdown() !== true) throw new Error("Direct Run shutdown lifetime changed");
  };
  const assertCurrent = (stateDir: string): ObservedRun => {
    assertScope();
    const row = rows.get(stateDir);
    if (!row || !row.unchanged()) throw new Error("Direct Run shutdown directory or generation changed");
    assertScope();
    return row;
  };
  const observe = (stateDir: string): Record<string, unknown> => {
    const row = assertCurrent(stateDir);
    const status = getRunStatus(stateDir);
    assertCurrent(stateDir);
    if (status.state_dir !== row.state_dir || status.ownerId !== ownerId || status.run !== row.run || status.run_instance_id !== row.run_instance_id) {
      throw new Error("Direct Run shutdown status identity changed");
    }
    return status;
  };
  return RunsParentTeardown.teardownParentRuns(ownerId, {
    getRunStatus: observe,
    killRun(stateDir, expected) {
      const fence = () => { assertCurrent(stateDir); };
      const result = stopRun(stateDir, "SIGKILL", "run.kill", { ...expected, onLocked: fence }, fence);
      return Object.hasOwn(result, "stopped") ? { killed: result.stopped, ...result } : result;
    },
    listRunStatuses() {
      assertScope();
      const discovery = RunsIndex.discoverDirectRunSessionDirs(root, ownerId);
      assertScope();
      const failures: RunsParentTeardown.ParentRunTeardownDiscoveryFailure[] = discovery.issues.map(issue => ({ path: issue.path, reason: issue.reason }));
      const statuses = discovery.runs.flatMap(row => {
        rows.set(row.state_dir, row);
        try { return [observe(row.state_dir)]; }
        catch (error) {
          failures.push({ path: row.state_dir, reason: error instanceof Error ? error.message : String(error) });
          return [];
        }
      });
      return { failures, statuses };
    },
    recordAttempt: attempt => recordParentTeardownAttempt(attempt, options, observe, () => {
      const row = assertCurrent(attempt.stateDir);
      return row.run_instance_id === attempt.runInstanceId && row.run === attempt.run && attempt.ownerId === ownerId;
    }),
  });
}

export type {
  DeliverRunControlOptions,
  DeliverRunControlRequest,
} from "./runs-control-delivery.ts";

export interface SendRunControlOptions extends DeliverRunControlOptions {
  ownerId?: string;
  declared?: { run: string; inputMode?: ControlInputMode; selectionCurrent?: () => boolean };
}

export async function sendRunControl(
  stateDir: string,
  request: DeliverRunControlRequest,
  options: SendRunControlOptions = {},
): Promise<Record<string, unknown>> {
  const releaseControlLock = RunsStart.acquireStateStartLock(stateDir);
  let requestFailed = false, requestFailure: unknown;
  try {
    const status = getRunStatus(stateDir);
    const run = String(status.run ?? stateDir);
    if (options.ownerId !== undefined && status.ownerId !== options.ownerId) {
      throw Object.assign(new Error(`Run ownership changed: ${run}`), {
        reason: "owner_mismatch",
      });
    }
    if (status.run_instance_id !== request.run_instance_id) {
      throw Object.assign(new Error(`Run generation changed: ${run}`), {
        reason: "generation_mismatch",
      });
    }
    if (status.status !== "running") {
      throw Object.assign(new Error(`Run is not running: ${run}`), {
        reason: "terminal_state",
      });
    }
    const pid = Number(status.pid || 0);
    const identity = verifyRunProcessIdentity(
      pid,
      status.process_identity as RunProcessIdentity | undefined,
    );
    if (!identity.valid) {
      throw Object.assign(
        new Error(`Run process identity ${identity.status}: ${run}`),
        { reason: `process_identity_${identity.status}` },
      );
    }
    // Public callers select a declaration before locking. Recheck it against
    // this generation; an Inspector ticket additionally binds the visible row.
    const expected = options.declared;
    if (expected) {
      const actions = normalizeRecipeControl(status.control) ?? [];
      const mode = readControlInputs(actions, status.control_inputs)[request.action];
      if (run !== expected.run || !actions.includes(request.action) || mode !== expected.inputMode)
        throw new Error("Control declaration changed");
      const mismatch = controlInputMismatch(mode, request.input);
      if (mismatch) throw new Error(mismatch);
      if (expected.selectionCurrent) {
        const endpoint = observeRunControlEndpoint(stateDir, request.run_instance_id);
        if (!mode || endpoint.state !== "observed" || !endpoint.openedAt ||
            !expected.selectionCurrent() || !endpoint.unchanged())
          throw new Error("Control selection or readiness unavailable");
      }
    }
    return await deliverRunControl(run, stateDir, request, options);
  } catch (error) {
    requestFailed = true; requestFailure = error;
    throw error;
  } finally {
    try { releaseControlLock(); }
    catch (releaseError) {
      if (requestFailed) throw new AggregateError([requestFailure, releaseError],
        "Run Control request and lifecycle release failed; effects may already exist.", { cause: requestFailure });
      throw releaseError;
    }
  }
}

export { getRunProcessSignalPlan } from "./runs-control.ts";
export type { RunProcessSignalPlan } from "./runs-control.ts";

function readStopEvidence(path: string, isCurrent?: () => boolean) {
  if (!isCurrent) return { value: readJson(path), write: (value: unknown) => writeJsonAtomic(path, value) };
  if (isCurrent() !== true) throw new Error("Direct Run stop selection changed");
  const source = observeOptionalStateJson(path, RUN_RECORD_READ_MAX_BYTES);
  if (isCurrent() !== true || !source.unchanged()) throw new Error("Direct Run stop source changed");
  const data = source.state === "observed" ? source.value : undefined;
  return { value: data as Record<string, unknown> | undefined,
    write: (value: unknown) => writeCheckedRunControlEvidence(path, value, isCurrent, source.unchanged) };
}

function checkedCaptureSize(file: string): number {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile()) throw new Error("Direct Run capture evidence unavailable");
    return stat.size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return 0;
    throw error;
  }
}

function finalizeInterruptedExecution(
  stateDir: string,
  phase: "cancelled" | "killed",
  signal: NodeJS.Signals,
  isCurrent?: () => boolean,
): void {
  const execution = readStopEvidence(join(stateDir, "steps.json"), isCurrent);
  const manifest = execution.value;
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return;
  const record = manifest as Record<string, unknown>;
  if (!Array.isArray(record.commands)) return;
  const completedAt = new Date().toISOString();
  const effectiveExitCode = signal === "SIGKILL" ? 137 : 143;
  const commands = record.commands.map((command) => {
    if (!command || typeof command !== "object" || Array.isArray(command)) {
      return command;
    }
    const entry = command as Record<string, unknown>;
    if (entry.status !== "running" || typeof entry.id !== "string") return entry;
    if (isCurrent && (!/^command-[0-9]+$/u.test(entry.id) || isCurrent() !== true)) throw new Error("Direct Run execution evidence unavailable");
    // Attempts are the step's flat capture files: the first has no suffix, later ones carry `.retry-<n>`.
    const step = `step-${Number(entry.id.slice("command-".length))}`;
    const retries = readdirSync(stateDir).flatMap((name) => {
      const match = new RegExp(`^${step}(?:\\.retry-([1-9][0-9]*))?\\.(?:stdout|stderr)\\.txt$`, "u").exec(name);
      return match ? [Number(match[1] ?? 0)] : [];
    });
    const attempts = [...new Set(retries)].sort((left, right) => left - right).map((retry, index) => {
      const report = (stream: "stdout" | "stderr") => {
        const name = `${step}${retry ? `.retry-${retry}` : ""}.${stream}.txt`, file = join(stateDir, name);
        return { path: name,
          bytes: isCurrent ? checkedCaptureSize(file) : existsSync(file) ? statSync(file).size : 0 };
      };
      if (isCurrent && !isCurrent()) throw new Error("Direct Run execution evidence unavailable");
      return { attempt: index + 1, stdout: report("stdout"), stderr: report("stderr") };
    });
    return {
      ...entry,
      status: phase,
      completed_at: completedAt,
      attempts,
      effective_exit_code: effectiveExitCode,
      killed: true,
      ...(entry.semantic_acceptance === "pending"
        ? { semantic_acceptance: "interrupted" }
        : {}),
    };
  });
  execution.write({
    ...record,
    status: phase,
    active_subagents: 0,
    completed: typeof record.completed === "number" ? record.completed : 0,
    failures: Array.isArray(record.failures) ? record.failures : [],
    commands,
    updated_at: completedAt,
  });
}

export interface RunControlExpectation {
  onLocked?(): void;
  ownerId?: string;
  runInstanceId?: string;
}

function stopRun(
  stateDir: string,
  signal: NodeJS.Signals,
  event: string,
  expected: RunControlExpectation = {},
  shutdownFence?: () => void,
  selection?: DirectRunStopTarget,
): Record<string, unknown> {
  const lifecycle = selection ? RunsStart.runLifecycleLockTarget(stateDir) : undefined;
  const lockPath = lifecycle && mutationLockPath(lifecycle);
  const isCurrent = selection && (() => mutationLockPath(lifecycle!) === lockPath && selection.unchanged() === true);
  const check = isCurrent && (() => { if (!isCurrent()) throw new Error("Direct Run stop selection changed"); });
  check?.();
  const releaseControlLock = selection ? RunsStart.acquireStateStartLock(stateDir, { expectedLockPath: lockPath })
    : RunsStart.acquireStateStartLock(stateDir);
  let stopFailed = false, stopFailure: unknown;
  try {
    expected.onLocked?.();
    check?.();
    const status = selection ? (() => {
      const meta = readStopEvidence(join(stateDir, "run.json"), isCurrent).value;
      if (!meta || typeof meta !== "object" || Array.isArray(meta) || meta.run !== selection.run ||
        meta.ownerId !== selection.ownerId || meta.state_dir !== stateDir || meta.run_instance_id !== selection.runInstanceId) {
        throw new Error("Direct Run stop identity changed");
      }
      return buildRunStatus(stateDir, meta, path => readStopEvidence(path, isCurrent).value, "none");
    })() : getRunStatus(stateDir);
    check?.();
    if (
      expected.ownerId !== undefined &&
      status.ownerId !== expected.ownerId
    ) {
      return { stopped: false, reason: "ownership changed", status };
    }
    if (
      expected.runInstanceId !== undefined &&
      status.run_instance_id !== expected.runInstanceId
    ) {
      return { stopped: false, reason: "run generation changed", status };
    }
    const pid = Number(status.pid || 0);
    if (status.status !== "running" && status.status !== "exited") {
      return { stopped: false, reason: "not running", status };
    }
    const identity = verifyRunProcessIdentity(
      pid,
      status.process_identity as RunProcessIdentity | undefined,
    );
    if (status.status === "exited") {
      if (
        identity.status === "owner_mismatch" ||
        identity.status === "unsupported_proof"
      ) {
        return {
          stopped: false,
          reason: identity.status.replaceAll("_", " "),
          process_identity_status: identity.status,
          status,
        };
      }
      return { stopped: false, reason: "not running", status };
    }
    if (!identity.valid) {
      return {
        stopped: false,
        reason: identity.status.replaceAll("_", " "),
        process_identity_status: identity.status,
        status,
      };
    }
    let signalResult: RunProcessSignalPlan;
    try {
      shutdownFence?.();
      signalResult = signalOwnedRunProcess(
        pid,
        signal,
        status.process_identity as RunProcessIdentity,
        check ? { beforeDispatch: check } : undefined,
      );
    } catch (error) {
      throw error;
    }
    check?.();
    const trace = {
      summary: `${event === "run.kill" ? "Killed" : "Cancelled"} Run process`,
      data: { pid, signal, ...signalResult },
    };
    if (isCurrent) appendGuardedRunKillTrace(stateDir, trace, isCurrent);
    else appendRunTraceEvent(stateDir, { kind: event, ...trace });
    check?.();
    markTerminalHandled(stateDir, { event, signal }, isCurrent);
    if (event === "run.kill") {
      finalizeInterruptedExecution(stateDir, "killed", signal, isCurrent);
    }
    if (event === "run.cancel") {
      finalizeInterruptedExecution(stateDir, "cancelled", signal);
    }
    check?.();
    return {
      stopped: true,
      pid,
      signal,
      ...signalResult,
      state_dir: stateDir,
    };
  } catch (error) {
    stopFailed = true; stopFailure = error;
    throw error;
  } finally {
    try { releaseControlLock(); }
    catch (releaseError) {
      if (stopFailed) throw new AggregateError([stopFailure, releaseError],
        "Run stop and lifecycle release failed; effects may already exist.", { cause: stopFailure });
      throw releaseError;
    }
  }
}

export function markRunTerminalNotificationHandled(
  stateDir: string,
  status: string,
  expectedRunInstanceId: string,
  direct: { ownerId: string; isCurrent(): boolean },
): boolean {
  if (!direct.isCurrent()) return false;
  const releaseLock = RunsStart.acquireStateStartLock(stateDir);
  try {
    if (!direct.isCurrent() || !existsSync(join(stateDir, "run.json"))) return false;
    const current = getRunStatus(stateDir);
    if (
      current.run_instance_id !== expectedRunInstanceId || current.status !== status ||
      current.ownerId !== direct.ownerId || current.state_dir !== stateDir || !direct.isCurrent()
    ) return false;
    markTerminalHandled(stateDir, {
      event: "run.notification",
      run_instance_id: expectedRunInstanceId,
      status,
    }, direct.isCurrent);
    return direct.isCurrent();
  } finally {
    releaseLock();
  }
}

export function markRunSteerPresentationHandled(
  stateDir: string,
  expectedRunInstanceId: string,
  eventId: string,
  steerId: string,
  direct: { run: string; ownerId: string; isCurrent(): boolean },
): boolean {
  if (!direct.isCurrent()) return false;
  const releaseLock = RunsStart.acquireStateStartLock(stateDir);
  try {
    if (!direct.isCurrent()) return false;
    const identity = readRunIdentity(stateDir, { run: direct.run, ownerId: direct.ownerId, run_instance_id: expectedRunInstanceId });
    if (identity.state !== "available" || identity.local_path !== stateDir || !identity.unchanged() || !direct.isCurrent()) return false;
    recordGuardedRunSteerPresentation(stateDir, { event_id: eventId, run_instance_id: expectedRunInstanceId, steer_id: steerId },
      () => direct.isCurrent() && identity.unchanged() && direct.isCurrent());
    return true;
  } finally {
    releaseLock();
  }
}

/** Internal flat Inspector stop port. No name resolution, replay, or whole-scope closure claim. */
export function killDirectRun(selection: DirectRunStopTarget): Record<string, unknown> {
  const { stateDir, run, ownerId, runInstanceId } = selection;
  if (!isAbsolute(stateDir) || !runInstanceId || !isDirectRunName(run) ||
    Paths.directRunSessionPaths(dirname(dirname(stateDir)), ownerId)?.directory !== dirname(stateDir) ||
    stateDir !== join(dirname(stateDir), run) || selection.unchanged() !== true) {
    throw new Error("Direct Run stop selection unavailable");
  }
  const result = stopRun(stateDir, "SIGKILL", "run.kill", { ownerId, runInstanceId }, undefined, selection);
  return { killed: result.stopped === true, ...(result.stopped === true ? result : { reason: result.reason }) };
}

export function killRun(
  stateDir: string,
  expected: RunControlExpectation = {},
): Record<string, unknown> {
  const result = stopRun(stateDir, "SIGKILL", "run.kill", expected);
  return Object.hasOwn(result, "stopped")
    ? { killed: result.stopped, ...result }
    : result;
}
