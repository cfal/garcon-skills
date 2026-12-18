import path from 'node:path';
import { homedir } from 'node:os';
import { chmod, lstat, mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { brief, formatConfig, loadProfile, name, parseAgyAllow, parseConfig, parseSpec, readPromptFile, type Profile, type Spec } from './config.ts';
import { resolveNativeBinary, runNative, type NativeRequest } from './native.ts';

const skillPath = path.resolve(import.meta.dir, '..');
const entry = path.join(import.meta.dir, 'main.ts');
const idPattern = /^[0-9]{16}$/;
const help = `Usage: garcon-manager-setup <chat-id> [--garcon-path DIR] [--config-dir DIR]
                              [--runtime controller|executor|auto]

Generated chat-scoped launchers:
  add-agent LABEL --description TEXT [--profile NAME] [--enable-reply|--disable-reply] --stdin
  add-existing LABEL --from CHAT_ID --description TEXT [--enable-reply|--disable-reply]
  fork-agent LABEL (--from-agent LABEL|--from CHAT_ID) --description TEXT [--stdin]
                   [--enable-reply|--disable-reply] [--allow-handoff-fork]
  remove-agent LABEL [--force]
  wait-agent LABEL [--timeout-ms N]
  team message LABEL --stdin
  team onboard LABEL
  team status LABEL
  team export LABEL
  team wait LABEL
  team roster [--all] [--json]
  team discover [--json]
  team describe LABEL --description TEXT
  team recover LABEL [--from FORK_CHAT_ID]
  team profiles
  team add-profile NAME (--prompt-file PATH|--stdin) [profile flags]
  team modify-profile NAME [--prompt-file PATH|--stdin] [profile flags]
  team remove-profile NAME
  garcon-cli <ordinary CLI arguments>

Profile flags: --spec SPEC, --omit-common|--include-common, --enable-reply|--disable-reply,
               --one-shot|--persistent, --agy-allow JSON.
Antigravity one-shots accept --agy-allow '["command(git status)"]'. Use '[]' to clear.
New profiles default to spec=inherit. Profile changes affect future additions only.
add-agent starts a Garcon child or an async native harness for one-shot profiles.
wait-agent waits for current idleness; team wait waits for a recorded Garcon turn.
add-existing sets this manager as an existing chat's delegation parent, replacing any previous delegation parent.
It unarchives an archived chat only if this manager is unarchived.
Fork/handoff lineage is preserved. Reply instructions are sent unless --disable-reply.
fork-agent copies source history/settings, then delegates and registers the fork before messaging.
Without --stdin, fork onboarding waits for a new task; no profile is applied.
message and reply use resume-async --allow-steer; acceptance is not completion.
onboard explicitly resends unconfirmed import instructions or fork onboarding/task; inspect delivery evidence first.
remove-agent archives an idle Garcon chat before removing the member.
--force allows busy chats and unconfirmed onboarding. Work can continue after archiving.
Unresolved launches require --force. Live native one-shots cannot be removed.
recover locates an uncertain fresh start by tag or finishes a reserved fork's registration and onboarding.
Recovery never creates another chat; --from explicitly identifies only an unresolved fork.
discover lists unregistered, removed, or unresolved delegated children without changing or messaging them.
Config seed: <config-dir>/garcon-manager.conf (default ~/.garcon).
Manager config: <config-dir>/garcon-manager/<chat-id>/garcon-manager.conf.
State: <config-dir>/garcon-manager/<chat-id>/state.json.
Rerunning setup preserves the roster and CLI connection. Config changes apply
to future agents only. Setup and remote lifecycle commands require a running Garcon server.
`;

interface Member {
  label: string;
  description: string;
  profile?: string;
  spec?: Spec;
  context?: { projectPath: string; executor: string; permissions: string };
  status: 'pending' | 'active' | 'retired' | 'rejected';
  tag?: string;
  chatId?: string;
  initialTurnId?: string;
  lastTurnId?: string;
  acceptance?: Record<string, unknown>;
  replyToken?: string;
  onboarding?: 'pending' | 'accepted';
  oneShot?: string;
  fork?: { sourceChatId: string; reference: string; task?: string; lineage?: ChatLineage; restored?: boolean };
  retirementReason?: 'unresolved' | 'missing-chat';
  createdAt: string;
  updatedAt: string;
}

interface State {
  version: 1;
  chatId: string;
  configDir: string;
  runtime: 'controller' | 'executor';
  cli: string[];
  members: Member[];
}

interface ChatLineage {
  kind: 'fork' | 'handoff';
  sourceChatId: string;
  transcriptViewId: string;
  ordinal: number;
}

type Connection = Pick<State, 'cli' | 'configDir'> & { runtime: State['runtime'] | 'auto' };

function chatId(value: string): string {
  if (!idPattern.test(value ?? '')) throw new Error('chat ID must be exactly 16 digits');
  return value;
}

function agentLabel(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(value)) {
    throw new Error('label must start with a letter or digit and contain only letters, digits, and dashes (1-64 characters)');
  }
  return value;
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function privatePath(file: string, directory: boolean) {
  const info = await lstat(file);
  if ((directory ? !info.isDirectory() : !info.isFile()) || info.uid !== process.getuid!()) {
    throw new Error(`expected an owned ${directory ? 'directory' : 'regular file'}: ${file}`);
  }
  await chmod(file, directory ? 0o700 : 0o600);
}

async function atomicWrite(file: string, content: string, mode = 0o600) {
  const temporary = `${file}.${crypto.randomUUID()}.new`;
  try {
    await writeFile(temporary, content, { mode, flag: 'wx' });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function loadState(file: string): Promise<State> {
  await privatePath(file, false);
  const state = JSON.parse(await readFile(file, 'utf8')) as State;
  if (state.version !== 1 || !idPattern.test(state.chatId) || !Array.isArray(state.members)
    || !['controller', 'executor'].includes(state.runtime)
    || !Array.isArray(state.cli) || !state.cli.length || !path.isAbsolute(state.configDir)) {
    throw new Error('invalid or unsupported manager state; do not overwrite it');
  }
  return state;
}

async function save(file: string, state: State) {
  await atomicWrite(file, `${JSON.stringify(state, null, 2)}\n`);
}

function configFile(stateFile: string): string {
  return path.join(path.dirname(stateFile), 'garcon-manager.conf');
}

async function initializeConfig(stateFile: string, configDir: string) {
  const file = configFile(stateFile);
  if (!await exists(file)) {
    const seed = path.join(configDir, 'garcon-manager.conf');
    if (!await exists(seed)) {
      await writeFile(seed, await readFile(path.join(skillPath, 'defaults.conf')), { mode: 0o600, flag: 'wx' });
    }
    const source = await readFile(seed, 'utf8');
    parseConfig(source);
    await atomicWrite(file, source);
  }
  await privatePath(file, false);
  parseConfig(await readFile(file, 'utf8'));
}

interface ProfileChanges {
  spec?: string;
  promptFile?: string;
  stdin?: boolean;
  omitCommon?: boolean;
  reply?: boolean;
  oneShot?: boolean;
  agyAllow?: string;
}

async function changeProfile(stateFile: string, action: string, profileName: string, changes: ProfileChanges) {
  const file = configFile(stateFile);
  await privatePath(file, false);
  const config = parseConfig(await readFile(file, 'utf8'));
  const existing = config.profiles.get(profileName);
  if (action === 'add-profile' && existing) throw new Error(`profile already exists: ${profileName}; use modify-profile`);
  if (action !== 'add-profile' && !existing) throw new Error(`unknown profile: ${profileName}`);
  if (action === 'remove-profile') {
    if (profileName === config.defaultProfile) throw new Error('cannot remove the default profile');
    config.profiles.delete(profileName);
    await atomicWrite(file, formatConfig(config));
    console.log(`Removed profile ${profileName}. Existing agents and prompt files retained.`);
    return;
  }

  const profile: Profile = existing ? { ...existing } : { spec: 'inherit' };
  if (changes.spec !== undefined) {
    profile.spec = changes.spec;
    if (changes.spec === 'inherit') {
      delete profile.provider;
      delete profile.endpoint;
    }
  }
  let prompt: string | undefined;
  if (changes.stdin) {
    prompt = await Bun.stdin.text();
    if (!prompt.trim() || Buffer.byteLength(prompt) > 48 * 1024 || prompt.includes('\0')) {
      throw new Error('profile prompt must be nonblank, contain no NUL, and be at most 48 KiB');
    }
    profile['prompt-file'] = path.join(path.dirname(stateFile), 'profile-prompts', `${profileName}-${crypto.randomUUID()}.md`);
    delete profile.prompt;
  } else if (changes.promptFile !== undefined) {
    profile['prompt-file'] = changes.promptFile;
    delete profile.prompt;
  }
  if (changes.omitCommon !== undefined) profile['omit-common'] = changes.omitCommon ? 'true' : 'false';
  if (changes.reply !== undefined) profile.reply = changes.reply ? 'true' : 'false';
  if (changes.oneShot !== undefined) profile['one-shot'] = changes.oneShot ? 'true' : 'false';
  if (changes.agyAllow !== undefined) {
    const rules = parseAgyAllow(changes.agyAllow);
    if (rules.length) profile['agy-allow'] = rules;
    else delete profile['agy-allow'];
  }
  if (changes.spec !== undefined) parseSpec(changes.spec, config.aliases, profile['one-shot'] === 'true');
  config.profiles.set(profileName, profile);
  const source = formatConfig(config);
  parseConfig(source);
  if (changes.promptFile !== undefined) await readPromptFile(changes.promptFile);
  if (prompt !== undefined) {
    const dir = path.dirname(profile['prompt-file']!);
    await mkdir(dir, { mode: 0o700, recursive: true });
    await privatePath(dir, true);
    await atomicWrite(profile['prompt-file']!, prompt);
  }
  // The config points only to completed prompt files; old files are never overwritten.
  try {
    await atomicWrite(file, source);
  } catch (error) {
    if (prompt !== undefined) await rm(profile['prompt-file']!, { force: true });
    throw error;
  }
  console.log(`${action === 'add-profile' ? 'Added' : 'Modified'} profile ${profileName}. Applies to future agents only.`);
}

function command(state: Connection): string[] {
  return [...state.cli, '--config-dir', state.configDir, '--runtime', state.runtime];
}

async function run(state: Connection, args: string[], input?: string, captureErrors = false) {
  const child = Bun.spawn([...command(state), ...args], {
    stdin: input === undefined ? 'ignore' : new Blob([input]), stdout: 'pipe', stderr: captureErrors ? 'pipe' : 'inherit',
  });
  const errors = captureErrors ? new Response(child.stderr as ReadableStream).text() : Promise.resolve('');
  const output = await new Response(child.stdout).text();
  const code = await child.exited;
  return { code, output, errors: await errors };
}

async function json(state: Connection, args: string[]) {
  const result = await run(state, [...args, '--json']);
  if (result.code !== 0) throw new Error(`Garcon ${args[0]} failed (exit ${result.code})`);
  return JSON.parse(result.output);
}

async function discoverCli(root?: string): Promise<string[]> {
  if (!root) {
    const binary = Bun.which('garcon-cli');
    if (binary) return [binary];
  }
  const directories = root ? [path.resolve(root)] : [path.join(process.env.HOME || homedir(), 'garcon'), '/garcon'];
  for (const dir of directories) {
    for (const relative of ['cli/main', 'cli/main.ts']) {
      const file = path.join(dir, relative);
      try {
        if ((await stat(file)).isFile()) return [process.execPath, await realpath(file)];
      } catch {
        continue;
      }
    }
  }
  throw new Error('Garcon CLI not found; ask for its repository path and use --garcon-path');
}

async function singleEndpoint(configDir: string) {
  const root = await realpath(configDir);
  const uid = process.geteuid!();
  const maxPathBytes = 103;
  let selected: { runtime: State['runtime']; dev: number; ino: number } | undefined;
  let skippedLongPath = false;
  for (const runtime of ['controller', 'executor'] as const) {
    const dir = path.join(root, runtime === 'controller' ? '.ipc' : 'executor/.ipc');
    const file = path.join(dir, 'cli.sock');
    // Garcon ignores an overlong sibling when the other role has a usable path.
    if (Buffer.byteLength(file) > maxPathBytes) {
      skippedLongPath = true;
      continue;
    }
    try {
      const directory = await lstat(dir);
      if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o7777) !== 0o700) {
        throw new Error(`expected an owned IPC directory with mode 0700: ${dir}`);
      }
      const socket = await lstat(file);
      if (!socket.isSocket() || socket.uid !== uid || (socket.mode & 0o7777) !== 0o600) {
        throw new Error(`expected an owned IPC socket with mode 0600: ${file}`);
      }
      if (selected) {
        throw new Error('both controller and executor endpoints are present; select --runtime controller or --runtime executor');
      }
      selected = { runtime, dev: socket.dev, ino: socket.ino };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  if (selected) return selected;
  if (skippedLongPath) {
    throw new Error(`CLI socket path exceeds ${maxPathBytes} bytes; use a shorter --config-dir`);
  }
  throw new Error('no controller or executor CLI endpoint is present; start the intended runtime or check --config-dir');
}

async function resolveRuntime(configDir: string, requested: string, cli: string[], leadId: string): Promise<State['runtime']> {
  if (requested === 'controller' || requested === 'executor') return requested;
  if (requested !== 'auto') throw new Error('runtime must be controller, executor, or auto');
  // Status JSON omits the selected role. Require the same sole socket across Garcon's auto validation.
  const before = await singleEndpoint(configDir);
  await parentStatus({ cli, configDir, runtime: 'auto', chatId: leadId });
  const after = await singleEndpoint(configDir);
  if (before.runtime !== after.runtime || before.dev !== after.dev || before.ino !== after.ino) {
    throw new Error('Garcon CLI endpoint changed during setup; retry setup');
  }
  return before.runtime;
}

function inheritedSpec(chat: any): Spec {
  if (chat?.agentId === 'antigravity') {
    if (chat.apiProviderId != null || chat.modelEndpointId != null || chat.modelProtocol != null) {
      throw new Error('cannot inherit a Garcon API route for Antigravity');
    }
    if (chat.thinkingMode !== 'none' && chat.thinkingMode !== 'default') throw new Error('unsupported inherited Antigravity effort');
    // Garcon represents the native default as an empty model, but start-async requires a nonempty --model.
    const model = chat.model === '' || chat.model === null ? 'default' : chat.model;
    if (typeof model !== 'string') throw new Error('parent status missing model');
    return parseSpec(`antigravity:${model}:default`) as Spec;
  }
  for (const key of ['agentId', 'model', 'thinkingMode']) {
    if (typeof chat?.[key] !== 'string' || !chat[key]) throw new Error(`parent status missing ${key}`);
  }
  const native = chat.apiProviderId == null;
  if (native !== (chat.modelEndpointId == null) || native !== (chat.modelProtocol == null)) {
    throw new Error('parent model routing is incomplete');
  }
  const spec: Spec = { agent: chat.agentId, model: chat.model, effort: chat.thinkingMode };
  if (chat.apiProviderId) spec.provider = chat.apiProviderId;
  if (chat.modelEndpointId) {
    spec.endpoint = chat.modelEndpointId;
    spec.protocol = chat.modelProtocol;
  }
  return spec;
}

async function parentStatus(state: Connection & { chatId: string }) {
  const status = await json(state, ['status', state.chatId, '--messages', '0']);
  if (status.chat?.id !== state.chatId) throw new Error('parent status identity mismatch');
  const chat = status.chat;
  const project = chat.projectPath;
  if (typeof project !== 'string' || project.includes('\0')
    || !(path.posix.isAbsolute(project) || /^[a-z]:[\\/]/iu.test(project) || /^\\\\[^\\]+\\[^\\]+(?:\\|$)/u.test(project))) {
    throw new Error('parent project path must be absolute on its executor');
  }
  if (typeof chat.permissionMode !== 'string' || !chat.permissionMode
    || (chat.executorId != null && (typeof chat.executorId !== 'string' || !chat.executorId))) {
    throw new Error('parent execution context unavailable');
  }
  return status.chat;
}

async function checkInheritance(state: State, spec: Spec, executor: string) {
  const catalog = await json(state, ['list', 'models', '--agent', spec.agent, '--executor', executor]);
  if (!Array.isArray(catalog.models)) throw new Error('model catalog unavailable; cannot verify inherited routing');
  const routes = catalog.models.filter((m: any) => !spec.provider
    || (m.providerId === spec.provider && m.endpointId === spec.endpoint));
  const exact = routes.filter((m: any) => m.value === spec.model);
  const matches = exact.length ? exact : routes.filter((m: any) => m.rawModel === spec.model);
  // Mirror the CLI's exact-value precedence, then verify the full inherited identity.
  if (!matches.length && !spec.provider) return;
  if (matches.length !== 1 || matches[0].rawModel !== spec.model
    || (matches[0].providerId ?? null) !== (spec.provider ?? null)
    || (matches[0].endpointId ?? null) !== (spec.endpoint ?? null)
    || (matches[0].protocol ?? null) !== (spec.protocol ?? null)) {
    throw new Error('inherited model/routing would change or is unavailable; select an explicit profile');
  }
}

function replyPath(state: State, member: Member): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(member.replyToken ?? '')) {
    throw new Error('invalid reply launcher token');
  }
  return path.join(state.configDir, 'garcon-manager', 'replies', member.replyToken!, 'reply');
}

async function installReply(stateFile: string, state: State, member: Member) {
  if (!member.replyToken) return;
  const file = replyPath(state, member);
  await mkdir(path.dirname(path.dirname(file)), { recursive: true, mode: 0o700 });
  await privatePath(path.dirname(path.dirname(file)), true);
  await mkdir(path.dirname(file), { mode: 0o700, recursive: true });
  await privatePath(path.dirname(file), true);
  const cmd = [process.execPath, entry, '--state', stateFile, 'reply', member.replyToken].map(quote).join(' ');
  await atomicWrite(file, `#!/bin/sh\nexec ${cmd} "$@"\n`, 0o700);
}

function reportingInstructions(state: State, member: Member): string {
  if (!member.replyToken) return '';
  const purpose = member.oneShot ? 'For progress, blockers, or questions only' : 'Report completion, checks, and blockers. To report or ask the manager a question';
  return `${purpose},
run ${quote(replyPath(state, member))} --stdin with plain message text on stdin.
The launcher adds attribution and formatting; do not add message envelopes yourself.
Use only this command to contact the manager; no recipient or identity argument is needed.
Acceptance does not mean the report was read. If the launcher fails, state the blocker
in this chat rather than finding another messaging route.
Do not automatically acknowledge messages or retry an uncertain delivery.`;
}

function messageBody(body: string, replyLabel?: string): string {
  if (!body.trim() || Buffer.byteLength(body) > 61_440 || body.includes('\0')) {
    throw new Error('message must be nonblank, contain no NUL, and be at most 61,440 UTF-8 bytes');
  }
  const tag = replyLabel ? 'garcon-manager-reply' : 'garcon-manager-message';
  const sender = replyLabel ? ` agent="${replyLabel}"` : '';
  return `<${tag}${sender}>\n${body.trim()}\n</${tag}>\n`;
}

function presentation(replyLabel?: string): string[] {
  return ['--message-title', replyLabel ? `${replyLabel} reply` : 'Manager message',
    '--color', replyLabel ? '#7C3AED' : '#0F766E', '--collapsible'];
}

async function sendMessage(stateFile: string, state: State, member: Member, body: string, reply = false) {
  const reference = crypto.randomUUID();
  const content = messageBody(body, reply ? member.label : undefined);
  const target = reply ? state.chatId : member.chatId!;
  const dir = path.join(path.dirname(stateFile), 'messages');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await privatePath(dir, true);
  const file = path.join(dir, `${reference}.json`);
  const record = { reference, label: member.label, direction: reply ? 'reply' : 'message',
    createdAt: new Date().toISOString(), content };
  const guidance = reply ? 'state the blocker in this chat and do not resend' : 'inspect the recipient before resending';
  await atomicWrite(file, JSON.stringify({ ...record, status: 'pending' }, null, 2) + '\n');
  let result;
  try {
    result = await run(state, ['resume-async', target, '--allow-steer', '--json',
      ...presentation(reply ? member.label : undefined), '-'], content, true);
  } catch (error) {
    const errors = (error as Error).message;
    let persistence = '';
    try {
      await atomicWrite(file, JSON.stringify({ ...record, status: 'unresolved', errors }, null, 2) + '\n');
    } catch {
      persistence = '; journal update failed';
    }
    const detail = reply ? 'launch diagnostic journaled for the manager' : errors;
    throw new Error(`delivery unresolved (${reference}): ${detail}${persistence}; ${guidance}`);
  }
  let envelope: any;
  try { envelope = JSON.parse(result.output); } catch {}
  const receipt = envelope?.receipt;
  const accepted = [1, 2].includes(envelope?.schemaVersion) && envelope.command === 'resume-async'
    && ['new-turn', 'steer'].includes(envelope.delivery)
    && receipt?.commandType === (envelope.delivery === 'steer' ? 'steer' : 'agent-run')
    && ['accepted', 'duplicate'].includes(receipt.status) && receipt.chatId === target
    && typeof receipt.turnId === 'string' && receipt.turnId.length > 0;
  const status = accepted ? 'accepted' : 'unresolved';
  try {
    await atomicWrite(file, JSON.stringify({ ...record, status, ...result, envelope }, null, 2) + '\n');
  } catch {
    throw new Error(`delivery ${status}, but receipt persistence failed (${reference}); do not resend`);
  } finally {
    if (result.errors) {
      if (reply) console.error(`Garcon diagnostic journaled for the manager (${reference}).`);
      else process.stderr.write(result.errors);
    }
  }
  if (!accepted) throw new Error(`delivery unresolved (exit ${result.code}, ${reference}); ${guidance}`);
  if (result.code !== 0) console.error(`Message accepted despite CLI exit ${result.code}; do not resend.`);
  return { delivery: envelope.delivery === 'steer' ? 'steered' : 'new turn', turnId: receipt.turnId as string };
}

async function inspectMember(state: State, member: Member, action: string) {
  if (!member.chatId) {
    if (isUnresolved(member)) throw new Error('agent chat is unresolved; use team recover first');
    throw new Error('no agent chat was accepted for this record');
  }
  if (action === 'status') {
    const result = await json(state, ['status', member.chatId, '--messages', '0']);
    if (result.chat?.id !== member.chatId) throw new Error('agent status identity mismatch');
    const queue = result.control?.queue;
    const phase = result.processingPhase === null ? 'idle' : result.processingPhase ?? 'unknown';
    const queued = Array.isArray(queue?.entries) ? queue.entries.length : 'unknown';
    let paused = 'unknown';
    if (queue?.pause === null) paused = 'no';
    else if (queue?.pause) paused = 'yes';
    console.log(`${member.label}: ${phase}; queued: ${queued}; paused: ${paused}`);
    return;
  }
  const args = [action, member.chatId];
  if (action === 'wait') {
    const turnId = member.lastTurnId ?? member.initialTurnId;
    if (!turnId) throw new Error('no accepted turn recorded for this agent; inspect status/export instead');
    args.push('--turn', turnId, '--json');
  } else args.push('--format', 'markdown');
  const result = await run(state, args);
  if (result.output) process.stdout.write(result.output);
  process.exitCode = result.code;
}

interface OneShotRun {
  phase: 'starting' | 'running' | 'finished' | 'failed';
  callback: 'pending' | 'accepted' | 'unresolved';
  error?: string;
  callbackError?: string;
  startedAt?: string;
  finishedAt?: string;
  pid?: number;
}

function oneShotDir(stateFile: string, member: Member): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(member.oneShot ?? '')) {
    throw new Error('invalid one-shot run identity');
  }
  return path.join(path.dirname(path.dirname(stateFile)), 'runs', member.oneShot!);
}

