import path from 'node:path';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { chmod, lstat, mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { brief, formatConfig, loadProfile, name, parseConfig, parseSpec, readPromptFile, type Profile, type Spec } from './config.ts';
import { runNative, type NativeRequest } from './native.ts';

const skillPath = path.resolve(import.meta.dir, '..');
const entry = path.join(import.meta.dir, 'main.ts');
const idPattern = /^[0-9]{16}$/;
const help = `Usage: garcon-manager-setup <chat-id> [--garcon-path DIR] [--config-dir DIR]
                              [--runtime controller|executor|auto]

Generated chat-scoped launchers:
  add-agent LABEL --description TEXT [--profile NAME] [--enable-reply|--disable-reply] --stdin
  recover-agent LABEL --from CHAT_ID --description TEXT [--enable-reply|--disable-reply]
  remove-agent LABEL [--unresolved]
  wait-agent LABEL [--timeout-ms N]
  team message LABEL --stdin
  team onboard LABEL
  team status LABEL
  team export LABEL
  team wait LABEL
  team roster [--all] [--json]
  team describe LABEL --description TEXT
  team recover LABEL
  team profiles
  team add-profile NAME (--prompt-file PATH|--stdin) [profile flags]
  team modify-profile NAME [--prompt-file PATH|--stdin] [profile flags]
  team remove-profile NAME
  garcon-cli <ordinary CLI arguments>

Profile flags: --spec SPEC, --omit-common|--include-common, --enable-reply|--disable-reply,
               --one-shot|--persistent.
New profiles default to spec=inherit. Profile changes affect future additions only.
add-agent starts a Garcon child or an async native harness for one-shot profiles.
wait-agent waits for current idleness; team wait waits for a recorded Garcon turn.
recover-agent registers an existing chat and sends reply instructions unless --disable-reply.
message and reply use resume-async --allow-steer; acceptance is not completion.
onboard explicitly resends unconfirmed import reply instructions; inspect delivery evidence first.
remove-agent removes a member with no visible running/queued work, preserving its chat.
recover locates an uncertain start by its unique tag; it never starts new work.
Config seed: <config-dir>/garcon-manager.conf (default ~/.garcon).
Manager config: <config-dir>/garcon-manager/<chat-id>/garcon-manager.conf.
State: <config-dir>/garcon-manager/<chat-id>/state.json.
Rerunning setup preserves the roster and CLI connection. Config changes apply
to future agents only. Setup, add-agent, and recover-agent require a running Garcon server.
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

async function resolveRuntime(configDir: string, requested: string, cli: string[], leadId: string): Promise<State['runtime']> {
  if (requested === 'controller' || requested === 'executor') return requested;
  if (requested !== 'auto') throw new Error('runtime must be controller, executor, or auto');
  // Let Garcon validate both descriptors before pinning one role; do not bypass its auto trust checks.
  await json({ cli, configDir, runtime: 'auto' }, ['status', leadId, '--messages', '0']);
  let selected: { runtime: State['runtime']; startedAt: number } | undefined;
  for (const runtime of ['controller', 'executor'] as const) {
    const file = path.join(configDir, runtime === 'executor' ? 'executor/runtime.json' : 'runtime.json');
    if (!await exists(file)) continue;
    let handle;
    try {
      handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = await handle.stat();
      if (!info.isFile() || info.size > 16_384 || info.uid !== process.getuid!() || (info.mode & 0o077)) {
        throw new Error('expected an owner-only regular file of at most 16 KiB');
      }
      const descriptor = JSON.parse(await handle.readFile('utf8'));
      if (!descriptor || Array.isArray(descriptor) || descriptor.schemaVersion !== 1
        || typeof descriptor.startedAt !== 'string'
        || (runtime === 'executor' ? descriptor.kind !== 'executor-cli'
          : descriptor.kind !== undefined || typeof descriptor.workspaceDir !== 'string' || !descriptor.workspaceDir.trim())) {
        throw new Error('invalid schema, runtime kind, or timestamp');
      }
      const startedAt = Date.parse(descriptor.startedAt);
      if (!Number.isFinite(startedAt)) throw new Error('invalid timestamp');
      if (!selected || startedAt > selected.startedAt) selected = { runtime, startedAt };
    } catch (error) {
      throw new Error(`invalid runtime descriptor ${file}: ${(error as Error).message}`);
    } finally {
      await handle?.close();
    }
  }
  if (!selected) throw new Error('no Garcon runtime found; start Garcon before setup');
  return selected.runtime;
}

function inheritedSpec(chat: any): Spec {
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

async function parentStatus(state: State) {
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

function messageBody(body: string, replyLabel?: string, reference?: string): string {
  if (!body.trim() || Buffer.byteLength(body) > 61_440 || body.includes('\0')) {
    throw new Error('message must be nonblank, contain no NUL, and be at most 61,440 UTF-8 bytes');
  }
  const tag = replyLabel ? 'garcon-manager-reply' : 'garcon-manager-message';
  const sender = replyLabel ? ` agent="${replyLabel}"` : '';
  const ref = reference ? ` ref="${reference}"` : '';
  return `<${tag}${sender}${ref}>\n${body.trim()}\n</${tag}>\n`;
}

function presentation(replyLabel?: string): string[] {
  return ['--message-title', replyLabel ? `${replyLabel} reply` : 'Manager message',
    '--color', replyLabel ? '#7C3AED' : '#0F766E', '--collapsible'];
}

async function sendMessage(stateFile: string, state: State, member: Member, body: string, reply = false) {
  const reference = crypto.randomUUID();
  const content = messageBody(body, reply ? member.label : undefined, reference);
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
  const accepted = envelope?.schemaVersion === 1 && envelope.command === 'resume-async'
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
  return new Error(`one-shot outcome unresolved; inspect ${oneShotDir(stateFile, member)}; never relaunch or reuse the label. remove-agent --unresolved only hides the record and disables progress replies; it does not stop work`);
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
    ['recover-agent', `${prefix} recover-agent`],
    ['remove-agent', `${prefix} remove-agent`],
    ['wait-agent', `${prefix} wait-agent`],
    ['garcon-cli', `${prefix} cli`],
  ]) {
    await atomicWrite(path.join(dir, file), `#!/bin/sh\nexec ${cmd} "$@"\n`, 0o700);
  }
  await rm(path.join(dir, 'add-headcount'), { force: true });
  for (const member of state.members) {
    if (member.status === 'active' || member.status === 'pending') await installReply(stateFile, state, member);
  }
  const packet = `GARCON-MANAGER INSTRUCTIONS BEGIN
packet: ${path.join(dir, 'INSTRUCTIONS.md')}
team: ${path.join(dir, 'team')}
add-agent: ${path.join(dir, 'add-agent')}
recover-agent: ${path.join(dir, 'recover-agent')}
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
Start: add-agent LABEL --description 'Brief responsibility' [--profile NAME] [--enable-reply|--disable-reply] --stdin
Pass a complete task via stdin. Acceptance is not completion.
Message: team message LABEL --stdin (starts a turn or steers active work)
Supply plain message text on stdin; the launcher adds the envelope and attribution.
Onboard: team onboard LABEL (resend unconfirmed import reply instructions only after inspecting delivery evidence)
Inspect: team status LABEL / team export LABEL / team wait LABEL
Wait for current idleness: wait-agent LABEL [--timeout-ms N] (Garcon or one-shot)
Roster: team roster [--all] [--json]
Update: team describe LABEL --description 'Current responsibility and task'
Import: recover-agent LABEL --from CHAT_ID --description 'Current responsibility and task' [--enable-reply|--disable-reply]
Registration sends reply instructions by default; --disable-reply leaves the chat untouched.
Remove: remove-agent LABEL (no visible running/queued work; never deletes the chat)
For unresolved Garcon launches, remove-agent LABEL --unresolved hides the launch locally; its
label/tag remain reserved and recover can find work that becomes visible later.
For unresolved one-shots, --unresolved is allowed only after the worker releases its lock.
It hides the record and disables progress replies, not work or final delivery. Inspect
the run directory printed by team status; never reuse the label or blindly restart work.
Unconfirmed import onboarding also requires --unresolved for removal; it disables
replies without canceling delivery. Restore that chat with recover-agent, not recover.
Recover: team recover LABEL (find an uncertain start; never blindly retry it)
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
    nativeBinary = Bun.which(spec.agent) ?? undefined;
    if (!nativeBinary) throw new Error(`native harness not found on launcher host: ${spec.agent}`);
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
    await startOneShot(stateFile, state, member, { spec, binary: nativeBinary!, policy, prompt });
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
  if (envelope?.schemaVersion === 1 && envelope.command === 'start-async'
    && receipt?.commandType === 'chat-start' && ['accepted', 'duplicate'].includes(receipt.status)
    && typeof receipt.chatId === 'string' && idPattern.test(receipt.chatId) && receipt.chatId !== state.chatId
    && typeof receipt.turnId === 'string' && receipt.turnId
    && envelope.parentChat?.chatId === state.chatId && envelope.parentChat?.relation === 'delegation') {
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

async function recoverAgent(stateFile: string, state: State, label: string, target: string,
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

  const timestamp = new Date().toISOString();
  let member: Member;
  if (existing) {
    member = existing;
    member.description = description;
    member.status = 'active';
    delete member.retirementReason;
    member.updatedAt = timestamp;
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
  await save(stateFile, state);
  if (!replies) {
    console.log(`Registered ${member.label}. No prompt sent; replies disabled.`);
    return;
  }
  console.log(`Registered ${member.label}.`);
  try {
    await onboardMember(stateFile, state, member);
  } catch (error) {
    throw new Error(`registration retained; onboarding not confirmed: ${(error as Error).message}; do not repeat recover-agent. After inspecting delivery evidence, use team onboard ${label} only if resending is warranted`);
  }
}

async function onboardMember(stateFile: string, state: State, member: Member) {
  if (member.status !== 'active' || !member.chatId || !member.replyToken || member.onboarding !== 'pending') {
    throw new Error('onboard requires an active reply-enabled import with unconfirmed onboarding');
  }
  const receipt = await sendMessage(stateFile, state, member,
    `Responsibility: ${member.description}\n\n${reportingInstructions(state, member)}\n\nKeep your current task and settings; these instructions establish reporting to the manager.`);
  member.lastTurnId = receipt.turnId;
  member.onboarding = 'accepted';
  member.updatedAt = new Date().toISOString();
  try {
    await save(stateFile, state);
  } catch {
    throw new Error('reply instructions accepted and journaled, but roster update failed; do not resend');
  }
  console.log(`Reply instructions accepted for ${member.label} (${receipt.delivery}).`);
}

async function recover(stateFile: string, state: State, member: Member) {
  if (!isUnresolved(member)) throw new Error('recover requires an unresolved member');
  const result = await json(state, ['chats', '--filter', `parent:${state.chatId} tag:${member.tag}`, '--limit', '2']);
  if (result.page?.hasMore !== false || !Array.isArray(result.chats) || result.chats.length !== 1) {
    throw new Error('recovery requires exactly one matching child; inspect Garcon before any retry; reservation retained');
  }
  const child = result.chats[0];
  if (child.parentChatId !== state.chatId || child.parentRelation !== 'delegation'
    || !child.tags?.includes(member.tag) || !idPattern.test(child.chatId)) {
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

async function removeAgent(stateFile: string, state: State, member: Member, allowUnresolved: boolean) {
  const unresolved = isUnresolved(member);
  if (allowUnresolved && !unresolved && !member.oneShot && member.onboarding !== 'pending') {
    throw new Error('--unresolved applies only to unresolved launches or unconfirmed onboarding');
  }

  const label = member.label;
  let message: string;
  if (unresolved) {
    if (!allowUnresolved) throw new Error('recover the unresolved start first, or explicitly remove-agent --unresolved without claiming completion');
    const result = await json(state, ['chats', '--filter', `parent:${state.chatId} tag:${member.tag}`, '--limit', '2']);
    if (result.page?.hasMore !== false || !Array.isArray(result.chats) || result.chats.length) {
      throw new Error('matching work exists or lookup is uncertain; recover it before removal');
    }
    member.retirementReason = 'unresolved';
    message = `Removed unresolved launch ${label} locally only. Work may still appear; label/tag retained under roster --all. Use recover later, never relaunch.`;
  } else if (member.status === 'retired') {
    console.log(`Already removed: ${label}`);
    return;
  } else if (member.onboarding === 'pending') {
    if (!allowUnresolved) throw new Error('onboarding is unconfirmed; inspect delivery evidence before team onboard, or explicitly remove-agent --unresolved');
    message = `Removed ${label} locally with unconfirmed onboarding. Replies disabled; delivery and work may still occur. Restore with recover-agent using the same label, not team recover.`;
  } else if (member.status === 'rejected') {
    message = `Removed rejected start: ${label}. No chat was accepted.`;
  } else if (member.oneShot) {
    const run = await readOneShot(stateFile, member);
    const observation = await observeOneShot(stateFile, member, run);
    if (observation === 'busy') throw new Error('one-shot agent is busy; wait-agent before removal');
    if (observation === 'unresolved' && !allowUnresolved) throw unresolvedOneShot(stateFile, member);
    if (observation === 'settled' && allowUnresolved) throw new Error('--unresolved requires an unresolved one-shot outcome');
    if (observation === 'unresolved') member.retirementReason = 'unresolved';
    message = observation === 'unresolved'
      ? `Removed ${label} locally with unresolved execution. Progress replies disabled; work and final delivery may still occur. Inspect ${oneShotDir(stateFile, member)}; label permanently reserved, never blindly restart work.`
      : `Removed ${label}. One-shot result and label retained.`;
  } else {
    if (!member.chatId) throw new Error('recover the unresolved start before removing it');
    const observation = await run(state, ['status', member.chatId, '--messages', '0', '--json']);
    if (observation.code !== 0) {
      const result = await json(state, ['chats', '--filter', `id:${member.chatId}`, '--limit', '1']);
      if (result.page?.hasMore !== false || !Array.isArray(result.chats) || result.chats.length) {
        throw new Error('member status unavailable and absence is not confirmed; removal refused');
      }
      member.retirementReason = 'missing-chat';
    } else {
      const status = JSON.parse(observation.output);
      if (status.chat?.id !== member.chatId || status.processingPhase !== null
        || !Array.isArray(status.control?.queue?.entries) || status.control.queue.entries.length
        || status.control.queue.steeringEntryId || status.control.queue.pause) {
        throw new Error('member is busy, queued, paused, or status is uncertain; resolve work before removal');
      }
    }
    message = `Removed ${label}. ${member.retirementReason === 'missing-chat' ? 'Chat no longer exists; local record retained.' : 'Chat and transcript retained.'}`;
  }
  member.status = 'retired';
  member.updatedAt = new Date().toISOString();
  await save(stateFile, state);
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
      spec: { type: 'string' }, 'prompt-file': { type: 'string' },
      'omit-common': { type: 'boolean' }, 'include-common': { type: 'boolean' },
      'one-shot': { type: 'boolean' }, persistent: { type: 'boolean' }, 'timeout-ms': { type: 'string' },
      all: { type: 'boolean' }, json: { type: 'boolean' }, unresolved: { type: 'boolean' },
    } });
    if (values.help) {
      console.log(help);
      return;
    }
    if (argv[0] === '--state' && values.state !== argv[1]) {
      throw new Error('this launcher is state-bound; --state overrides are not allowed');
    }
    const [action, target] = positionals;
    const allowed: Record<string, string[]> = {
      init: ['config-dir', 'runtime', 'garcon-path'],
      'add-agent': ['description', 'profile', 'stdin', 'enable-reply', 'disable-reply'],
      'recover-agent': ['description', 'from', 'enable-reply', 'disable-reply'], 'remove-agent': ['unresolved'],
      'add-profile': ['spec', 'prompt-file', 'stdin', 'omit-common', 'include-common', 'enable-reply', 'disable-reply', 'one-shot', 'persistent'],
      'modify-profile': ['spec', 'prompt-file', 'stdin', 'omit-common', 'include-common', 'enable-reply', 'disable-reply', 'one-shot', 'persistent'],
      'remove-profile': [],
      message: ['stdin'], reply: ['stdin'], onboard: [],
      status: [], export: [], wait: [],
      'wait-agent': ['timeout-ms'],
      roster: ['all', 'json'], describe: ['description'], recover: [], profiles: [],
    };
    if (!Object.hasOwn(allowed, action)) throw new Error(help);
    const takesTarget = !['roster', 'profiles'].includes(action);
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
      if (action === 'modify-profile' && !values.stdin && values['prompt-file'] === undefined
        && values.spec === undefined && reply === undefined && omitCommon === undefined && oneShot === undefined) {
        throw new Error('modify-profile requires at least one change');
      }
    }
    if (['add-agent', 'recover-agent', 'describe'].includes(action) && !values.description) throw new Error('--description is required');
    const description = values.description ? brief(values.description) : undefined;
    if (['add-agent', 'message', 'reply'].includes(action) && !values.stdin) throw new Error('--stdin is required');
    if (action === 'recover-agent') chatId(values.from!);
    if (action === 'init') chatId(target);
    else if (action === 'add-agent') agentLabel(target);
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
    if (action === 'reply') {
      // Replies write only their own delivery journal, never the roster. A child may
      // reply before add-agent has received acceptance and released the roster lock.
      const state = await loadState(stateFile);
      const member = state.members.find(m => m.replyToken === target);
      if (!member || !['active', 'pending'].includes(member.status)) {
        throw new Error('reply launcher is disabled or no longer belongs to an active agent');
      }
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
          console.log(`${member.label}\t${status}\t${replies}${onboarding}\t${member.profile ?? '(existing)'}${member.oneShot ? '\tone-shot' : ''}\t${member.description}`);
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
        console.log(`${label}${label === config.defaultProfile ? ' (default)' : ''}\t${profile.spec}\t${profile.prompt ?? `file: ${profile['prompt-file']}`}${omission}${replies}${mode}`);
      }
      return;
    }
    if (action === 'add-agent') {
      await startMember(stateFile, state, target, description!, values.profile, await Bun.stdin.text(), reply);
      return;
    }
    if (action === 'recover-agent') {
      await recoverAgent(stateFile, state, target, values.from!, description!, reply ?? true);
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
      await recover(stateFile, state, member);
    } else if (action === 'remove-agent') {
      await removeAgent(stateFile, state, member, values.unresolved ?? false);
    }
  } catch (error) {
    console.error(`garcon-manager: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}

if (import.meta.main) await main(process.argv.slice(2));
