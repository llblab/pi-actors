/**
 * Auto-tools schema helpers
 * Zones: tool schema, registry args, command-template placeholders
 * Owns tool argument declarations, placeholder-derived tool schemas, and persisted registry normalization
 */

import * as CommandTemplates from "./command-templates.ts";

export type ToolArgType =
  | { kind: "string" }
  | { kind: "path" }
  | { kind: "int" }
  | { kind: "number" }
  | { kind: "bool" }
  | { kind: "array" }
  | { kind: "enum"; values: string[] };

export interface ParsedToolArgToken {
  arg: string;
  defaultValue?: string;
  declaration: string;
  type: ToolArgType;
}

export interface ToolArgSpec {
  args: string[];
  argTypes: Record<string, ToolArgType>;
  declarations: string[];
  defaults: Record<string, string>;
  error?: string;
}

export type JsonSchema = Record<string, unknown>;

export function stringSchema(description: string): JsonSchema {
  return { description, type: "string" };
}

export function typedArgSchema(
  description: string,
  type: ToolArgType | undefined,
): JsonSchema {
  if (!type) return stringSchema(description);
  switch (type.kind) {
    case "int":
      return { description, type: "integer" };
    case "number":
      return { description, type: "number" };
    case "bool":
      return { description, type: "boolean" };
    case "array":
      return { description, items: {}, type: "array" };
    case "enum":
      return { description, enum: type.values, type: "string" };
    case "path":
    case "string":
      return stringSchema(description);
  }
}

export function booleanSchema(description: string): JsonSchema {
  return { description, type: "boolean" };
}

export function nullSchema(description: string): JsonSchema {
  return { description, type: "null" };
}

export function arraySchema(description: string): JsonSchema {
  return { description, items: {}, type: "array" };
}

export function unionSchema(anyOf: JsonSchema[]): JsonSchema {
  return { anyOf };
}

export function objectSchema(
  properties: Record<string, JsonSchema>,
  required: string[] = [],
): JsonSchema {
  return { additionalProperties: false, properties, required, type: "object" };
}

export function looseObjectSchema(description: string): JsonSchema {
  return { additionalProperties: true, description, type: "object" };
}

function mergeUnique(items: string[]): string[] {
  return [...new Set(items.filter(Boolean))];
}

function parseArgType(value: string | undefined): ToolArgType | undefined {
  const source = value?.trim();
  if (!source) return { kind: "string" };
  if (source === "string") return { kind: "string" };
  if (source === "path") return { kind: "path" };
  if (source === "int") return { kind: "int" };
  if (source === "number") return { kind: "number" };
  if (source === "bool") return { kind: "bool" };
  if (source === "array") return { kind: "array" };
  const enumMatch = source.match(/^enum\(([^)]*)\)$/);
  if (enumMatch) {
    const values = enumMatch[1]
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    return values.length > 0 ? { kind: "enum", values } : undefined;
  }
  return undefined;
}

