# Diagnostics

The failing call's error is the first source: it names the field, the reason and, where known, what to change.

## A Recipe does not resolve or launch

The error says why: the Skill is not active, two active Skills share a name, the Recipe name is wrong, or the file is invalid. Activate or fix the owning source, then retry with the same logical name. An invalid Recipe elsewhere does not block an exact valid one.

## A tool is not callable

The registration receipt reports whether the tool is callable now and at which boundary it stopped. A saved definition is not proof of a callable tool. Fix the source and register again with `update=true`; do not use a spawn as proof.

## A Run failed or is silent

```text
actors_inspect run=<name>
```

Read its status, recent events and files. `exited` means it ended without an accepted result: do not report success, and read the files before launching it again. Never treat a missing report as permission to repeat work that may already have had effects.

## A Control call was refused or failed

The receipt states the action and the stage. After a failed send, delivery and handling are unknown: look at the Run first. `Run not found in this session` means the name is wrong or belongs to another session.

## Stop rules

Report the exact reason and stop when you cannot prove the state. Never recover by copying maintained contracts, running bundled helpers directly, evaluating shell strings, or backgrounding processes.
