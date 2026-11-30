# Run Records and Completion Cards

`tmp/pi-actors/<session-key>/<run>` is the only Run-storage route. See [upgrading from the former layout](#upgrading-from-the-former-layout) for what stays untouched.

## The contract in one paragraph

A logical Pi session names its Runs. Each ordinary Run directory belongs to one execution; a singleton replaces its generation in place. `run.json` answers what was launched; `result.json` answers what was recorded at the end and where to read more; `steps.json` and `trace.jsonl` explain how it happened. Completion presents a small YAML map of the outcome and useful files, then the selected Actor Markdown when there is one. The card is a captured presentation of those facts, not another result store or a filesystem inventory.

## Identity and launch

- The public address remains `run:<name>` in the current logical Pi session. The address is exact, never “the latest execution of this Recipe.” Another session can have the same name. Resume continues the same namespace; a new or forked session gets a new one. A Pi process, Telegram thread, working directory, or copied transcript is not a session identity.
- Without an explicit name, a new execution gets `<recipe-stem>-<ordinal>`, beginning at `0` per resolved Recipe in the session. A registered-tool invocation and direct spawn share the allocator if they resolve to the same Recipe. The name basis must distinguish same-named Recipes from different Skills; use a stable qualified stem for Skill Recipes. Inline launches can use `run-0`, `run-1`, etc. as their own series. The ordinal is a launch sequence, not a completion position or the separately specified completion-stream index.
- `as: run:<name>` requests an ordinary exact name once per session; a repeat neither attaches nor restarts. Automatic names skip occupied candidates and failed reservations can leave gaps. Only a singleton can re-enter its reserved address. A command retry stays in its original execution.
- Reserve names in the bounded exact-owner `.names.json` ledger under the original session frame. Keep reservations across age cleanup of an individual Run and counters across resume of the intact session. Never infer the next name from a listing or reset damaged retained state. Whole-session absence follows the separate [directory creation contract](#directory-creation-contract).
- Path components must be bounded, portable, and collision-checked consistently on case-insensitive filesystems. Reject separator/dot traversal, reserved runtime names, and device aliases. Session metadata or path spelling alone does not grant access. Keep current owner/generation and stale-writer fencing internal; an internal `run_instance_id` is not a second user address or part of a path.

### Singleton services

A singleton Recipe gives one live service at a permanent per-session address, `run:<skill name>`. A compatible repeat launch returns the live Run; an incompatible one neither attaches nor starts a duplicate; another session is refused while it runs. After it ends, the next launch restarts the same directory under a new generation: prior evidence is replaced and service files carry over. Control stays fenced by generation. Cross-session admission holds one root-scoped lock per Recipe through publication. Runner absence alone is not whole-service closure.

The music player keeps `playback.json` across restarts of that service in the same slot. This does not migrate checkpoints from the old `runs/` layout or retarget an adapter that was given an old path.

## Disk layout and ownership

Place each logical session directly under `tmp/pi-actors/`, and its Runs directly inside it. `<session-key>` is the first 16 lowercase hex characters of the SHA-256 digest of the exact trusted logical session ID in UTF-8. The path never embeds the raw owner, and case, surrounding whitespace and Unicode spelling are not normalized before hashing. The short name keeps Run-local Unix socket addresses within the OS limit. The fixed shape separates session candidates from shared, legacy and temporary root slots; matching that spelling is not session ownership, a physical path check or authentication. Owner records inside the directory establish ownership, so a prefix collision refuses instead of sharing state. This is the extension's session directory, not Pi's transcript directory. Use isolated agent roots for development and acceptance; the layout is not permission to switch an installed host.

The layout below is what a Run writes. Shared session support files sit beside the Runs.

```text
<agent-dir>/tmp/pi-actors/<session-key>/
  .names.json                sole ledger for this session's Run names
  .delivery.json             delivery state shared by this session's Runs
  package-review-0/
    .run-state.json          hidden ownership marker
    run.json                 launch identity and Recipe provenance
    result.json              first recorded outcome
    stdout.txt               the Run's output, as produced; only when non-empty
    stderr.txt               errors; only when non-empty
    steps.json               steps, attempts, progress and file names
    step-<N>.stdout.txt      output of an earlier or non-final step (also .stderr.txt, .prompt.md)
    trace.jsonl              recorded events
    controls.jsonl           only after a Control is admitted
    endpoint.json            controlled services only
    terminal-handled.json    accepted delivery or acknowledged stop
    launch-request-<digest>.json   coordinator request, only if forwarded
    sessions/                Pi subagent transcripts, one folder per command
  package-review-1/
```

### Session admission and discovery

Run discovery binds the original physical root and session, visits only eligible immediate Run slots, and checks each record's exact owner, name, generation, directory and marker. It does not read result or body files and grants no actuation or native status authority. The separate kernel inventory checks bounded metadata and at most one natural-outcome observation per admitted slot under the same lifetime. The public [Actor Inspector](./actor-inspector.md) uses the original admitted selection for its read-only evidence and separately fenced Kill confirmation.

Session bootstrap and resume check only `.names.json` and `.delivery.json`; no navigation catalogue is required or written.

The source and installed SDK lifecycle witnesses distinguish intact resume, verified whole-slot loss and occupied partial support. After whole-slot loss and fresh admission, `run-0` may be allocated again under a different generation; old watchers and launch ports cannot rebind, old pending completion bytes stay frozen, and old acknowledgement cannot target the new generation. Partial support refuses without repair or late admission. These Linux witnesses do not establish noncooperating-writer safety, scope closure or loaded-host acceptance.

A Linux-only temporary-tree rehearsal checked `mkdirat` and `renameat2(RENAME_NOREPLACE)` on tmpfs and Btrfs. A late empty destination refused without replacing it; a retained destination directory descriptor routed publication into the original parent, not its same-path replacement. Neither property binds the source name: substituting the staged directory after its descriptor was opened published the substituted inode, and an empty source path with the held descriptor returned `ENOENT`. Likewise a late open after `mkdirat` could see the replacement rather than the created object. An object-bound guarantee would need source-slot protection through commit or an object-bound primitive; a retained source descriptor plus a last check does not provide it. This verifies no shipping backend, cross-platform equivalence, SDK atomicity or cleanup permission.

The **child Run** launcher has the same pre-observation limitation, even with a retained original session frame. In the pre-cutover Linux source/offline npm witness, a controlled empty child replacement after `mkdir` but **before the first stamp** received the marker, metadata, capture files and `run.start`; the now-removed catalogue also registered it. The originally created directory was left empty. An occupied slot, a child substitution after its original stamp, and an observed parent replacement refused without opening the launch port. The launch port was a stub with no native PID, so this proves filesystem and dispatch-boundary effects, not workload execution. Exclusive `mkdir` and an ownership marker alone do not prove birth against a writer bypassing the locks. Keep this witness as the limit of the adopted cooperative guarantee.

**Windows object-bound alternative (research only, not required for cooperative creation).** [`CreateDirectoryW`](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createdirectoryw) returns success/error, not a handle to the created directory; [`CreateFileW`](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilew#directories) cannot create a directory. A narrower candidate is [`NtCreateFile`](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/nf-ntifs-ntcreatefile) relative to the held original root, using directory-only exclusive creation and requiring the returned handle and `FILE_CREATED`. Support files would need exclusive creation relative to that exact handle, not fresh string-path opens. Successful directory creation is not complete seed publication; partial records remain refused, including after a restart. The original SDK lifetime and root/slot must still be checked through final admission. No new staging or rename is necessary for this candidate if these properties hold.

For an actual move (a separate effect), Win32 [`FILE_RENAME_INFO`](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_rename_info) documents a relative target name under a directory handle and no replacement when `ReplaceIfExists` is false. [`FILE_RENAME_INFORMATION`](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/ns-ntifs-_file_rename_information) likewise describes a rename of the source handle, with same-volume and open-child restrictions. These documents do not prove those behaviors for a directory on the candidate's exact user-mode ABI, Windows release or filesystem. They grant no closure or retirement permission.

The first useful witness is on a declared local NTFS fixture without elevated rights: compare held handles by [volume serial and file ID](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_id_info); challenge root substitution before binding and while held, occupied file/empty directory/junction at the final leaf, and a late support-file collision or revoked SDK lifetime. Keep the actual native status and file IDs, verify no writes to replacements, and require exact original seeded bytes before successful admission. For a move, additionally challenge substitution of the source slot and target parent, and a late occupied target, without relaxing the source-handle binding. Reject unsupported or unproved filesystem/reparse cases rather than falling back to pathname mutation. This Linux checkout did not run the native witness or adopt an API/platform floor.

**macOS object-bound alternatives (pinned XNU source review only).** [`mkdirat`](https://github.com/apple-oss-distributions/xnu/blob/f6217f891ac0bb64f3d375211650a4c1ff8ca1ea/bsd/vfs/vfs_syscalls.c#L10365-L10455) creates relative to a directory descriptor but releases the created vnode and returns status, not its descriptor. The [`open` create path](https://github.com/apple-oss-distributions/xnu/blob/f6217f891ac0bb64f3d375211650a4c1ff8ca1ea/bsd/vfs/vfs_vnops.c#L213-L225) requests a regular file; `O_DIRECTORY` is not an exclusive directory-create mode. A later no-follow open or lookup by an ID learned afterward could bind a replacement, not the directory that was created.

[`renameatx_np`](https://github.com/apple-oss-distributions/xnu/blob/f6217f891ac0bb64f3d375211650a4c1ff8ca1ea/bsd/vfs/vfs_syscalls.c#L9471-L9561) resolves the source name relative to the supplied **parent**. Neither `RENAME_EXCL` nor the no-follow/beneath flags compare it to the caller's retained source descriptor. On supporting filesystems, the documented no-replace flag protects an independently occupied destination; the reviewed source explicitly allows a same-object case-only rename on case-insensitive filesystems. No proof may depend on different spelling establishing distinct slots. [`fclonefileat`](https://github.com/apple-oss-distributions/xnu/blob/f6217f891ac0bb64f3d375211650a4c1ff8ca1ea/bsd/man/man2/clonefile.2#L110-L199) does bind the source descriptor, but copies to a new object and returns no destination descriptor; directory cloning is discouraged. It supplies neither exact created-object admission nor a retirement move of the original identity. [XNU file leases](https://github.com/apple-oss-distributions/xnu/blob/f6217f891ac0bb64f3d375211650a4c1ff8ca1ea/bsd/vfs/vfs_subr.c#L12734-L12773) require a private entitlement and [force release after timeout](https://github.com/apple-oss-distributions/xnu/blob/f6217f891ac0bb64f3d375211650a4c1ff8ca1ea/bsd/vfs/vfs_subr.c#L13065-L13098); they are not this runtime's source-slot exclusion mechanism. None of these reviewed routes establishes an object-bound claim; no APFS witness ran, and no native macOS backend or fallback is selected.

The original admitted SDK lifetime supplies the launch and outgoing shutdown ports. Canonical shutdown rechecks original owner/generation, physical frame and process identity under the lifecycle lock and before stopping. A session without admission has no Run delivery or watcher; shutdown never visits the old Run root. A launch uses only the current directory and naming boundary, not explicit state directories or inherited delivery authority.

### Directory creation contract

Session bootstrap and fresh child creation serialize cooperating pi-actors writers. Check the original SDK lifetime and parent frame under the relevant lock, distinguish actual vacancy from unavailability, and create exclusively. Publish support records without overwriting an occupant, then validate the observed directory and complete exact-owner support before enabling the lifetime. Recheck admission after publication; an observed revocation leaves partial effects in place without rollback or automatic retry. Refuse redirects, observed replacements, and partial or corrupt support without repairing, deleting or adopting it. A pathname observation after `mkdir` is not an object-bound birth receipt: concurrent external edits that bypass the locks, including scripts under the same user, are outside this guarantee. This decision adds no native backend and does not change retirement's no-clobber, writer-exclusion or whole-scope-closure requirements.

Loss degrades at the affected scope. A Run without essential ownership or metadata is not a live inventory entry; retain explicit unavailability for previously recorded generation-bound locations, without following replacements. Optional evidence loss does not remove an otherwise admitted Run. Only a fresh SDK lifetime with verified whole-session absence can initialize empty state, under the same logical ID if the conversation is resumed. If only individual Run slots are missing, keep the intact ledger and journal. Do not rebuild either from surviving folder names or transcript entries. Keep the existing ledger, delivery journal and ownership marker in their separate roles.

### Session delivery

`.delivery.json` owns packet membership, acknowledgement and recovery; `.names.json` alone owns reservations. Ordinary completion requires the existing bounded exact-owner journal. It uses the same original SDK lifetime and physical session frame as naming and launch, without bootstrapping or consulting the old store. Capture and phase mutations keep the existing packet/receipt grammar and recheck the journal observation before replacement under its own lock; overflow sidecars remain separate effects. An active boundary returns a pending draft, not acceptance; idle sends and exact active-session evidence can advance the same capture. Conflicting or incomplete acceptance stays pending. Durable queued/presented records recover in the admitted lifetime without resending, and handled markers still require the exact Run generation. A later separately admitted manager for the same logical session can use the intact journal; prior managers cannot consume it. Opening does not ACK a retained packet. Normal delivery still requires the exact presentation evidence or existing recovery rules. There are no numbered session-wide streams.

Ordinary `notify`/`followup` hints use the same admitted lifetime independently of packet state. They prime retained canonical Trace without replay, including when a same-path generation changes, and de-duplicate within its retained suffix. An observed change of the SDK, Run or Trace frame withholds a not-yet-entered notification or follow-up; it does not undo a notice already shown. No attention path reads a legacy outbox.

Urgent steer is retained independently of ordinary completion. Admission requires the live SDK lifetime, exact-owner journal, direct Run location and canonical event/generation correlation. The runtime sends saved steer bytes before new completion dispatch. A send request is not presentation. Only matching model-context evidence advances presentation; a recovered queued envelope may resend only with proven branch absence and an empty host input queue. Unknown stays unresolved. The admitted journal and Run frames fence the separate Trace marker and receipt; a failed marker write retains the already proved presentation without requesting another send.

In the flat layout, overflow inventory references use `.inventories/inventory-<sha256>.json` only when needed; the dot-directory avoids Run-name collisions while keeping the existing packet filename grammar. The journal reader validates the inventory reference without opening or creating the sidecar; the journal and sidecar have separate lifetimes and publication. Add a support directory only when it earns its own layout or lifecycle, and use a leading dot to distinguish it from a Run. Session support files keep separate schemas, locks and lifetimes. Run-level ownership, process, lifecycle and Control records stay with their own Run. `delivery_owner_id` records the coordinator independently of directory placement; the asking-Run lineage in an Actor's environment does not grant child-launch authority. Age cleanup does not remove declared artifact targets outside the Run directory.

Completion reconciliation uses existing turn/idle boundaries. Watch only the admitted session directory and eligible immediate Run slots, never the shared root or another session. A wake is a hint: recheck SDK lifetime, attachment and directory/Run frames before debounce delivery, then observe state afresh. Session replacement revokes registrations; ordinary reconciliation recovers missed events and re-arms eligible slots without changing urgent priority.

### Inventory and per-Run file locations

`actors_inspect` lists current owned slots or summarizes one exact Run. Launch and completion provide bounded canonical starting locations for their admitted Runs. There is no session-wide registration map, history, ordering by registration or cross-session fallback. Use [ordinary file investigation](./run-supervision.md#same-session-file-investigation) from the selected Run's paths. Fresh navigation does not probe the former `context-index.json` or `evidence/` export directory. A location already frozen in a supported completion packet replays as saved data without reopening the file.

### Age cleanup

There is no manual archive, prune, or automatic Run retirement. The only automatic removal is [session-start age cleanup](./async-runs.md#retention). It is cooperative best effort, not proof that every descendant process ended.

## One canonical outcome

`result.json` is the first accepted **record of the workload outcome**, committed once. It is not a live status cache. It distinguishes an accepted terminal outcome from a capture after a stop request; a stored exit code alone is not terminal state, delivered Control, or native closure. Later publication does not change the first outcome or repair a missing binding. `run.json` and the lifecycle and Control owners keep their distinct facts.

The record describes one output file: `stdout.txt` for a successful Run, `stderr.txt` for a failed one, or `stdout.txt` when it printed no error. The description holds the path, generation, SHA-256, byte and character counts and a short preview, or says why no output can be shown. Output is kept once and as printed: it is not redacted, reformatted or copied into a second retained file. There are no saved views, diagnostic sources or artifact-inventory sources. Declared artifacts stay declarations in `run.json` and may not shadow protected canonical files, including the Run-root Control records `endpoint.json` and `controls.jsonl` and the nested launch-request files described below. Launch rejects a colliding declaration before creating the Run slot; Inspector omits such retained declarations without probing them as artifacts. This does not disable canonical Control reads or sandbox arbitrary command writes. The former `evidence/` export paths are ordinary artifact paths, not kernel-owned slots.

The only other durable copy is the delivery journal's captured prefix and file references, so an admitted message replays without reading Run files again. Delivery recovery uses the session journal; the retired `terminal-delivery-failure.json` is not read as evidence or removed by acknowledgment or restart. Ordinary Run age cleanup is unchanged.

## Completion: one YAML header, optional body

The card the user sees and the agent receives is the same. Runtime facts go in deterministic block YAML; the output text goes **after** it, unchanged. [Completion cards](./agent-experience.md#completion-cards) own the shape, file list, continuation, omission and budget rules.

## Manual investigation

Same-session investigation stays ordinary: read the file the card lists first, then `steps.json` to find a particular step's files, and `trace.jsonl` for chronology rather than reconstructing state from logs. For a live or incomplete Run, begin at its `run.json` and `steps.json` instead of guessing a result from the files present. An exact location helps navigation; it is not a grant of publication, Control, or native authority.

## Upgrading from the former layout

The extension leaves the former `runs/` and `delivery/` trees and saved transcript entries untouched. It does not scan, migrate, dual-write, fall back to, or recover pending delivery from them. Old paths and saved generation-bound observations never retarget to new Runs. A fresh `run:<name>` request selects the current session namespace, not a historical execution.

Keep the original transcript text. Unsupported old cards remain text, not accepted packets; an undecodable card is not evidence of delivery absence or permission to retry. Only supported admitted captures replay exactly. This storage change does not change saved public tool dispatch or activate completion streams.

Before an authorized live switch, settle old active work and pending delivery under the previous installation, including any automatic review work it started, and resolve shared service ownership. Separate paths do not prevent parallel installations from contending for an exclusive resource.

The cutover measurements, removed-route comparisons and prototype notes remain in Git: `git show f9df2c83e46f97a80ed9f8477799aaccd5100a70:docs/run-record-and-completion.md`. They document the old checkout, not current support or release acceptance.

## Descendant launches

Only a coordinator session launches Runs. A launch asked for inside an Actor starts nothing. Its resolvable request is recorded once on the asking Run as an urgent `launch.requested` checkpoint, with the whole request beside the Run in `launch-request-<digest>.json`, and the coordinator decides. The Actor gets its own receipt and does not wait. A Run passes on at most 8 different requests; a silent Run, or one whose identity cannot be verified, gets a refusal. Coordinator-visible trees of nested Runs and child-owned Runs were rejected: both need placement authority across sessions or a second delivery model.
