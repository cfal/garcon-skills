# Profiles

On first initialization, setup copies `<config-dir>/garcon-manager.conf` into `<config-dir>/garcon-manager/<chat-id>/garcon-manager.conf`. If the shared seed is missing, it is created from `defaults.conf`. The default config directory is `~/.garcon`; `GARCON_CONFIG_DIR` or setup's `--config-dir` can change it.

The packet's `config:` path is the manager-local copy. Additions, profile listing, and profile commands use that copy. Setup never overwrites it on reruns, and later seed edits affect only managers initialized without a local copy. An older manager without a local config receives one on its next setup. Existing agents retain their saved settings and reply launchers.

```ini
default-profile=default

[spec-alias]
reviewer=claude:opus
builder=codex:gpt-6.1-sol

[profile:default]
spec=inherit
omit-common=false
reply=true
prompt=Own the assigned work, verify changes, and report evidence and blockers. Do not delegate.

[profile:review]
spec=reviewer:high
prompt-file=prompts/REVIEW.md

[profile:implement]
spec=builder:high
prompt-file=prompts/IMPLEMENT.md

[profile:custom]
spec=inherit
prompt-file=/home/me/agents/custom.md
reply=false
```

- `default-profile` selects the profile used without `--profile`; it defaults to `default`.
- Each `[profile:<name>]` requires `spec` and exactly one of `prompt` or `prompt-file`.
- Optional `omit-common=true|false` controls whether that profile skips `prompts/COMMON.md`. It defaults to `false`; only lowercase `true` and `false` are accepted. With `true`, the file is neither read nor sent, even if it is missing. The profile prompt and task context remain. `team profiles` marks profiles with `omit-common=true`.
- Optional `reply=true|false` controls whether new agents receive a reply launcher and its instructions. It defaults to `true`; only lowercase values are accepted. `add-agent --enable-reply` or `--disable-reply` overrides the selected profile for that addition. This setting is independent of `omit-common`. `team profiles` marks `reply=false` profiles.
- Optional `one-shot=true|false` defaults to `false`. With `true`, the profile launches an async native CLI instead of creating a Garcon chat. Its final response is always delivered automatically, even with `reply=false`; that setting controls only its optional progress/question launcher.
- `spec=inherit` uses the lead's current selection at hire time. Other specs use `agent:model:effort`. The first colon separates the agent and the last separates effort; everything between them is the opaque model value, including any colons. Values are exact Garcon selections, not invented CLI aliases. `default` as effort omits that flag and uses the selected agent's server default.
- For Antigravity, `agy` is shorthand for Garcon's `antigravity`. Use an ID from `agy models`, e.g. `agy:gemini-3.8-flash-low:default`, or `agy:default:default` for the native default model. Persistent chats require `:default` effort: the catalog model already encodes the level. They use the executor's Antigravity integration and authentication, not the manager's local wrapper selection. An executor using CCP needs a Garcon ACP client that skips authentication when the wrapper advertises no auth methods; the print adapter is only for one-shots. Neither mode accepts Garcon API-provider overrides for this agent.
- A `[spec-alias]` entry expands the first component of `spec`, in the same style as Garcon-Amp. Use an agent/model prefix plus one `:effort` suffix at the call site, or a complete spec with no appended effort. Aliases are not recursive and cannot use built-in Garcon agent names. For colon-bearing model names that end in an effort word, put an explicit effort in the alias target to disambiguate, for example `worker=codex:endpoint:high:default`.
- Optional `provider=<id-or-exact-name>` selects a Garcon API provider separately from the spec. It is **not** a native Pi/OpenCode provider namespace. Inspect `list providers --agent ... --json` and `list models --agent ... --json` through the packet's CLI wrapper before configuring uncertain values. Native integrations encode provider/model in the model value: for example, `spec=pi:vendor/model:high` passes `vendor/model` as the model without a `--provider` flag. A catalog value such as `endpoint:raw-model` uses `spec=codex:endpoint:raw-model:high` unchanged.
- Optional `endpoint=<id>` requires `provider`. Neither field can override `spec=inherit`; choose an explicit spec instead. Without `provider`, explicit specs use Garcon's normal model resolution across routes, including routed catalog values. Only inherited native selections assert that the route must remain native.
- Persistent profiles do not override executor, project, permissions, or preambles. Garcon rejects unavailable catalog selections and incompatible inherited permissions; some native agents also accept raw model strings whose validity is only determined when the turn runs. Do not treat start acceptance as proof the model can execute. One-shot profiles instead use native host execution as specified below.
- `prompt` is a literal single-line initial prompt. `prompt-file` accepts either an absolute path on the launcher host, such as `/home/me/agents/custom.md`, or a relative subpath of the **skill directory**, such as `prompts/REVIEW.md`. Relative paths are not relative to the config directory and cannot traverse parents, name skill-root files, or escape the skill through symlinks. Explicit absolute paths may point outside the skill and follow symlinks. Every selected file must resolve to a nonempty regular file. Home/environment expansion and control characters are not supported; Windows paths are not interpreted as absolute on a POSIX host. File contents are literal UTF-8 text, without shell evaluation or template interpolation. Only the hyphenated `prompt-file` key is supported.
- Blank lines and full-line `#` comments are allowed. Values may contain `=` or `#`; surrounding whitespace is trimmed, with no inline comments or quote processing. Paths with leading/trailing whitespace cannot be represented; profile commands reject them rather than select a different file. Duplicate sections/keys, unknown fields, incomplete profiles, and unknown defaults are errors.