async function readOneShot(stateFile: string, member: Member): Promise<OneShotRun> {
  const dir = oneShotDir(stateFile, member);
  await privatePath(path.dirname(dir), true);
  await privatePath(dir, true);
  await privatePath(path.join(dir, 'run.json'), false);
  const run = JSON.parse(await readFile(path.join(dir, 'run.json'), 'utf8'));
  if (!['starting', 'running', 'finished', 'failed'].includes(run.phase)
    || !['pending', 'accepted', 'unresolved'].includes(run.callback)) throw new Error('invalid one-shot run state');
  return run;
}

async function oneShotBusy(stateFile: string, member: Member): Promise<boolean> {
  const lock = path.join(oneShotDir(stateFile, member), '.lock');
  await privatePath(lock, false);
  const probe = Bun.spawn(['flock', '-n', '-E', '75', lock, 'true'], { stdout: 'ignore', stderr: 'ignore' });
  const code = await probe.exited;
  if (code === 75) return true;
  if (code !== 0) throw new Error('cannot inspect one-shot worker lock');
  return false;
}

async function observeOneShot(stateFile: string, member: Member, run: OneShotRun): Promise<'busy' | 'settled' | 'unresolved'> {
  if (await oneShotBusy(stateFile, member)) return 'busy';
  Object.assign(run, await readOneShot(stateFile, member));
  if (run.phase === 'starting' || run.phase === 'running' || run.callback === 'pending') {
    return 'unresolved';
  }
  return 'settled';
}

