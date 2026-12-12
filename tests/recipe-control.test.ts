import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import * as Limits from "../lib/limits.ts";
import {
  assertRecipeHasNoMailbox,
  normalizeRecipeControl,
  resolveRecipeControl,
} from "../lib/recipe-control.ts";
import { readResolvedRecipeConfig } from "../lib/recipes-references.ts";

test("Recipe Control contracts preserve declared lowercase action order", () => {
  assert.equal(normalizeRecipeControl(undefined), undefined);
  assert.deepEqual(normalizeRecipeControl([]), []);
  assert.deepEqual(normalizeRecipeControl([" pause ", "review.continue", "seek_to"]), [
    "pause",
    "review.continue",
    "seek_to",
  ]);
  const longest = "a".repeat(Limits.CONTROL_ACTION_MAX_LENGTH);
  assert.deepEqual(normalizeRecipeControl([longest]), [longest]);
});

test("Recipe Control contracts reject malformed and duplicate actions", () => {
  assert.throws(() => normalizeRecipeControl("pause"), /must be an array/);
  assert.throws(() => normalizeRecipeControl([""]), /non-empty strings/);
  assert.throws(() => normalizeRecipeControl(["Pause"]), /invalid recipe.control action/);
  assert.throws(
    () => normalizeRecipeControl(["a".repeat(Limits.CONTROL_ACTION_MAX_LENGTH + 1)]),
    /exceeds 64 ASCII characters/,
  );
  assert.throws(() => normalizeRecipeControl(["pause", "pause"]), /duplicate recipe.control action/);
});

test("Recipe Control contracts reject runtime-owned Run actions", () => {
  assert.throws(() => normalizeRecipeControl(["kill"]), /runtime-reserved.*kill/);
});

test("Only explicit Recipe declarations specify interactive Control input", () => {
  const pause = { action: " pause ", input: "none" };
  assert.deepEqual(resolveRecipeControl(["legacy", pause, { action: "seek", input: "required" }]), {
    control: ["legacy", "pause", "seek"], control_inputs: { pause: "none", seek: "required" },
  });
  assert.deepEqual(resolveRecipeControl(["legacy"]), { control: ["legacy"] });
  assert.throws(() => normalizeRecipeControl([pause]), /non-empty strings/);
  for (const invalid of [[pause, "pause"], [pause, pause], [{ action: "kill", input: "none" }],
    [{ action: "seek" }], [{ ...pause, input: false }], [{ ...pause, input: "optional" }],
    [{ ...pause, target: "other" }], [null], [[]]]) {
    assert.throws(() => resolveRecipeControl(invalid), /recipe.control/);
  }
});

test("Recipe mailbox receives an exact breaking-migration error", () => {
  assert.doesNotThrow(() => assertRecipeHasNoMailbox({ template: "echo ok" }));
  assert.throws(
    () => assertRecipeHasNoMailbox({ mailbox: {}, template: "echo ok" }),
    /recipe\.mailbox was removed; replace it with control/,
  );
});

test("Resolved root Recipes own Control while direct delegation may inherit", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-recipe-control-"));
  try {
    const child = join(root, "child.json");
    const delegated = join(root, "delegated.json");
    const overridden = join(root, "overridden.json");
    const composed = join(root, "composed.json");
    await writeFile(child, JSON.stringify({ control: [{ action: "pause", input: "none" }], template: "echo child" }));
    await writeFile(delegated, JSON.stringify({ template: child }));
    await writeFile(overridden, JSON.stringify({ control: ["resume"], template: child }));
    await writeFile(
      composed,
      JSON.stringify({
        imports: { child: child },
        template: [{ name: "child" }],
      }),
    );
    assert.deepEqual(readResolvedRecipeConfig(delegated)?.control, ["pause"]);
    assert.deepEqual(readResolvedRecipeConfig(overridden)?.control, ["resume"]);
    assert.equal(readResolvedRecipeConfig(composed)?.control, undefined);
    assert.deepEqual(readResolvedRecipeConfig(delegated)?.control_inputs, { pause: "none" });
    assert.equal(readResolvedRecipeConfig(overridden)?.control_inputs, undefined);
    assert.equal(readResolvedRecipeConfig(composed)?.control_inputs, undefined);
    await writeFile(overridden, JSON.stringify({ template: child, control_inputs: { pause: "none" } }));
    assert.throws(() => readResolvedRecipeConfig(overridden), /derived/);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