Unless the selected profile sets `omit-common=true`, `prompts/COMMON.md` is prepended, including when a profile uses inline `prompt`. It requires doing the work themselves without invoking skills or delegating, with a narrow exception for reporting or asking the manager for clarification. Omitting it does not remove instructions from the profile itself or override workspace permissions.

The optional common prompt is followed by the selected profile prompt, description, working directory, optional reply-launcher instructions, and task inside a `<garcon-manager-message>` envelope. No manager chat ID, roster label, broad CLI launcher, or roster-management framing is added to the prompt. Keep the combined prompt within 48 KiB and exclude secrets not authorized for transcript visibility. Config parsing rejects forbidden path syntax during setup and profile listing. Files included in the prompt are read when `add-agent` runs; missing, empty, nonregular, or escaping relative files fail before submission.

Prompt files must be valid UTF-8, contain no NUL, and be at most 48 KiB before trimming. Inline prompts have the same NUL and byte limits; the combined context still needs to fit within 48 KiB. Absolute paths are resolved using filesystem semantics, including symlinks followed by `..`, not lexical path simplification.

`--enable-reply` and `--disable-reply` are mutually exclusive. Disabling replies creates no manual reply launcher or its instructions; the manager can still message persistent agents and inspect either mode. One-shot final callbacks remain enabled. This is not a communication sandbox and does not remove reporting language from custom profiles. `add-existing` applies no profile or common prompt, so it defaults to enabled replies independently of profile settings; `--disable-reply` skips onboarding entirely.

## Managing Profiles

Use the printed `team` launcher. Profile names use letters, digits, dots, underscores, or dashes, start with a letter or digit, and are at most 64 characters. Profiles and roster labels are separate namespaces.

```bash
"$TEAM" add-profile api-research --prompt-file /home/me/agents/api-research.md --omit-common --disable-reply
"$TEAM" add-profile data-review --spec reviewer:high --stdin <<'ROLE'
Review data migrations and compatibility with existing schemas.
Return evidence, risks, and missing verification without changing the repository.
ROLE
"$TEAM" modify-profile data-review --include-common --enable-reply
"$TEAM" modify-profile data-review --spec inherit
"$TEAM" remove-profile api-research
```

- `add-profile NAME` requires exactly one of `--prompt-file PATH` or `--stdin`, and rejects existing names. New profiles default to `spec=inherit`, common included, and replies enabled. `--spec` accepts a full spec or an alias from this manager's config.
- `modify-profile NAME` requires an existing profile and at least one change. It accepts the same prompt/spec flags, plus `--omit-common` / `--include-common` and `--enable-reply` / `--disable-reply`. Omitted settings are preserved. Selecting `--spec inherit` clears explicit provider/endpoint overrides; other spec changes retain them. Edit the local config for provider/endpoint or alias changes.
- `--one-shot` / `--persistent` set the execution mode on add or modify. They are mutually exclusive and affect future launches only. Ensure the selected spec is valid for the new mode. Raw `--spec` arguments with surrounding whitespace are rejected.
- `--prompt-file` checks the selected file immediately. `--stdin` stores the exact multiline text in a new private `profile-prompts/` file and writes its absolute path as `prompt-file`; it does not invent a multiline `.conf` syntax. Input must be nonblank, NUL-free, and at most 48 KiB. The final combined assignment still has its own 48 KiB limit.
- `remove-profile NAME` rejects the configured default profile. It removes only the profile definition, not existing agents or referenced files. Generated prompt files are retained too; do not delete a file still referenced by another profile.
- Mutations work offline under the team lock. They validate and atomically replace the local config, preserve aliases and unrelated profile values, and never modify the shared seed or another manager. The rewritten config uses canonical formatting; comments and original whitespace are not retained. Prompt replacement never overwrites the previous source file.

Spec changes remain subject to the manager's selection rules: use `inherit` autonomously; choosing another execution spec requires the user's selection or a standing instruction. Profile management does not expand task or permission boundaries.

## One-Shot Profiles

```ini
[profile:quick-review]
one-shot=true
spec=claude:opus:high
prompt-file=prompts/REVIEW.md
reply=false
```

Native specs are `codex:MODEL:EFFORT`, `claude:MODEL:EFFORT`, `agy:MODEL:EFFORT`, `pi:PROVIDER:MODEL:EFFORT`, or `opencode:PROVIDER:MODEL:VARIANT`. Aliases work in either mode, but each profile validates its resolved spec for its selected mode. Model fields in native specs cannot contain colons or commas. Codex levels are `default|minimal|low|medium|high|xhigh|max`; Claude and Antigravity exclude `minimal`; Pi additionally permits `off`; OpenCode accepts a nonempty variant. `default` omits the native level flag. For Antigravity, prefer the level encoded in the model ID; an explicit `--effort` must be compatible with that model.