function unresolvedOneShot(stateFile: string, member: Member): Error {
  return new Error(`one-shot outcome unresolved; inspect ${oneShotDir(stateFile, member)}; never relaunch or reuse the label. remove-agent ${member.label} --force only hides the record and disables progress replies; it does not stop work`);
}

async function waitAgent(stateFile: string, member: Member, timeout?: number) {
  const started = Date.now();
  for (;;) {
    if (member.oneShot) {
      const run = await readOneShot(stateFile, member);
      const observation = await observeOneShot(stateFile, member, run);
      if (observation === 'unresolved') throw unresolvedOneShot(stateFile, member);
      if (observation === 'settled') {
        console.log(`${member.label}: idle; result: ${run.phase}; callback: ${run.callback}`);
        return;
      }
    } else {
      if (!member.chatId) {
        if (isUnresolved(member)) throw new Error('agent chat is unresolved; use team recover first');
        throw new Error('no agent chat was accepted for this record');
      }
      const state = await loadState(stateFile);
      const status = await json(state, ['status', member.chatId, '--messages', '0']);
      if (status.chat?.id !== member.chatId || !Array.isArray(status.control?.queue?.entries)
        || !Object.hasOwn(status, 'processingPhase') || !Object.hasOwn(status.control.queue, 'steeringEntryId')
        || !Object.hasOwn(status.control.queue, 'pause')) throw new Error('agent status is uncertain; idleness not established');
      const queue = status.control.queue;
      if (status.processingPhase === null && !queue.entries.length && !queue.steeringEntryId && !queue.pause) {
        console.log(`${member.label}: idle`);
        return;
      }
    }
    const remaining = timeout === undefined ? Infinity : timeout - (Date.now() - started);
    if (remaining <= 0) throw new Error('wait-agent timed out; agent work was not stopped');
    await Bun.sleep(Math.min(250, remaining));
    if (timeout !== undefined && Date.now() - started >= timeout) throw new Error('wait-agent timed out; agent work was not stopped');
  }
}

async function startOneShot(stateFile: string, state: State, member: Member, request: NativeRequest) {
  const dir = oneShotDir(stateFile, member);
  await mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
  await privatePath(path.dirname(dir), true);
  await mkdir(dir, { mode: 0o700 });
  await atomicWrite(path.join(dir, 'request.json'), JSON.stringify(request));
  await atomicWrite(path.join(dir, 'run.json'), JSON.stringify({ phase: 'starting', callback: 'pending' }));
  await atomicWrite(path.join(dir, '.lock'), '');
  await installReply(stateFile, state, member);
  state.members.push(member);
  await save(stateFile, state);
  const log = await open(path.join(dir, 'worker.log'), 'wx', 0o600);
  const code = `import { oneShotWorker } from ${JSON.stringify(entry)}; await oneShotWorker(${JSON.stringify(stateFile)}, ${JSON.stringify(member.label)}, ${JSON.stringify(member.oneShot)});`;
  try {
    const child = spawn('flock', ['-w', '5', '-E', '75', '-F', path.join(dir, '.lock'), process.execPath, '--eval', code], {
      detached: true, stdio: ['ignore', log.fd, log.fd],
    });
    await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
  } catch (error) {
    throw new Error(`one-shot launch unconfirmed: ${(error as Error).message}; label reserved; inspect ${dir}; do not relaunch`);
  } finally { await log.close(); }
  for (let attempt = 0; attempt < 100; attempt++) {
    if ((await readOneShot(stateFile, member)).phase !== 'starting') {
      console.log(`Started one-shot ${member.label}. Final response will arrive asynchronously.`);
      return;
    }
    await Bun.sleep(50);
  }
  throw new Error(`one-shot launch unconfirmed; label reserved; inspect ${dir}; do not relaunch`);
}

export async function oneShotWorker(stateFile: string, label: string, runId: string) {
  const state = await loadState(stateFile);
  const member = state.members.find(m => m.label === label && m.oneShot === runId);
  if (!member || member.status !== 'active') throw new Error('one-shot reservation missing or disabled');
  const dir = oneShotDir(stateFile, member);
  const run = await readOneShot(stateFile, member);
  if (run.phase !== 'starting') throw new Error('one-shot already claimed; never relaunch');
  const file = path.join(dir, 'run.json');
  const persist = () => atomicWrite(file, JSON.stringify(run, null, 2) + '\n');
  run.phase = 'running';
  run.pid = process.pid;
  run.startedAt = new Date().toISOString();
  await persist();
  let response: string;
  try {
    await privatePath(path.join(dir, 'request.json'), false);
    response = await runNative(dir, JSON.parse(await readFile(path.join(dir, 'request.json'), 'utf8')));
    run.phase = 'finished';
  } catch (error) {
    run.phase = 'failed';
    run.error = (error as Error).message;
    response = `One-shot failed: ${run.error}. No successful final response was obtained. Inspect ${dir}.`;
  }
  run.finishedAt = new Date().toISOString();
  await persist();
  if (Buffer.byteLength(response) > 61_440 || response.includes('\0')) {
    response = `One-shot ${run.phase}. The full response exceeds the message size or text constraints; use team export ${label}. Result retained at ${path.join(dir, 'response.txt')}.`;
  }
  try {
    await sendMessage(stateFile, state, member, response, true);
    run.callback = 'accepted';
  } catch (error) {
    run.callback = 'unresolved';
    run.callbackError = (error as Error).message;
  }
  await persist();
}