function splitArgDeclarations(value: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of value) {
    if (char === "(") depth += 1;
    if (char === ")" && depth > 0) depth -= 1;
    if (char === "," && depth === 0) {
      if (current.trim()) items.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

function canonicalArgDeclaration(arg: string, type: ToolArgType): string {
  switch (type.kind) {
    case "string":
      return arg;
    case "path":
    case "int":
    case "number":
    case "bool":
    case "array":
      return `${arg}:${type.kind}`;
    case "enum":
      return `${arg}:enum(${type.values.join(",")})`;
  }
}

export function parseToolArgToken(value: string): ParsedToolArgToken {
  const separatorIndex = value.indexOf("=");
  const rawName =
    separatorIndex === -1 ? value : value.slice(0, separatorIndex);
  const defaultValue =
    separatorIndex === -1 ? undefined : value.slice(separatorIndex + 1).trim();
  const typedMatch = rawName.trim().match(/^([^:\s]+)(?::(.+))?$/);
  if (!typedMatch) {
    return {
      arg: rawName.trim(),
      defaultValue,
      declaration: rawName.trim(),
      type: { kind: "string" },
    };
  }
  const arg = typedMatch[1].trim();
  const type = parseArgType(typedMatch[2]) ?? { kind: "string" };
  return {
    arg,
    defaultValue,
    declaration: canonicalArgDeclaration(arg, type),
    type,
  };
}

function isValidDefault(type: ToolArgType, value: string): boolean {
  switch (type.kind) {
    case "int":
      return /^-?\d+$/.test(value);
    case "number":
      return /^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value);
    case "bool":
      return /^(?:true|false|1|0|yes|no)$/i.test(value);
    case "enum":
      return type.values.includes(value);
    case "path":
    case "array":
    case "string":
      return true;
  }
}

export function parseToolArgDeclarations(value: string): ToolArgSpec {
  return parseToolArgDeclarationList(splitArgDeclarations(value));
}

export function parseToolArgDeclarationList(value: unknown[]): ToolArgSpec {
  const source = value.map(String);
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  const args: string[] = [];
  const argTypes: Record<string, ToolArgType> = {};
  const declarations: string[] = [];
  const defaults: Record<string, string> = {};
  for (const item of source) {
    const parsed = parseToolArgToken(item);
    if (!parsed.arg) continue;
    if (seen.has(parsed.arg)) duplicates.add(parsed.arg);
    seen.add(parsed.arg);
    args.push(parsed.arg);
    if (parsed.type.kind !== "string") argTypes[parsed.arg] = parsed.type;
    declarations.push(parsed.declaration);
    if (parsed.defaultValue !== undefined) {
      if (!isValidDefault(parsed.type, parsed.defaultValue)) {
        return {
          args: [],
          argTypes: {},
          declarations: [],
          defaults: {},
          error: `Invalid default for ${parsed.arg}:${parsed.type.kind}`,
        };
      }
      defaults[parsed.arg] = parsed.defaultValue;
    }
  }
  if (duplicates.size > 0) {
    return {
      args: [],
      argTypes: {},
      declarations: [],
      defaults: {},
      error: `Duplicate argument name(s): ${[...duplicates].join(", ")}`,
    };
  }
  return { args, argTypes, declarations, defaults };
}

export function normalizeStoredToolArgDeclarations(
  argsValue: unknown,
  defaultsValue: unknown,
): ToolArgSpec & { changed: boolean; provided: boolean } {
  const provided = argsValue !== undefined || defaultsValue !== undefined;
  const source = Array.isArray(argsValue)
    ? argsValue
    : typeof argsValue === "string"
      ? splitArgDeclarations(argsValue)
      : [];
  const rawDefaults =
    defaultsValue && typeof defaultsValue === "object"
      ? (defaultsValue as Record<string, unknown>)
      : {};
  const seen = new Set<string>();
  const args: string[] = [];
  const argTypes: Record<string, ToolArgType> = {};
  const declarations: string[] = [];
  const defaults: Record<string, string> = {};
  for (const item of source) {
    const parsed = parseToolArgToken(String(item).trim());
    if (!parsed.arg || seen.has(parsed.arg)) continue;
    seen.add(parsed.arg);
    args.push(parsed.arg);
    if (parsed.type.kind !== "string") argTypes[parsed.arg] = parsed.type;
    declarations.push(parsed.declaration);
    const storedDefault = rawDefaults[parsed.arg];
    if (typeof storedDefault === "string") defaults[parsed.arg] = storedDefault;
    else if (parsed.defaultValue !== undefined)
      defaults[parsed.arg] = parsed.defaultValue;
  }
  for (const [key, value] of Object.entries(rawDefaults)) {
    const arg = key.trim();
    if (!arg || Object.hasOwn(defaults, arg)) continue;
    defaults[arg] = value === undefined || value === null ? "" : String(value);
  }
  const canonicalArgs = argsValue === undefined ? undefined : declarations;
  const canonicalDefaults = Object.keys(defaults).length > 0 ? defaults : {};
  const changed =
    provided &&
    (JSON.stringify(canonicalArgs ?? []) !== JSON.stringify(argsValue ?? []) ||
      JSON.stringify(canonicalDefaults) !==
        JSON.stringify(defaultsValue ?? {}));
  return { args, argTypes, changed, declarations, defaults, provided };
}

export function formatToolArgs(args: string[]): string {
  return args.length > 0 ? args.join(", ") : "none";
}

function parseTemplatePlaceholderDeclaration(
  content: string,
): ParsedToolArgToken | undefined {
  if (content.startsWith("_(")) return undefined;
  const nullish = content.match(/^([A-Za-z_][A-Za-z0-9_-]*)\?\?.*$/);
  if (nullish) return parseToolArgToken(nullish[1]);
  const ternary = content.match(/^([A-Za-z_][A-Za-z0-9_-]*)\?[^:]*:.*$/);
  // A ternary condition is a truthiness test over the declared value, never a bool type
  // declaration: an explicitly typed argument such as tools:string= stays compatible,
  // matching runtime ternary resolution and Recipe-level admission.
  if (ternary) return { ...parseToolArgToken(ternary[1]), defaultValue: "false" };
  const typedMatch = content.match(
    /^([A-Za-z_][A-Za-z0-9_-]*)(?::(?:string|path|int|number|bool|array|enum\([^)]*\)))?(?:=([^}]*))?$/,
  );
  if (!typedMatch) return undefined;
  const parsed = parseToolArgToken(content);
  if (
    !parsed.arg ||
    CommandTemplates.isCommandTemplateRepeatPlaceholder(parsed.arg)
  )
    return undefined;
  return parsed;
}

