/**
 * Current model/thinking propagation and active-branch provenance tests
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  describeActiveActorProfile,
  describeCurrentPolicyProvenance,
  pruneActiveTemplateNodes,
} from "../lib/model-context.ts";
import {
  createActiveSkillRecipeContext,
  readResolvedRecipeConfig,
} from "../lib/recipes-references.ts";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const unifiedSubagentTemplate = [
  {
    label: "pi",
    when: "profile == pi",
    failure: "root",
    timeout: 600000,
    template:
      "pi -p --model {model} --thinking {thinking} {tools?--tools:--no-tools} {tools} {prompt}",
    profile: {
      kind: "builtin" as const,
      harness: "pi",
      binary: "pi",
      capabilities: ["research", "execution", "review"],
      auth_mode: "native" as const,
    },
  },
  {
    label: "pi-deepseek-flash",
    when: "profile == pi-deepseek-flash",
    failure: "root",
    timeout: 600000,
    template:
      "pi -p --model opencode-go/deepseek-v4.1-flash --thinking {thinking} {tools?--tools:--no-tools} {tools} {prompt}",
    profile: {
      kind: "builtin" as const,
      harness: "pi",
      binary: "pi",
      model: "opencode-go/deepseek-v4.1-flash",
      capabilities: ["research", "execution", "review"],
      auth_mode: "native" as const,
    },
  },
  {
    label: "agy-neon-high",
    when: "profile == agy-neon-high",
    failure: "root",
    timeout: 600000,
    template:
      "agy -p {prompt} --model gemini-4-neon-high --sandbox --disable-slash-commands --output-format json",
    profile: {
      kind: "external_harness" as const,
      harness: "antigravity",
      binary: "agy",
      harness_version: "1.5.27",
      model: "gemini-4-neon-high",
      reasoning: "high",
      capabilities: ["research", "execution", "review"],
      isolation: "sandbox",
      auth_mode: "native" as const,
      check_command: "agy usage --output-format json",
    },
  },
  {
    label: "plain-lint",
    when: "profile == plain-lint",
    failure: "root",
    template: "npm run lint",
  },
];

const unifiedDefaults = {
  profile: "pi",
  tools: "",
  cwd: ".",
  model: "{current_model}",
  thinking: "{current_thinking}",
};

test("describeCurrentPolicyProvenance evaluates only active when branches and projects pinned profile policy", () => {
  // Default pi branch inherits coordinator model and thinking through defaults.
  const piPolicy = describeCurrentPolicyProvenance({
    defaults: unifiedDefaults,
    template: unifiedSubagentTemplate,
    values: {
      prompt: "inspect",
      current_model: "antigravity/gemini-4-neon",
      current_thinking: "medium",
    },
  });
  assert.deepEqual(piPolicy, {
    model: {
      inherited_keys: ["model"],
      source: "inherited",
      value: "antigravity/gemini-4-neon",
    },
    thinking: {
      inherited_keys: ["thinking"],
      source: "inherited",
      value: "medium",
    },
  });

  // Pinned Pi model branch reports pinned profile model explicitly while inheriting/overriding thinking.
  const deepseekInheritedThinking = describeCurrentPolicyProvenance({
    defaults: unifiedDefaults,
    template: unifiedSubagentTemplate,
    values: {
      profile: "pi-deepseek-flash",
      prompt: "inspect",
      current_model: "antigravity/gemini-4-neon",
      current_thinking: "medium",
    },
  });
  assert.deepEqual(deepseekInheritedThinking, {
    model: {
      source: "explicit",
      value: "opencode-go/deepseek-v4.1-flash",
    },
    thinking: {
      inherited_keys: ["thinking"],
      source: "inherited",
      value: "medium",
    },
  });

  const deepseekExplicitThinking = describeCurrentPolicyProvenance({
    defaults: unifiedDefaults,
    template: unifiedSubagentTemplate,
    values: {
      profile: "pi-deepseek-flash",
      prompt: "inspect",
      thinking: "off",
      current_model: "antigravity/gemini-4-neon",
      current_thinking: "high",
    },
  });
  assert.deepEqual(deepseekExplicitThinking, {
    model: {
      source: "explicit",
      value: "opencode-go/deepseek-v4.1-flash",
    },
    thinking: {
      explicit_keys: ["thinking"],
      source: "explicit",
      value: "off",
    },
  });

  // External harness branch with pinned model & reasoning ignores unused coordinator defaults and unused caller model.
  const agyPolicy = describeCurrentPolicyProvenance({
    defaults: unifiedDefaults,
    template: unifiedSubagentTemplate,
    values: {
      profile: "agy-neon-high",
      prompt: "research",
      model: "ignored/caller-model",
      current_model: "antigravity/gemini-4-neon",
      current_thinking: "low",
    },
  });
  assert.deepEqual(agyPolicy, {
    model: {
      source: "explicit",
      value: "gemini-4-neon-high",
    },
    thinking: {
      source: "explicit",
      value: "high",
    },
  });

  // Plain non-model branch stays unused even when top-level defaults bind {current_model}/{current_thinking} for other branches.
  const plainPolicy = describeCurrentPolicyProvenance({
    defaults: unifiedDefaults,
    template: unifiedSubagentTemplate,
    values: {
      profile: "plain-lint",
      current_model: "antigravity/gemini-4-neon",
      current_thinking: "high",
    },
  });
  assert.deepEqual(plainPolicy, {
    model: { source: "unused" },
    thinking: { source: "unused" },
  });
});

test("describeCurrentPolicyProvenance preserves transitive default chains and avoids fabricating a single pinned model across distinct branches", () => {
  const transitive = describeCurrentPolicyProvenance({
    defaults: { reviewer_model: "{current_model}", unused_model: "{current_model}" },
    template: [
      {
        defaults: { model: "{reviewer_model}" },
        template: "pi -p --model {model} review",
      },
    ],
    values: { current_model: "provider/coordinator" },
  });
  assert.deepEqual(transitive.model, {
    inherited_keys: ["reviewer_model"],
    source: "inherited",
    value: "provider/coordinator",
  });

  const multiPinned = describeCurrentPolicyProvenance({
    template: [
      {
        label: "a",
        template: "agy -p one",
        profile: { kind: "external_harness", harness: "antigravity", model: "gemini-4-neon-high", reasoning: "high" },
      },
      {
        label: "b",
        template: "agy -p two",
        profile: { kind: "external_harness", harness: "antigravity", model: "gemini-4-hydrogen-high", reasoning: "high" },
      },
    ],
    values: {},
  });
  assert.deepEqual(multiPinned, {
    model: { source: "explicit" },
    thinking: { source: "explicit", value: "high" },
  });
});

test("describeActiveActorProfile and pruneActiveTemplateNodes select only the active branch profile", () => {
  const pruned = pruneActiveTemplateNodes(unifiedSubagentTemplate, {
    profile: "agy-neon-high",
  }) as Array<Record<string, unknown>>;
  assert.equal(pruned.length, 1);
  assert.equal(pruned[0]!.label, "agy-neon-high");

  const active = describeActiveActorProfile({
    defaults: unifiedDefaults,
    template: unifiedSubagentTemplate,
    values: { profile: "agy-neon-high" },
  });
  assert.equal(active?.kind, "external_harness");
  assert.equal(active?.harness, "antigravity");
  assert.equal(active?.model, "gemini-4-neon-high");
  assert.equal(active?.reasoning, "high");

  const defaultActive = describeActiveActorProfile({
    defaults: unifiedDefaults,
    template: unifiedSubagentTemplate,
    values: {},
  });
  assert.equal(defaultActive?.kind, "builtin");
  assert.equal(defaultActive?.harness, "pi");
  assert.equal(defaultActive?.model, undefined);

  assert.equal(
    describeActiveActorProfile({
      defaults: unifiedDefaults,
      template: unifiedSubagentTemplate,
      values: { profile: "plain-lint" },
    }),
    undefined,
  );
});

test("3-level swarm/subagent-review -> user/subagent -> swarm/harness-pi resolves pinned profile provenance without outer model leakage", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-3level-mc-"));
  const userRoot = join(root, "recipes");
  await mkdir(userRoot, { recursive: true });
  try {
    await writeFile(
      join(userRoot, "subagent.json"),
      JSON.stringify({
        async: true,
        imports: { pi: "swarm/harness-pi" },
        args: ["profile:enum(worker-a,worker-b)=worker-a", "prompt:string", "cwd:path=.", "tools:string="],
        template: [
          {
            label: "worker-a",
            when: "profile == worker-a",
            failure: "branch",
            name: "pi",
            values: { model: "vendor-a/model-a", thinking: "high", prompt: "{prompt}", cwd: "{cwd}", tools: "{tools}" },
          },
          {
            label: "worker-b",
            when: "profile == worker-b",
            failure: "branch",
            name: "pi",
            values: { model: "vendor-b/model-b", thinking: "medium", prompt: "{prompt}", cwd: "{cwd}", tools: "{tools}" },
          },
        ],
      }),
    );
    const skillContext = createActiveSkillRecipeContext([
      { name: "swarm", baseDir: resolve("skills/swarm") },
    ]);
    const review = readResolvedRecipeConfig(
      resolve("skills/swarm/recipes/subagent-review.json"),
      [],
      { recipeRoot: userRoot, skillContext },
    )!;
    const values = {
      scope: "src/",
      profile: "worker-b",
      current_model: "coord/model",
      current_thinking: "low",
    };
    const resolvedValues = { ...(review.defaults ?? {}), ...values };
    const active = describeActiveActorProfile({
      defaults: review.defaults,
      template: review.template,
      values: resolvedValues,
    });
    assert.equal(active?.harness, "pi");
    assert.equal(active?.model, "vendor-b/model-b");
    assert.equal(active?.reasoning, "medium");
    assert.equal(active?.supports_tools_allowlist, true);

    const provenance = describeCurrentPolicyProvenance({
      defaults: review.defaults,
      resolvedValues,
      template: review.template,
      values,
    });
    assert.deepEqual(provenance.model, { source: "explicit", value: "vendor-b/model-b" });
    assert.deepEqual(provenance.thinking, { source: "explicit", value: "medium" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