async function install(stateFile: string, state: State) {
  const dir = path.dirname(stateFile);
  const prefix = [process.execPath, entry, '--state', stateFile].map(quote).join(' ');
  for (const [file, cmd] of [
    ['team', prefix],
    ['add-agent', `${prefix} add-agent`],
    ['add-existing', `${prefix} add-existing`],
    ['fork-agent', `${prefix} fork-agent`],
    ['remove-agent', `${prefix} remove-agent`],
    ['wait-agent', `${prefix} wait-agent`],
    ['garcon-cli', `${prefix} cli`],
  ]) {
    await atomicWrite(path.join(dir, file), `#!/bin/sh\nexec ${cmd} "$@"\n`, 0o700);
  }
  await rm(path.join(dir, 'add-headcount'), { force: true });
  await rm(path.join(dir, 'recover-agent'), { force: true });
  for (const member of state.members) {
    if (member.status === 'active' || member.status === 'pending') await installReply(stateFile, state, member);
  }
  const packet = `GARCON-MANAGER INSTRUCTIONS BEGIN
packet: ${path.join(dir, 'INSTRUCTIONS.md')}
team: ${path.join(dir, 'team')}
add-agent: ${path.join(dir, 'add-agent')}
add-existing: ${path.join(dir, 'add-existing')}
fork-agent: ${path.join(dir, 'fork-agent')}
remove-agent: ${path.join(dir, 'remove-agent')}
wait-agent: ${path.join(dir, 'wait-agent')}
garcon-cli: ${path.join(dir, 'garcon-cli')}
config: ${configFile(stateFile)}
state: ${stateFile}
runtime: ${state.runtime}

Read this skill's SKILL.md for messaging, research, and lifecycle rules.
This packet is for the manager only; do not include it in agent assignments.
Run the printed team launcher with roster after setup and after compaction.
Choose a unique case-sensitive label: 1-64 ASCII letters, digits, or dashes,
starting with a letter or digit. Labels remain reserved after removal.
Use the exact roster label for messages and follow-ups; a profile is not an address.
Use team profiles to inspect configured selections. A default hire inherits the
lead's current settings unless the configured default profile overrides them.
Manage types: team add-profile NAME (--prompt-file PATH|--stdin), team modify-profile NAME,
team remove-profile NAME. Profile flags: --spec SPEC, --omit-common|--include-common,
--enable-reply|--disable-reply. New profiles default to spec=inherit.
Use --one-shot on profile commands for async native CLI runs; --persistent restores Garcon chats.
Only set --agy-allow JSON with user authorization. It replaces the Antigravity one-shot profile's
session permission rules. Use '[]' to clear them. See config.md for the rule format.
Start: add-agent LABEL --description 'Brief responsibility' [--profile NAME] [--enable-reply|--disable-reply] --stdin
Pass a complete task via stdin. Acceptance is not completion.
Message: team message LABEL --stdin (starts a turn or steers active work)
Supply plain message text on stdin; the launcher adds the envelope and attribution.
Onboard: team onboard LABEL (resend unconfirmed import instructions or fork onboarding/task only after inspecting delivery evidence)
Inspect: team status LABEL / team export LABEL / team wait LABEL
Wait for current idleness: wait-agent LABEL [--timeout-ms N] (Garcon or one-shot)
Roster: team roster [--all] [--json]
Discover: team discover [--json] (read-only; unregistered, removed, or unresolved delegated children)
Discovery never restores or onboards agents. Choose labels for unregistered chats; retain known labels.
Update: team describe LABEL --description 'Current responsibility and task'
Import: add-existing LABEL --from CHAT_ID --description 'Current responsibility and task' [--enable-reply|--disable-reply]
Registration sets this manager as the delegation parent, replacing any previous delegation parent.
Imports and restorations unarchive archived chats only if this manager is unarchived.
Fork/handoff lineage is preserved. --disable-reply skips instructions, not the parent change.
Fork: fork-agent LABEL (--from-agent LABEL|--from CHAT_ID) --description TEXT [--stdin]
[--enable-reply|--disable-reply] [--allow-handoff-fork]. Inherits source history/settings, not a profile.
Source is unchanged. The new fork is delegated and registered before onboarding or its optional task.
Without a task, onboarding waits for a new assignment. With neither replies nor a task, no prompt is sent.
Fork labels and journals survive failures. Never repeat an uncertain fork; recover finishes registration only.
Use team recover LABEL for a known fork ID, or after inspection team recover LABEL --from FORK_CHAT_ID.
Remove: remove-agent LABEL [--force] archives the chat, retaining its transcript and parentage.
By default the chat must be idle. --force allows running, queued, or paused work and unconfirmed
onboarding. It disables replies without stopping work or canceling delivery. Restore with add-existing.
For unresolved launches, --force retains the reservation for team recover. Recover a matching tagged
child before removal. A confirmed fork is archived. Without a confirmed chat, removal is local only.
One-shots have no chat. --force allows unresolved outcomes only after the worker releases its lock.
Progress replies are disabled but final delivery may still occur. Never reuse the label or blindly restart.
Recover: team recover LABEL [--from FORK_CHAT_ID] (find an uncertain fresh start, or finish fork registration/onboarding; never create another chat)
Use team message for follow-ups. The bound CLI remains available for transcript research.
Reply-enabled agents receive a fixed manager reply launcher. Persistent chats must
explicitly report; one-shot final responses are always delivered automatically.
One-shots run on this host via native CLI auth, not Garcon routes or remote executors.
Their labels remain reserved after completion. They cannot receive follow-up turns.
Agents need only their supplied reply command, not roster labels or chat IDs.
This manager has its own config copy. Profile reply defaults apply unless overridden
on add-agent; existing chats keep their saved settings and reply launchers.
GARCON-MANAGER INSTRUCTIONS END
`;
  await atomicWrite(path.join(dir, 'INSTRUCTIONS.md'), packet);
  process.stdout.write(packet);
}

async function startMember(stateFile: string, state: State, label: string,
  description: string, profileName: string | undefined, task: string, replies: boolean | undefined) {
  const existing = state.members.find(m => m.label === label);
  if (existing?.oneShot) throw new Error(`label already recorded: ${label}; one-shot labels are permanent, choose a new label for new work`);
  if (existing) {
    throw new Error(`label already recorded: ${label}; inspect roster --all or recover it, do not relaunch`);
  }
  const assignment = messageBody(task);
  await privatePath(configFile(stateFile), false);
  const profile = await loadProfile(configFile(stateFile), profileName);
  const commonPrefix = profile.omitCommon ? '' : `${(await readPromptFile('prompts/COMMON.md')).trim()}\n\n`;
  const parent = await parentStatus(state);
  let spec = profile.spec === 'inherit' ? inheritedSpec(parent) : profile.spec;
  const executor = parent.executorId ?? 'local';
  let nativeBinary: string | undefined;
  if (profile.oneShot) {
    if (profile.agyAllow?.length && spec.agent !== 'antigravity') {
      throw new Error('agy-allow requires an Antigravity one-shot agent');
    }
    if (profile.spec === 'inherit') {
      if (spec.provider || spec.endpoint || spec.protocol) throw new Error('one-shot cannot inherit a Garcon API route; choose an explicit native spec');
      let model = spec.model;
      if (['pi', 'opencode'].includes(spec.agent)) model = model.replace('/', ':');
      let effort = spec.effort ?? 'default';
      if (effort === 'none') effort = spec.agent === 'pi' ? 'off' : 'default';
      // Match Garcon's Pi/Codex adapters; explicit native profiles bypass this mapping.
      if (effort === 'max' && spec.agent === 'pi') effort = 'xhigh';
      if (effort === 'max' && spec.agent === 'codex') {
        const maxModels = ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6'];
        if (!maxModels.some(value => model === value || model.endsWith(`:${value}`)) && !model.startsWith('gpt-5.6-')) effort = 'xhigh';
      }
      if (spec.agent === 'opencode' && effort === 'ultra') {
        throw new Error('cannot inherit OpenCode ultra effort; select an explicit native variant');
      }
      spec = parseSpec(`${spec.agent}:${model}:${effort}`, new Map(), true) as Spec;
    }
    nativeBinary = await resolveNativeBinary(spec.agent);
    if (!path.isAbsolute(parent.projectPath) || !await stat(parent.projectPath).then(info => info.isDirectory(), () => false)) {
      throw new Error('one-shot project must be a directory on the launcher host');
    }
  } else if (profile.spec === 'inherit') await checkInheritance(state, spec, executor);
  const timestamp = new Date().toISOString();
  const tag = `manager-${crypto.randomUUID()}`;
  const member: Member = { label, description, profile: profile.profileName, spec,
    context: { projectPath: parent.projectPath, executor, permissions: parent.permissionMode },
    status: 'pending', tag, createdAt: timestamp, updatedAt: timestamp };
  if (profile.oneShot) {
    member.oneShot = crypto.randomUUID();
    member.status = 'active';
    delete member.tag;
    member.context = { projectPath: parent.projectPath, executor: 'launcher-host', permissions: 'native-cli' };
  }
  if (replies ?? profile.reply) member.replyToken = crypto.randomUUID();
  const policy = commonPrefix + profile.prompt.trim();
  const prompt = `${profile.oneShot ? '' : policy}

Responsibility: ${description}
${profile.oneShot ? 'Project directory' : 'Working directory'}: ${parent.projectPath}
${reportingInstructions(state, member)}${profile.oneShot ? '\nYour final response is automatically delivered to the manager when this process exits. Include results, checks, and blockers there; do not send that final response through the reply launcher. This is a one-shot run; there will be no follow-up turn.' : ''}

Assignment:
${assignment}
`;
  if (Buffer.byteLength(prompt) + (profile.oneShot ? Buffer.byteLength(policy) : 0) > 48 * 1024) {
    throw new Error('combined prompt exceeds 48 KiB');
  }
  if (profile.oneShot) {
    await startOneShot(stateFile, state, member, {
      spec, binary: nativeBinary!, projectPath: parent.projectPath, policy, prompt, agyAllow: profile.agyAllow,
    });
    return;
  }
  const args = ['start-async', '--cwd', parent.projectPath, '--executor', executor,
    '--parent', state.chatId, '--agent', spec.agent, '--model', spec.model,
    '--permissions', parent.permissionMode, '--no-preamble',
    '--tag', tag, '--tag', 'manager', '--title', label, '--json', ...presentation()];
  if (spec.provider) args.push('--provider', spec.provider);
  if (spec.endpoint) args.push('--endpoint', spec.endpoint);
  if (spec.effort) args.push('--reasoning-effort', spec.effort);
  args.push('-');
  await installReply(stateFile, state, member);
  // Reserve the label before the remote mutation; even a severed CLI may have started work.
  state.members.push(member);
  await save(stateFile, state);
  let result;
  try {
    result = await run(state, args, prompt);
  } catch (error) {
    throw new Error(`start interrupted: ${(error as Error).message}; label reserved. Use team recover ${label}; do not retry the start`);
  }
  let envelope: any;
  try {
    envelope = JSON.parse(result.output);
  } catch {
    // Recovery uses the saved unique tag.
  }
  const receipt = envelope?.receipt;
  const delegationConfirmed = envelope?.schemaVersion === 2
    ? envelope.parentChatId === state.chatId && envelope.lineage === null
    : envelope?.schemaVersion === 1 && envelope.parentChat?.chatId === state.chatId
      && envelope.parentChat?.relation === 'delegation';
  if (delegationConfirmed && envelope.command === 'start-async'
    && receipt?.commandType === 'chat-start' && ['accepted', 'duplicate'].includes(receipt.status)
    && typeof receipt.chatId === 'string' && idPattern.test(receipt.chatId) && receipt.chatId !== state.chatId
    && typeof receipt.turnId === 'string' && receipt.turnId) {
    member.chatId = receipt.chatId;
    member.initialTurnId = receipt.turnId;
    member.acceptance = envelope;
    member.status = 'active';
    member.updatedAt = new Date().toISOString();
    await save(stateFile, state);
    console.log(`Started ${label}. Acceptance recorded; completion not yet verified.`);
    if (result.code !== 0) console.error(`Child accepted despite CLI exit ${result.code}; do not relaunch.`);
    return;
  }
  if (result.code === 2 && !result.output.trim()) {
    member.status = 'rejected';
    member.updatedAt = new Date().toISOString();
    await save(stateFile, state);
    throw new Error(`start rejected before acceptance; inspect the CLI error, correct the selection, then use a new label or remove-agent ${label}`);
  }
  throw new Error(`start outcome unresolved (exit ${result.code}); label reserved. Use team recover ${label}; do not retry the start`);
}