function collectTemplatePlaceholderDeclarations(
  source: string,
  declarations: ParsedToolArgToken[],
): void {
  for (const match of source.matchAll(/\{([^{}]+)\}/g)) {
    const parsed = parseTemplatePlaceholderDeclaration(match[1]);
    if (parsed) declarations.push(parsed);
  }
}

function collectWhenDeclarations(
  source: string,
  declarations: ParsedToolArgToken[],
): void {
  collectTemplatePlaceholderDeclarations(source, declarations);
  // `lhs == rhs` / `lhs != rhs`: a compared bare name is data, never a boolean guard.
  const comparison = /^(.*?)\s*(?:==|!=)\s*(.*)$/.exec(source.trim());
  const condition = comparison ? comparison[1].trim() : source;
  const bareCondition = condition.match(
    comparison ? /^([A-Za-z_][A-Za-z0-9_-]*)$/ : /^!?([A-Za-z_][A-Za-z0-9_-]*)$/,
  );
  if (bareCondition)
    declarations.push(
      parseToolArgToken(
        comparison ? bareCondition[1] : `${bareCondition[1]}:bool=false`,
      ),
    );
}

function collectCommandTemplateConfigDeclarations(
  config: CommandTemplates.CommandTemplateConfig | CommandTemplates.CommandTemplateValue,
  declarations: ParsedToolArgToken[],
): void {
  if (typeof config === "string") {
    collectTemplatePlaceholderDeclarations(config, declarations);
    return;
  }
  if (!config || typeof config !== "object") return;
  if (Array.isArray(config)) {
    for (const step of config)
      collectCommandTemplateConfigDeclarations(step, declarations);
    return;
  }
  if (config.template !== undefined)
    collectCommandTemplateConfigDeclarations(config.template, declarations);
  if (config.recover !== undefined)
    collectCommandTemplateConfigDeclarations(config.recover, declarations);
  for (const field of [config.timeout, config.delay, config.retry, config.repeat]) {
    if (typeof field === "string")
      collectTemplatePlaceholderDeclarations(field, declarations);
  }
  if (typeof config.cwd === "string")
    collectTemplatePlaceholderDeclarations(config.cwd, declarations);
  if (typeof config.stdin === "string")
    collectTemplatePlaceholderDeclarations(config.stdin, declarations);
  if (
    config.env &&
    typeof config.env === "object" &&
    !Array.isArray(config.env)
  ) {
    for (const value of Object.values(config.env)) {
      if (typeof value === "string")
        collectTemplatePlaceholderDeclarations(value, declarations);
    }
  }
  if (typeof config.when === "string") collectWhenDeclarations(config.when, declarations);
  if (typeof config.result_extract?.path === "string")
    collectTemplatePlaceholderDeclarations(
      config.result_extract.path,
      declarations,
    );
}

function getTemplatePlaceholderDeclarations(
  config: CommandTemplates.CommandTemplateConfig,
): ParsedToolArgToken[] {
  const declarations: ParsedToolArgToken[] = [];
  collectCommandTemplateConfigDeclarations(config, declarations);
  return declarations;
}

export function getTemplatePlaceholderNames(
  config: CommandTemplates.CommandTemplateConfig,
): string[] {
  return mergeUnique(
    getTemplatePlaceholderDeclarations(config).map((item) => item.arg),
  );
}

