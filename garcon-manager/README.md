# Garcon Manager

Garcon Manager gives a manager agent a durable, label-addressed roster of persistent Garcon chats and async one-shot native agents. It creates agents, registers existing chats, sends assignments, and installs fixed-destination reply launchers. Garcon owns persistent chat execution and transcripts. One-shots run directly through native harness CLIs and automatically send their final response back through Garcon.

This README is for people reading or maintaining the code. [SKILL.md](SKILL.md) contains the manager's operational instructions, and [config.md](config.md) specifies profile configuration. Neither this README nor the manager's setup packet is injected into agent prompts.

## Interface

Requirements: Bun, `flock`, a POSIX shell for generated launchers, and a running Garcon installation whose CLI supports async start/resume, steering, presentation flags, and JSON receipts.

One-shot profiles additionally require their native Codex, Claude, Pi, OpenCode, or Antigravity (`agy`) binary and authentication on the launcher host. They are async-only and use native tool permissions, not a Garcon executor or permission-mode translation.

From this directory, setup takes the manager's current chat ID:

```bash
./garcon-manager-setup "$MANAGER_CHAT_ID"
```

On first setup, `--config-dir` and `--runtime` override `GARCON_CONFIG_DIR` and `GARCON_RUNTIME` (defaults `~/.garcon` and `auto`). Automatic selection requires exactly one private Unix socket under the config root, either `.ipc/cli.sock` (controller) or `executor/.ipc/cli.sock` (executor). Garcon requires an owner-only IPC directory (0700), socket (0600), and a full socket path of at most 103 bytes. Leftover `runtime.json` files are ignored.

If both sockets exist, even if one is stale, choose `--runtime controller` or `--runtime executor`. An explicit role uses only its own endpoint. If neither exists, check the config root or start the intended runtime. Setup checks the manager chat through Garcon before saving the role. Reruns reuse the saved role even with `--runtime auto` or a changed environment. A conflicting explicit role or failed status check stops setup without switching roles.

Setup keeps the saved CLI path while it exists. If a standalone binary moves or its symlink breaks, rerun setup with the new `garcon-cli` on `PATH`. Setup verifies the replacement with `--version` and checks the same manager chat on the pinned runtime before saving the new path. Repository entry points stay bound to the selected repository. An existing binary that fails to run or connect does not trigger rediscovery.