function isUnresolved(member: Member): boolean {
  return !member.oneShot && (member.status === 'pending' || member.retirementReason === 'unresolved');
}

async function setDelegationParent(state: State, target: string) {
  const result = await json(state, ['set-parent', target, state.chatId]);
  const parentConfirmed = result && Object.hasOwn(result, 'parentChatId')
    ? result.parentChatId === state.chatId && !Object.hasOwn(result, 'parentChat')
    : result?.parentChat?.chatId === state.chatId && result.parentChat?.relation === 'delegation';
  if (result?.success !== true || result.chatId !== target || typeof result.changed !== 'boolean'
    || !parentConfirmed) throw new Error('invalid delegation parent confirmation');
}

function validForkLineage(lineage: any, source: string): lineage is ChatLineage {
  return lineage?.kind === 'fork' && lineage.sourceChatId === source
    && typeof lineage.transcriptViewId === 'string' && lineage.transcriptViewId.length > 0
    && Number.isSafeInteger(lineage.ordinal) && lineage.ordinal >= 0;
}

function forkConfirmation(envelope: any, state: State, source: string): { chatId: string; lineage: ChatLineage } | undefined {
  const child = envelope?.chat;
  if (envelope?.schemaVersion !== 2 || envelope.command !== 'fork' || envelope.sourceChatId !== source
    || typeof child?.id !== 'string' || !idPattern.test(child.id) || child.id === source || child.id === state.chatId
    || child.parentChatId !== null || Object.hasOwn(child, 'parentChat')
    || !validForkLineage(child.lineage, source)) return;
  return { chatId: child.id, lineage: { kind: 'fork', sourceChatId: source,
    transcriptViewId: child.lineage.transcriptViewId, ordinal: child.lineage.ordinal } };
}

function forkJournal(stateFile: string, member: Member): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(member.fork?.reference ?? '')) {
    throw new Error('invalid fork journal reference');
  }
  return path.join(path.dirname(stateFile), 'forks', `${member.fork!.reference}.json`);
}

function forkInstructions(state: State, member: Member): string {
  const fork = member.fork!;
  return `This is a separate fork. Copied history is context, not an instruction to continue the source's task.
Responsibility: ${member.description}
Do not use reporting launchers or manager contact instructions copied from the source.
${member.replyToken ? reportingInstructions(state, member) : 'No reply launcher is supplied. Report results in this chat; do not use inherited messaging routes.'}

${fork.restored ? 'Continue only work assigned to this fork; do not resume work inherited from the source. Keep your settings; these instructions only update reporting to the manager.'
    : fork.task === undefined ? 'Wait for a new assignment. Do not resume inherited work.' : `New assignment:\n${fork.task}`}`;
}

async function checkForkExecutor(state: State, target: string, replies: boolean, preflight = false) {
  const status = await json(state, ['status', target, '--messages', '0']);
  if (status.chat?.id !== target) throw new Error('fork chat identity unavailable');
  if (replies) {
    const parent = await parentStatus(state);
    if ((status.chat.executorId ?? 'local') !== (parent.executorId ?? 'local')) {
      throw new Error(`reply launchers require the manager executor; ${preflight
        ? 'use --disable-reply for a fork on another executor before creation'
        : 'resolve the existing fork executor mismatch before recovery'}`);
    }
  }
  return status.chat;
}

async function reservedForkTarget(stateFile: string, state: State, member: Member) {
  const fork = member.fork!;
  let target = member.chatId;
  const journal = forkJournal(stateFile, member);
  await privatePath(path.dirname(journal), true);
  await privatePath(journal, false);
  const record = JSON.parse(await readFile(journal, 'utf8'));
  if (record?.label !== member.label || record.sourceChatId !== fork.sourceChatId
    || !['pending', 'created', 'unresolved'].includes(record.status)) throw new Error('fork journal identity invalid');
  let envelope: any;
  try { envelope = JSON.parse(record.output); } catch {}
  const confirmed = forkConfirmation(envelope, state, fork.sourceChatId);
  if (record.status === 'created' && !confirmed) throw new Error('fork journal confirmation invalid');
  // The journal can confirm creation even when the following roster save failed.
  if (confirmed) {
    if ((target && target !== confirmed.chatId) || (fork.lineage
      && (fork.lineage.transcriptViewId !== confirmed.lineage.transcriptViewId || fork.lineage.ordinal !== confirmed.lineage.ordinal))) {
      throw new Error('fork journal conflicts with reserved identity or lineage');
    }
    target = confirmed.chatId;
    fork.lineage = confirmed.lineage;
    member.acceptance = envelope;
  }
  return target;
}

async function verifiedFork(state: State, member: Member, target: string) {
  const fork = member.fork!;
  if (target === fork.sourceChatId || target === state.chatId) throw new Error('fork recovery target does not match the reserved fork');
  if (state.members.some(other => other !== member && other.chatId === target)) {
    throw new Error('fork chat already recorded under another label; reservation retained');
  }
  const result = await json(state, ['chats', '--filter', `id:${target}`, '--limit', '1']);
  const child = result.chats?.[0];
  if (!Array.isArray(result.chats) || result.chats.length !== 1 || result.page?.hasMore !== false
    || child?.chatId !== target || Object.hasOwn(child, 'parentRelation')
    || !validForkLineage(child.lineage, fork.sourceChatId)
    || (fork.lineage && (child.lineage.transcriptViewId !== fork.lineage.transcriptViewId
      || child.lineage.ordinal !== fork.lineage.ordinal))) {
    throw new Error('fork recovery lineage mismatch or catalog uncertain; reservation retained');
  }
  if (child.parentChatId !== null && child.parentChatId !== state.chatId) {
    throw new Error('fork delegation parent is foreign or unknown; recovery cannot take over another delegation');
  }
  return child;
}

async function finishFork(stateFile: string, state: State, member: Member, selected?: string) {
  const fork = member.fork!;
  let target = member.chatId;
  try {
    target = await reservedForkTarget(stateFile, state, member);
    if (selected && target && selected !== target) throw new Error('fork recovery target does not match the reserved fork');
    target ??= selected;
    if (!target) throw new Error(`fork identity unresolved; inspect the journal (including CLI target-ID diagnostics) and chats --filter "source:${fork.sourceChatId}" before selecting a target`);
    const child = await verifiedFork(state, member, target);
    await checkForkExecutor(state, target, Boolean(member.replyToken));
    const unarchive = (member.status === 'retired' || child.isArchived === true) && await shouldUnarchive(state, target);
    member.chatId = target;
    fork.lineage = { kind: 'fork', sourceChatId: fork.sourceChatId,
      transcriptViewId: child.lineage.transcriptViewId, ordinal: child.lineage.ordinal };
    member.updatedAt = new Date().toISOString();
    await save(stateFile, state);
    await installReply(stateFile, state, member);
    await setDelegationParent(state, target);
    if (unarchive) await setArchived(state, target, false);
    member.status = 'active';
    delete member.retirementReason;
    if (member.replyToken || fork.task !== undefined) member.onboarding = 'pending';
    await save(stateFile, state);
  } catch (error) {
    throw new Error(`fork reservation ${member.label}${target ? ` (${target})` : ''} retained; registration not confirmed: ${(error as Error).message}; no prompt sent. Inspect the journal, parentage and archive state and use team recover ${member.label} --from ${target ?? 'FORK_CHAT_ID'}; do not fork again while the outcome is unresolved`);
  }
  console.log(`Registered fork ${member.label} (${target}).`);
  if (member.onboarding !== 'pending') {
    console.log('No prompt sent; replies disabled. Copied reporting instructions remain in the history.');
    return;
  }
  try {
    await onboardMember(stateFile, state, member);
  } catch (error) {
    throw new Error(`fork registration retained; onboarding/task not confirmed: ${(error as Error).message}; inspect delivery evidence before team onboard ${member.label}; never fork or send the task again blindly`);
  }
}

async function forkAgent(stateFile: string, state: State, label: string, source: string,
  description: string, replies: boolean, task: string | undefined, allowHandoff: boolean) {
  if (source === state.chatId) throw new Error('the manager cannot fork itself into its roster');
  if (state.members.some(member => member.label === label)) throw new Error(`label already recorded: ${label}; reservation retained`);
  if (task !== undefined) messageBody(task);
  const sourceChat = await checkForkExecutor(state, source, replies, true);
  if (!Array.isArray(sourceChat.tags)) throw new Error('fork source tags unavailable; creation refused');
  const unresolved = state.members.find(member => isUnresolved(member) && (member.chatId === source
    || (member.tag && Array.isArray(sourceChat.tags) && sourceChat.tags.includes(member.tag))));
  if (unresolved) throw new Error(`source is unresolved; recover ${unresolved.label} before forking`);
  const timestamp = new Date().toISOString();
  const member: Member = { label, description, status: 'pending', createdAt: timestamp, updatedAt: timestamp,
    fork: { sourceChatId: source, reference: crypto.randomUUID(), ...(task === undefined ? {} : { task }) },
    ...(replies ? { replyToken: crypto.randomUUID() } : {}) };
  if (replies || task !== undefined) messageBody(forkInstructions(state, member));
  await installReply(stateFile, state, member);
  const dir = path.join(path.dirname(stateFile), 'forks');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await privatePath(dir, true);
  const journal = forkJournal(stateFile, member);
  const record = { label, sourceChatId: source, createdAt: timestamp, allowHandoffFork: allowHandoff };
  await atomicWrite(journal, JSON.stringify({ ...record, status: 'pending' }) + '\n');
  state.members.push(member);
  await save(stateFile, state);
  try {
    const result = await run(state, ['fork', source, '--json', ...(allowHandoff ? ['--allow-handoff-fork'] : [])], undefined, true);
    if (result.errors) process.stderr.write(result.errors);
    let envelope: any;
    try { envelope = JSON.parse(result.output); } catch {}
    const confirmed = forkConfirmation(envelope, state, source);
    if (confirmed) {
      member.chatId = confirmed.chatId;
      member.fork!.lineage = confirmed.lineage;
      member.acceptance = envelope;
    }
    await atomicWrite(journal, JSON.stringify({ ...record, status: confirmed ? 'created' : 'unresolved', ...result }, null, 2) + '\n');
    if (!confirmed) throw new Error(`unconfirmed fork response (exit ${result.code})`);
    await save(stateFile, state);
    if (result.code !== 0) console.error(`Fork confirmed despite CLI exit ${result.code}; do not repeat it.`);
  } catch (error) {
    throw new Error(`fork outcome unresolved${member.chatId ? ` (${member.chatId})` : ''}: ${(error as Error).message}; label reserved; journal: ${journal}. Inspect that evidence before team recover ${label}${member.chatId ? ` --from ${member.chatId}` : ' [--from FORK_CHAT_ID]'}; do not retry an uncertain fork. Only after verifying a definitive refusal with no created chat may you remove-agent ${label} --force and make an authorized new attempt under a new label`);
  }
  await finishFork(stateFile, state, member);
}