function toolArgTypesEqual(left: ToolArgType, right: ToolArgType): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function assertCompatibleToolArgTypes(
  ...sources: Array<Record<string, ToolArgType> | undefined>
): void {
  const seen: Record<string, ToolArgType> = {};
  for (const source of sources) {
    for (const [name, type] of Object.entries(source ?? {})) {
      const previous = seen[name];
      if (previous && !toolArgTypesEqual(previous, type)) {
        throw new Error(
          `Conflicting argument type for ${name}: ${canonicalArgDeclaration(name, previous)} vs ${canonicalArgDeclaration(name, type)}`,
        );
      }
      seen[name] = type;
    }
  }
}

export function getTemplateArgTypes(
  config: CommandTemplates.CommandTemplateConfig,
): Record<string, ToolArgType> {
  const argTypes: Record<string, ToolArgType> = {};
  for (const declaration of getTemplatePlaceholderDeclarations(config)) {
    const previous = argTypes[declaration.arg];
    if (
      previous &&
      declaration.type.kind !== "string" &&
      !toolArgTypesEqual(previous, declaration.type)
    ) {
      throw new Error(
        `Conflicting argument type for ${declaration.arg}: ${canonicalArgDeclaration(declaration.arg, previous)} vs ${declaration.declaration}`,
      );
    }
    if (declaration.type.kind !== "string")
      argTypes[declaration.arg] = declaration.type;
  }
  return argTypes;
}

export function getExplicitToolArgNames(args: string[] | undefined): string[] {
  return mergeUnique(
    (args ?? []).map((item) => parseToolArgToken(String(item)).arg),
  );
}

export function getExplicitToolArgDefaults(
  args: string[] | string | undefined,
): Record<string, string> {
  const declarations =
    typeof args === "string" ? splitArgDeclarations(args) : (args ?? []);
  return Object.fromEntries(
    declarations
      .map((item) => parseToolArgToken(String(item)))
      .filter(
        (item): item is ParsedToolArgToken & { defaultValue: string } =>
          item.defaultValue !== undefined,
      )
      .map((item) => [item.arg, item.defaultValue]),
  );
}

function collectUnboundToolArgNames(
  config: CommandTemplates.CommandTemplateValue,
  boundKeys: ReadonlySet<string>,
  names: string[],
  depth: number,
): void {
  if (typeof config === "string") {
    for (const declaration of getTemplatePlaceholderDeclarations(config)) {
      if (!boundKeys.has(declaration.arg)) names.push(declaration.arg);
    }
    return;
  }
  if (Array.isArray(config)) {
    for (const item of config)
      collectUnboundToolArgNames(item, boundKeys, names, depth + 1);
    return;
  }
  if (!config || typeof config !== "object") return;
  if (typeof config.when === "string") {
    const whenDeclarations: ParsedToolArgToken[] = [];
    collectWhenDeclarations(config.when, whenDeclarations);
    for (const declaration of whenDeclarations) {
      if (!boundKeys.has(declaration.arg)) names.push(declaration.arg);
    }
  }
  let nextBound = boundKeys;
  if (depth > 0 && config.defaults && typeof config.defaults === "object") {
    const updated = new Set(boundKeys);
    for (const [key, value] of Object.entries(config.defaults)) {
      if (typeof value === "string" && /\{[^{}]+\}/.test(value)) {
        const refs: ParsedToolArgToken[] = [];
        collectTemplatePlaceholderDeclarations(value, refs);
        const refNames = new Set(refs.map((item) => item.arg));
        for (const ref of refNames) {
          if (!boundKeys.has(ref)) names.push(ref);
        }
        if (!refNames.has(key)) updated.add(key);
      } else {
        updated.add(key);
      }
    }
    nextBound = updated;
  }
  if (config.template !== undefined)
    collectUnboundToolArgNames(config.template, nextBound, names, depth + 1);
  if (config.recover !== undefined)
    collectUnboundToolArgNames(config.recover, nextBound, names, depth + 1);
  for (const field of [config.timeout, config.delay, config.retry, config.repeat]) {
    if (typeof field === "string") {
      for (const declaration of getTemplatePlaceholderDeclarations(field)) {
        if (!nextBound.has(declaration.arg)) names.push(declaration.arg);
      }
    }
  }
  if (typeof config.cwd === "string") {
    for (const declaration of getTemplatePlaceholderDeclarations(config.cwd)) {
      if (!nextBound.has(declaration.arg)) names.push(declaration.arg);
    }
  }
  if (typeof config.stdin === "string") {
    for (const declaration of getTemplatePlaceholderDeclarations(config.stdin)) {
      if (!nextBound.has(declaration.arg)) names.push(declaration.arg);
    }
  }
  if (
    config.env &&
    typeof config.env === "object" &&
    !Array.isArray(config.env)
  ) {
    for (const value of Object.values(config.env)) {
      if (typeof value === "string") {
        for (const declaration of getTemplatePlaceholderDeclarations(value)) {
          if (!nextBound.has(declaration.arg)) names.push(declaration.arg);
        }
      }
    }
  }
  if (typeof config.result_extract?.path === "string") {
    for (const declaration of getTemplatePlaceholderDeclarations(
      config.result_extract.path,
    )) {
      if (!nextBound.has(declaration.arg)) names.push(declaration.arg);
    }
  }
}

