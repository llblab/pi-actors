# Diagnostics

The failing call's error is the first source: it names the field, the reason and, where known, what to change.

## A Recipe does not resolve or launch

The error says why: the Skill is not active, two active Skills share a name, the Recipe name is wrong, or the file is invalid. Activate or fix the owning source, then retry with the same logical name. An invalid Recipe elsewhere does not block an exact valid one.

## A tool is not callable

Stop at the reported boundary. Do not use a spawn as proof or rewrite a valid Recipe to test activation.

- **Persisted, activation unverified:** check the current session’s available tools. `actors_tool_register {}` lists registry names only. If the tool is absent from the active tools, report the gap.
- **Host registration or active tool set:** check the reported collision or host policy. A rollback is not an installation. Do not bypass a restriction by renaming.
- **Disabled:** leave it disabled unless reactivation was requested. See [disable and re-enable](./persistent-tools.md#disable-and-re-enable).
- **Invalid source:** correct the named defect. Use `update=true` only when intentionally replacing an existing definition.

## A Run failed or is silent

```text
actors_inspect run=<name>
```

Read its status, recent events and files. `exited` means it ended without an accepted result: do not report success, and read the files before launching it again. Never treat a missing report as permission to repeat work that may already have had effects.

## A Control call was refused or failed

The receipt states the action and the stage. After a failed send, delivery and handling are unknown: look at the Run first. `Run not found in this session` means the name is wrong or belongs to another session.

## Stop rules

Report the exact reason and stop when you cannot prove the state. Never recover by copying maintained contracts, running bundled helpers directly, evaluating shell strings, or backgrounding processes.