async function shouldUnarchive(state: State, target: string): Promise<boolean> {
  const result = await json(state, ['chats', '--filter', `id:${state.chatId}|${target}`, '--limit', '2']);
  const chats = Array.isArray(result?.chats) ? result.chats : [];
  const manager = chats.find((chat: any) => chat?.chatId === state.chatId);
  const agent = chats.find((chat: any) => chat?.chatId === target);
  if (chats.length !== 2 || result.page?.hasMore !== false
    || typeof manager?.isArchived !== 'boolean' || typeof agent?.isArchived !== 'boolean') {
    throw new Error('manager or agent archive state unavailable; registration refused');
  }
  return agent.isArchived && !manager.isArchived;
}

async function setArchived(state: State, target: string, archived: boolean) {
  const action = archived ? 'archive' : 'unarchive';
  const result = await json(state, [action, target]);
  if (result?.success !== true || result.chatId !== target || result.isArchived !== archived
    || typeof result.changed !== 'boolean') throw new Error(`invalid ${action} confirmation`);
}

async function addExisting(stateFile: string, state: State, label: string, target: string,
  description: string, replies: boolean) {
  if (target === state.chatId) throw new Error('the manager cannot register itself');
  const existing = state.members.find(member => member.chatId === target);
  if (existing && (existing.status !== 'retired' || isUnresolved(existing))) {
    const guidance = isUnresolved(existing) ? 'use team recover for that entry'
      : 'use team describe; for unconfirmed onboarding, inspect delivery evidence before team onboard';
    throw new Error(`chat already recorded as ${existing.label}; ${guidance}`);
  }
  if (existing && existing.label !== label) {
    throw new Error(`chat was recorded as ${existing.label}; restore it using that label`);
  }
  if (!existing) agentLabel(label);
  if (state.members.some(member => member.label === label && member !== existing)) {
    throw new Error(`label already recorded: ${label}; reservation retained`);
  }
  const status = await json(state, ['status', target, '--messages', '0']);
  if (status.chat?.id !== target || !Array.isArray(status.chat.tags)) {
    throw new Error('existing chat identity or tags unavailable; registration refused');
  }
  const unresolved = state.members.find(member => isUnresolved(member)
    && member.tag && status.chat.tags.includes(member.tag));
  if (unresolved) throw new Error(`chat matches unresolved launch ${unresolved.label}; use team recover ${unresolved.label}`);
  if (replies) {
    const parent = await parentStatus(state);
    if ((status.chat.executorId ?? 'local') !== (parent.executorId ?? 'local')) {
      throw new Error('reply launchers require the manager executor; use --disable-reply for an agent on another executor');
    }
  }

  const unarchive = await shouldUnarchive(state, target);
  const timestamp = new Date().toISOString();
  let member: Member;
  if (existing) {
    member = existing;
    member.description = description;
    member.status = 'active';
    delete member.retirementReason;
    member.updatedAt = timestamp;
    if (member.fork) {
      delete member.fork.task;
      member.fork.restored = true;
    }
  } else {
    member = { label, description, status: 'active', chatId: target,
      createdAt: timestamp, updatedAt: timestamp };
    state.members.push(member);
  }
  delete member.replyToken;
  delete member.onboarding;
  if (replies) {
    member.replyToken = crypto.randomUUID();
    member.onboarding = 'pending';
    await installReply(stateFile, state, member);
  }
  try {
    await setDelegationParent(state, target);
  } catch (error) {
    throw new Error(`delegation parent not confirmed: ${(error as Error).message}; local registration unchanged; no prompt sent. Inspect the chat parent before explicitly retrying add-existing`);
  }
  if (unarchive) {
    try {
      await setArchived(state, target, false);
    } catch (error) {
      throw new Error(`delegation parent set, but unarchive not confirmed: ${(error as Error).message}; local registration unchanged; no prompt sent. Check the chat's archive state before retrying add-existing`);
    }
  }
  try {
    await save(stateFile, state);
  } catch (error) {
    throw new Error(`delegation parent set${unarchive ? ' and chat unarchived' : ''}, but local registration could not be saved: ${(error as Error).message}; no prompt sent. Inspect the roster, chat parent and archive state before explicitly retrying add-existing`);
  }
  if (!replies) {
    console.log(`Registered ${member.label}. No prompt sent; replies disabled.`);
    return;
  }
  console.log(`Registered ${member.label}.`);
  try {
    await onboardMember(stateFile, state, member);
  } catch (error) {
    throw new Error(`registration retained; onboarding not confirmed: ${(error as Error).message}; do not repeat add-existing. After inspecting delivery evidence, use team onboard ${label} only if resending is warranted`);
  }
}

async function onboardMember(stateFile: string, state: State, member: Member) {
  if (member.status !== 'active' || !member.chatId || (!member.replyToken && !member.fork) || member.onboarding !== 'pending') {
    throw new Error('onboard requires an active reply-enabled import or fork with unconfirmed onboarding');
  }
  const receipt = await sendMessage(stateFile, state, member, member.fork ? forkInstructions(state, member)
    : `Responsibility: ${member.description}\n\n${reportingInstructions(state, member)}\n\nKeep your current task and settings; these instructions establish reporting to the manager.`);
  member.lastTurnId = receipt.turnId;
  member.onboarding = 'accepted';
  if (member.fork) delete member.fork.task;
  member.updatedAt = new Date().toISOString();
  try {
    await save(stateFile, state);
  } catch {
    throw new Error('reply instructions accepted and journaled, but roster update failed; do not resend');
  }
  console.log(`${member.fork ? 'Fork onboarding/task' : 'Reply instructions'} accepted for ${member.label} (${receipt.delivery}).`);
}

async function recover(stateFile: string, state: State, member: Member, selected?: string) {
  if (!isUnresolved(member)) throw new Error('recover requires an unresolved member');
  if (member.fork) return finishFork(stateFile, state, member, selected);
  if (selected) throw new Error('--from is only supported for unresolved forks');
  const result = await json(state, ['chats', '--filter', `parent:${state.chatId} tag:${member.tag}`, '--limit', '2']);
  if (result.page?.hasMore !== false || !Array.isArray(result.chats) || result.chats.length !== 1) {
    throw new Error('recovery requires exactly one matching child; inspect Garcon before any retry; reservation retained');
  }
  const child = result.chats[0];
  const delegationConfirmed = child && Object.hasOwn(child, 'lineage')
    ? child.lineage === null && !Object.hasOwn(child, 'parentRelation')
    : child?.parentRelation === 'delegation';
  if (child?.parentChatId !== state.chatId || !delegationConfirmed
    || !Array.isArray(child.tags) || !child.tags.includes(member.tag)
    || typeof child.chatId !== 'string' || !idPattern.test(child.chatId) || child.chatId === state.chatId) {
    throw new Error('recovery child identity mismatch');
  }
  const existing = state.members.find(other => other !== member && other.chatId === child.chatId);
  if (existing) throw new Error(`recovery child already recorded as ${existing.label}; reservation retained`);
  member.chatId = child.chatId;
  member.status = 'active';
  delete member.retirementReason;
  member.updatedAt = new Date().toISOString();
  await save(stateFile, state);
  await installReply(stateFile, state, member);
  console.log(`Recovered ${member.label}. Initial turn ID unavailable; inspect status/export, do not resend.`);
}

async function discover(state: State) {
  const children = new Map<string, {
    chatId: string; title: string; executorId: string; isArchived: boolean; isProcessing: boolean; tags: string[];
    lineage: ChatLineage | null;
  }>();
  const limit = 100;
  for (let offset = 0; ;) {
    const result = await json(state, ['chats', '--filter', `parent:${state.chatId}`,
      '--limit', String(limit), '--offset', String(offset)]);
    const page = result?.page;
    if (!Array.isArray(result?.chats) || result.chats.length > limit
      || page?.offset !== offset || page?.limit !== limit || typeof page?.hasMore !== 'boolean'
      || (page.hasMore ? !result.chats.length || page.nextOffset !== offset + result.chats.length : page.nextOffset !== null)) {
      throw new Error('discovery catalog pagination invalid; no discovery results returned');
    }
    for (const child of result.chats) {
      const legacy = !Object.hasOwn(child ?? {}, 'lineage');
      const lineage = child?.lineage;
      const lineageValid = lineage === null || (lineage && ['fork', 'handoff'].includes(lineage.kind)
        && typeof lineage.sourceChatId === 'string' && idPattern.test(lineage.sourceChatId)
        && lineage.sourceChatId !== child.chatId && typeof lineage.transcriptViewId === 'string'
        && lineage.transcriptViewId.length > 0 && Number.isSafeInteger(lineage.ordinal) && lineage.ordinal >= 0);
      if (typeof child?.chatId !== 'string' || !idPattern.test(child.chatId) || child.chatId === state.chatId
        || child.parentChatId !== state.chatId
        || (legacy ? !['delegation', 'fork', 'handoff'].includes(child.parentRelation)
          : !lineageValid || Object.hasOwn(child, 'parentRelation'))
        || typeof child.title !== 'string' || typeof child.executorId !== 'string' || !child.executorId
        || typeof child.isArchived !== 'boolean' || typeof child.isProcessing !== 'boolean'
        || !Array.isArray(child.tags) || child.tags.some((tag: unknown) => typeof tag !== 'string')) {
        throw new Error('discovery child metadata invalid; no discovery results returned');
      }
      // Legacy fork/handoff parent links describe origin, not delegation ownership.
      if (legacy && child.parentRelation !== 'delegation') continue;
      children.set(child.chatId, { chatId: child.chatId, title: child.title, executorId: child.executorId,
        isArchived: child.isArchived, isProcessing: child.isProcessing, tags: child.tags,
        lineage: legacy || lineage === null ? null : { kind: lineage.kind, sourceChatId: lineage.sourceChatId,
          transcriptViewId: lineage.transcriptViewId, ordinal: lineage.ordinal } });
    }
    if (!page.hasMore) break;
    offset = page.nextOffset;
  }
  return [...children.values()].flatMap(({ tags, ...child }) => {
    const matches = state.members.filter(member => !member.oneShot && (member.chatId === child.chatId
      || (isUnresolved(member) && member.tag && tags.includes(member.tag))));
    if (matches.some(member => member.status === 'active')) return [];
    const rosterStatus = matches.some(isUnresolved) ? 'unresolved' : matches.length ? 'removed' : 'unregistered';
    return [{ ...child, rosterStatus, labels: matches.map(member => member.label) }];
  });
}