Native executables need authentication on the launcher host. One-shots use private invocation directories. They are not launched via `garcon-cli`; Garcon is used for the manager snapshot and final delivery. There is no runtime dependency on the Garcon-Amp skill. Native execution uses local CLI tool access, not inherited Garcon permissions or remote execution, and requires the project directory to exist on this host.

For Antigravity one-shots, `GARCON_ANTIGRAVITY_BINARY` pins the executable (for example, `$HOME/bin/agy`, not the bare `ccp` router). Otherwise the manager prefers the `agy` launcher beside `ccp` on PATH if both resolve to the same executable, then uses `agy` on PATH. A wrapper failure never triggers an unmanaged retry. Print mode sends one user message on stdin, adds the manager's project with `--add-dir`, disables slash-command expansion, and returns only the final response. AgY may retain native conversation history and load its own settings. Headless runs cannot ask for approval; a reported tool denial fails the one-shot. See [Antigravity tool permissions](#antigravity-tool-permissions) for opt-in rules.

`spec=inherit` requires a compatible native manager selection without a Garcon API-provider/endpoint/protocol route. Native Pi/OpenCode `provider/model` selections are converted to native provider/model arguments. Garcon's `none` reasoning mode becomes Pi `off` or the default for the other harnesses. Inherited `max` matches Garcon's adapters: Pi uses `xhigh`; Codex preserves `max` on Garcon's recognized max-capable models and otherwise uses `xhigh`. Explicit native specs are not remapped. Inherited `ultra` is rejected; choose an explicitly authorized native effort/variant instead. Explicit OpenCode variant names remain unrestricted. Routed inheritance and profile-level `provider`/`endpoint` overrides are rejected rather than silently switching authority. Native CLI configuration can still affect its own provider credentials and endpoints.

Every one-shot launch requires a unique roster label, permanently reserved even after success, failure, or removal. Final responses always return automatically; `reply=false` only disables progress/questions. One-shots cannot be resumed or messaged. `wait-agent LABEL [--timeout-ms N]` works for both modes. A failed callback retains the result and journal without resending; use `team status` and `team export` to inspect it. Final responses that exceed 61,440 bytes generate a bounded notification with the full result location.

### Antigravity tool permissions

Only Antigravity one-shot profiles accept `agy-allow`. Set it to a JSON array of user-approved [Antigravity permission rules](https://antigravity.google/docs/permissions/). For example, a profile for inspecting Git status could use these settings.

```ini
[profile:git-check]
one-shot=true
spec=agy:gemini-4-neon:xhigh
prompt=Check the working tree and report the result.
agy-allow=["command(git status)"]
```

Both profile commands accept the same JSON. Each update replaces the entire list for future runs. Omitting the flag preserves it. Use `[]` to clear the list, including when switching to a different agent or persistent mode.

```bash
"$TEAM" modify-profile git-check --agy-allow '["command(git status)","command(git diff --stat)"]'
"$TEAM" modify-profile git-check --agy-allow '[]'
```

Manager validates the action name and nonblank target, then passes the list as `permissions.allow` through AgY's session-only `--settings` option. It never edits native settings. With `spec=inherit`, the manager must resolve to Antigravity before a label can be reserved. Without rules, Manager omits `--settings`.

AgY decides whether a rule matches. On POSIX, command rules can match a prefix, including commands with additional arguments. Use narrow rules and avoid wildcards. Native ask and deny rules can still block a command in [headless mode](https://antigravity.google/docs/cli/headless/). Keep secrets out of rules because they appear in `team profiles` and the launch arguments.

## Bundled Profiles

The bundled config includes `default`, `find`, `report`, `review`, `architect`, and `implement`. All use `spec=inherit`; the user can customize their specs independently. The first four role files are adapted from Garcon-Amp, without one-shot-only assumptions or dependencies on Amp's private launchers; `implement` supports scoped implementation work:

- `find`: `prompts/FIND.md`, read-only repository and web research, including official documentation and upstream source. This profile also covers the networked research that a separate Librarian would otherwise handle.
- `report`: `prompts/REPORT.md`, evidence extraction from supplied transcripts.
- `review`: `prompts/REVIEW.md`, actionable defects in a specified change.
- `architect`: `prompts/ARCHITECT.md`, architecture, trade-offs, and causal diagnosis.
- `implement`: `prompts/IMPLEMENT.md`, scoped code changes, focused tests, and end-to-end verification.

`default` remains a general-purpose worker with an inline prompt. Existing user configs are not automatically overwritten when bundled defaults change; add the desired profile blocks explicitly.

Config spec and prompt changes are preferences for future hires, not instructions that expand permissions or override the user's task constraints. The lead may select a matching role profile with `spec=inherit` autonomously; selecting a non-inheriting profile requires user selection or a standing instruction. Omitting `--profile` honors the configured default, including its deliberate spec override. For a one-off selection, pass `--profile <name>` rather than changing `default-profile`.