export function getToolArgNames(
  config: CommandTemplates.CommandTemplateConfig,
): string[] {
  const normalizedConfig =
    CommandTemplates.normalizeCommandTemplateConfig(config);
  const declaredArgs = Array.isArray(normalizedConfig.args)
    ? normalizedConfig.args.map((item) => parseToolArgToken(String(item)).arg)
    : [];
  const unbound: string[] = [];
  collectUnboundToolArgNames(config, new Set(), unbound, 0);
  return mergeUnique([...declaredArgs, ...unbound]);
}

export function getRequiredToolArgNames(
  config: CommandTemplates.CommandTemplateConfig,
): Set<string> {
  const required = new Set<string>();
  for (const step of CommandTemplates.expandCommandTemplateConfigs(config)) {
    const defaults = CommandTemplates.getCommandTemplateDefaults(step);
    for (const declaration of getTemplatePlaceholderDeclarations(step)) {
      if (
        declaration.defaultValue === undefined &&
        !Object.hasOwn(defaults, declaration.arg)
      )
        required.add(declaration.arg);
    }
  }
  return required;
}

function normalizeTypedArgValue(
  name: string,
  type: ToolArgType,
  value: unknown,
): unknown {
  if (value === undefined || value === null) return "";
  switch (type.kind) {
    case "int": {
      if (typeof value === "number" && Number.isInteger(value))
        return String(value);
      if (typeof value === "string" && /^-?\d+$/.test(value.trim()))
        return value.trim();
      throw new Error(`Argument ${name} must be an integer.`);
    }
    case "number": {
      if (typeof value === "number" && Number.isFinite(value))
        return String(value);
      if (
        typeof value === "string" &&
        /^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value.trim())
      )
        return value.trim();
      throw new Error(`Argument ${name} must be a number.`);
    }
    case "bool": {
      if (typeof value === "boolean") return value ? "true" : "false";
      if (typeof value === "string") {
        const normalized = value.trim().toLowerCase();
        if (["true", "1", "yes"].includes(normalized)) return "true";
        if (["false", "0", "no"].includes(normalized)) return "false";
      }
      throw new Error(`Argument ${name} must be a boolean.`);
    }
    case "enum": {
      const normalized = String(value);
      if (type.values.includes(normalized)) return normalized;
      throw new Error(
        `Argument ${name} must be one of: ${type.values.join(", ")}.`,
      );
    }
    case "array": {
      if (Array.isArray(value)) return value;
      if (typeof value === "string") {
        try {
          const parsed = JSON.parse(value);
          if (Array.isArray(parsed)) return parsed;
        } catch {
          // Fall through to error.
        }
      }
      throw new Error(`Argument ${name} must be an array.`);
    }
    case "path":
    case "string":
      return String(value);
  }
}

export function normalizeRuntimeValues(
  values: Record<string, unknown>,
  argTypes: Record<string, ToolArgType> | undefined,
): Record<string, unknown> {
  if (!argTypes || Object.keys(argTypes).length === 0) return values;
  const normalized = { ...values };
  for (const [name, type] of Object.entries(argTypes)) {
    if (Object.hasOwn(normalized, name))
      normalized[name] = normalizeTypedArgValue(name, type, normalized[name]);
  }
  return normalized;
}