async function archiveForRemoval(state: State, member: Member, force: boolean): Promise<boolean> {
  const target = member.chatId;
  if (!target || !idPattern.test(target) || target === state.chatId) throw new Error('invalid agent chat identity');
  const observation = await run(state, ['status', target, '--messages', '0', '--json']);
  if (observation.code !== 0) {
    const result = await json(state, ['chats', '--filter', `id:${target}`, '--limit', '1']);
    if (result.page?.hasMore !== false || !Array.isArray(result.chats) || result.chats.length) {
      throw new Error('member status unavailable and absence is not confirmed; removal refused');
    }
    return false;
  }
  const status = JSON.parse(observation.output);
  if (status.chat?.id !== target) throw new Error('member identity mismatch; removal refused');
  const queue = status.control?.queue;
  if (!force && (status.processingPhase !== null || !Array.isArray(queue?.entries)
    || queue.entries.length || queue.steeringEntryId !== null || queue.pause !== null)) {
    throw new Error('member is busy, queued, paused, or status is uncertain; wait or use --force to archive without stopping work');
  }
  if (member.fork && isUnresolved(member)) await verifiedFork(state, member, target);
  try {
    await setArchived(state, target, true);
  } catch (error) {
    throw new Error(`archive not confirmed: ${(error as Error).message}; roster unchanged. Check the chat's archive state before retrying remove-agent`);
  }
  return true;
}

async function removeAgent(stateFile: string, state: State, member: Member, force: boolean) {
  const label = member.label;
  if (member.status === 'retired') {
    console.log(`Already removed: ${label}`);
    return;
  }
  let message: string;
  let archived = false;
  if (member.status === 'rejected') {
    message = `Removed rejected start: ${label}. No chat was accepted.`;
  } else if (member.oneShot) {
    const run = await readOneShot(stateFile, member);
    const observation = await observeOneShot(stateFile, member, run);
    if (observation === 'busy') throw new Error('one-shot agent is busy; wait-agent before removal');
    if (observation === 'unresolved' && !force) throw unresolvedOneShot(stateFile, member);
    if (observation === 'unresolved') member.retirementReason = 'unresolved';
    message = observation === 'unresolved'
      ? `Removed ${label} locally with unresolved execution. Progress replies disabled; work and final delivery may still occur. Inspect ${oneShotDir(stateFile, member)}; label permanently reserved, never blindly restart work.`
      : `Removed ${label}. One-shot result and label retained.`;
  } else {
    const unresolved = isUnresolved(member);
    if (unresolved) {
      if (!force) throw new Error(`recover the unresolved start first, or explicitly remove-agent ${label} --force without claiming completion`);
      if (member.fork) {
        member.chatId = await reservedForkTarget(stateFile, state, member);
      } else {
        const result = await json(state, ['chats', '--filter', `parent:${state.chatId} tag:${member.tag}`, '--limit', '2']);
        if (result.page?.hasMore !== false || !Array.isArray(result.chats) || result.chats.length) {
          throw new Error('matching work exists or lookup is uncertain; recover it before removal');
        }
      }
      member.retirementReason = 'unresolved';
    }
    if (member.onboarding === 'pending' && !force) {
      throw new Error(`onboarding is unconfirmed; inspect delivery evidence before team onboard, or explicitly remove-agent ${label} --force`);
    }
    if (member.chatId) {
      archived = await archiveForRemoval(state, member, force);
      if (!archived && !unresolved) member.retirementReason = 'missing-chat';
      message = archived
        ? `Removed ${label}. Chat archived, transcript retained.`
        : `Removed ${label}. Chat no longer exists; local record retained.`;
      if (force) message += ' Replies disabled. Work and delivery may continue.';
      if (unresolved) message += ' Fork reservation retained for team recover.';
    } else if (unresolved) {
      message = member.fork
        ? `Removed unresolved fork ${label} locally only. Journal and label retained. Use team recover later; do not fork again while creation is uncertain. An authorized new-label attempt requires a verified definitive refusal with no created chat.`
        : `Removed unresolved launch ${label} locally only. Work may still appear; label/tag retained under roster --all. Use recover later, never relaunch.`;
    } else {
      throw new Error('recover the unresolved start before removing it');
    }
  }
  member.status = 'retired';
  member.updatedAt = new Date().toISOString();
  try {
    await save(stateFile, state);
  } catch (error) {
    if (!archived) throw error;
    throw new Error(`chat archived, but local removal could not be saved: ${(error as Error).message}. Inspect the roster before retrying remove-agent`);
  }
  console.log(message);
}

