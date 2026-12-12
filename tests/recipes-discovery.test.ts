/**
 * File-discovered recipe registry regressions
 * Covers filename identity, priority shadowing, invalid blocking, disabled overrides, and tool exposure
 */

import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { discoverRecipeSources, hasBroadWindowsWriteAcl, toRegisteredTool } from "../lib/recipes-discovery.ts";

async function writeRecipe(root: string, name: string, body: Record<string, unknown>) {
  await writeFile(join(root, `${name}.json`), JSON.stringify(body));
}

test("Recipe discovery exposes tool recipes by location and filename identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-discovery-"));
  try {
    await writeRecipe(root, "docs-review", {
      description: "Docs review",
      template: "echo review",
    });
    const result = discoverRecipeSources([{ root, defaultTool: true }]);
    const recipe = result.active.get("docs-review")!;
    assert.equal(recipe.active, true);
    assert.equal(recipe.tool, true);
    assert.equal(recipe.config?.name, "docs-review");
    assert.equal(recipe.config?.description, "Docs review");
    for (const native of ["register", "spawn", "inspect", "control"]) {
      await writeRecipe(root, native, { description: "Not a package tool", template: { native } });
    }
    const observed = discoverRecipeSources([{ root, defaultTool: true, userRegistry: true }]);
    for (const native of ["register", "spawn", "inspect", "control"]) {
      const copy = observed.entries.find(entry => entry.id === native)!;
      assert.equal(copy.invalid, true);
      assert.match(copy.diagnostics.join(" "), /Protected core/);
      assert.equal(toRegisteredTool(copy), undefined);
    }
    assert.ok(observed.active.get("docs-review")?.tool);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Recipe discovery surfaces risky recipe diagnostics", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-discovery-"));
  try {
    await chmod(root, 0o777);
    await writeRecipe(root, "shell-risk", {
      description: "Shell risk",
      template: "bash -c {script}",
    });
    const result = discoverRecipeSources([{ root, defaultTool: true }]);
    const diagnostics = result.diagnostics.join("\n");
    assert.match(diagnostics, /world-writable/);
    assert.match(diagnostics, /group-writable/);
    assert.match(diagnostics, /invokes bash/);
    assert.match(result.active.get("shell-risk")?.diagnostics.join("\n") ?? "", /bash/);
    assert.deepEqual(result.active.get("shell-risk")?.riskLabels, [
      "risk.shell",
      "risk.eval",
    ]);
  } finally {
    await chmod(root, 0o700).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("Windows ACL parser flags broad write access without POSIX mode bits", () => {
  assert.equal(
    hasBroadWindowsWriteAcl(String.raw`C:\Users\owner\.pi\agent\recipes BUILTIN\\Users:(I)(RX)
                                          Everyone:(I)(RX)
                                          OWNER RIGHTS:(OI)(CI)(F)`),
    false,
  );
  assert.equal(
    hasBroadWindowsWriteAcl(String.raw`C:\Users\owner\.pi\agent\recipes S-1-5-32-545:(OI)(CI)(M)
                                          S-1-1-0:(RX)`),
    true,
  );
  assert.equal(
    hasBroadWindowsWriteAcl(String.raw`C:\Users\owner\.pi\agent\recipes Authenticated Users:(OI)(CI)(WD)`),
    true,
  );
});
test("Recipe discovery preserves Recipe arg declaration defaults for tool schemas", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-discovery-args-"));
  try {
    await writeRecipe(root, "speak", {
      args: ["text", "lang:string=ru"],
      description: "Speak text",
      template: "speak --text {text} --lang {lang}",
    });
    const result = discoverRecipeSources([{ root, defaultTool: true }]);
    const tool = result.active.get("speak")!;
    const registered = toRegisteredTool(tool)!;
    assert.deepEqual(registered.recipe?.args, ["text", "lang:string=ru"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Recipe discovery exposes user recipe roots as tools by location", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-discovery-"));
  try {
    await writeRecipe(root, "default-tool", {
      description: "Default tool recipe",
      template: "echo default",
    });
    await writeRecipe(root, "location-tool", {
      description: "Tool exposure comes from location",
      template: "echo recipe-only",
    });
    const result = discoverRecipeSources([{ root, defaultTool: true, userRegistry: true }]);
    assert.equal(result.active.get("default-tool")?.tool, true);
    assert.equal(result.active.get("default-tool")?.userRegistry, true);
    assert.equal(result.active.get("location-tool")?.tool, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Recipe discovery gives higher-priority roots shadowing control", async () => {
  const high = await mkdtemp(join(tmpdir(), "pi-actors-discovery-high-"));
  const low = await mkdtemp(join(tmpdir(), "pi-actors-discovery-low-"));
  try {
    await writeRecipe(low, "repo-health", {
      description: "Packaged repo health",
      template: "echo low",
    });
    await writeRecipe(high, "repo-health", {
      description: "User repo health override",
      template: "echo high",
    });
    const result = discoverRecipeSources([{ root: high, defaultTool: true }, { root: low }]);
    const active = result.active.get("repo-health")!;
    assert.equal(active.path, join(high, "repo-health.json"));
    assert.equal(active.tool, true);
    assert.deepEqual(active.shadows, [join(low, "repo-health.json")]);
    assert.equal(result.entries.find((entry) => entry.path === join(low, "repo-health.json"))?.shadowed, true);
  } finally {
    await rm(high, { recursive: true, force: true });
    await rm(low, { recursive: true, force: true });
  }
});

test("Recipe discovery loads Markdown recipes and lets same-id JSON shadow Markdown", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-discovery-md-"));
  try {
    await writeFile(join(root, "literate.md"), "---\ndescription: Literate\n---\n\n```template\necho md\n```\n");
    await writeFile(join(root, "same.md"), "---\ndescription: Markdown\n---\n\n```template\necho md\n```\n");
    await writeRecipe(root, "same", { description: "JSON", template: "echo json" });
    const result = discoverRecipeSources([{ root, defaultTool: true }]);
    assert.equal(result.active.get("literate")?.config?.template, "echo md");
    assert.equal(result.active.get("same")?.path, join(root, "same.json"));
    const shadow = result.entries.find((entry) => entry.path === join(root, "same.md"));
    assert.equal(shadow?.shadowed, true);
    assert.match(shadow?.diagnostics.join("\n") ?? "", /shadowed by JSON/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Recipe discovery diagnostics keep invalid recipe causes", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-discovery-invalid-"));
  try {
    await writeFile(join(root, "bad-json.json"), "{ nope");
    await writeFile(join(root, "missing-template.json"), JSON.stringify({ description: "No template" }));
    await writeFile(join(root, "bad-md.md"), "---\ndescription: Bad\n---\n\nNo executable fence.\n");
    const result = discoverRecipeSources([{ root, defaultTool: true }]);
    const diagnostics = result.diagnostics.join("\n");
    assert.match(diagnostics, /bad-json\.json.*Expected property name|bad-json\.json.*JSON/);
    assert.match(diagnostics, /missing-template\.json: recipe must define template/);
    assert.match(diagnostics, /bad-md\.md: Markdown recipe has no executable recipe\/template fence/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Recipe discovery invalid high-priority recipe blocks lower fallback", async () => {
  const high = await mkdtemp(join(tmpdir(), "pi-actors-discovery-high-"));
  const low = await mkdtemp(join(tmpdir(), "pi-actors-discovery-low-"));
  try {
    await writeFile(join(high, "repo-health.json"), JSON.stringify({}));
    await writeRecipe(low, "repo-health", {
      description: "Packaged repo health",
      template: "echo low",
    });
    const result = discoverRecipeSources([{ root: high }, { root: low }]);
    const active = result.active.get("repo-health")!;
    assert.equal(active.invalid, true);
    assert.equal(active.tool, false);
    assert.equal(active.path, join(high, "repo-health.json"));
    assert.match(result.diagnostics.join("\n"), /blocks lower-priority/);
  } finally {
    await rm(high, { recursive: true, force: true });
    await rm(low, { recursive: true, force: true });
  }
});

test("Recipe discovery keeps ad hoc recipe files as components", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-discovery-adhoc-"));
  try {
    const file = join(root, "selected.json");
    await writeFile(
      file,
      JSON.stringify({
        description: "Ad hoc selected recipe",
        template: "echo adhoc",
      }),
    );
    const result = discoverRecipeSources([{ file }]);
    const active = result.active.get("selected")!;
    assert.equal(active.path, file);
    assert.equal(active.tool, false);
    assert.equal(active.active, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Recipe discovery priority models user recipes over ad hoc files over packaged stdlib", async () => {
  const agentRecipes = await mkdtemp(join(tmpdir(), "pi-actors-discovery-agent-"));
  const adHocRoot = await mkdtemp(join(tmpdir(), "pi-actors-discovery-adhoc-"));
  const packagedRoot = await mkdtemp(join(tmpdir(), "pi-actors-discovery-packaged-"));
  try {
    const adHocFile = join(adHocRoot, "same-name.json");
    await writeRecipe(packagedRoot, "same-name", {
      description: "Packaged standard library recipe",
      template: "echo packaged",
    });
    await writeFile(
      adHocFile,
      JSON.stringify({
        description: "Ad hoc selected recipe",
        template: "echo adhoc",
      }),
    );
    await writeRecipe(agentRecipes, "same-name", {
      description: "Agent recipe override",
      template: "echo agent",
    });
    const result = discoverRecipeSources([
      { root: agentRecipes, defaultTool: true, userRegistry: true },
      { file: adHocFile },
      { root: packagedRoot },
    ]);
    const active = result.active.get("same-name")!;
    assert.equal(active.path, join(agentRecipes, "same-name.json"));
    assert.deepEqual(active.shadows, [adHocFile, join(packagedRoot, "same-name.json")]);
  } finally {
    await rm(agentRecipes, { recursive: true, force: true });
    await rm(adHocRoot, { recursive: true, force: true });
    await rm(packagedRoot, { recursive: true, force: true });
  }
});
test("Recipe discovery disabled recipe blocks lower fallback", async () => {
  const high = await mkdtemp(join(tmpdir(), "pi-actors-discovery-high-"));
  const low = await mkdtemp(join(tmpdir(), "pi-actors-discovery-low-"));
  try {
    await writeRecipe(high, "repo-health", {
      disabled: true,
      description: "Disable repo health",
      template: "echo disabled",
    });
    await writeRecipe(low, "repo-health", {
      description: "Packaged repo health",
      template: "echo low",
    });
    const result = discoverRecipeSources([{ root: high }, { root: low }]);
    const active = result.active.get("repo-health")!;
    assert.equal(active.disabled, true);
    assert.equal(active.tool, false);
    assert.deepEqual(active.shadows, [join(low, "repo-health.json")]);
  } finally {
    await rm(high, { recursive: true, force: true });
    await rm(low, { recursive: true, force: true });
  }
});