Agent-driven setup must obtain that ID through the fresh-disclosure procedure in [SKILL.md](SKILL.md#setup-and-recovery), rather than guessing it from host state. Setup prints the exact launcher paths. The variables below stand for those printed paths; setup does not export shell variables.

```bash
"$ADD_AGENT" storage-review --profile review --description 'Review storage changes' --stdin <<'TASK'
Review the storage changes in /workspace/project. Do not modify the repository.
Report actionable findings, evidence, and verification gaps to the manager.
TASK

"$TEAM" message storage-review --stdin <<'FOLLOW_UP'
Also check compatibility with the previous schema version.
FOLLOW_UP

"$TEAM" status storage-review
"$TEAM" wait storage-review
"$TEAM" export storage-review
"$TEAM" roster
"$TEAM" discover

"$ADD_EXISTING" rollout --from "$EXISTING_CHAT_ID" --description 'Verify rollout'
"$FORK_AGENT" storage-second-review --from-agent storage-review --description 'Independent storage review'
"$FORK_AGENT" rollout-copy --from "$EXISTING_CHAT_ID" --description 'Separate rollout investigation'
"$REMOVE_AGENT" storage-review
```

- A **label** identifies an agent within one manager's roster. New labels are case-sensitive, 1-64 ASCII letters/digits/dashes, and start with a letter or digit. Labels remain reserved after removal. Legacy labels containing dots or underscores remain usable.
- A **profile** selects instructions and execution settings; it is not an address. Multiple agents can use the same profile under different labels.
- A **description** records responsibility locally. `team describe LABEL --description TEXT` changes it without sending a message.
- `add-existing LABEL --from CHAT_ID` registers an existing chat and sets this manager as its delegation parent, replacing any previous delegation parent. If only the agent is archived, registration unarchives it. Already-delegated chats, forks, and handoff continuations are accepted; immutable lineage is preserved. `team recover LABEL` instead repairs an uncertain fresh launch by its saved tag; it never creates another chat.
- `fork-agent LABEL (--from-agent LABEL|--from CHAT_ID)` copies source history/settings into a new delegated roster member. Optional `--stdin` supplies a new task; without one, reply onboarding tells it to await an assignment. No profile is applied.
- `remove-agent LABEL` archives the idle chat and removes the agent from the active roster. `--force` permits busy chats and unconfirmed onboarding. Work may continue after removal.
- `team discover [--json]` lists direct delegated children absent from the active roster, distinguishing unregistered chats, removed records, and unresolved launches. It never registers, restores, reparents, or messages chats.
- `team onboard LABEL` explicitly resends unconfirmed import reply instructions or fork onboarding/task after the manager checks delivery evidence. Ordinary messages never do this implicitly.
- `reply=true|false` is a per-profile default, enabled when omitted. `--enable-reply` or `--disable-reply` overrides it on add. Import uses no profile, defaults to enabled replies, and accepts the same flags; disabling replies skips onboarding entirely.

Each manager has its own config copy. Profile commands manage future agent types without changing other managers or already-running agents:

```bash
"$TEAM" add-profile api-find --prompt-file /home/me/agents/api-find.md --spec inherit
"$TEAM" add-profile custom-review --spec claude:opus:high --stdin <<'PROFILE'
Review the assigned change for correctness and compatibility.
Report concrete evidence without implementing fixes.
PROFILE
"$TEAM" modify-profile custom-review --omit-common --disable-reply
"$TEAM" modify-profile custom-review --include-common --enable-reply --spec inherit
"$TEAM" remove-profile api-find
```

New profiles default to `inherit`; explicit execution choices remain subject to the manager's user-selection rules. See [config.md](config.md#managing-profiles) for the full command contract.

Setup/import still need an initial chat-ID binding. Routine messaging and inspection use labels. Diagnostic JSON, exports, wait results, and the advanced CLI wrapper can expose IDs; this is a usability boundary, not an identity-hiding security mechanism.

## Code Map

| File | Responsibility |
| --- | --- |
| [garcon-manager-setup](garcon-manager-setup) | Small Bun entrypoint that dispatches `init`. |
| [lib/main.ts](lib/main.ts) | Command validation, CLI binding, state persistence, launcher generation, lifecycle, messages, and inspection. |
| [lib/config.ts](lib/config.ts) | Profile/spec parsing and serialization, aliases, descriptions, and prompt-file loading. |
| [lib/native.ts](lib/native.ts) | Direct native CLI adapters, isolation, and final-response extraction for one-shots. |
| [defaults.conf](defaults.conf) | Initial shared seed; each manager receives its own preserved copy. |
| [prompts/](prompts/) | Optional common instructions and role-specific agent prompts. |
| [tests/config.test.ts](tests/config.test.ts) | Configuration and input-validation tests. |
| [tests/lifecycle.test.ts](tests/lifecycle.test.ts) | Integration tests running generated launchers in private temporary installations. |
| [tests/fake-cli.ts](tests/fake-cli.ts) | Recorded CLI calls, controlled receipts, failures, status, and recovery fixtures. |
| [tests/fake-native.ts](tests/fake-native.ts) | Native harness fixtures; tests never launch a real model. |

## Architecture

```mermaid
flowchart LR
    M[Manager] -->|label-based commands| T[Generated team launcher]
    T --> R[lib/main.ts]
    R <-->|roster and receipts| S[Private local state]
    R -->|pinned config and runtime| C[Garcon CLI]
    C --> G[Garcon server]
    G --> A[Agent chat]
    A -->|plain report on stdin| P[Bound reply launcher]
    P --> R
    G -->|new turn or steering| M
    R -->|one-shot profile| W[Detached local worker]
    W --> N[Native harness CLI]
    N -->|final response| W
    W -->|resume-async callback| C
```

Generated launchers are small shell scripts invoking `lib/main.ts` with a bound state path. A reply script additionally binds an opaque token. Connection settings come from state, not later environment changes or caller overrides. The `garcon-cli` launcher remains an advanced escape hatch for transcript research and explicit lifecycle controls; agent prompts do not receive it.

No separate messaging daemon or queue is implemented. Both message directions, including one-shot completion callbacks, use `garcon-cli resume-async --allow-steer`. Garcon starts a new turn when possible or steers active work when supported. Failed delivery is reported, not silently queued or automatically retried.

## One-Shot Execution

Profiles opt in with `one-shot=true`, default false. Profile commands expose `--one-shot` / `--persistent`; `add-agent` keeps the same label/task interface in both modes. Manager launches one-shots with its own native adapters. They have no Garcon chat or dependency on Garcon-Amp. Native specs and supported effort values are documented in [config.md](config.md#one-shot-profiles).

`startMember()` validates the native spec, executable, local project, and prompt before reserving the label. A routed Garcon selection cannot be inherited into native execution. The saved record has a run UUID but no invented Garcon chat, tag, or turn receipt; its context explicitly identifies launcher-host/native-CLI execution. It remains an active roster member after completion, and the label is never freed.

`startOneShot()` writes private request/run files, installs an optional progress reply script, saves the roster reservation, and detaches a worker under a per-run `flock`. The worker tolerates brief lock probes while claiming the run, then records its claim before invoking a native process. Startup waits only for that claim, not completion. A launch that cannot be confirmed remains reserved and must never be relaunched. Native execution happens in an opaque run directory, with the project path supplied as task context. Role/COMMON instructions use native system/policy input where supported; Antigravity print receives them before the assignment in its single stdin message. The worker never rewrites the roster, so concurrent profile or description edits are not overwritten.

Native adapters use Codex's last-message file (with event fallback), Claude/Pi print output, Antigravity's terminal print result, and an identity-validated OpenCode export's final completed assistant message. Antigravity works with the transparent CCP print launcher or standalone `agy`; it does not retry through another account or open ACP. Pi and OpenCode discard enclosing session environment variables; Codex skill discovery skips dangling symlinks. Logs and the full response remain private local artifacts. After storing success or failure, the worker makes one styled, journaled callback attempt. `reply=false` suppresses only the optional progress/question launcher, which otherwise requires both a running phase and a held worker lock; final delivery is unconditional. Oversized or NUL-bearing responses produce a bounded notification pointing to the retained full result rather than being silently truncated or resent in pieces.

An Antigravity one-shot profile can specify [`agy-allow` rules](config.md#antigravity-tool-permissions). Manager snapshots these with the launch request and supplies them to that print process using `--settings`. Without rules the launcher leaves native permissions unchanged. A reported denial still fails the run.

`wait-agent LABEL` waits without the roster lock. Garcon mode polls a complete identity-matching status snapshot for no processing, queue entries, steering entry, or pause. One-shot mode waits until both native execution and the callback attempt have settled and the worker releases its run lock. A fresh read after acquiring the free lock avoids mistaking a stale pre-completion snapshot for a dead worker. A released lock with nonterminal run state means unresolved execution, not idle or permission to restart. `--timeout-ms` bounds waiting without terminating anything; idleness is a point-in-time observation, not proof of successful work.

One-shots support local `status`, final-response `export`, and `wait` (the same idle condition as `wait-agent`, without its timeout option). They reject messages, tagged recovery, and onboarding. Normal removal requires a settled worker and retains both history and artifacts. For an unresolved outcome with a released worker lock, explicit `remove-agent LABEL --force` hides the record and disables progress replies without stopping work or final delivery. The label remains permanently reserved. An interrupted worker has no automatic restart/callback-retry policy. `status` prints the run directory and exits nonzero for unresolved outcomes; inspect that directory for logs and any `response.txt` even when export cannot establish completion. Native tools or independently launched subprocesses are not an OS isolation guarantee.

Unresolved one-shot removal records `retirementReason: "unresolved"` for diagnostics, without enabling Garcon tag recovery. Repeating removal of any already-removed one-shot, with or without `--force`, is a no-op: it neither rechecks execution nor asserts completion. Use `status` or `wait-agent` to inspect the outcome.

The optional idle-wait timeout bounds repeated checks; an in-flight Garcon status request retains the CLI's own request timeout. It does not cancel a native process, a Garcon turn, or a callback already being submitted.

## Fork Workflow

`fork-agent` accepts one source selector, a new label, and `--description`. It also accepts `--stdin`, the reply flags, and explicit `--allow-handoff-fork` consent. The source may be a rostered or unrostered Garcon chat, including a removed roster member with a known ID, but not an unresolved member, a native one-shot, or this manager's own chat. Self-forking would copy manager-only instructions and launchers. Source metadata/settings and local membership are not changed. The server copies source history and current execution settings; Manager does not apply profiles or common instructions.

`forkAgent()` validates arguments, combined prompt size, and executor compatibility before reserving a pending entry. It creates a private UUID-named journal in the team's `forks/` directory, then calls bare `fork SOURCE --json`. No task is submitted during creation. Schema-2 confirmation must identify a different target, no delegation parent, and valid fork lineage from the requested source. The result and diagnostics are journaled before the target and lineage are saved in the roster. A confirmed fork is retained even if the CLI exits nonzero.

`finishFork()` first reads the creation journal, recovering any confirmed identity and watermark not saved to the roster. Missing/invalid journals or conflicting identities fail closed. It then checks the exact target's current catalog lineage, duplicate membership, delegation parent (null or this manager only), and reply-executor compatibility, then persists the target identity and sets its delegation parent. Before saving active membership, recovery unarchives an archived fork only if the manager is unarchived. Failures in these checks retain recovery guidance and never submit a prompt. Reply tokens are fresh; pending fork launchers cannot submit reports. Unlike `fork-async`, this sequence never intentionally starts a new turn before local registration, but creation/parentage/registration are separate operations rather than a transaction.

```mermaid
flowchart LR
    V[Validate] --> R[Reserve label and journal]
    R --> F[Bare fork]
    F --> I[Persist fork identity]
    I --> P[Set delegation parent]
    P --> U[Unarchive if required]
    U --> A[Save active membership]
    A --> O[Optional onboarding and task]
```

Failures retain the reservation and any confirmed target. `team recover LABEL` finishes a fork known to the roster or creation journal without creating another chat. Neither explicit selection nor catalog evidence can override its confirmed ID or watermark. Only when neither record confirms identity does recovery require explicit `--from FORK_CHAT_ID` after inspection of the journal (including CLI target-ID diagnostics) and `source:` catalog. It validates lineage but relies on the operator to identify the intended fork; there is no unique operation tag or caller-selected target ID in the bare CLI fork interface. Recovery refuses foreign/unknown delegation parents, unlike intentional `add-existing` imports. Source lineage alone is never used to auto-select a candidate. Inherited tags are not fork recovery evidence. The existing tag-based fresh-start recovery still requires null lineage.

Onboarding supersedes copied reporting instructions and installs the new reply route. `--disable-reply` with a task still sends that task and explicitly rejects inherited routes; with no task it sends no prompt. With replies but no task it asks the fork to await an assignment. The saved task is cleared after confirmed delivery. An uncertain delivery remains active with `onboarding: pending`; `team onboard` explicitly resends the task as well as the instructions. Restoration through `add-existing` rotates reply configuration, clears any old fork task, and persists `fork.restored`. Restoration onboarding and its retries preserve only work assigned to this fork and update reporting, never steering a busy fork to wait or resending the initial task. The copied-history disclaimer is always included, even when a restored fork never received initial onboarding. Copied instructions and same-user access to old launchers are not a security boundary.

For an unresolved fork, `remove-agent LABEL --force` checks the roster and creation journal for a confirmed identity. If found, it verifies the fork lineage and delegation before archiving. If the chat is confirmed missing or no target ID was confirmed, removal only hides the reservation and disables replies. Recovery remains possible even after that removal. Registration failures may leave an undelegated fork, which `team discover` cannot see until parentage is set; use the retained target or source catalog instead. Busy-source/native-fork policy is enforced by Garcon. A new attempt after a refusal requires verification of a definitive rejection with no created chat, explicit local removal of the reservation, and a new label. Neither an ambiguous transport error nor catalog absence alone establishes that condition. Frozen-ledger fallback is never silently enabled, and historical-message forks are not exposed by this command.

## Prompt Boundaries

The manager receives [SKILL.md](SKILL.md) and the generated `INSTRUCTIONS.md` packet: setup rules, label selection, profile selection, roster maintenance, messaging commands, and recovery procedures. It should pass only task-relevant constraints and evidence to agents, not its own management instructions.

`startMember()` builds a new agent's prompt in this order:

1. `prompts/COMMON.md`, unless the profile sets `omit-common=true`.
2. The selected inline or file-based profile prompt.
3. Responsibility and working directory.
4. The exact reply command and reporting instructions when enabled by the profile's `reply` default or invocation override.
5. The assignment inside `<garcon-manager-message>`.

The generated context contains no roster label, manager chat ID, setup packet, or broad CLI launcher. Reply-enabled agents need only their supplied command, for example:

```bash
'/private/config/garcon-manager/replies/opaque-token/reply' --stdin <<'REPORT'
Review complete. Found one compatibility issue; details follow.
REPORT
```

The actual path is generated, shell-quoted, and embedded by `reportingInstructions()`. Agents should not reconstruct it. They supply only the body; the launcher determines the manager and adds attribution.

`addExisting()` does not apply a profile or COMMON to an existing chat. With replies enabled, it sends responsibility and reply instructions while explicitly retaining the chat's current task and settings. With `--disable-reply`, it sends nothing.

`omit-common` and `reply` are independent profile settings. Invocation flags `--enable-reply` / `--disable-reply` override the latter for one addition. They do not rewrite custom profile text, override workspace permissions, or remove instructions already present in an existing chat.

### Role Scope

- `find`: read-only repository and web research, including documentation and upstream implementations. It combines local retrieval with the networked research a separate Librarian would otherwise handle. It returns cited factual evidence, not implementation or architecture decisions.
- `report`: extracts evidence from supplied transcript exports, native transcript files, or inline material. It does not receive a broad chat-management CLI.
- `review`: finds actionable defects within the requested change scope without implementing fixes.
- `architect`: provides technical diagnosis, design advice, and trade-offs without changing the target.
- `implement`: implements and verifies the assigned changes within explicit ownership boundaries.

The common prompt prohibits further delegation and allows the supplied manager reply launcher. Finder's read-only rules allow network retrieval and scratch downloads, but not target-repository edits, remote mutations, or executing downloaded code. These are prompt instructions, not OS isolation.

## Launch And Registration Ordering

The launcher path is computed while assembling the prompt, but the executable is installed **before the prompt is submitted**. For a new agent, `startMember()`:

1. Validates the label, task, profile, prompt files, and inherited execution settings.
2. Allocates a reply token if replies are enabled and constructs the prompt with its path.
3. Installs the reply executable and saves a `pending` roster reservation with a unique recovery tag.
4. Calls `start-async`, using the manager's project, executor, and permission mode.
5. Validates and persists acceptance before printing success. A known pre-acceptance rejection becomes `rejected`; an uncertain outcome stays `pending`.

This ordering prevents duplicate starts after a lost response and makes the reply launcher available immediately. A child may reply before its start receipt reaches the manager.

For existing-chat registration and restoration, `addExisting()` verifies identity, duplicate membership, unresolved-launch tags, and reply-executor compatibility first. One `chats --filter "id:MANAGER_ID|CHAT_ID" --limit 2 --json` lookup must confirm both archive flags. The manager prepares the reply launcher, then calls the pinned `set-parent CHILD MANAGER --json` and validates the returned child ID, `parentChatId`, success, and change flag. Garcon rejects self-parenting and delegation cycles atomically. Fork/handoff lineage is independent and immutable, so imports can set delegation without changing the source or transcript watermark. Setting the same delegation parent succeeds with `changed: false`; another delegation parent is replaced. This applies even with `--disable-reply` and across executors. It changes future delegated control eligibility and sidebar nesting, not execution settings, tags, transcripts, lineage, or an already-admitted result recipient. Other managers' local rosters and reply launchers are not rewritten.

After confirming parentage, `add-existing` calls `unarchive CHAT_ID --json` only if the agent was archived and the manager was unarchived. This applies to imports and restorations, including `--disable-reply`. Archive state is a snapshot. Concurrent changes can race registration.

Registration saves locally after all required server confirmations, then sends onboarding through `onboardMember()`. If either mutation fails or loses confirmation, the roster stays unchanged and no prompt is sent. Server changes can persist, including after a local save failure. Check parentage, archive state, and the roster before retrying. There is no automatic retry or rollback. Reply launchers prepared before a failed registration remain unauthorized because their token was never saved. Independent delegation/lineage requires the matching CLI, controller, and forwarding executors (introduced in executor protocol revision 45); upgrade Garcon components together.

The manager accepts CLI automation envelope schemas 1 and 2, but unknown versions never prove acceptance. Schema 2 fresh starts and tagged recovery require the manager's `parentChatId` and `lineage: null`; schema 1 uses the legacy delegation relationship. A fork/handoff cannot satisfy recovery of a fresh start merely by sharing its tag. Legacy `set-parent` responses and catalog `parentRelation` fields remain readable for older deployments, whose server may still refuse fork/handoff reassignment. Legacy fork/handoff catalog links represent ancestry, not delegation, and are excluded from discovery. Old delegation records cannot reveal snapshot lineage that Garcon never recorded.

A failed onboarding submission does not undo registration or parentage: `onboarding: "pending"` remains visible until an accepted receipt is recorded. Repeating registration is not an onboarding retry mechanism. Existing active roster entries are not automatically reparented by setup.

`team onboard LABEL` uses that same helper for an active reply-enabled import with unconfirmed onboarding. The manager must inspect the transcript and journal before deciding that resending is warranted. The command sends only the current responsibility and existing reply instructions, keeps the token, and updates `onboarding` and `lastTurnId` after journaled acceptance. It does not silently resend a task. A failed attempt stays unconfirmed; ordinary `team message` neither prepends onboarding nor clears the marker. If earlier delivery is already evident, leave the marker unconfirmed rather than resend solely to clear it.

Restoration preserves the original label and history, clears the removal reason, and creates a fresh reply token unless replies are disabled. Old tokens no longer match the roster. Uncertain-start recovery instead retains its existing token because the already-running child may know that launcher.

## Storage And Locking

```text
<config-dir>/
  garcon-manager.conf
  garcon-manager/
    <manager-chat-id>/
      state.json
      garcon-manager.conf
      profile-prompts/<profile-name>-<uuid>.md
      .lock
      INSTRUCTIONS.md
      team
      add-agent
      add-existing
      remove-agent
      wait-agent
      garcon-cli
      messages/<message-reference>.json
    replies/<opaque-token>/reply
    runs/<run-uuid>/
      request.json
      run.json
      .lock
      worker.log
      policy.md
      prompt.md
      events.log
      stderr.log
      response.txt
```

`State` version 1 stores the manager identity, canonical CLI command, pinned runtime, config directory, and members. A `Member` contains its label, description, lifecycle state, timestamps, and optional launch, reply, onboarding, and acceptance metadata. Imports do not fabricate a launch profile, recovery tag, or initial turn receipt. The latest wrapper-accepted message/onboarding turn is recorded separately from the initial turn.

Normal lifecycle, profile-mutation, and manager-message commands run under a nonblocking per-team `flock`. Contention exits with code 75 before mutation. State and config writes use a same-directory temporary file followed by rename. State files and journals are private; generated executables and directories are owner-only. Symlink and ownership checks protect the relevant paths.

Replies bypass the roster lock and write only their own UUID-named delivery journal. This avoids blocking an immediate reply behind the `add-agent` process waiting for its start receipt. Label-based status/export/wait, discovery, and raw CLI passthrough also bypass the roster lock. They do not mutate membership.

`discover()` paginates the pinned `chats --filter parent:MANAGER_ID` catalog, validates page progression and child metadata, and keeps direct delegation relationships regardless of fork/handoff origin. It deduplicates chat IDs across pages and compares against all retained roster records by chat ID or unresolved-launch tag. Active members are omitted, including imports with unconfirmed onboarding. JSON returns `{ chatId, chats }`; each child has `chatId`, `title`, `executorId`, `isArchived`, `isProcessing`, `lineage` (null or `{ kind, sourceChatId, transcriptViewId, ordinal }`), `rosterStatus` (`unregistered`, `removed`, or `unresolved`), and matching `labels`. Text shows lineage kind and source alongside the chat. Multiple labels remain visible rather than guessing a recovery target. No reply tokens are exposed. Any failed page aborts without printing partial results.

Discovery is best-effort across a changing catalog and a local roster snapshot, not an atomic reconciliation. It includes archived and cross-executor children, but cannot find native one-shots or reconstruct lost local labels, descriptions, or reply configuration. Import and recovery recheck their own admission rules when explicitly invoked; discovery never resurrects removed records or sends onboarding.

Ordinary `remove-agent LABEL` checks for idle status before calling `archive CHAT_ID --json`. `--force` allows running, queued, or paused work and unconfirmed onboarding. Neither mode stops work, clears queued messages, deletes the transcript, or changes delegation. Archiving removes a pin. Unarchiving returns the chat to normal order.

Archive and unarchive require confirmation of success, chat ID, desired archive state, and a boolean `changed` flag. An already-archived chat can return `changed: false`. A failed or uncertain archive leaves membership intact. If the local save fails after archiving, check the chat and roster before retrying. A confirmed missing chat needs only local cleanup.

Removal marks a member `retired` internally, displayed as `removed` in the text roster. Its reply token stops working, although a reply already being submitted may finish. Repeated removal leaves the record unchanged. Restore a registered chat, including one with unconfirmed onboarding, using `add-existing` under the original label. For an uncertain fresh launch, `--force` requires a successful lookup with no matching children and keeps the reservation recoverable. If a match exists, use `team recover` first.

Local state is not synced between hosts or restored from Garcon automatically. Setup regenerates launchers but preserves state and connection authority; it does not re-prompt old agents or retrofit reply tokens into existing records.

## Message Protocol And Evidence

Manager messages and agent replies are ordinary prompt content with different envelopes:

```xml
<garcon-manager-message>
Check compatibility with the previous schema.
</garcon-manager-message>

<garcon-manager-reply agent="storage-review">
One compatibility issue found; evidence follows.
</garcon-manager-reply>
```

The initial assignment uses the same message envelope. Delivery references stay in the local journal and diagnostics, not in the message body. Presentation metadata is supplied separately through `--message-title`, `--color`, and `--collapsible`, following Garcon-Amp's pattern. It is not included as extra prompt text.

`sendMessage()` validates the body, writes a pending journal record, invokes the CLI once, and validates the JSON receipt's command, destination, delivery mode, accepted status, and nonempty turn ID. It saves the CLI output and parsed receipt before reporting acceptance. An accepted receipt wins over a nonzero CLI exit; otherwise the result remains uncertain and the wrapper does not resend. If a process dies during submission, the pending journal is evidence of an attempt, not proof of delivery or non-delivery.

CLI stderr is retained in the journal and surfaced to manager callers. Agents receive a neutral diagnostic reference instead of raw Garcon stderr, which can contain manager IDs and conflicting retry advice. A spawn/stream failure is recorded as unresolved with its cause when the journal can still be written. Manager errors point to recipient inspection; agent reply errors instead say to report the blocker in the current chat and not resend, without directing the agent to inspect the manager or find another messaging route.

Bodies are nonblank, NUL-free, and at most 61,440 UTF-8 bytes. Quoted markup is retained literally. Envelopes and labels are not authenticated identities and cannot upgrade peer content into user authority. Opaque launcher tokens prevent accidental rebinding, but scripts sharing one OS user are not a security sandbox.

`team wait LABEL` uses the latest recorded accepted turn, falling back to the initial turn. It cannot prove completion of unrelated later work or reconstruct a missing receipt. Direct CLI submissions do not update that record. Inspect the transcript when turn evidence is missing or ambiguous.

## Configuration And Compatibility

See [config.md](config.md) for the full grammar. `parseConfig()` validates all profile sections; `loadProfile()` resolves the chosen prompt. Prompt files must be regular, nonempty, NUL-free UTF-8 and at most 48 KiB. Reads are bounded and decode UTF-8 strictly. Relative subpaths stay inside the skill through lexical and canonical containment checks; explicit absolute paths on the launcher host may point elsewhere and follow symlinks, preserving filesystem semantics for `..`. No home/environment expansion occurs. Contents are read literally, not evaluated as shell or templates.

The default persistent profile inherits the manager's current agent, model/routing, and reasoning effort. Explicit persistent specs replace model selection without broadening the inherited executor/project/permission boundary; native one-shots have the separate local execution contract above. Setup creates the shared seed only if absent, then copies it only when a manager-local config is missing. Reinitialization never overwrites the local copy. Seed changes affect future copies, not initialized managers; local profile changes affect future additions, not already-running chats.

`changeProfile()` parses the local config, validates the requested mutation, and serializes a complete replacement. Add requires a unique name and prompt source; modify preserves unspecified fields; remove refuses the configured default. Alias and unrelated profile values survive serialization, but comments and formatting do not. Explicit `--spec inherit` clears incompatible routing overrides. Profile mutations do not make remote calls.

Multiline stdin prompts are stored in new private files, then referenced through absolute `prompt-file` values. The file is completed before the config is atomically replaced, so the config never points to a partially written prompt. A failed config replacement removes the newly created file; process interruption can still leave an unreferenced file. Prior source files are not overwritten or deleted on modification/removal, including generated ones. Serialization rejects newline-bearing config values rather than allowing command arguments to inject additional config sections.

Reply-enabled imports must be on the manager's executor. Cross-executor imports require `--disable-reply`; the skill does not deploy executables remotely. Same-executor filesystem access and network permissions still apply. A launcher cannot bypass an agent sandbox that prevents accessing the CLI or contacting Garcon.

`remove-agent --force` replaces `--unresolved`. Existing state keeps the `retired` and `retirementReason` field names for compatibility. `add-existing` replaces `recover-agent` with no deprecated alias. Rerun setup to install the new launcher and remove the obsolete `recover-agent` and `add-headcount` launchers without changing the roster. New agent labels use the narrower letters/digits/dashes grammar without renaming historical entries or changing profile/alias naming rules.

## Verification

Run from this directory:

```bash
bun test tests
```

The lifecycle suite copies the skill into private directories under `$HOME/tmp`, uses a fake CLI, invokes real generated launchers, and removes its fixtures afterward. Coverage includes inheritance, reservations, ambiguous acceptance, recovery, removal, private paths, concurrency, message envelopes and styling, reply revocation, early replies, onboarding failures, label-based inspections, and prompt-supplied reply commands with shell-sensitive paths.

The fake CLI tests routing and persistence contracts, not live model adherence, real executor reachability, or permission compatibility. A live integration exercise requires a permitted Garcon environment and explicit authorization to create or message real chats; the automated suite does not do that.