export async function main(argv: string[], locked = false) {
  try {
    if (argv[0] === '--state' && argv[2] === 'reply'
      && (argv.length !== 5 || argv[4] !== '--stdin')) {
      throw new Error('reply launcher accepts only --stdin; destination and connection are fixed');
    }
    if (argv[0] === '--state' && argv[2] === 'cli') {
      const args = argv.slice(3);
      for (const arg of args) {
        if (arg === '--') break;
        if (/^--(?:config-dir|runtime|server)(?:=|$)/.test(arg)) {
          throw new Error('this CLI launcher is connection-bound; connection overrides are not allowed');
        }
      }
      const state = await loadState(path.resolve(argv[1]));
      const child = Bun.spawn([...command(state), ...args], { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' });
      process.exitCode = await child.exited;
      return;
    }
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
      state: { type: 'string' }, help: { type: 'boolean' },
      'config-dir': { type: 'string' }, runtime: { type: 'string' }, 'garcon-path': { type: 'string' },
      description: { type: 'string' }, profile: { type: 'string' }, stdin: { type: 'boolean' },
      from: { type: 'string' }, 'enable-reply': { type: 'boolean' }, 'disable-reply': { type: 'boolean' },
      'from-agent': { type: 'string' }, 'allow-handoff-fork': { type: 'boolean' },
      spec: { type: 'string' }, 'prompt-file': { type: 'string' }, 'agy-allow': { type: 'string' },
      'omit-common': { type: 'boolean' }, 'include-common': { type: 'boolean' },
      'one-shot': { type: 'boolean' }, persistent: { type: 'boolean' }, 'timeout-ms': { type: 'string' },
      all: { type: 'boolean' }, json: { type: 'boolean' }, force: { type: 'boolean' },
    } });
    if (values.help) {
      console.log(help);
      return;
    }
    if (argv[0] === '--state' && values.state !== argv[1]) {
      throw new Error('this launcher is state-bound; --state overrides are not allowed');
    }
    const [action, target] = positionals;
    const profileFlags = ['spec', 'prompt-file', 'stdin', 'omit-common', 'include-common', 'enable-reply',
      'disable-reply', 'one-shot', 'persistent', 'agy-allow'];
    const allowed: Record<string, string[]> = {
      init: ['config-dir', 'runtime', 'garcon-path'],
      'add-agent': ['description', 'profile', 'stdin', 'enable-reply', 'disable-reply'],
      'add-existing': ['description', 'from', 'enable-reply', 'disable-reply'], 'remove-agent': ['force'],
      'fork-agent': ['description', 'from', 'from-agent', 'stdin', 'enable-reply', 'disable-reply', 'allow-handoff-fork'],
      'add-profile': profileFlags,
      'modify-profile': profileFlags,
      'remove-profile': [],
      message: ['stdin'], reply: ['stdin'], onboard: [],
      status: [], export: [], wait: [],
      'wait-agent': ['timeout-ms'],
      roster: ['all', 'json'], discover: ['json'], describe: ['description'], recover: ['from'], profiles: [],
    };
    if (!Object.hasOwn(allowed, action)) throw new Error(help);
    const takesTarget = !['roster', 'profiles', 'discover'].includes(action);
    if (positionals.length !== (takesTarget ? 2 : 1)) throw new Error(`invalid arguments for ${action}\n${help}`);
    for (const key of Object.keys(values)) {
      if (key !== 'state' && !allowed[action].includes(key)) throw new Error(`unsupported option for ${action}: --${key}`);
    }
    if (action === 'init' && values.state) throw new Error('init takes a chat ID, not --state');
    if (action !== 'init' && !values.state) throw new Error('use this chat\'s generated team launcher');
    if (values['enable-reply'] && values['disable-reply']) throw new Error('--enable-reply and --disable-reply are mutually exclusive');
    if (values['omit-common'] && values['include-common']) throw new Error('--omit-common and --include-common are mutually exclusive');
    if (values['one-shot'] && values.persistent) throw new Error('--one-shot and --persistent are mutually exclusive');
    let oneShot: boolean | undefined;
    if (values['one-shot']) oneShot = true;
    if (values.persistent) oneShot = false;
    let timeout: number | undefined;
    if (values['timeout-ms'] !== undefined) {
      if (!/^\d+$/.test(values['timeout-ms']) || !Number.isSafeInteger(Number(values['timeout-ms']))) throw new Error('--timeout-ms must be a nonnegative integer');
      timeout = Number(values['timeout-ms']);
    }
    let reply: boolean | undefined;
    if (values['enable-reply']) reply = true;
    if (values['disable-reply']) reply = false;
    let omitCommon: boolean | undefined;
    if (values['omit-common']) omitCommon = true;
    if (values['include-common']) omitCommon = false;
    if (['add-profile', 'modify-profile'].includes(action)) {
      if (values.stdin && values['prompt-file'] !== undefined) throw new Error('--stdin and --prompt-file are mutually exclusive');
      if (action === 'add-profile' && !values.stdin && values['prompt-file'] === undefined) {
        throw new Error('add-profile requires --prompt-file or --stdin');
      }
      if (action === 'modify-profile' && !profileFlags.some(flag => Object.hasOwn(values, flag))) {
        throw new Error('modify-profile requires at least one change');
      }
    }
    if (['add-agent', 'add-existing', 'fork-agent', 'describe'].includes(action) && !values.description) throw new Error('--description is required');
    const description = values.description ? brief(values.description) : undefined;
    if (['add-agent', 'message', 'reply'].includes(action) && !values.stdin) throw new Error('--stdin is required');
    if (action === 'add-existing') chatId(values.from!);
    if (action === 'fork-agent') {
      if ((values.from !== undefined) === (values['from-agent'] !== undefined)) throw new Error('fork-agent requires exactly one of --from-agent LABEL or --from CHAT_ID');
      if (values['from-agent'] !== undefined) name(values['from-agent']);
    }
    if (['fork-agent', 'recover'].includes(action) && values.from !== undefined) chatId(values.from);
    if (action === 'init') chatId(target);
    else if (['add-agent', 'fork-agent'].includes(action)) agentLabel(target);
    else if (takesTarget) name(target);

    for (const key of ['config-dir', 'runtime', 'garcon-path'] as const) {
      if (values[key] !== undefined && !values[key]!.trim()) throw new Error(`--${key} must not be blank`);
    }
    const configValue = values['config-dir'] ?? (process.env.GARCON_CONFIG_DIR || undefined) ?? path.join(process.env.HOME || homedir(), '.garcon');
    if (action === 'init' && !configValue.trim()) throw new Error('config-dir must not be blank');
    const configDir = path.resolve(configValue);
    const runtime = values.runtime ?? (process.env.GARCON_RUNTIME || 'auto');
    if (action === 'init' && !['auto', 'controller', 'executor'].includes(runtime)) throw new Error('runtime must be controller, executor, or auto');
    const stateFile = action === 'init'
      ? path.join(configDir, 'garcon-manager', target, 'state.json') : path.resolve(values.state!);
    const dir = path.dirname(stateFile);
    if (action === 'init') {
      await mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
      await privatePath(path.dirname(dir), true);
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }
    await privatePath(dir, true);
    if (action === 'discover') {
      const state = await loadState(stateFile);
      const chats = await discover(state);
      if (values.json) console.log(JSON.stringify({ chatId: state.chatId, chats }, null, 2));
      else if (!chats.length) console.log('No unregistered, removed, or unresolved delegated chats found.');
      else for (const chat of chats) {
        const lineage = chat.lineage ? `${chat.lineage.kind}:${chat.lineage.sourceChatId}` : '-';
        console.log(`${chat.chatId}\t${chat.rosterStatus}\t${chat.labels.join(', ') || '-'}\t${chat.executorId}\t${chat.isArchived ? 'archived' : '-'}\t${chat.isProcessing ? 'processing' : '-'}\t${lineage}\t${JSON.stringify(chat.title)}`);
      }
      return;
    }
    if (action === 'reply') {
      // Replies write only their own delivery journal, never the roster. A child may
      // reply before add-agent has received acceptance and released the roster lock.
      const state = await loadState(stateFile);
      const member = state.members.find(m => m.replyToken === target);
      if (!member || !['active', 'pending'].includes(member.status)) {
        throw new Error('reply launcher is disabled or no longer belongs to an active agent');
      }
      if (member.fork && member.status !== 'active') throw new Error('fork reply launcher is disabled until registration completes');
      if (member.oneShot && ((await readOneShot(stateFile, member)).phase !== 'running' || !await oneShotBusy(stateFile, member))) {
        throw new Error('one-shot reply launcher is disabled without a running worker');
      }
      const receipt = await sendMessage(stateFile, state, member, await Bun.stdin.text(), true);
      console.log(`Reply accepted for manager (${receipt.delivery}).`);
      return;
    }
    if (['status', 'export', 'wait', 'wait-agent'].includes(action)) {
      const state = await loadState(stateFile);
      const member = state.members.find(m => m.label === target);
      if (!member) throw new Error(`unknown label: ${target}`);
      if (action === 'wait-agent' || (action === 'wait' && member.oneShot)) {
        await waitAgent(stateFile, member, timeout);
        return;
      }
      if (member.oneShot) {
        const run = await readOneShot(stateFile, member);
        if (action === 'status') {
          const observation = await observeOneShot(stateFile, member, run);
          console.log(`${member.label}: ${run.phase}; callback: ${run.callback}; files: ${oneShotDir(stateFile, member)}${observation === 'unresolved' ? '; unresolved' : ''}`);
          if (observation === 'unresolved') throw unresolvedOneShot(stateFile, member);
        } else {
          if (!['finished', 'failed'].includes(run.phase) && await observeOneShot(stateFile, member, run) === 'unresolved') {
            throw unresolvedOneShot(stateFile, member);
          }
          if (!['finished', 'failed'].includes(run.phase)) throw new Error('one-shot response is not yet available');
          if (run.phase === 'failed') throw new Error(run.error ?? 'one-shot failed');
          const response = path.join(oneShotDir(stateFile, member), 'response.txt');
          await privatePath(response, false);
          process.stdout.write(await readFile(response, 'utf8'));
        }
        return;
      }
      await inspectMember(state, member, action);
      return;
    }
    if (!locked) {
      const lock = path.join(dir, '.lock');
      if (!await exists(lock)) await writeFile(lock, '', { mode: 0o600, flag: 'a' });
      await privatePath(lock, false);
      const code = `import { main } from ${JSON.stringify(entry)}; await main(${JSON.stringify(argv)}, true);`;
      const child = Bun.spawn(['flock', '-n', '-E', '75', lock, process.execPath, '--eval', code], {
        stdin: 'inherit', stdout: 'inherit', stderr: 'inherit',
      });
      const exitCode = await child.exited;
      if (exitCode === 75) console.error('team state busy; retry after the current command finishes');
      process.exitCode = exitCode;
      return;
    }

    if (action === 'init') {
      const existing = await exists(stateFile);
      let requestedCli: string[] | undefined;
      let state: State;
      if (existing) {
        if (values['garcon-path']) requestedCli = await discoverCli(values['garcon-path']);
        state = await loadState(stateFile);
      } else {
        const cli = await discoverCli(values['garcon-path']);
        state = {
          version: 1, chatId: target, configDir,
          runtime: await resolveRuntime(configDir, runtime, cli, target),
          cli, members: [],
        };
      }
      if (state.cli.length === 2) {
        state.cli = [process.execPath, await realpath(state.cli[1])];
      }
      if (state.chatId !== target || state.configDir !== configDir) throw new Error('setup state identity mismatch');
      if (existing && ((requestedCli && JSON.stringify(requestedCli) !== JSON.stringify(state.cli))
        || (values.runtime && values.runtime !== 'auto' && values.runtime !== state.runtime))) {
        throw new Error('existing setup preserves its CLI/runtime; do not silently switch authority');
      }
      if (existing && state.cli.length === 1 && path.isAbsolute(state.cli[0])) {
        try {
          await stat(state.cli[0]);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          const binary = Bun.which('garcon-cli');
          if (!binary) throw new Error(`saved CLI missing at ${state.cli[0]} and garcon-cli not found on PATH`);
          state.cli = [binary];
        }
      }
      const version = await run(state, ['--version']);
      if (version.code !== 0) throw new Error('Garcon CLI verification failed');
      await parentStatus(state);
      await initializeConfig(stateFile, configDir);
      await save(stateFile, state);
      await install(stateFile, state);
      return;
    }

    const state = await loadState(stateFile);
    if (['add-profile', 'modify-profile', 'remove-profile'].includes(action)) {
      await changeProfile(stateFile, action, name(target, 'profile'), {
        spec: values.spec, promptFile: values['prompt-file'], stdin: values.stdin, omitCommon, reply, oneShot,
        agyAllow: values['agy-allow'],
      });
      return;
    }
    if (action === 'roster') {
      const members = state.members.filter(m => values.all || m.status !== 'retired');
      if (values.json) console.log(JSON.stringify({ chatId: state.chatId, members }, null, 2));
      else if (!members.length) console.log('Roster empty.');
      else {
        for (const member of members) {
          const status = member.status === 'retired' ? 'removed' : member.status;
          const replies = member.replyToken ? 'reply' : 'no-reply';
          const onboarding = member.onboarding === 'pending' ? ', onboarding unconfirmed' : '';
          console.log(`${member.label}\t${status}\t${replies}${onboarding}\t${member.profile ?? (member.fork ? '(fork)' : '(existing)')}${member.oneShot ? '\tone-shot' : ''}\t${member.description}`);
        }
      }
      return;
    }
    if (action === 'profiles') {
      await privatePath(configFile(stateFile), false);
      const config = parseConfig(await readFile(configFile(stateFile), 'utf8'));
      for (const [label, profile] of config.profiles) {
        const omission = profile['omit-common'] === 'true' ? '\tomit-common=true' : '';
        const replies = profile.reply === 'false' ? '\treply=false' : '';
        const mode = profile['one-shot'] === 'true' ? '\tone-shot=true' : '';
        const allow = profile['agy-allow'] ? '\tagy-allow=' + JSON.stringify(profile['agy-allow']) : '';
        console.log(`${label}${label === config.defaultProfile ? ' (default)' : ''}\t${profile.spec}\t${profile.prompt ?? `file: ${profile['prompt-file']}`}${omission}${replies}${mode}${allow}`);
      }
      return;
    }
    if (action === 'add-agent') {
      await startMember(stateFile, state, target, description!, values.profile, await Bun.stdin.text(), reply);
      return;
    }
    if (action === 'add-existing') {
      await addExisting(stateFile, state, target, values.from!, description!, reply ?? true);
      return;
    }
    if (action === 'fork-agent') {
      const source = values['from-agent'] === undefined ? undefined : state.members.find(m => m.label === values['from-agent']);
      if (values['from-agent'] !== undefined && (!source?.chatId || source.oneShot || isUnresolved(source))) {
        throw new Error('fork source label requires a resolved Garcon chat; one-shots and unresolved agents cannot be forked');
      }
      await forkAgent(stateFile, state, target, source?.chatId ?? values.from!, description!, reply ?? true,
        values.stdin ? await Bun.stdin.text() : undefined, values['allow-handoff-fork'] ?? false);
      return;
    }

    const member = state.members.find(m => m.label === target);
    if (!member) throw new Error(`unknown label: ${target}`);
    if (action === 'message') {
      if (member.oneShot) throw new Error('one-shot agents cannot receive follow-up turns; use a new unique label');
      if (member.status !== 'active' || !member.chatId) throw new Error('message requires an active agent with a known chat');
      const receipt = await sendMessage(stateFile, state, member, await Bun.stdin.text());
      member.lastTurnId = receipt.turnId;
      member.updatedAt = new Date().toISOString();
      try {
        await save(stateFile, state);
      } catch {
        throw new Error('message accepted and journaled, but roster update failed; do not resend');
      }
      console.log(`Message accepted for ${member.label} (${receipt.delivery}).`);
    } else if (action === 'onboard') {
      await onboardMember(stateFile, state, member);
    } else if (action === 'describe') {
      member.description = description!;
      member.updatedAt = new Date().toISOString();
      await save(stateFile, state);
      console.log(`Updated ${target}: ${member.description}`);
    } else if (action === 'recover') {
      await recover(stateFile, state, member, values.from);
    } else if (action === 'remove-agent') {
      await removeAgent(stateFile, state, member, values.force ?? false);
    }
  } catch (error) {
    console.error(`garcon-manager: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}

if (import.meta.main) await main(process.argv.slice(2));
