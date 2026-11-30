# Capability Memory

Reusable capabilities are plain Recipe files. Where a Recipe lives says what it is:

| Place | Meaning |
| --- | --- |
| A Skill, named `<skill>/<recipe>` | Part of that Skill, run by name |
| A valid Recipe file directly in `~/.pi/agent/recipes/` | A persistent tool, named by its filename |
| `~/.pi/agent/recipes/drafts/` | A draft |
| Written on the fly | An inline `template` passed to `actors_spawn` |

There is no separate `tools/` directory or third saved-but-hidden state. The earlier automatic library and launch-accounting directories (`recipes/library/` and `recipes/.usage/`) are not used or migrated. Existing files there are left alone. To use a Recipe left in `library/`, explicitly register it from its path or pass its path to `actors_spawn`.

A Recipe defines reusable execution, a tool is the agent-facing entrypoint, and a Run is one execution. Sync or async is an execution contract, not a measure of usefulness, and a subagent-backed tool launches a capability rather than a saved live Actor. Saving a file, registering a tool, activating it, launching it and accepting its result remain separate facts. Use the individual Run record and its result to verify what happened; the Recipe registry does not count launches.

An inline spawn saves a draft and reports its path as `draft_recipe`. With `as=run:<name>`, a new launch targets `<name>.json` without normalizing the name. It replaces an existing file only when it records that exact Run name; aliases and unrelated files are not overwritten. Without `as`, it selects an unused filename. Only the draft is replaced: any same-name tool and previous Run records are unchanged. Use `actors_tool_register name=<tool> draft=<draft-path>` to register a reviewed draft; this writes a tool file without removing the draft. There is no automatic review: the extension calls no model to judge, promote or discard Recipes.
