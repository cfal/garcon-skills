import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import path from 'node:path';
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { parseConfig } from '../lib/config.ts';

const sourceSkill = path.resolve(import.meta.dir, '..');
let setup: string;
let skill: string;
const leadId = '1794685278640000';
let root: string;
let configDir: string;
let teamDir: string;
let settings: any;
let env: Record<string, string | undefined>;

async function execute(args: string[], input?: string) {
  const child = Bun.spawn(args, { env, cwd: root, stdin: input === undefined ? 'ignore' : new Blob([input]), stdout: 'pipe', stderr: 'pipe' });
  const out = new Response(child.stdout).text();
  const err = new Response(child.stderr).text();
  return { code: await child.exited, out: await out, err: await err };
}

async function mock() { await writeFile(path.join(root, 'mock.json'), JSON.stringify(settings)); }
async function init(id = leadId, extra: string[] = []) {
  return execute([process.execPath, setup, id, '--config-dir', configDir, ...extra]);
}
async function team(...args: string[]) { return execute([path.join(teamDir, 'team'), ...args]); }
async function add(label = 'builder', args: string[] = [], input = 'Implement only the assigned module.') {
  return execute([path.join(teamDir, 'add-agent'), label, '--description', 'Own module and tests', '--stdin', ...args], input);
}
async function register(id = '1794685278640003', description = 'Own existing work', label = 'existing', args = ['--disable-reply']) {
  return execute([path.join(teamDir, 'add-existing'), label, '--from', id, '--description', description, ...args]);
}
async function fork(label = 'branch', args = ['--from', '1794685278640003'], input?: string) {
  return execute([path.join(teamDir, 'fork-agent'), label, '--description', 'Own the independent review',
    ...args, ...(input === undefined ? [] : ['--stdin'])], input);
}
async function state() { return JSON.parse(await readFile(path.join(teamDir, 'state.json'), 'utf8')); }
async function managerConfig() { return parseConfig(await readFile(path.join(teamDir, 'garcon-manager.conf'), 'utf8')); }
async function calls() {
  return (await readFile(path.join(root, 'calls.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
}

async function message(label = 'builder', body = 'Check compatibility.') {
  return execute([path.join(teamDir, 'team'), 'message', label, '--stdin'], body);
}

async function replyFile(label = 'builder') {
  const member = (await state()).members.find((m: any) => m.label === label);
  return path.join(configDir, 'garcon-manager', 'replies', member.replyToken, 'reply');
}

async function deliveries() {
  const dir = path.join(teamDir, 'messages');
  const records = [];
  for (const file of await readdir(dir)) records.push(JSON.parse(await readFile(path.join(dir, file), 'utf8')));
  return records;
}

beforeEach(async () => {
  const temporary = path.join(process.env.HOME!, 'tmp');
  await mkdir(temporary, { recursive: true });
  root = await mkdtemp(path.join(temporary, "manager test's-"));
  skill = path.join(root, 'skill');
  await cp(sourceSkill, skill, { recursive: true });
  setup = path.join(skill, 'garcon-manager-setup');
  configDir = path.join(root, 'config');
  teamDir = path.join(configDir, 'garcon-manager', leadId);
  await mkdir(path.join(root, 'repo', 'cli'), { recursive: true });
  await copyFile(path.join(import.meta.dir, 'fake-cli.ts'), path.join(root, 'repo', 'cli', 'main.ts'));
  settings = { parent: { id: leadId, agentId: 'codex', model: 'parent-model', apiProviderId: 'provider-id',
    modelEndpointId: 'endpoint-id', modelProtocol: 'openai-compatible', thinkingMode: 'xhigh', permissionMode: 'acceptEdits',
    projectPath: '/workspace/project', executorId: 'executor-1' } };
  env = { ...process.env, MANAGER_TEST_ROOT: root, GARCON_RUNTIME: 'executor' };
  await mock();
  const result = await init(leadId, ['--garcon-path', path.join(root, 'repo')]);
  expect(result.code).toBe(0);
});

afterEach(async () => {
  // A failed assertion must not leave a detached fixture worker behind.
  await writeFile(path.join(root, 'release-native'), '');
  const saved = await state().catch(() => ({ members: [] }));
  for (const member of saved.members.filter((m: any) => m.oneShot)) {
    const file = path.join(path.dirname(teamDir), 'runs', member.oneShot, 'run.json');
    let run: any;
    for (let attempt = 0; attempt < 300; attempt++) {
      run = JSON.parse(await readFile(file, 'utf8'));
      if (run.callback !== 'pending') break;
      await Bun.sleep(10);
    }
    if (run.callback === 'pending' && run.pid) {
      try { process.kill(-run.pid, 'SIGKILL'); } catch {}
    }
  }
  await rm(root, { recursive: true, force: true });
});

describe('chat-scoped lifecycle', () => {
  test.each(['explicit', 'inherited', 'default'])('persistent Antigravity %s uses Garcon, not a launcher-host binary', async selection => {
    Object.assign(settings.parent, { agentId: 'antigravity', model: selection === 'default' ? '' : 'gemini-3.1-pro-high',
      apiProviderId: null, modelEndpointId: null, modelProtocol: null, thinkingMode: 'none' });
    env.GARCON_ANTIGRAVITY_BINARY = path.join(root, 'missing-binary');
    await mock();
    if (selection === 'explicit') expect((await team('modify-profile', 'default', '--spec', 'agy:gemini-3.1-pro-low:default')).code).toBe(0);
    expect((await add()).code).toBe(0);
    const model = selection === 'default' ? 'default' : selection === 'explicit' ? 'gemini-3.1-pro-low' : settings.parent.model;
    expect((await state()).members[0].spec).toEqual({ agent: 'antigravity', model });
    const { args } = (await calls()).find(c => c.command === 'start-async');
    expect(args.slice(args.indexOf('--agent'), args.indexOf('--agent') + 4)).toEqual(['--agent', 'antigravity', '--model', model]);
    expect(args).not.toContain('--reasoning-effort');
  });

  test('setup prints a complete packet, preserves private state, and regenerates launchers', async () => {
    const result = await init();
    expect(result.out).toContain('GARCON-MANAGER INSTRUCTIONS BEGIN');
    expect(result.out).toContain('GARCON-MANAGER INSTRUCTIONS END');
    expect((await stat(teamDir)).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(teamDir, 'state.json'))).mode & 0o777).toBe(0o600);
    expect((await stat(path.join(teamDir, 'team'))).mode & 0o777).toBe(0o700);
    for (const launcher of ['add-agent', 'add-existing', 'fork-agent', 'remove-agent']) {
      expect((await stat(path.join(teamDir, launcher))).mode & 0o777).toBe(0o700);
      expect(result.out).toContain(`${launcher}: ${path.join(teamDir, launcher)}`);
    }
    expect((await team('roster')).out).toContain('Roster empty');
    expect((await calls()).some(c => c.command === 'start-async')).toBe(false);
    expect((await init(leadId, ['--runtime', 'controller'])).code).not.toBe(0);
  });

  test('setup removes obsolete launchers without changing roster state', async () => {
    await add();
    const saved = await state();
    const legacy = ['add-headcount', 'recover-agent'].map(file => path.join(teamDir, file));
    for (const file of legacy) await writeFile(file, 'obsolete launcher');
    expect((await init()).code).toBe(0);
    for (const file of legacy) expect(await stat(file).then(() => true, () => false)).toBe(false);
    expect((await team('recover-agent', 'old', '--from', '1794685278640003', '--description', 'Old command')).code).not.toBe(0);
    expect(await state()).toEqual(saved);
  });

  test('registering a busy cross-executor chat sets its parent without launching or messaging', async () => {
    settings.busy = true;
    settings.memberChat = { model: null, projectPath: '/different/project', executorId: 'another-executor' };
    await mock();
    await writeFile(path.join(teamDir, 'garcon-manager.conf'), 'invalid config');
    await rm(path.join(skill, 'prompts', 'COMMON.md'));
    const before = (await calls()).length;
    const result = await register();
    expect(result.code).toBe(0);
    expect(result.out).toContain('No prompt sent');
    const member = (await state()).members[0];
    expect(member).toMatchObject({ label: 'existing', chatId: '1794685278640003',
      description: 'Own existing work', status: 'active' });
    for (const key of ['profile', 'spec', 'context', 'tag', 'initialTurnId', 'acceptance']) {
      expect(member[key]).toBeUndefined();
    }
    const requests = (await calls()).slice(before);
    expect(requests).toHaveLength(3);
    expect(requests[0].args).toEqual(['--config-dir', configDir, '--runtime', 'executor',
      'status', member.chatId, '--messages', '0', '--json']);
    expect(requests[1].args).toEqual(['--config-dir', configDir, '--runtime', 'executor',
      'chats', '--filter', `id:${leadId}|${member.chatId}`, '--limit', '2', '--json']);
    expect(requests[2].args).toEqual(['--config-dir', configDir, '--runtime', 'executor',
      'set-parent', member.chatId, leadId, '--json']);
    expect(JSON.parse(await readFile(path.join(root, 'parents.json'), 'utf8'))[member.chatId])
      .toEqual({ chatId: leadId, relation: 'delegation' });
    expect((await team('roster')).out).toContain('\t(existing)\tOwn existing work');
    expect((await init()).code).not.toBe(0);
    expect((await team('describe', member.label, '--description', 'Own follow-up')).code).toBe(0);
    expect((await team('remove-agent', member.label)).code).not.toBe(0);
    settings.busy = false;
    await mock();
    expect((await execute([path.join(teamDir, 'remove-agent'), member.label])).code).toBe(0);
    expect(JSON.parse((await team('roster', '--json')).out).members).toHaveLength(0);
    expect((await team('roster', '--all')).out).toContain('\tremoved\t');
    expect((await calls()).slice(before + 3).filter(c => !['status', '--version'].includes(c.command))
      .map(c => c.args.slice(4))).toEqual([['archive', member.chatId, '--json']]);
    expect(JSON.parse(await readFile(path.join(root, 'parents.json'), 'utf8'))[member.chatId].chatId).toBe(leadId);
  });

  test.each([
    [false, true, true], [true, true, false], [true, false, false], [false, false, false],
  ])('registration when manager archived=%j and agent archived=%j unarchives=%j', async (manager, agent, unarchive) => {
    const target = '1794685278640003';
    settings.archives = { [leadId]: manager, [target]: agent };
    await mock();
    expect((await register(target, undefined, 'existing', [])).code).toBe(0);
    const mutations = (await calls()).filter(c => ['archive', 'unarchive', 'set-parent', 'resume-async'].includes(c.command));
    expect(mutations.map(c => c.command)).toEqual(['set-parent', ...(unarchive ? ['unarchive'] : []), 'resume-async']);
    if (unarchive) expect(mutations[1].args.slice(4)).toEqual(['unarchive', target, '--json']);
  });

  test('missing or malformed archive metadata prevents registration before changing parentage', async () => {
    const manager = { chatId: leadId, isArchived: false };
    const agent = { chatId: '1794685278640003', isArchived: true };
    for (const chats of [[agent], [manager], [agent, agent], [agent, { ...manager, isArchived: 0 }],
      [manager, { ...agent, isArchived: 'true' }]]) {
      settings.catalogPages = { 0: { chats, page: { hasMore: false } } };
      await mock();
      expect((await register()).err).toContain('archive state unavailable');
    }
    expect((await state()).members).toHaveLength(0);
    expect((await calls()).some(c => ['set-parent', 'unarchive'].includes(c.command))).toBe(false);
  });

  test('unconfirmed unarchive keeps the removed record and prevents onboarding until explicit restoration', async () => {
    expect((await register()).code).toBe(0);
    expect((await team('remove-agent', 'existing')).code).toBe(0);
    const removed = await state();
    settings.archiveResponse = { isArchived: true };
    await mock();
    const result = await register(undefined, undefined, 'existing', []);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain('delegation parent set, but unarchive not confirmed');
    expect(await state()).toEqual(removed);
    expect((await calls()).some(c => c.command === 'resume-async')).toBe(false);
    delete settings.archiveResponse;
    await mock();
    expect((await register(undefined, undefined, 'existing', [])).code).toBe(0);
    expect((await calls()).filter(c => c.command === 'unarchive')).toHaveLength(1);
    expect((await calls()).filter(c => c.command === 'resume-async')).toHaveLength(1);
  });

  test.each([null, { chatId: leadId, relation: 'delegation' }, { chatId: '1794685278640009', relation: 'delegation' }])
  ('registration sets or replaces delegation parent %j before saving membership', async previous => {
    settings.existingParent = previous;
    await mock();
    const before = await state();
    expect((await register()).code).toBe(0);
    expect(JSON.parse(await readFile(path.join(root, 'set-parent-state.json'), 'utf8'))).toEqual(before);
    expect(JSON.parse(await readFile(path.join(root, 'parents.json'), 'utf8'))['1794685278640003'])
      .toEqual({ chatId: leadId, relation: 'delegation' });
    expect((await state()).members[0]).toMatchObject({ label: 'existing', status: 'active' });
  });

  test.each([['fork', true], ['fork', false], ['handoff', true], ['handoff', false]] as const)
  ('registration and restoration preserve %s lineage with replies=%s', async (kind, replies) => {
    settings.lineage = { sourceChatId: leadId, kind, transcriptViewId: 'source-view', ordinal: 7 };
    settings.existingParent = { chatId: '1794685278640009', relation: 'delegation' };
    settings.catalogChats = [{ chatId: '1794685278640003', parentChatId: '1794685278640009',
      lineage: settings.lineage, tags: [] }];
    await mock();
    const result = await register(undefined, undefined, 'existing', replies ? [] : ['--disable-reply']);
    expect(result.code).toBe(0);
    expect((await state()).members[0]).toMatchObject({ status: 'active', chatId: '1794685278640003' });
    expect((await calls()).filter(c => c.command === 'resume-async')).toHaveLength(replies ? 1 : 0);
    expect((await team('remove-agent', 'existing')).code).toBe(0);
    const discovered = await team('discover', '--json');
    expect(discovered.code).toBe(0);
    expect(JSON.parse(discovered.out).chats[0]).toMatchObject({
      chatId: '1794685278640003', isArchived: true, lineage: settings.lineage, rosterStatus: 'removed', labels: ['existing'],
    });
    expect((await register(undefined, 'Restored work', 'existing', replies ? [] : ['--disable-reply'])).code).toBe(0);
    expect((await state()).members).toHaveLength(1);
    expect((await calls()).filter(c => c.command === 'set-parent')).toHaveLength(2);
    expect((await calls()).filter(c => c.command === 'unarchive')).toHaveLength(1);
    expect((await calls()).filter(c => c.command === 'start-async')).toHaveLength(0);
  });

  test.each(['CHAT_PARENT_CYCLE', 'PARENT_CHAT_NOT_FOUND', 'CHAT_PARENT_SAVE_FAILED'])
  ('registration surfaces %s and never proceeds to onboarding', async error => {
    settings.parentError = error;
    settings.archives = { '1794685278640003': true };
    await mock();
    const before = await state();
    const result = await register(undefined, undefined, 'existing', []);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain(error);
    expect(await state()).toEqual(before);
    expect((await calls()).filter(c => c.command === 'set-parent')).toHaveLength(1);
    expect((await calls()).filter(c => ['start-async', 'resume-async', 'unarchive'].includes(c.command))).toHaveLength(0);
  });

  test.each([
    { parentOutput: 'lost response' }, { parentOutput: '', parentExit: 0 },
    { parentResponse: { success: false } }, { parentResponse: { chatId: leadId } },
    { parentResponse: { parentChatId: null } }, { parentResponse: { parentChatId: '1794685278640009' } },
    { parentOutput: JSON.stringify({ success: true, chatId: '1794685278640003', changed: true }), parentExit: 0 },
    { parentResponse: { parentChat: null } }, { parentResponse: { changed: 'yes' } },
    { parentResponse: { parentChat: { chatId: '1794685278640009', relation: 'delegation' } } },
    { parentResponse: { parentChat: { chatId: leadId, relation: 'fork' } } }, { parentExit: 3 },
    { schemaVersion: 1, parentResponse: { parentChat: null } },
    { schemaVersion: 1, parentResponse: { parentChat: { chatId: '1794685278640009', relation: 'delegation' } } },
    { schemaVersion: 1, parentResponse: { parentChat: { chatId: leadId, relation: 'fork' } } },
  ])('unconfirmed parent updates do not reserve or onboard: %j', async failure => {
    Object.assign(settings, failure);
    await mock();
    const before = await state();
    const result = await register(undefined, undefined, 'existing', []);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain('delegation parent not confirmed');
    expect(result.err).toContain('Inspect the chat parent');
    expect(await state()).toEqual(before);
    expect((await calls()).filter(c => c.command === 'set-parent')).toHaveLength(1);
    expect((await calls()).filter(c => c.command === 'resume-async')).toHaveLength(0);
    expect(JSON.parse(await readFile(path.join(root, 'parents.json'), 'utf8'))['1794685278640003'].chatId).toBe(leadId);
  });

  test('retrying an unconfirmed parent setter registers once without duplicate onboarding', async () => {
    settings.parentOutput = 'lost response';
    await mock();
    expect((await register(undefined, undefined, 'existing', [])).code).not.toBe(0);
    expect((await state()).members).toHaveLength(0);
    const replies = path.join(path.dirname(teamDir), 'replies');
    const [token] = await readdir(replies);
    expect((await execute([path.join(replies, token, 'reply'), '--stdin'], 'Unregistered report')).code).not.toBe(0);
    delete settings.parentOutput;
    await mock();
    expect((await register(undefined, undefined, 'existing', [])).code).toBe(0);
    expect((await state()).members).toHaveLength(1);
    expect((await calls()).filter(c => c.command === 'set-parent')).toHaveLength(2);
    expect((await calls()).filter(c => c.command === 'resume-async')).toHaveLength(1);
  });

  test.each([false, true])('local save failure reports confirmed parentage and unarchive=%j without onboarding', async archived => {
    settings.parentBlockSave = true;
    settings.archives = { '1794685278640003': archived };
    await mock();
    const before = await state();
    try {
      const result = await register(undefined, undefined, 'existing', []);
      expect(result.code).not.toBe(0);
      expect(result.err).toContain(`delegation parent set${archived ? ' and chat unarchived' : ''}, but local registration could not be saved`);
      expect(result.err).toContain('no prompt sent');
      expect(result.out).not.toContain('Registered');
      expect(JSON.parse(await readFile(path.join(teamDir, 'state.json.before-set-parent'), 'utf8'))).toEqual(before);
      expect(JSON.parse(await readFile(path.join(root, 'parents.json'), 'utf8'))['1794685278640003'].chatId).toBe(leadId);
      expect((await calls()).filter(c => c.command === 'set-parent')).toHaveLength(1);
      expect((await calls()).filter(c => c.command === 'resume-async')).toHaveLength(0);
    } finally {
      await rm(path.join(teamDir, 'state.json'), { recursive: true, force: true });
      await rename(path.join(teamDir, 'state.json.before-set-parent'), path.join(teamDir, 'state.json'));
    }
  });

  test('reply-launcher preparation fails before any parent update', async () => {
    const outside = path.join(root, 'outside');
    await mkdir(outside);
    await symlink(outside, path.join(path.dirname(teamDir), 'replies'));
    const before = await state();
    expect((await register(undefined, undefined, 'existing', [])).code).not.toBe(0);
    expect((await calls()).filter(c => c.command === 'set-parent')).toHaveLength(0);
    expect(await state()).toEqual(before);
    expect(await readdir(outside)).toEqual([]);
  });

  test('restoration replaces another manager and parent failures preserve the removed record', async () => {
    expect((await register()).code).toBe(0);
    expect((await team('remove-agent', 'existing')).code).toBe(0);
    const removed = await state();
    await writeFile(path.join(root, 'parents.json'), JSON.stringify({
      '1794685278640003': { chatId: '1794685278640009', relation: 'delegation' },
    }));
    settings.parentError = 'CHAT_PARENT_SAVE_FAILED';
    await mock();
    expect((await register(undefined, 'Resume work')).code).not.toBe(0);
    expect(await state()).toEqual(removed);
    delete settings.parentError;
    await mock();
    expect((await register(undefined, 'Resume work')).code).toBe(0);
    expect((await state()).members[0]).toMatchObject({ label: 'existing', status: 'active', description: 'Resume work' });
    expect(JSON.parse(await readFile(path.join(root, 'parents.json'), 'utf8'))['1794685278640003'].chatId).toBe(leadId);
  });

  test('registration rejects duplicate chats and restores removed entries without losing history', async () => {
    expect((await register()).code).toBe(0);
    const original = (await state()).members[0];
    const before = await calls();
    expect((await register()).code).not.toBe(0);
    expect(await calls()).toEqual(before);
    expect((await team('remove-agent', original.label)).code).toBe(0);
    expect((await register(original.chatId, '  Resume ownership  ', original.label)).code).toBe(0);
    expect((await state()).members).toHaveLength(1);
    expect((await state()).members[0]).toMatchObject({ ...original, description: 'Resume ownership', updatedAt: expect.any(String) });
    await add('builder');
    const launched = (await state()).members[1];
    expect((await register(launched.chatId)).code).not.toBe(0);
    settings.missing = true;
    await mock();
    expect((await team('remove-agent', 'builder')).code).toBe(0);
    expect((await state()).members[1].retirementReason).toBe('missing-chat');
    settings.missing = false;
    await mock();
    expect((await register(launched.chatId, 'New assignment', 'builder')).code).toBe(0);
    const restored = (await state()).members[1];
    const { replyToken, ...launchHistory } = launched;
    expect(restored).toMatchObject({ ...launchHistory, description: 'New assignment', updatedAt: expect.any(String) });
    expect(restored.replyToken).toBeUndefined();
    expect(restored.retirementReason).toBeUndefined();
    expect((await state()).members).toHaveLength(2);
  });

  test('registration refuses invalid targets and descriptions before calling Garcon', async () => {
    const before = await calls();
    for (const id of ['not-a-chat', '123', leadId]) expect((await register(id)).code).not.toBe(0);
    for (const description of ['', ' ', 'a\nb', 'a'.repeat(241)]) expect((await register(undefined, description)).code).not.toBe(0);
    expect((await team('add-existing', '1794685278640003')).code).not.toBe(0);
    expect((await team('add-existing', '1794685278640003', '--description', 'Work', '--profile', 'default')).code).not.toBe(0);
    expect((await state()).members).toHaveLength(0);
    expect(await calls()).toEqual(before);
  });

  test.each(['missing', 'offline', 'identity', 'tags'])('registration refuses %s status without reserving an entry', async failure => {
    if (failure === 'missing') settings.missing = true;
    if (failure === 'offline') settings.offline = true;
    if (failure === 'identity') settings.memberChat = { id: leadId };
    if (failure === 'tags') settings.memberChat = { tags: null };
    await mock();
    const before = await readFile(path.join(teamDir, 'state.json'), 'utf8');
    expect((await register()).code).not.toBe(0);
    expect(await readFile(path.join(teamDir, 'state.json'), 'utf8')).toBe(before);
  });

  test('registration cannot overwrite a label reservation or bypass uncertain-start recovery', async () => {
    settings.mode = 'lost';
    await mock();
    await add('existing');
    expect((await register()).code).not.toBe(0);
    const childId = '1794685278640001';
    expect((await register(childId, 'Work', 'another')).err).toContain('use team recover existing');
    expect((await state()).members).toHaveLength(1);
    expect((await team('recover', 'existing')).code).toBe(0);
    expect((await state()).members[0].chatId).toBe(childId);
  });

  test('uncertain-start recovery refuses to duplicate an independently registered chat', async () => {
    settings.mode = 'lost';
    settings.memberChat = { tags: [] };
    await mock();
    await add();
    expect((await register('1794685278640001')).code).toBe(0);
    const before = await state();
    expect((await team('recover', 'builder')).err).toContain('already recorded');
    expect(await state()).toEqual(before);
    expect(before.members[0].status).toBe('pending');
  });

  test('identical explicit setup selectors are idempotent and auto preserves the pinned role', async () => {
    expect((await init(leadId, ['--garcon-path', path.join(root, 'repo'), '--runtime', 'auto'])).code).toBe(0);
    expect((await state()).runtime).toBe('executor');
    const other = path.join(root, 'other');
    await mkdir(path.join(other, 'cli'), { recursive: true });
    await copyFile(path.join(root, 'repo', 'cli', 'main.ts'), path.join(other, 'cli', 'main.ts'));
    expect((await init(leadId, ['--garcon-path', other])).code).not.toBe(0);
  });

  test('discovery skips non-file and dangling candidates before main.ts', async () => {
    await mkdir(path.join(root, 'repo', 'cli', 'main'));
    expect((await init(leadId, ['--garcon-path', path.join(root, 'repo')])).code).toBe(0);
    await rm(path.join(root, 'repo', 'cli', 'main'), { recursive: true });
    await symlink('main', path.join(root, 'repo', 'cli', 'main'));
    expect((await init(leadId, ['--garcon-path', path.join(root, 'repo')])).code).toBe(0);
    await symlink(path.join(root, 'repo'), path.join(root, 'repo-link'));
    expect((await init(leadId, ['--garcon-path', path.join(root, 'repo-link')])).code).toBe(0);
    const saved = await state();
    saved.cli[0] = '/no-longer-installed/bun';
    await writeFile(path.join(teamDir, 'state.json'), JSON.stringify(saved));
    expect((await init(leadId, ['--garcon-path', path.join(root, 'repo')])).code).toBe(0);
    expect((await state()).cli[0]).toBe(process.execPath);
    await rm(path.join(root, 'repo', 'cli', 'main'), { recursive: true });
    await symlink('absent', path.join(root, 'repo', 'cli', 'main'));
    expect((await init(leadId, ['--garcon-path', path.join(root, 'repo')])).code).toBe(0);
  });

  test('new hires inherit current lead selection, exact routing, project and permissions', async () => {
    settings.parent.model = 'changed-after-init';
    settings.parent.thinkingMode = 'ultra';
    await mock();
    expect((await add()).code).toBe(0);
    const start = (await calls()).find(c => c.command === 'start-async');
    const args = start.args;
    for (const pair of [
      ['--parent', leadId], ['--agent', 'codex'], ['--model', 'changed-after-init'],
      ['--provider', 'provider-id'], ['--endpoint', 'endpoint-id'], ['--reasoning-effort', 'ultra'],
      ['--permissions', 'acceptEdits'], ['--cwd', '/workspace/project'], ['--executor', 'executor-1'],
    ]) expect(args[args.indexOf(pair[0]) + 1]).toBe(pair[1]);
    expect(args).toContain('--no-preamble');
    expect(start.input).toContain('Own the assigned work.');
    expect(start.input).toContain('Implement only the assigned module.');
    expect(start.input).toContain(' --stdin with plain message text on stdin.');
    expect(start.input).not.toContain(leadId);
    expect(start.input).not.toContain('garcon-send-message');
    expect(start.input.toLowerCase()).not.toContain('headcount');
    expect(start.input).not.toContain('Team label:');
    expect(start.input).not.toContain("copy of the manager's transcript");
    expect((await state()).members[0]).toMatchObject({ status: 'active', chatId: '1794685278640001', initialTurnId: 'turn-accepted' });
    expect((await state()).members[0].context).toEqual({ projectPath: '/workspace/project', executor: 'executor-1', permissions: 'acceptEdits' });
    expect((await state()).members[0].acceptance.receipt.clientRequestId).toBe('request-1');
  });

  test('named profiles load skill-relative prompt files literally without rewriting defaults', async () => {
    const configPath = path.join(teamDir, 'garcon-manager.conf');
    const config = `[profile:default]\nspec=inherit\nprompt=Default prompt\n[spec-alias]\nreviewer=claude:review-model\n[profile:review]\nspec=reviewer:high\nprompt-file=./prompts/custom-review.md\n`;
    await writeFile(configPath, config);
    await writeFile(path.join(skill, 'prompts', 'custom-review.md'), 'Read-only review.\nLiteral $(touch do-not-run).');
    expect((await add('reviewer', ['--profile', 'review'])).code).toBe(0);
    const start = (await calls()).find(c => c.command === 'start-async');
    expect(start.args[start.args.indexOf('--agent') + 1]).toBe('claude');
    expect(start.args).not.toContain('--provider');
    expect(start.args).not.toContain('--endpoint');
    const common = (await readFile(path.join(skill, 'prompts', 'COMMON.md'), 'utf8')).trim();
    expect(start.input).toStartWith(`${common}\n\nRead-only review.\nLiteral $(touch do-not-run).`);
    expect(await readFile(configPath, 'utf8')).toBe(config);
    expect((await team('profiles')).out).toContain('reviewer:high');
  });

  test.each(['find', 'report', 'review', 'architect', 'implement'])('bundled %s profile inherits specs and follows the common prompt', async profile => {
    expect((await add(profile, ['--profile', profile])).code).toBe(0);
    const start = (await calls()).find(c => c.command === 'start-async');
    const common = (await readFile(path.join(skill, 'prompts', 'COMMON.md'), 'utf8')).trim();
    const role = (await readFile(path.join(skill, 'prompts', profile.toUpperCase() + '.md'), 'utf8')).trim();
    expect(start.input).toStartWith(`${common}\n\n${role}\n\nResponsibility:`);
    expect(start.input.toLowerCase()).not.toContain('headcount');
    expect(start.input).not.toContain('Team label:');
    expect(start.input).not.toContain('Garcon CLI launcher:');
    expect(start.input).not.toContain(leadId);
    expect((await state()).members[0].spec.model).toBe('parent-model');
  });

  test('inline profile prompts also follow the common prompt by default', async () => {
    expect((await add()).code).toBe(0);
    const common = (await readFile(path.join(skill, 'prompts', 'COMMON.md'), 'utf8')).trim();
    const start = (await calls()).find(c => c.command === 'start-async');
    expect(start.input).toStartWith(common + '\n\nOwn the assigned work.');
  });

  test.each(['inline', 'file'])('omit-common skips the prefix for %s profiles but retains reporting and assignment', async kind => {
    const prompt = 'Handle this specific assignment.';
    await writeFile(path.join(skill, 'prompts', 'custom.md'), prompt);
    const source = kind === 'inline' ? `prompt=${prompt}` : 'prompt-file=prompts/custom.md';
    await writeFile(path.join(teamDir, 'garcon-manager.conf'),
      `[profile:default]\nspec=inherit\nprompt=Default prompt.\n[profile:custom]\nspec=inherit\n${source}\nomit-common=true\n`);
    expect((await add('custom', ['--profile', 'custom'])).code).toBe(0);
    const start = (await calls()).find(c => c.command === 'start-async');
    const common = (await readFile(path.join(skill, 'prompts', 'COMMON.md'), 'utf8')).trim();
    expect(start.input).toStartWith(`${prompt}\n\nResponsibility:`);
    expect(start.input).not.toContain(common);
    expect(start.input).toContain(' --stdin with plain message text on stdin.');
    expect(start.input).toContain('Report completion, checks, and blockers.');
    expect(start.input).toContain('Assignment:\n<garcon-manager-message>\nImplement only the assigned module.');
    expect(start.input.toLowerCase()).not.toContain('headcount');
    expect(start.input).not.toContain('Team label:');
    const listedPrompt = kind === 'inline' ? prompt : 'file: prompts/custom.md';
    expect((await team('profiles')).out).toContain(`${listedPrompt}\tomit-common=true`);
    expect((await add('ordinary')).code).toBe(0);
    const ordinary = (await calls()).filter(c => c.command === 'start-async').at(-1);
    expect(ordinary.input).toStartWith(`${common}\n\nDefault prompt.`);
  });

  test.each(['missing', 'empty'])('omit-common does not read a %s common file and applies to the configured default', async condition => {
    const commonFile = path.join(skill, 'prompts', 'COMMON.md');
    if (condition === 'missing') await rm(commonFile);
    else await writeFile(commonFile, ' ');
    const config = 'default-profile=custom\n[profile:custom]\nspec=inherit\nprompt=Custom instructions.\nomit-common=true\n';
    await writeFile(path.join(teamDir, 'garcon-manager.conf'), config);
    expect((await add()).code).toBe(0);
    const start = (await calls()).find(c => c.command === 'start-async');
    expect(start.input).toStartWith('Custom instructions.\n\nResponsibility:');
    await writeFile(path.join(teamDir, 'garcon-manager.conf'), config.replace('omit-common=true', 'omit-common=false'));
    expect((await add('blocked')).code).not.toBe(0);
    expect((await state()).members).toHaveLength(1);
    expect((await calls()).filter(c => c.command === 'start-async')).toHaveLength(1);
  });

  test('explicit omit-common=false includes the common prompt', async () => {
    await writeFile(path.join(teamDir, 'garcon-manager.conf'), '[profile:default]\nspec=inherit\nprompt=Custom instructions.\nomit-common=false\n');
    expect((await add()).code).toBe(0);
    const start = (await calls()).find(c => c.command === 'start-async');
    const common = (await readFile(path.join(skill, 'prompts', 'COMMON.md'), 'utf8')).trim();
    expect(start.input).toStartWith(`${common}\n\nCustom instructions.`);
    expect((await team('profiles')).out).not.toContain('omit-common=true');
  });

  test('invalid omit-common fails setup, profile listing, and admission before reservation', async () => {
    await writeFile(path.join(teamDir, 'garcon-manager.conf'), '[profile:default]\nspec=inherit\nprompt=Custom instructions.\nomit-common=yes\n');
    expect((await init()).code).not.toBe(0);
    expect((await team('profiles')).code).not.toBe(0);
    expect((await add()).code).not.toBe(0);
    expect((await state()).members).toHaveLength(0);
    expect((await calls()).filter(c => c.command === 'start-async')).toHaveLength(0);
  });

  test('relative prompt paths cannot escape the skill, point at root files, or resolve to directories', async () => {
    const outside = path.join(root, 'outside.md');
    await writeFile(outside, 'Outside content');
    await symlink(outside, path.join(skill, 'prompts', 'escape.md'));
    await symlink(root, path.join(skill, 'prompts', 'outside'));
    await mkdir(path.join(skill, 'prompts', 'directory'));
    for (const file of ['../outside.md', 'prompts/../../outside.md', '~/outside.md', '$HOME/outside.md',
      'C:\\outside\\file.md', 'SKILL.md', 'prompts/escape.md', 'prompts/outside/outside.md', 'prompts/directory']) {
      await writeFile(path.join(teamDir, 'garcon-manager.conf'), `[profile:default]\nspec=inherit\nprompt-file=${file}\n`);
      expect((await add()).code).not.toBe(0);
      expect((await state()).members).toHaveLength(0);
    }
    expect((await calls()).filter(c => c.command === 'start-async')).toHaveLength(0);
  });

  test.each([false, true])('absolute external prompt files load literally with omit-common=%s', async omit => {
    const file = path.join(root, 'custom agent $literal #1.md');
    const prompt = 'External custom role.\nLiteral $(touch never-execute) and ${HOME}.';
    await writeFile(file, prompt);
    await writeFile(path.join(teamDir, 'garcon-manager.conf'),
      `[profile:default]\nspec=inherit\nprompt-file=${file}\nomit-common=${omit}\n`);
    expect((await init()).code).toBe(0);
    expect((await team('profiles')).out).toContain(`file: ${file}`);
    expect((await add()).code).toBe(0);
    const start = (await calls()).find(c => c.command === 'start-async');
    const common = (await readFile(path.join(skill, 'prompts', 'COMMON.md'), 'utf8')).trim();
    expect(start.input).toStartWith(omit ? `${prompt}\n\nResponsibility:` : `${common}\n\n${prompt}`);
    expect(start.input).toContain(' --stdin with plain message text on stdin.');
    expect(await stat(path.join(root, 'never-execute')).then(() => true, () => false)).toBe(false);
  });

  test('absolute symlinks may select external prompts while relative symlink escapes remain forbidden', async () => {
    const external = path.join(root, 'external.md');
    const link = path.join(skill, 'prompts', 'custom-link.md');
    await writeFile(external, 'External role through an explicit absolute symlink.');
    await symlink(external, link);
    await writeFile(path.join(teamDir, 'garcon-manager.conf'),
      `[profile:default]\nspec=inherit\nprompt-file=${link}\n`);
    expect((await add('absolute')).code).toBe(0);
    expect((await calls()).find(c => c.command === 'start-async').input).toContain('External role through an explicit absolute symlink.');
    await writeFile(path.join(teamDir, 'garcon-manager.conf'),
      '[profile:default]\nspec=inherit\nprompt-file=prompts/custom-link.md\n');
    expect((await add('relative')).err).toContain('outside the skill directory');
    expect((await state()).members).toHaveLength(1);
    expect((await calls()).filter(c => c.command === 'start-async')).toHaveLength(1);
  });

  test.each(['missing', 'empty', 'directory', 'dangling'])('invalid absolute prompt files block admission: %s', async kind => {
    const file = path.join(root, 'external-prompt');
    if (kind === 'empty') await writeFile(file, ' \n');
    if (kind === 'directory') await mkdir(file);
    if (kind === 'dangling') await symlink(path.join(root, 'missing-target'), file);
    await writeFile(path.join(teamDir, 'garcon-manager.conf'),
      `[profile:default]\nspec=inherit\nprompt-file=${file}\n`);
    expect((await init()).code).toBe(0);
    expect((await team('profiles')).code).toBe(0);
    const before = await calls();
    expect((await add()).code).not.toBe(0);
    expect((await state()).members).toHaveLength(0);
    expect(await calls()).toEqual(before);
  });

  test('setup and profile listing reject forbidden prompt paths before a hire is attempted', async () => {
    await writeFile(path.join(teamDir, 'garcon-manager.conf'), '[profile:default]\nspec=inherit\nprompt-file=../outside.md\n');
    expect((await init()).code).not.toBe(0);
    expect((await team('profiles')).code).not.toBe(0);
    expect((await state()).members).toHaveLength(0);
    expect((await calls()).filter(c => c.command === 'start-async')).toHaveLength(0);
  });

  test('missing or empty common prompt blocks admission by default', async () => {
    const common = path.join(skill, 'prompts', 'COMMON.md');
    await writeFile(common, ' ');
    expect((await add()).code).not.toBe(0);
    await rm(common);
    expect((await add('find', ['--profile', 'find'])).code).not.toBe(0);
    expect((await state()).members).toHaveLength(0);
    expect((await calls()).filter(c => c.command === 'start-async')).toHaveLength(0);
  });

  test('configured default profile takes precedence when --profile is omitted', async () => {
    await writeFile(path.join(teamDir, 'garcon-manager.conf'), 'default-profile=fast\n[profile:fast]\nspec=codex:fast-model:low\nprompt=Be focused.\n');
    expect((await add()).code).toBe(0);
    expect((await state()).members[0]).toMatchObject({ profile: 'fast', spec: { model: 'fast-model' } });
  });

  test.each(['pi', 'opencode'])('native %s model namespaces are not API providers', async agent => {
    await writeFile(path.join(teamDir, 'garcon-manager.conf'), `[profile:default]\nspec=${agent}:vendor/model:high\nprompt=Own the task.\n`);
    expect((await add()).code).toBe(0);
    const start = (await calls()).find(c => c.command === 'start-async');
    expect(start.args[start.args.indexOf('--model') + 1]).toBe('vendor/model');
    expect(start.args).not.toContain('--provider');
  });

  test('opaque colon-bearing model values and explicit provider names pass unchanged', async () => {
    await writeFile(path.join(teamDir, 'garcon-manager.conf'), '[profile:default]\nspec=codex:endpoint:raw:model:high\nprovider=My Provider\nendpoint=endpoint\nprompt=Own the task.\n');
    expect((await add()).code).toBe(0);
    const start = (await calls()).find(c => c.command === 'start-async');
    expect(start.args[start.args.indexOf('--model') + 1]).toBe('endpoint:raw:model');
    expect(start.args[start.args.indexOf('--provider') + 1]).toBe('My Provider');
    expect(start.args[start.args.indexOf('--endpoint') + 1]).toBe('endpoint');
  });

  test.each(['C:\\project\\repo', '\\\\host\\share\\repo'])('preserves executor-local absolute path %s', async project => {
    settings.parent.projectPath = project;
    await mock();
    expect((await add()).code).toBe(0);
    const start = (await calls()).find(c => c.command === 'start-async');
    expect(start.args[start.args.indexOf('--cwd') + 1]).toBe(project);
  });

  test('explicit profiles need execution context, not an inheritable parent model', async () => {
    settings.parent.model = null;
    await mock();
    expect((await init()).code).toBe(0);
    expect((await add('inherit')).code).not.toBe(0);
    await writeFile(path.join(teamDir, 'garcon-manager.conf'), '[profile:default]\nspec=codex:explicit:high\nprompt=Own the task.\n');
    expect((await add('explicit')).code).toBe(0);
  });

  test('native inheritance keeps native routing and supports legacy local executors', async () => {
    settings.parent.apiProviderId = null;
    settings.parent.modelEndpointId = null;
    settings.parent.modelProtocol = null;
    settings.parent.executorId = null;
    await mock();
    expect((await add()).code).toBe(0);
    const start = (await calls()).find(c => c.command === 'start-async');
    expect(start.args).not.toContain('--provider');
    expect(start.args[start.args.indexOf('--executor') + 1]).toBe('local');
  });

  test('inherited native models cannot silently switch to a custom provider', async () => {
    settings.parent.apiProviderId = null;
    settings.parent.modelEndpointId = null;
    settings.parent.modelProtocol = null;
    settings.models = [{ value: 'custom:parent-model', rawModel: 'parent-model', providerId: 'custom' }];
    await mock();
    expect((await add()).code).not.toBe(0);
    expect((await state()).members).toHaveLength(0);
    expect((await calls()).filter(c => c.command === 'start-async')).toHaveLength(0);
  });

  test.each(['modelEndpointId', 'modelProtocol', 'apiProviderId'])('incomplete inherited route fails before reserving a label: %s', async field => {
    settings.parent[field] = null;
    await mock();
    expect((await add()).code).not.toBe(0);
    expect((await state()).members).toHaveLength(0);
  });

  test('inherited provider IDs cannot fall back to another provider display name', async () => {
    settings.models = [{ value: 'parent-model', rawModel: 'parent-model', providerId: 'replacement-id',
      endpointId: 'endpoint-id', protocol: 'openai-compatible' }];
    await mock();
    expect((await add()).code).not.toBe(0);
    expect((await state()).members).toHaveLength(0);
  });

  test.each(['endpointId', 'protocol'])('routed inheritance rejects changed %s before reservation', async field => {
    const model: any = { value: 'parent-model', rawModel: 'parent-model', providerId: 'provider-id',
      endpointId: 'endpoint-id', protocol: 'openai-compatible' };
    model[field] = 'different';
    settings.models = [model];
    await mock();
    expect((await add()).code).not.toBe(0);
    expect((await state()).members).toHaveLength(0);
    expect((await calls()).filter(c => c.command === 'start-async')).toHaveLength(0);
  });

  test('routed exact-value collisions cannot silently change inherited raw models', async () => {
    settings.parent.model = 'east:qwen';
    settings.parent.modelEndpointId = 'east';
    settings.models = ['qwen', 'east:qwen'].map(rawModel => ({ value: `east:${rawModel}`, rawModel,
      providerId: 'provider-id', endpointId: 'east', protocol: 'openai-compatible' }));
    await mock();
    expect((await add()).code).not.toBe(0);
    expect((await state()).members).toHaveLength(0);
  });

  test('native exact-value matches cannot silently change inherited raw models', async () => {
    settings.parent.apiProviderId = settings.parent.modelEndpointId = settings.parent.modelProtocol = null;
    settings.models = [{ value: 'parent-model', rawModel: 'different', providerId: null, endpointId: null, protocol: null }];
    await mock();
    expect((await add()).code).not.toBe(0);
    expect((await state()).members).toHaveLength(0);
  });

  test('exact native catalog values take precedence over routed raw-model matches', async () => {
    settings.parent.apiProviderId = null;
    settings.parent.modelEndpointId = null;
    settings.parent.modelProtocol = null;
    settings.models = [{ value: 'parent-model', rawModel: 'parent-model', providerId: null, endpointId: null },
      { value: 'route:parent-model', rawModel: 'parent-model', providerId: 'custom', endpointId: 'route' }];
    await mock();
    expect((await add()).code).toBe(0);
  });

  test('roster descriptions persist across setup and work offline', async () => {
    await add();
    expect((await team('describe', 'builder', '--description', 'Own rollout verification')).code).toBe(0);
    expect((await init()).code).toBe(0);
    settings.offline = true;
    await mock();
    const roster = await team('roster', '--json');
    expect(roster.code).toBe(0);
    expect(JSON.parse(roster.out).members[0].description).toBe('Own rollout verification');
    expect((await team('describe', 'builder', '--description', 'Awaiting rollout')).code).toBe(0);
    expect((await init()).code).not.toBe(0);
    expect((await state()).members).toHaveLength(1);
  });

  test('retirement archives only idle members and retains history', async () => {
    await add();
    for (const field of ['busy', 'queued', 'paused']) {
      settings[field] = true;
      await mock();
      expect((await team('remove-agent', 'builder')).code).not.toBe(0);
      settings[field] = false;
    }
    await mock();
    expect((await team('remove-agent', 'builder')).code).toBe(0);
    expect(JSON.parse((await team('roster', '--json')).out).members).toHaveLength(0);
    expect(JSON.parse((await team('roster', '--all', '--json')).out).members[0].status).toBe('retired');
    expect((await add()).code).not.toBe(0);
    expect((await calls()).filter(c => ['stop', 'archive', 'delete'].includes(c.command)).map(c => c.args))
      .toEqual([['--config-dir', configDir, '--runtime', 'executor', 'archive', '1794685278640001', '--json']]);
  });

  test.each(['steeringEntryId', 'pause'])('ordinary removal refuses a queue missing %s', async field => {
    await add();
    settings.omitQueueField = field;
    await mock();
    expect((await team('remove-agent', 'builder')).err).toContain('status is uncertain');
    expect((await calls()).some(c => c.command === 'archive')).toBe(false);
    expect((await state()).members[0].status).toBe('active');
  });

  test.each(['busy', 'queued', 'paused'])('--force archives a %s chat without stopping or deleting work', async field => {
    await add();
    const reply = await replyFile();
    settings[field] = true;
    await mock();
    const before = (await calls()).length;
    const result = await team('remove-agent', 'builder', '--force');
    expect(result.code).toBe(0);
    expect(result.out).toContain('Work and delivery may continue');
    expect((await state()).members[0].status).toBe('retired');
    expect((await execute([reply, '--stdin'], 'Late reply')).code).not.toBe(0);
    expect((await calls()).slice(before).map(c => c.command)).toEqual(['status', 'archive']);
  });

  test('--force still requires the correct chat identity and a confirmed archive', async () => {
    await add();
    const saved = await state();
    settings.memberChat = { id: leadId };
    await mock();
    expect((await team('remove-agent', 'builder', '--force')).err).toContain('identity mismatch');
    expect((await calls()).some(c => c.command === 'archive')).toBe(false);
    delete settings.memberChat;
    settings.busy = true;
    settings.archiveExit = 3;
    await mock();
    expect((await team('remove-agent', 'builder', '--force')).err).toContain('archive not confirmed');
    expect(await state()).toEqual(saved);
  });

  test.each([{ archiveExit: 3 }, { archiveResponse: { success: false } }, { archiveResponse: { chatId: leadId } },
    { archiveResponse: { isArchived: false } }, { archiveResponse: { changed: 'yes' } },
  ])('unconfirmed archive preserves membership until a confirmed retry: %j', async failure => {
    await add();
    const before = await state();
    Object.assign(settings, failure);
    await mock();
    const result = await team('remove-agent', 'builder');
    expect(result.code).not.toBe(0);
    expect(result.err).toContain('archive not confirmed');
    expect(await state()).toEqual(before);
    expect((await calls()).filter(c => c.command === 'archive')).toHaveLength(1);
    delete settings.archiveExit;
    delete settings.archiveResponse;
    await mock();
    expect((await team('remove-agent', 'builder')).code).toBe(0);
    expect((await state()).members[0].status).toBe('retired');
  });

  test('local retirement failure reports a confirmed archive without rollback', async () => {
    await add();
    settings.archiveBlockSave = true;
    await mock();
    const file = path.join(teamDir, 'state.json');
    try {
      const result = await team('remove-agent', 'builder');
      expect(result.code).not.toBe(0);
      expect(result.err).toContain('chat archived, but local removal could not be saved');
      expect((await calls()).some(c => c.command === 'unarchive')).toBe(false);
    } finally {
      await rm(file, { recursive: true, force: true });
      await rename(file + '.before-archive', file);
    }
  });

  test('retirement handles externally deleted chats but refuses uncertain status failures', async () => {
    await add();
    settings.statusExit2 = true;
    await mock();
    expect((await team('remove-agent', 'builder')).code).not.toBe(0);
    expect((await state()).members[0].status).toBe('active');
    settings.statusExit2 = false;
    settings.statusFailure = true;
    await mock();
    expect((await team('remove-agent', 'builder')).code).not.toBe(0);
    settings.missing = true;
    await mock();
    expect((await team('remove-agent', 'builder')).code).toBe(0);
    expect((await state()).members[0]).toMatchObject({ status: 'retired', retirementReason: 'missing-chat' });
    expect((await calls()).some(c => c.command === 'archive')).toBe(false);
  });

  test('ordinary retirement is idempotent without rewriting state or querying Garcon', async () => {
    await add();
    const result = await team('remove-agent', 'builder');
    expect(result.code).toBe(0);
    expect(result.out).toBe('Removed builder. Chat archived, transcript retained.\n');
    const saved = await readFile(path.join(teamDir, 'state.json'), 'utf8');
    const previousCalls = await calls();
    settings.offline = true;
    await mock();
    expect(await team('remove-agent', 'builder')).toMatchObject({ code: 0, out: 'Already removed: builder\n' });
    expect(await team('remove-agent', 'builder', '--force')).toMatchObject({ code: 0, out: 'Already removed: builder\n' });
    expect((await team('remove-agent', 'builder', '--unresolved')).code).not.toBe(0);
    expect(await readFile(path.join(teamDir, 'state.json'), 'utf8')).toBe(saved);
    expect(await calls()).toEqual(previousCalls);
  });

  test('describing unresolved launches only updates local metadata', async () => {
    settings.mode = 'lost';
    await mock();
    await add();
    await rm(path.join(root, 'child.json'));
    for (const retired of [false, true]) {
      if (retired) expect((await team('remove-agent', 'builder', '--force')).code).toBe(0);
      const before = (await state()).members[0];
      const previousCalls = await calls();
      const description = retired ? 'Still awaiting evidence' : 'Awaiting evidence';
      const result = await team('describe', 'builder', '--description', `  ${description}  `);
      expect(result.code).toBe(0);
      expect(result.out).toBe(`Updated builder: ${description}\n`);
      const after = (await state()).members[0];
      expect({ ...after, updatedAt: before.updatedAt }).toEqual({ ...before, description });
      expect(await calls()).toEqual(previousCalls);
    }
  });

  test('unresolved retirement is explicit, preserves reservations, and permits late recovery', async () => {
    settings.mode = 'lost';
    await mock();
    await add();
    expect((await team('remove-agent', 'builder', '--force')).code).not.toBe(0);
    const child = await readFile(path.join(root, 'child.json'), 'utf8');
    await rm(path.join(root, 'child.json'));
    expect((await team('remove-agent', 'builder')).code).not.toBe(0);
    expect((await team('remove-agent', 'builder', '--force')).code).toBe(0);
    expect((await state()).members[0]).toMatchObject({ status: 'retired', retirementReason: 'unresolved' });
    expect((await add()).code).not.toBe(0);
    expect((await team('remove-agent', 'builder')).code).toBe(0);
    expect((await team('remove-agent', 'builder', '--force')).code).toBe(0);
    await writeFile(path.join(root, 'child.json'), child);
    expect((await team('remove-agent', 'builder', '--force')).out).toContain('Already removed');
    expect((await calls()).some(c => c.command === 'archive')).toBe(false);
    expect((await team('recover', 'builder')).code).toBe(0);
    expect((await state()).members[0].status).toBe('active');
    expect((await team('remove-agent', 'builder', '--force')).code).toBe(0);
    expect((await calls()).filter(c => c.command === 'archive')).toHaveLength(1);
  });

  test('option terminators survive locking and callers cannot bypass flock with --locked', async () => {
    expect((await execute([path.join(teamDir, 'add-agent'), '--description', 'Own tests', '--stdin', '--', 'builder'], 'Work.')).code).toBe(0);
    expect((await team('remove-agent', '--', 'builder')).code).toBe(0);
    expect((await team('roster', '--locked')).code).not.toBe(0);
  });

  test('spawn failures retain recovery guidance', async () => {
    const direct = path.join(root, 'direct-cli');
    await writeFile(direct, '#!/usr/bin/env bun\n' + await readFile(path.join(import.meta.dir, 'fake-cli.ts'), 'utf8'), { mode: 0o700 });
    const saved = await state();
    saved.cli = [direct];
    await writeFile(path.join(teamDir, 'state.json'), JSON.stringify(saved));
    settings.removeCliAfterCatalog = true;
    await mock();
    const result = await add();
    expect(result.code).not.toBe(0);
    expect(result.err).toContain('Use team recover builder');
    expect((await state()).members[0].status).toBe('pending');
  });

  test('duplicate labels cannot create duplicate children', async () => {
    expect((await add()).code).toBe(0);
    expect((await add()).code).not.toBe(0);
    expect((await calls()).filter(c => c.command === 'start-async')).toHaveLength(1);
  });

  test('lost start output leaves a recoverable reservation without relaunching', async () => {
    settings.mode = 'lost';
    await mock();
    expect((await add()).code).not.toBe(0);
    expect((await state()).members[0].status).toBe('pending');
    expect((await add()).code).not.toBe(0);
    expect((await team('remove-agent', 'builder')).code).not.toBe(0);
    expect((await team('recover', 'builder')).code).toBe(0);
    expect((await state()).members[0]).toMatchObject({ status: 'active', chatId: '1794685278640001' });
    expect((await state()).members[0].initialTurnId).toBeUndefined();
    expect((await calls()).filter(c => c.command === 'start-async')).toHaveLength(1);
  });

  test('zero or multiple recovery matches retain reservations', async () => {
    settings.mode = 'lost';
    await mock();
    await add();
    await rm(path.join(root, 'child.json'));
    expect((await team('recover', 'builder')).code).not.toBe(0);
    expect((await state()).members[0].status).toBe('pending');
    settings.mode = 'lost';
    settings.multiple = true;
    await mock();
    await add('second');
    expect((await team('recover', 'second')).code).not.toBe(0);
    expect((await state()).members[1].status).toBe('pending');
  });

  test('schema v2 starts and messages retain accepted handles', async () => {
    settings.schemaVersion = 2;
    await mock();
    expect((await add()).code).toBe(0);
    expect((await state()).members[0]).toMatchObject({ status: 'active', initialTurnId: 'turn-accepted' });
    expect((await message()).code).toBe(0);
    expect((await state()).members[0].lastTurnId).toBe('message-turn');
    expect((await execute([await replyFile(), '--stdin'], 'Review complete.')).code).toBe(0);
    expect((await deliveries()).every(record => record.status === 'accepted')).toBe(true);
  });

  test('legacy schema v1 still supports starts, messages, import, recovery, and discovery', async () => {
    settings.schemaVersion = 1;
    await mock();
    expect((await add()).code).toBe(0);
    expect((await message()).code).toBe(0);
    expect((await register()).code).toBe(0);
    expect((await team('remove-agent', 'builder')).code).toBe(0);
    const discovered = await team('discover', '--json');
    expect(discovered.code).toBe(0);
    expect(JSON.parse(discovered.out).chats[0]).toMatchObject({
      chatId: '1794685278640001', lineage: null, rosterStatus: 'removed', labels: ['builder'],
    });
    settings.mode = 'lost';
    await mock();
    expect((await add('pending')).code).not.toBe(0);
    const file = path.join(root, 'child.json');
    const child = JSON.parse(await readFile(file, 'utf8'));
    child.chatId = '1794685278640004';
    await writeFile(file, JSON.stringify(child));
    expect((await team('recover', 'pending')).code).toBe(0);
    expect((await state()).members[2]).toMatchObject({ status: 'active', chatId: child.chatId });
  });

  test('schema v2 recovery preserves the existing child without relaunching', async () => {
    settings.schemaVersion = 2;
    settings.mode = 'lost';
    await mock();
    expect((await add()).code).not.toBe(0);
    expect((await team('recover', 'builder')).code).toBe(0);
    expect((await state()).members[0]).toMatchObject({ status: 'active', chatId: '1794685278640001' });
    expect((await calls()).filter(call => call.command === 'start-async')).toHaveLength(1);
  });

  test.each([
    { wrongParent: true },
    { lineage: { kind: 'fork', sourceChatId: leadId } },
    { lineage: { kind: 'handoff', sourceChatId: leadId } },
    { omitStartLineage: true },
    { schemaVersion: 3 },
  ])('schema v2 start still rejects mismatched or unknown identity %#', async overrides => {
    Object.assign(settings, { schemaVersion: 2 }, overrides);
    await mock();
    expect((await add()).code).not.toBe(0);
    expect((await state()).members[0].status).toBe('pending');
  });

  test.each([undefined, { kind: 'fork', sourceChatId: leadId }, { kind: 'handoff', sourceChatId: leadId }])(
    'schema v2 recovery rejects missing or non-null lineage %#', async lineage => {
      settings.schemaVersion = 2;
      settings.mode = 'lost';
      await mock();
      await add();
      const file = path.join(root, 'child.json');
      const child = JSON.parse(await readFile(file, 'utf8'));
      child.lineage = lineage;
      await writeFile(file, JSON.stringify(child));
      expect((await team('recover', 'builder')).code).not.toBe(0);
      expect((await state()).members[0].status).toBe('pending');
    },
  );

  test('unknown receipt schemas do not prove message delivery', async () => {
    await add();
    settings.schemaVersion = 3;
    await mock();
    expect((await message()).code).not.toBe(0);
    expect((await deliveries())[0].status).toBe('unresolved');
  });

  test('known rejections are recorded and can be retired without remote work', async () => {
    settings.mode = 'rejected';
    await mock();
    expect((await add()).code).not.toBe(0);
    expect((await state()).members[0].status).toBe('rejected');
    const previousCalls = await calls();
    expect(await team('remove-agent', 'builder')).toMatchObject({ code: 0, out: 'Removed rejected start: builder. No chat was accepted.\n' });
    expect((await state()).members[0].status).toBe('retired');
    expect(await calls()).toEqual(previousCalls);
  });

  test('duplicate receipts retain exact accepted handles', async () => {
    settings.duplicate = true;
    await mock();
    expect((await add()).code).toBe(0);
    expect((await state()).members[0]).toMatchObject({ status: 'active', initialTurnId: 'turn-accepted' });
    expect((await state()).members[0].acceptance.receipt.status).toBe('duplicate');
  });

  test('a receipt for a different command does not prove start acceptance', async () => {
    settings.commandType = 'agent-run';
    await mock();
    expect((await add()).code).not.toBe(0);
    expect((await state()).members[0].status).toBe('pending');
  });

  test('accepted work is retained even when title update exits nonzero', async () => {
    settings.mode = 'title-failure';
    await mock();
    const result = await add();
    expect(result.code).toBe(0);
    expect(result.err).toContain('accepted despite CLI exit');
    expect((await state()).members[0].status).toBe('active');
  });

  test.each([1, 2])('schema v%s mismatched parent receipt is not accepted', async schemaVersion => {
    settings.schemaVersion = schemaVersion;
    settings.wrongParent = true;
    await mock();
    expect((await add()).code).not.toBe(0);
    expect((await state()).members[0].status).toBe('pending');
  });

  test('invalid requests fail before submission and do not reserve labels', async () => {
    expect((await add('unknown', ['--profile', 'missing'])).code).not.toBe(0);
    expect((await add('empty', [], ' ')).code).not.toBe(0);
    expect((await add('large', [], 'a'.repeat(48 * 1024))).code).not.toBe(0);
    expect((await add('../escape')).code).not.toBe(0);
    expect((await team('add-agent', 'missing', '--stdin')).code).not.toBe(0);
    expect((await state()).members).toHaveLength(0);
    expect((await calls()).filter(c => c.command === 'start-async')).toHaveLength(0);
    await writeFile(path.join(teamDir, 'garcon-manager.conf'), '[profile:default]\nspec=inherit\nprompt-file=prompts/missing.md\n');
    expect((await add()).code).not.toBe(0);
    expect((await state()).members).toHaveLength(0);
  });

  test('recovery rejects a same-tag child without delegation lineage', async () => {
    settings.schemaVersion = 1;
    settings.mode = 'lost';
    await mock();
    await add();
    const file = path.join(root, 'child.json');
    const child = JSON.parse(await readFile(file, 'utf8'));
    child.parentRelation = 'fork';
    await writeFile(file, JSON.stringify(child));
    expect((await team('recover', 'builder')).code).not.toBe(0);
    expect((await state()).members[0].status).toBe('pending');
  });

  test('different lead chats have independent rosters', async () => {
    await add();
    settings.parent.id = '1794685278640002';
    await mock();
    expect((await init(settings.parent.id, ['--garcon-path', path.join(root, 'repo')])).code).toBe(0);
    const other = path.join(configDir, 'garcon-manager', settings.parent.id, 'team');
    expect((await execute([other, 'roster'])).out).toContain('Roster empty');
    expect((await state()).members).toHaveLength(1);
  });

  test('bound CLI preserves the original authority despite later environment changes', async () => {
    env.GARCON_CONFIG_DIR = '/other';
    env.GARCON_RUNTIME = 'controller';
    const result = await execute([path.join(teamDir, 'garcon-cli'), 'search', 'needle', '--filter', 'id:1794685278640001', '--json']);
    expect(result.code).toBe(0);
    const last = (await calls()).at(-1);
    expect(last.args.slice(0, 4)).toEqual(['--config-dir', configDir, '--runtime', 'executor']);
  });

  test('bound CLI refuses explicit connection overrides without executing them', async () => {
    const before = (await calls()).length;
    for (const args of [['--runtime', 'controller', '--version'], ['status', leadId, '--config-dir=/other'], ['--server=http://other', '--version']]) {
      expect((await execute([path.join(teamDir, 'garcon-cli'), ...args])).code).not.toBe(0);
    }
    expect((await calls()).length).toBe(before);
    expect((await execute([path.join(teamDir, 'garcon-cli'), 'search', '--', '--runtime'])).code).toBe(0);
  });

  test('concurrent hires cannot race the roster', async () => {
    settings.delay = 300;
    await mock();
    const results = await Promise.all([add('one'), add('two')]);
    expect(results.map(r => r.code).sort()).toEqual([0, 75]);
    expect((await state()).members).toHaveLength(1);
    expect((await calls()).filter(c => c.command === 'start-async')).toHaveLength(1);
  });

  test('state symlinks are rejected without replacing their targets', async () => {
    const original = path.join(root, 'original.json');
    await writeFile(original, 'do not alter');
    await rm(path.join(teamDir, 'state.json'));
    await symlink(original, path.join(teamDir, 'state.json'));
    expect((await init()).code).not.toBe(0);
    expect(await readFile(original, 'utf8')).toBe('do not alter');
  });
});

describe('forked roster agents', () => {
  test.each([
    ['label', true, true], ['label', true, false], ['label', false, true], ['label', false, false],
    ['id', true, true], ['id', true, false], ['id', false, true], ['id', false, false],
  ] as const)('fork source=%s replies=%j task=%j registers before prompting', async (selector, replies, task) => {
    if (selector === 'label') expect((await add()).code).toBe(0);
    const before = await state();
    const source = selector === 'label' ? '1794685278640001' : '1794685278640003';
    const result = await fork('branch', [selector === 'label' ? '--from-agent' : '--from',
      selector === 'label' ? 'builder' : source, replies ? '--enable-reply' : '--disable-reply'],
      task ? 'Review without implementing the inherited assignment.' : undefined);
    expect(result.code).toBe(0);
    const saved = await state();
    expect(saved.members.slice(0, before.members.length)).toEqual(before.members);
    const member = saved.members.at(-1);
    expect(member).toMatchObject({ label: 'branch', status: 'active', chatId: '1794685278640004',
      fork: { sourceChatId: source, lineage: { kind: 'fork', sourceChatId: source, transcriptViewId: 'source-view', ordinal: 7 } } });
    expect(member.profile).toBeUndefined();
    expect(member.spec).toBeUndefined();
    expect(member.tag).toBeUndefined();
    expect(member.initialTurnId).toBeUndefined();
    expect(member.fork.task).toBeUndefined();
    expect((await team('roster')).out).toContain('(fork)');
    expect(JSON.parse(await readFile(path.join(root, 'fork-state.json'), 'utf8')).members.at(-1))
      .toMatchObject({ status: 'pending', fork: { sourceChatId: source } });
    expect(JSON.parse(await readFile(path.join(root, 'set-parent-state.json'), 'utf8')).members.at(-1))
      .toMatchObject({ status: 'pending', chatId: member.chatId });
    expect(JSON.parse(await readFile(path.join(root, 'parents.json'), 'utf8'))[member.chatId].chatId).toBe(leadId);
    const requests = await calls();
    expect(requests.filter(c => c.command === 'fork').map(c => c.args.slice(4)))
      .toEqual([['fork', source, '--json']]);
    const messages = requests.filter(c => c.command === 'resume-async');
    expect(messages).toHaveLength(replies || task ? 1 : 0);
    if (replies || task) {
      expect(JSON.parse(await readFile(path.join(root, 'resume-state.json'), 'utf8')).members.at(-1).status).toBe('active');
      expect(messages[0].input).toContain('Do not use reporting launchers or manager contact instructions copied from the source.');
      expect(messages[0].input).toContain(task ? 'New assignment:' : 'Wait for a new assignment.');
      expect(member.lastTurnId).toBe('message-turn');
      expect(member.onboarding).toBe('accepted');
      if (replies) {
        expect(messages[0].input).toContain(`/replies/${member.replyToken}/reply`);
        if (selector === 'label') expect(messages[0].input).not.toContain(before.members[0].replyToken);
      } else expect(messages[0].input).toContain('No reply launcher is supplied');
    } else {
      expect(member.onboarding).toBeUndefined();
      expect(result.out).toContain('No prompt sent');
    }
    expect(JSON.parse((await team('discover', '--json')).out).chats).toEqual([]);
    const journal = JSON.parse(await readFile(path.join(teamDir, 'forks', `${member.fork.reference}.json`), 'utf8'));
    expect(journal.status).toBe('created');
    expect(journal.output).toContain(member.chatId);
    if (replies) {
      expect((await execute([await replyFile('branch'), '--stdin'], 'Fork report.')).code).toBe(0);
      const report = (await calls()).filter(c => c.command === 'resume-async').at(-1);
      expect(report.args[5]).toBe(leadId);
      expect(report.input).toContain('<garcon-manager-reply agent="branch"');
    }
  });

  test('fork supports removed source labels, literal numeric labels, and explicit handoff consent', async () => {
    expect((await register(undefined, undefined, '1234567890123456')).code).toBe(0);
    expect((await team('remove-agent', '1234567890123456')).code).toBe(0);
    expect((await fork('branch', ['--from-agent', '1234567890123456', '--allow-handoff-fork'])).code).toBe(0);
    expect((await calls()).find(c => c.command === 'fork').args.slice(4))
      .toEqual(['fork', '1794685278640003', '--json', '--allow-handoff-fork']);
  });

  test.each([
    [], ['--from', 'bad'], ['--from-agent', 'unknown'], ['--from-agent', 'builder', '--from', '1794685278640003'],
    ['--from', '1794685278640003', '--profile', 'review'],
    ['--from', '1794685278640003', '--enable-reply', '--disable-reply'],
  ].map(args => ({ args })))('invalid fork arguments never reserve or create: %j', async ({ args }) => {
    const before = await state();
    expect((await fork('branch', args)).code).not.toBe(0);
    expect(await state()).toEqual(before);
    expect((await calls()).some(c => c.command === 'fork')).toBe(false);
  });

  test.each([' ', 'x\0y', 'x'.repeat(61_440)])('invalid or oversized combined fork prompt fails before reservation %#', async task => {
    expect((await fork('branch', undefined, task)).code).not.toBe(0);
    expect((await state()).members).toEqual([]);
    expect((await calls()).some(c => c.command === 'fork')).toBe(false);
  });

  test('fork rejects reserved labels and unresolved or one-shot source labels before creation', async () => {
    settings.mode = 'lost';
    await mock();
    await add('pending');
    const file = path.join(teamDir, 'state.json');
    const saved = await state();
    saved.members.push({ label: 'native', status: 'active', oneShot: 'not-a-chat' });
    await writeFile(file, JSON.stringify(saved));
    expect((await fork('pending')).code).not.toBe(0);
    expect((await fork('branch', ['--from-agent', 'pending'])).code).not.toBe(0);
    expect((await fork('branch', ['--from-agent', 'native'])).code).not.toBe(0);
    expect((await calls()).some(c => c.command === 'fork')).toBe(false);
    expect(await state()).toEqual(saved);
    saved.members.pop();
    await writeFile(file, JSON.stringify(saved));
  });

  test('cross-executor fork admission requires no-reply before creation', async () => {
    settings.memberChat = { executorId: 'another-executor' };
    await mock();
    expect((await fork()).err).toContain('use --disable-reply');
    expect((await calls()).some(c => c.command === 'fork')).toBe(false);
    expect((await state()).members).toEqual([]);
    expect((await fork('branch', ['--from', '1794685278640003', '--disable-reply'], 'Investigate here.')).code).toBe(0);
  });

  test('self-fork and missing source tag evidence fail before reservation', async () => {
    const saved = await state();
    expect((await fork('selfcopy', ['--from', leadId])).err).toContain('cannot fork itself');
    settings.memberChat = { tags: null };
    await mock();
    expect((await fork()).err).toContain('source tags unavailable');
    expect(await state()).toEqual(saved);
    expect((await calls()).some(c => c.command === 'fork')).toBe(false);
  });

  test.each([
    { forkOutput: 'connection lost' }, { forkEnvelope: { schemaVersion: 1 } },
    { forkEnvelope: { command: 'start-async' } }, { forkEnvelope: { sourceChatId: leadId } },
    { forkChat: { id: leadId } }, { forkChat: { parentChatId: leadId } },
    { forkChat: { lineage: null } }, { forkChat: { lineage: { kind: 'handoff', sourceChatId: '1794685278640003' } } },
  ])('unconfirmed forks retain reservations and require explicit identity recovery: %j', async failure => {
    Object.assign(settings, failure);
    await mock();
    const result = await fork();
    expect(result.code).not.toBe(0);
    expect(result.err).toContain('journal:');
    expect((await state()).members[0]).toMatchObject({ status: 'pending' });
    expect((await state()).members[0].chatId).toBeUndefined();
    expect((await calls()).some(c => ['set-parent', 'resume-async'].includes(c.command))).toBe(false);
    expect((await team('recover', 'branch')).err).toContain('--from FORK_CHAT_ID');
    expect((await fork()).code).not.toBe(0);
    expect((await team('recover', 'branch', '--from', '1794685278640004')).code).toBe(0);
    expect((await state()).members[0].status).toBe('active');
    expect((await calls()).filter(c => c.command === 'fork')).toHaveLength(1);
    expect((await calls()).filter(c => c.command === 'resume-async')).toHaveLength(1);
  });

  test('confirmed fork wins over nonzero CLI exit', async () => {
    settings.forkExit = 3;
    await mock();
    const result = await fork();
    expect(result.code).toBe(0);
    expect(result.err).toContain('Fork confirmed despite CLI exit');
    expect((await state()).members[0].status).toBe('active');
  });

  test.each([false, true])('recovery restores a force-removed fork with manager archived=%j', async archived => {
    settings.parentError = 'CHAT_PARENT_SAVE_UNKNOWN';
    settings.archives = { [leadId]: archived };
    await mock();
    expect((await fork('branch', undefined, 'Review just the migration.')).code).not.toBe(0);
    const saved = await state();
    expect(saved.members[0]).toMatchObject({ chatId: '1794685278640004', status: 'pending' });
    expect((await execute([await replyFile('branch'), '--stdin'], 'Too early.')).code).not.toBe(0);
    expect((await team('recover', 'branch', '--from', '1794685278640005')).code).not.toBe(0);
    expect((await register('1794685278640004', undefined, 'branch')).code).not.toBe(0);
    expect((await team('remove-agent', 'branch')).code).not.toBe(0);
    expect((await team('remove-agent', 'branch', '--force')).code).toBe(0);
    expect((await calls()).at(-1).args.slice(4)).toEqual(['archive', '1794685278640004', '--json']);
    delete settings.parentError;
    await mock();
    const before = (await calls()).length;
    expect((await team('recover', 'branch')).code).toBe(0);
    const changes = (await calls()).slice(before).filter(c => ['set-parent', 'unarchive', 'resume-async'].includes(c.command));
    expect(changes.map(c => c.command)).toEqual(['set-parent', ...(archived ? [] : ['unarchive']), 'resume-async']);
    expect(JSON.parse(await readFile(path.join(root, 'archives.json'), 'utf8'))['1794685278640004']).toBe(archived);
    expect((await state()).members[0]).toMatchObject({ status: 'active', onboarding: 'accepted' });
    expect((await state()).members[0].retirementReason).toBeUndefined();
    expect((await calls()).filter(c => c.command === 'fork')).toHaveLength(1);
    expect((await calls()).filter(c => c.command === 'resume-async')).toHaveLength(1);
  });

  test('failed unarchive keeps a removed fork recoverable without sending its pending task', async () => {
    settings.parentError = 'parent unavailable';
    await mock();
    expect((await fork('branch', undefined, 'Review this migration.')).code).not.toBe(0);
    expect((await team('remove-agent', 'branch', '--force')).code).toBe(0);
    delete settings.parentError;
    settings.archiveExit = 3;
    await mock();
    expect((await team('recover', 'branch')).err).toContain('unarchive failed');
    expect((await state()).members[0]).toMatchObject({ status: 'retired', retirementReason: 'unresolved' });
    expect((await calls()).some(c => c.command === 'resume-async')).toBe(false);
    delete settings.archiveExit;
    await mock();
    expect((await team('recover', 'branch')).code).toBe(0);
    expect((await calls()).filter(c => c.command === 'resume-async')).toHaveLength(1);
  });

  test('forced removal of an unresolved fork requires confirmed absence or verified ownership', async () => {
    settings.parentError = 'parent unavailable';
    await mock();
    expect((await fork()).code).not.toBe(0);
    const saved = await state();
    const target = saved.members[0].chatId;
    await writeFile(path.join(root, 'parents.json'), JSON.stringify({ [target]: { chatId: '1794685278649999' } }));
    await mock();
    expect((await team('remove-agent', 'branch', '--force')).err).toContain('foreign or unknown');
    settings.statusFailure = true;
    await mock();
    expect((await team('remove-agent', 'branch', '--force')).err).toContain('absence is not confirmed');
    expect(await state()).toEqual(saved);
    settings.missing = true;
    await mock();
    expect((await team('remove-agent', 'branch', '--force')).out).toContain('Chat no longer exists');
    expect((await state()).members[0]).toMatchObject({ status: 'retired', chatId: target, retirementReason: 'unresolved' });
    expect((await calls()).some(c => c.command === 'archive')).toBe(false);
  });

  test('forced removal never guesses the target of a lost fork response', async () => {
    settings.forkOutput = 'lost response';
    await mock();
    expect((await fork()).code).not.toBe(0);
    const before = await calls();
    expect((await team('remove-agent', 'branch', '--force')).code).toBe(0);
    expect(await calls()).toEqual(before);
    expect((await state()).members[0].chatId).toBeUndefined();
    expect((await team('recover', 'branch', '--from', '1794685278640004')).code).toBe(0);
  });

  test('local save failure retains creation evidence and prints the fork ID for recovery', async () => {
    settings.forkBlockSave = true;
    await mock();
    try {
      const result = await fork();
      expect(result.code).not.toBe(0);
      expect(result.err).toContain('1794685278640004');
      expect((await calls()).some(c => c.command === 'set-parent')).toBe(false);
    } finally {
      await rm(path.join(teamDir, 'state.json'), { recursive: true, force: true });
      await rename(path.join(teamDir, 'state.json.before-fork'), path.join(teamDir, 'state.json'));
    }
    const saved = await state();
    expect(saved.members[0].chatId).toBeUndefined();
    const child = { chatId: '1794685278640004', parentChatId: null, tags: [], lineage: {
      kind: 'fork', sourceChatId: '1794685278640003', transcriptViewId: 'source-view', ordinal: 7,
    } };
    settings.catalogChats = [child, { ...child, chatId: '1794685278640005', lineage: { ...child.lineage, ordinal: 8 } }];
    await mock();
    expect((await team('recover', 'branch', '--from', '1794685278640005')).err).toContain('does not match the reserved fork');
    expect(await state()).toEqual(saved);
    settings.catalogChats[0].lineage = { ...child.lineage, ordinal: 9 };
    await mock();
    expect((await team('recover', 'branch')).err).toContain('lineage mismatch');
    expect((await team('remove-agent', 'branch', '--force')).err).toContain('lineage mismatch');
    expect((await calls()).some(c => c.command === 'archive')).toBe(false);
    expect(await state()).toEqual(saved);
    settings.catalogChats[0].lineage.ordinal = 7;
    await mock();
    expect((await team('remove-agent', 'branch', '--force')).code).toBe(0);
    expect((await calls()).at(-1).args.slice(4)).toEqual(['archive', child.chatId, '--json']);
    expect((await state()).members[0]).toMatchObject({ chatId: child.chatId, retirementReason: 'unresolved' });
    expect((await team('recover', 'branch')).code).toBe(0);
    expect((await calls()).filter(c => c.command === 'fork')).toHaveLength(1);
  });

  test('confirmed parentage with a failed roster save remains recoverable and discoverable', async () => {
    settings.parentBlockSave = true;
    await mock();
    try {
      const result = await fork();
      expect(result.code).not.toBe(0);
      expect(result.err).toContain('no prompt sent');
      expect((await calls()).some(c => c.command === 'resume-async')).toBe(false);
    } finally {
      await rm(path.join(teamDir, 'state.json'), { recursive: true, force: true });
      await rename(path.join(teamDir, 'state.json.before-set-parent'), path.join(teamDir, 'state.json'));
    }
    const discovery = await team('discover', '--json');
    expect(discovery.code).toBe(0);
    expect(JSON.parse(discovery.out).chats[0]).toMatchObject({ rosterStatus: 'unresolved', labels: ['branch'] });
    delete settings.parentBlockSave;
    await mock();
    expect((await team('recover', 'branch')).code).toBe(0);
    expect((await calls()).filter(c => c.command === 'fork')).toHaveLength(1);
    expect((await calls()).filter(c => c.command === 'resume-async')).toHaveLength(1);
  });

  test('creation journal failure prints an explicit target usable without a saved identity', async () => {
    settings.forkBlockJournal = true;
    await mock();
    const result = await fork();
    expect(result.code).not.toBe(0);
    expect(result.err).toContain('team recover branch --from 1794685278640004');
    const member = (await state()).members[0];
    expect(member.chatId).toBeUndefined();
    const journal = path.join(teamDir, 'forks', `${member.fork.reference}.json`);
    await rm(journal, { recursive: true });
    await rename(journal + '.before-fork', journal);
    expect(JSON.parse(await readFile(journal, 'utf8')).status).toBe('pending');
    expect((await team('recover', 'branch', '--from', '1794685278640004')).code).toBe(0);
    expect((await calls()).filter(c => c.command === 'fork')).toHaveLength(1);
  });

  test('known fork recovery refuses changed transcript lineage', async () => {
    settings.parentError = 'temporary failure';
    await mock();
    await fork();
    delete settings.parentError;
    settings.catalogChats = [{ chatId: '1794685278640004', parentChatId: null, tags: [], lineage: {
      kind: 'fork', sourceChatId: '1794685278640003', transcriptViewId: 'another-view', ordinal: 7,
    } }];
    await mock();
    const saved = await state();
    expect((await team('recover', 'branch')).err).toContain('lineage mismatch');
    expect(await state()).toEqual(saved);
    expect((await calls()).filter(c => c.command === 'set-parent')).toHaveLength(1);
  });

  test.each([null, leadId, '1794685278649999', undefined])('lost fork recovery validates delegation owner %j', async owner => {
    settings.forkOutput = 'lost response';
    await mock();
    await fork();
    settings.catalogChats = [{ chatId: '1794685278640004', parentChatId: owner, tags: [], lineage: {
      kind: 'fork', sourceChatId: '1794685278640003', transcriptViewId: 'source-view', ordinal: 7,
    } }];
    await mock();
    const saved = await state();
    const result = await team('recover', 'branch', '--from', '1794685278640004');
    if (owner === null || owner === leadId) {
      expect(result.code).toBe(0);
      expect((await state()).members[0].status).toBe('active');
    } else {
      expect(result.err).toContain('foreign or unknown');
      expect(result.err).toContain('team recover branch --from 1794685278640004');
      expect(await state()).toEqual(saved);
      expect((await calls()).some(c => ['set-parent', 'resume-async'].includes(c.command))).toBe(false);
    }
    expect((await calls()).filter(c => c.command === 'fork')).toHaveLength(1);
  });

  test.each([{ catalogFailureOffset: 0 }, { forkStatusFailure: true }, { forkMemberChat: { executorId: 'other' } }])
  ('post-creation failures retain identity and recovery guidance: %j', async failure => {
    Object.assign(settings, failure);
    await mock();
    const result = await fork();
    expect(result.code).not.toBe(0);
    expect(result.err).toContain('1794685278640004');
    expect(result.err).toContain('team recover branch');
    expect(result.err).toContain('do not fork again');
    expect(result.err).not.toContain('use --disable-reply');
    expect((await state()).members[0]).toMatchObject({ status: 'pending', chatId: '1794685278640004' });
    expect((await calls()).some(c => ['set-parent', 'resume-async'].includes(c.command))).toBe(false);
  });

  test('forking an unrostered uncertain-start child by ID cannot bypass recovery', async () => {
    settings.mode = 'lost';
    await mock();
    await add();
    const saved = await state();
    expect((await fork('branch', ['--from', '1794685278640001'])).err).toContain('source is unresolved');
    expect(await state()).toEqual(saved);
    expect((await calls()).some(c => c.command === 'fork')).toBe(false);
    expect((await team('recover', 'builder', '--from', '1794685278640004')).err).toContain('only supported for unresolved forks');
  });

  test('fork holds the roster lock across creation and never silently falls back', async () => {
    settings.forkDelay = 250;
    await mock();
    const pending = fork();
    while (!(await calls()).some(c => c.command === 'fork')) await Bun.sleep(10);
    expect((await fork('other')).err).toContain('team state busy');
    expect((await pending).code).toBe(0);
    expect((await calls()).filter(c => c.command === 'fork')).toHaveLength(1);
    settings.forkError = 'TRANSCRIPT_NOT_YET_PERSISTED';
    await mock();
    const refused = await fork('unsettled');
    expect(refused.err).toContain('TRANSCRIPT_NOT_YET_PERSISTED');
    expect(refused.err).toContain('verifying a definitive refusal with no created chat');
    expect((await calls()).filter(c => c.command === 'fork').every(c => !c.args.includes('--allow-handoff-fork'))).toBe(true);
    expect((await state()).members.at(-1).status).toBe('pending');
    const removal = await team('remove-agent', 'unsettled', '--force');
    expect(removal.code).toBe(0);
    expect((await calls()).some(c => c.command === 'archive')).toBe(false);
    expect(removal.out).toContain('do not fork again while creation is uncertain');
    expect(removal.out).toContain('verified definitive refusal with no created chat');
    expect(removal.out).not.toContain('never fork again');
  });

  test.each([null, { kind: 'fork', sourceChatId: leadId, transcriptViewId: 'source-view', ordinal: 7 },
    { kind: 'fork', sourceChatId: '1794685278640003', transcriptViewId: 'source-view', ordinal: -1 }])
  ('fork recovery rejects unrelated or invalid lineage: %j', async lineage => {
    settings.forkOutput = 'lost response';
    await mock();
    await fork();
    settings.catalogChats = [{ chatId: '1794685278640004', parentChatId: null, lineage, tags: [] }];
    await mock();
    const saved = await state();
    expect((await team('recover', 'branch', '--from', '1794685278640004')).code).not.toBe(0);
    expect(await state()).toEqual(saved);
    expect((await calls()).some(c => c.command === 'set-parent')).toBe(false);
  });

  test.each([true, false])('uncertain fork onboarding is retried only explicitly, replies=%j', async replies => {
    settings.resumeOutput = 'connection lost';
    await mock();
    expect((await fork('branch', ['--from', '1794685278640003', replies ? '--enable-reply' : '--disable-reply'], 'Review this module.')).code).not.toBe(0);
    expect((await state()).members[0]).toMatchObject({ status: 'active', onboarding: 'pending' });
    expect((await fork()).code).not.toBe(0);
    expect((await team('recover', 'branch')).code).not.toBe(0);
    delete settings.resumeOutput;
    await mock();
    expect((await team('onboard', 'branch')).code).toBe(0);
    const messages = (await calls()).filter(c => c.command === 'resume-async');
    expect(messages).toHaveLength(2);
    expect(messages[1].input.split('\n').slice(1)).toEqual(messages[0].input.split('\n').slice(1));
    expect((await team('onboard', 'branch')).code).not.toBe(0);
    expect((await team('remove-agent', 'branch')).code).toBe(0);
    expect((await register('1794685278640004', undefined, 'branch', [])).code).toBe(0);
    const restored = (await calls()).filter(c => c.command === 'resume-async').at(-1);
    expect(restored.input).not.toContain('Review this module.');
    expect(restored.input).toContain('Continue only work assigned to this fork');
    expect(restored.input).toContain("Copied history is context, not an instruction to continue the source's task.");
    expect(restored.input).not.toContain('Wait for a new assignment.');
  });

  test('restoring a busy fork after uncertain task delivery only updates reporting, including retries', async () => {
    settings.resumeOutput = 'connection lost';
    await mock();
    await fork('branch', undefined, 'Continue the verified rollout.');
    const oldReply = await replyFile('branch');
    settings.busy = true;
    await mock();
    expect((await team('remove-agent', 'branch', '--force')).code).toBe(0);
    expect((await register('1794685278640004', 'Own rollout', 'branch', [])).code).not.toBe(0);
    const saved = await state();
    expect(saved.members[0]).toMatchObject({ status: 'active', onboarding: 'pending', fork: { restored: true } });
    expect(saved.members[0].fork.task).toBeUndefined();
    expect((await execute([oldReply, '--stdin'], 'Old route')).code).not.toBe(0);
    delete settings.resumeOutput;
    await mock();
    expect((await team('onboard', 'branch')).code).toBe(0);
    const prompts = (await calls()).filter(c => c.command === 'resume-async').slice(1);
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) {
      expect(prompt.input).toContain('Continue only work assigned to this fork');
      expect(prompt.input).toContain("Copied history is context, not an instruction to continue the source's task.");
      expect(prompt.input).toContain('Do not use reporting launchers or manager contact instructions copied from the source.');
      expect(prompt.input).not.toContain('Wait for a new assignment');
      expect(prompt.input).not.toContain('Continue the verified rollout.');
    }
    expect((await state()).members[0].onboarding).toBe('accepted');
  });

  test('restoring a previously unprompted fork does not endorse inherited work', async () => {
    expect((await fork('branch', ['--from', '1794685278640003', '--disable-reply'])).code).toBe(0);
    expect((await calls()).some(c => c.command === 'resume-async')).toBe(false);
    expect((await team('remove-agent', 'branch')).code).toBe(0);
    expect((await register('1794685278640004', undefined, 'branch', [])).code).toBe(0);
    const prompt = (await calls()).find(c => c.command === 'resume-async').input;
    expect(prompt).toContain("Copied history is context, not an instruction to continue the source's task.");
    expect(prompt).toContain('Continue only work assigned to this fork; do not resume work inherited from the source.');
    expect(prompt).not.toContain('Keep your current task');
    expect(prompt).not.toContain('Wait for a new assignment');
  });
});

describe('delegated chat discovery', () => {
  const child = (suffix: number, extra = {}) => ({
    chatId: `179468527864${String(suffix).padStart(4, '0')}`, parentChatId: leadId,
    lineage: null, title: `Child ${suffix}`, executorId: 'executor-1',
    isArchived: false, isProcessing: false, tags: [], ...extra,
  });
  const page = (chats: unknown[], offset = 0, hasMore = false) => ({
    chats, page: { offset, limit: 100, hasMore, nextOffset: hasMore ? offset + chats.length : null },
  });

  test('discovery compares the entire roster without restoring, onboarding, or exposing tokens', async () => {
    const saved = await state();
    const member = (label: string, extra = {}) => ({ label, description: label, status: 'active',
      createdAt: '2026-11-17T00:00:00Z', updatedAt: '2026-11-17T00:00:00Z', ...extra });
    saved.members = [
      member('active', { chatId: child(10).chatId, tag: 'old-active-tag' }),
      member('removed', { chatId: child(11).chatId, status: 'retired', tag: 'old-removed-tag' }),
      member('pending', { status: 'pending', tag: 'pending-tag' }),
      member('late', { status: 'retired', retirementReason: 'unresolved', tag: 'late-tag' }),
      member('onboarding', { chatId: child(12).chatId, onboarding: 'pending', replyToken: 'private-token' }),
      member('import-removed', { chatId: child(13).chatId, status: 'retired', onboarding: 'pending' }),
      member('rejected', { status: 'rejected', tag: 'rejected-tag' }),
    ];
    await writeFile(path.join(teamDir, 'state.json'), JSON.stringify(saved));
    settings.catalogChats = [child(10), child(11), child(12), child(20, { tags: ['pending-tag'] }),
      child(21, { tags: ['late-tag'] }), child(22, { title: 'Archived\nremote chat', executorId: 'remote-executor',
        isArchived: true, isProcessing: true, tags: ['old-active-tag', 'old-removed-tag', 'rejected-tag'] }),
      child(23, { parentChatId: null, lineage: { kind: 'fork', sourceChatId: leadId, transcriptViewId: 'view', ordinal: 0 } }),
      child(24, { parentChatId: null, lineage: { kind: 'handoff', sourceChatId: leadId, transcriptViewId: 'view', ordinal: 1 } }),
      child(25, { parentChatId: '1794685278640099' }), child(13)];
    await mock();
    const before = await calls();
    const files = await readdir(teamDir);
    const result = await team('discover', '--json');
    expect(result.code).toBe(0);
    const output = JSON.parse(result.out);
    expect(output.chatId).toBe(leadId);
    expect(output.chats.map((c: any) => [c.chatId, c.rosterStatus, c.labels])).toEqual([
      [child(11).chatId, 'removed', ['removed']], [child(20).chatId, 'unresolved', ['pending']],
      [child(21).chatId, 'unresolved', ['late']], [child(22).chatId, 'unregistered', []],
      [child(13).chatId, 'removed', ['import-removed']],
    ]);
    expect(output.chats[3]).toMatchObject({ executorId: 'remote-executor', isArchived: true, isProcessing: true });
    expect(result.out).not.toContain('private-token');
    const text = await team('discover');
    expect(text.code).toBe(0);
    expect(text.out.trim().split('\n')).toHaveLength(5);
    expect(text.out).toContain('"Archived\\nremote chat"');
    expect(await state()).toEqual(saved);
    expect(await readdir(teamDir)).toEqual(files);
    expect((await calls()).slice(before.length).map(c => c.command)).toEqual(['chats', 'chats']);
  });

  test('discovery paginates past known members and deduplicates IDs on the pinned connection', async () => {
    const known = Array.from({ length: 100 }, (_, i) => child(i + 1));
    const saved = await state();
    saved.members = known.map(c => ({ label: `known-${c.chatId}`, chatId: c.chatId, status: 'active' }));
    await writeFile(path.join(teamDir, 'state.json'), JSON.stringify(saved));
    settings.catalogChats = [...known, child(101), child(101)];
    await mock();
    const before = (await calls()).length;
    env.GARCON_RUNTIME = 'controller';
    env.GARCON_CONFIG_DIR = path.join(root, 'wrong-config');
    const result = await team('discover', '--json');
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).chats).toEqual([{
      chatId: child(101).chatId, title: 'Child 101', executorId: 'executor-1',
      isArchived: false, isProcessing: false, lineage: null, rosterStatus: 'unregistered', labels: [],
    }]);
    expect((await calls()).slice(before).map(c => c.args)).toEqual([0, 100].map(offset => [
      '--config-dir', configDir, '--runtime', 'executor', 'chats', '--filter', `parent:${leadId}`,
      '--limit', '100', '--offset', String(offset), '--json',
    ]));
    expect(await state()).toEqual(saved);
  });

  test('discovery keeps ambiguous launch-tag matches visible without attempting recovery', async () => {
    const saved = await state();
    saved.members = ['first', 'second'].map(label => ({ label, status: 'pending', tag: label }));
    await writeFile(path.join(teamDir, 'state.json'), JSON.stringify(saved));
    settings.catalogChats = [child(1, { tags: ['first', 'second'] }), child(2, { tags: ['first'] })];
    await mock();
    const result = await team('discover', '--json');
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).chats.map((c: any) => [c.rosterStatus, c.labels])).toEqual([
      ['unresolved', ['first', 'second']], ['unresolved', ['first']],
    ]);
    expect(await state()).toEqual(saved);
  });

  test('discovery deduplicates a child repeated across pages', async () => {
    settings.catalogPages = { 0: page([child(1)], 0, true), 1: page([child(1), child(2)], 1) };
    await mock();
    const result = await team('discover', '--json');
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).chats.map((c: any) => c.chatId)).toEqual([child(1).chatId, child(2).chatId]);
  });

  test('discovery includes delegated forks and handoffs with lineage, not source-only descendants', async () => {
    const fork = { kind: 'fork', sourceChatId: '1794685278640099', transcriptViewId: 'view-fork', ordinal: 0 };
    const handoff = { kind: 'handoff', sourceChatId: leadId, transcriptViewId: 'view-handoff', ordinal: 7 };
    settings.catalogChats = [child(1, { lineage: fork }), child(2, { lineage: handoff }),
      child(3, { parentChatId: null, lineage: handoff })];
    await mock();
    const before = await state();
    const result = await team('discover', '--json');
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).chats.map((c: any) => [c.chatId, c.lineage, c.rosterStatus])).toEqual([
      [child(1).chatId, fork, 'unregistered'], [child(2).chatId, handoff, 'unregistered'],
    ]);
    const text = await team('discover');
    expect(text.out).toContain(`fork:${fork.sourceChatId}`);
    expect(text.out).toContain(`handoff:${handoff.sourceChatId}`);
    expect(await state()).toEqual(before);
    expect((await calls()).filter(c => ['set-parent', 'resume-async', 'start-async'].includes(c.command))).toHaveLength(0);
  });

  test('legacy catalog fork and handoff links do not imply delegation', async () => {
    settings.schemaVersion = 1;
    settings.catalogChats = ['fork', 'handoff', 'delegation'].map((parentRelation, i) => {
      const { lineage, ...record } = child(i + 1);
      return { ...record, parentRelation };
    });
    await mock();
    const result = await team('discover', '--json');
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).chats.map((c: any) => c.chatId)).toEqual([child(3).chatId]);
  });

  test('a discovered existing delegate can be explicitly registered, removed, and restored under its original label', async () => {
    settings.catalogChats = [child(1)];
    settings.existingParent = { chatId: leadId, relation: 'delegation' };
    await mock();
    expect(JSON.parse((await team('discover', '--json')).out).chats[0].rosterStatus).toBe('unregistered');
    const args = ['add-existing', 'found', '--from', child(1).chatId, '--description', 'Own existing work', '--disable-reply'];
    expect((await team(...args)).code).toBe(0);
    expect(JSON.parse((await team('discover', '--json')).out).chats).toEqual([]);
    expect((await team('remove-agent', 'found')).code).toBe(0);
    expect(JSON.parse((await team('discover', '--json')).out).chats[0])
      .toMatchObject({ rosterStatus: 'removed', labels: ['found'] });
    expect((await team(...args)).code).toBe(0);
    expect((await state()).members).toHaveLength(1);
    expect(JSON.parse((await team('discover', '--json')).out).chats).toEqual([]);
    expect((await calls()).filter(c => ['start-async', 'resume-async'].includes(c.command))).toHaveLength(0);
  });

  test('discovery is lock-free and returns an explicit empty result', async () => {
    const result = await execute(['flock', path.join(teamDir, '.lock'), path.join(teamDir, 'team'), 'discover']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('No unregistered, removed, or unresolved delegated chats found.');
    expect(JSON.parse((await team('discover', '--json')).out)).toEqual({ chatId: leadId, chats: [] });
  });

  test.each([
    null, { chats: [], page: null }, { chats: null, page: { hasMore: false } },
    { ...page([]), page: { offset: 0, limit: 100, hasMore: true, nextOffset: 0 } },
    { ...page([child(1)]), page: { offset: 0, limit: 100, hasMore: true, nextOffset: 2 } },
    { ...page([]), page: { offset: 1, limit: 100, hasMore: false, nextOffset: null } },
    page([child(1, { parentChatId: '1794685278640099' })]),
    page([child(1, { lineage: undefined })]), page([child(1, { tags: null })]),
    page([child(1, { lineage: { kind: 'unknown', sourceChatId: leadId, transcriptViewId: 'view', ordinal: 0 } })]),
    page([child(1, { lineage: { kind: 'fork', sourceChatId: 'bad', transcriptViewId: 'view', ordinal: 0 } })]),
    page([child(1, { lineage: { kind: 'fork', sourceChatId: child(1).chatId, transcriptViewId: 'view', ordinal: 0 } })]),
    page([child(1, { lineage: { kind: 'fork', sourceChatId: leadId, transcriptViewId: '', ordinal: 0 } })]),
    page([child(1, { lineage: { kind: 'fork', sourceChatId: leadId, transcriptViewId: 'view', ordinal: -1 } })]),
    page([child(1, { parentRelation: 'delegation' })]),
    page([child(1, { chatId: 'bad-id' })]), page([child(0)]), page([child(1, { title: null })]),
  ])('discovery rejects malformed catalog evidence without partial output: %j', async response => {
    settings.catalogPages = { 0: response };
    await mock();
    const saved = await state();
    const result = await team('discover', '--json');
    expect(result.code).not.toBe(0);
    expect(result.out).toBe('');
    expect(result.err).toContain('discovery');
    expect(await state()).toEqual(saved);
  });

  test('discovery never presents a failed later page as complete or prints partial candidates', async () => {
    settings.catalogPages = { 0: page([child(1)], 0, true) };
    settings.catalogFailureOffset = 1;
    await mock();
    const saved = await state();
    const before = (await calls()).length;
    const result = await team('discover');
    expect(result.code).not.toBe(0);
    expect(result.out).toBe('');
    expect((await calls()).slice(before).map(c => c.command)).toEqual(['chats', 'chats']);
    expect(await state()).toEqual(saved);
  });

  test('discovery refuses mutation flags, targets, and connection overrides before querying', async () => {
    const before = await calls();
    for (const args of [['label'], ['--all'], ['--stdin'], ['--from', child(1).chatId], ['--runtime', 'controller']]) {
      expect((await team('discover', ...args)).code).not.toBe(0);
    }
    expect(await calls()).toEqual(before);
  });
});

describe('manager profiles', () => {
  test('setup copies shared config once and preserves manager-local edits across reinitialization', async () => {
    const seed = path.join(configDir, 'garcon-manager.conf');
    const local = path.join(teamDir, 'garcon-manager.conf');
    const source = await readFile(seed, 'utf8');
    expect(await readFile(local, 'utf8')).toBe(source);
    expect((await stat(local)).mode & 0o777).toBe(0o600);
    expect((await team('modify-profile', 'default', '--disable-reply')).code).toBe(0);
    const modified = await readFile(local, 'utf8');
    expect(await readFile(seed, 'utf8')).toBe(source);
    await writeFile(seed, 'invalid shared seed');
    const result = await init();
    expect(result.code).toBe(0);
    expect(result.out).toContain(`config: ${local}`);
    expect(await readFile(local, 'utf8')).toBe(modified);
    expect((await add()).code).toBe(0);
    expect((await state()).members[0].replyToken).toBeUndefined();
  });

  test('existing teams without a local config migrate from the seed without changing their roster', async () => {
    await add();
    const saved = await state();
    const local = path.join(teamDir, 'garcon-manager.conf');
    await rm(local);
    const seed = '[profile:default]\nspec=inherit\nprompt=Fresh seed.\nreply=false\n';
    await writeFile(path.join(configDir, 'garcon-manager.conf'), seed);
    expect((await init()).code).toBe(0);
    expect(await readFile(local, 'utf8')).toBe(seed);
    expect(await state()).toEqual(saved);
  });

  test('profile mutations are local and do not change existing agents or another manager', async () => {
    await add();
    const saved = await state();
    expect((await team('modify-profile', 'default', '--disable-reply', '--omit-common')).code).toBe(0);
    expect(await state()).toEqual(saved);
    settings.parent.id = '1794685278640002';
    await mock();
    expect((await init(settings.parent.id, ['--garcon-path', path.join(root, 'repo')])).code).toBe(0);
    const otherDir = path.join(configDir, 'garcon-manager', settings.parent.id);
    const other = parseConfig(await readFile(path.join(otherDir, 'garcon-manager.conf'), 'utf8'));
    expect(other.profiles.get('default')?.reply).toBeUndefined();
    expect(other.profiles.get('default')?.['omit-common']).toBeUndefined();
  });

  test('stdin profiles preserve multiline text, accept alias specs, and apply both defaults', async () => {
    const local = path.join(teamDir, 'garcon-manager.conf');
    const seed = await readFile(path.join(configDir, 'garcon-manager.conf'), 'utf8');
    await writeFile(local, await readFile(local, 'utf8') + '\n[spec-alias]\ncustom-spec=claude:review-model\n');
    const prompt = 'Custom instructions.\nLiteral # = ${HOME} and $(touch never-execute).\n';
    const before = await calls();
    const result = await execute([path.join(teamDir, 'team'), 'add-profile', 'custom-role', '--stdin',
      '--spec', 'custom-spec:high', '--omit-common', '--disable-reply'], prompt);
    expect(result.code).toBe(0);
    expect(await calls()).toEqual(before);
    const config = await managerConfig();
    const profile = config.profiles.get('custom-role')!;
    expect(profile).toMatchObject({ spec: 'custom-spec:high', 'omit-common': 'true', reply: 'false' });
    expect(profile.prompt).toBeUndefined();
    expect(await readFile(profile['prompt-file']!, 'utf8')).toBe(prompt);
    expect((await stat(profile['prompt-file']!)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(profile['prompt-file']!))).mode & 0o777).toBe(0o700);
    expect(config.aliases.get('custom-spec')).toBe('claude:review-model');
    expect(await readFile(path.join(configDir, 'garcon-manager.conf'), 'utf8')).toBe(seed);
    expect((await team('profiles')).out).toContain('omit-common=true\treply=false');
    expect((await add('custom', ['--profile', 'custom-role'])).code).toBe(0);
    const start = (await calls()).find(c => c.command === 'start-async');
    expect(start.input).toStartWith(prompt.trim() + '\n\nResponsibility:');
    expect(start.args[start.args.indexOf('--agent') + 1]).toBe('claude');
    expect(start.args[start.args.indexOf('--model') + 1]).toBe('review-model');
    expect((await state()).members[0].replyToken).toBeUndefined();
    expect(await stat(path.join(root, 'never-execute')).then(() => true, () => false)).toBe(false);
  });

  test('file profiles default to inheritance and can be modified without overwriting source files', async () => {
    const source = path.join(root, 'outside-profile.md');
    await writeFile(source, 'Original external instructions.');
    expect((await team('add-profile', 'custom', '--prompt-file', source)).code).toBe(0);
    expect((await managerConfig()).profiles.get('custom')).toEqual({ spec: 'inherit', 'prompt-file': source });
    expect((await team('modify-profile', 'custom', '--spec', 'codex:new-model:high', '--disable-reply', '--omit-common')).code).toBe(0);
    const before = (await managerConfig()).profiles.get('custom')!;
    expect((await execute([path.join(teamDir, 'team'), 'modify-profile', 'custom', '--stdin'], 'Updated\nmultiline.')).code).toBe(0);
    const updated = (await managerConfig()).profiles.get('custom')!;
    expect(updated).toMatchObject({ spec: before.spec, reply: 'false', 'omit-common': 'true' });
    expect(updated['prompt-file']).not.toBe(source);
    expect(await readFile(source, 'utf8')).toBe('Original external instructions.');
    expect((await team('modify-profile', 'custom', '--include-common', '--enable-reply')).code).toBe(0);
    expect((await managerConfig()).profiles.get('custom')).toMatchObject({ 'omit-common': 'false', reply: 'true' });
    expect((await add('custom', ['--profile', 'custom'])).code).toBe(0);
    expect((await state()).members[0].replyToken).toBeDefined();
    expect((await team('remove-profile', 'custom')).code).toBe(0);
    expect((await managerConfig()).profiles.has('custom')).toBe(false);
    expect((await state()).members[0].status).toBe('active');
    expect(await readFile(updated['prompt-file']!, 'utf8')).toBe('Updated\nmultiline.');
  });

  test('modifying inline profiles switches sources cleanly and inherit clears routing overrides', async () => {
    await writeFile(path.join(teamDir, 'garcon-manager.conf'),
      '[profile:default]\nspec=codex:explicit:high\nprovider=Old Provider\nendpoint=old\nprompt=Inline text.\n');
    expect((await team('modify-profile', 'default', '--spec', 'inherit', '--prompt-file', 'prompts/REVIEW.md')).code).toBe(0);
    expect((await managerConfig()).profiles.get('default')).toEqual({ spec: 'inherit', 'prompt-file': 'prompts/REVIEW.md' });
  });

  test('reply overrides take precedence over profile defaults and conflicting flags are rejected', async () => {
    expect((await team('modify-profile', 'default', '--disable-reply')).code).toBe(0);
    expect((await add('enabled', ['--enable-reply'])).code).toBe(0);
    expect((await state()).members[0].replyToken).toBeDefined();
    expect((await add('default-off')).code).toBe(0);
    expect((await state()).members[1].replyToken).toBeUndefined();
    expect((await team('modify-profile', 'default', '--enable-reply')).code).toBe(0);
    expect((await add('disabled', ['--disable-reply'])).code).toBe(0);
    expect((await state()).members[2].replyToken).toBeUndefined();
    const before = await calls();
    expect((await add('conflict', ['--enable-reply', '--disable-reply'])).code).not.toBe(0);
    expect((await register(undefined, undefined, 'conflict', ['--enable-reply', '--disable-reply'])).code).not.toBe(0);
    expect(await calls()).toEqual(before);
    expect((await state()).members).toHaveLength(3);
  });

  test('profile commands cannot silently trim a prompt path to a different file', async () => {
    const source = path.join(root, 'custom.md');
    await writeFile(source, 'Different instructions.');
    await writeFile(`${source} `, 'Selected instructions.');
    const file = path.join(teamDir, 'garcon-manager.conf');
    const original = await readFile(file, 'utf8');
    for (const action of ['add-profile', 'modify-profile']) {
      const profile = action === 'add-profile' ? 'custom' : 'default';
      const result = await team(action, profile, '--prompt-file', `${source} `);
      expect(result.code).not.toBe(0);
      expect(result.err).toContain('surrounding whitespace');
      expect(await readFile(file, 'utf8')).toBe(original);
    }
  });

  test('absolute prompt paths preserve filesystem symlink and parent traversal semantics', async () => {
    await mkdir(path.join(root, 'sub', 'nested'), { recursive: true });
    await symlink(path.join(root, 'sub', 'nested'), path.join(root, 'link'));
    await writeFile(path.join(root, 'role.md'), 'Wrong instructions.');
    await writeFile(path.join(root, 'sub', 'role.md'), 'Selected instructions.');
    const file = `${root}/link/../role.md`;
    expect((await team('add-profile', 'literal-path', '--prompt-file', file, '--omit-common')).code).toBe(0);
    expect((await add('literal', ['--profile', 'literal-path'])).code).toBe(0);
    expect((await calls()).find(c => c.command === 'start-async').input).toStartWith('Selected instructions.');
  });

  test.each([Buffer.alloc(48 * 1024 + 1, 'a'), Buffer.from('text\0binary'), Buffer.from([0xff, 0xfe, 0x61])])('invalid prompt bytes fail before mutation and submission: %#', async bytes => {
    const file = path.join(root, 'invalid-prompt.md');
    await writeFile(file, bytes);
    const configFile = path.join(teamDir, 'garcon-manager.conf');
    const before = await readFile(configFile, 'utf8');
    expect((await team('add-profile', 'invalid', '--prompt-file', file)).code).not.toBe(0);
    expect(await readFile(configFile, 'utf8')).toBe(before);
    await writeFile(configFile, `[profile:default]\nspec=inherit\nprompt-file=${file}\n`);
    const previous = await calls();
    expect((await add()).code).not.toBe(0);
    expect((await state()).members).toHaveLength(0);
    expect(await calls()).toEqual(previous);
  });

  test('invalid profile changes leave config, prompts, and roster untouched', async () => {
    const file = path.join(teamDir, 'garcon-manager.conf');
    const original = await readFile(file, 'utf8');
    const roster = await state();
    const previousCalls = await calls();
    for (const args of [
      ['add-profile', 'default', '--stdin'], ['add-profile', 'new'], ['add-profile', '../bad', '--stdin'],
      ['add-profile', 'new', '--stdin', '--prompt-file', 'prompts/FIND.md'],
      ['add-profile', 'new', '--stdin', '--spec', 'not-a-spec'],
      ['add-profile', 'new', '--stdin', '--spec', 'inherit\n[profile:injected]\nspec=inherit\nprompt=Injected'],
      ['add-profile', 'new', '--prompt-file', '/missing/prompt.md'],
      ['add-profile', 'new', '--prompt-file', '/missing\n[profile:injected]\nspec=inherit\nprompt=Injected'],
      ['modify-profile', 'missing', '--stdin'], ['modify-profile', 'default'],
      ['modify-profile', 'default', '--enable-reply', '--disable-reply'],
      ['modify-profile', 'default', '--omit-common', '--include-common'],
      ['modify-profile', 'default', '--spec', ' inherit '],
      ['modify-profile', 'default', '--spec', ' codex:model:high '],
      ['remove-profile', 'default'], ['remove-profile', 'missing'], ['remove-profile', 'review', '--stdin'],
    ]) expect((await execute([path.join(teamDir, 'team'), ...args], 'Prompt')).code).not.toBe(0);
    for (const input of ['', ' \n', 'a\0b', 'a'.repeat(48 * 1024 + 1)]) {
      expect((await execute([path.join(teamDir, 'team'), 'add-profile', 'new', '--stdin'], input)).code).not.toBe(0);
    }
    expect(await readFile(file, 'utf8')).toBe(original);
    expect(await state()).toEqual(roster);
    expect(await calls()).toEqual(previousCalls);
    expect(await stat(path.join(teamDir, 'profile-prompts')).then(() => true, () => false)).toBe(false);
  });

  test('profile operations work offline and cannot bypass the team lock', async () => {
    settings.offline = true;
    await mock();
    const before = await calls();
    expect((await team('add-profile', 'offline', '--prompt-file', 'prompts/FIND.md')).code).toBe(0);
    expect((await team('modify-profile', 'offline', '--disable-reply')).code).toBe(0);
    expect((await team('remove-profile', 'offline')).code).toBe(0);
    expect(await calls()).toEqual(before);
    const lock = await Bun.file(path.join(teamDir, '.lock')).exists();
    expect(lock).toBe(true);
    const result = await execute(['flock', path.join(teamDir, '.lock'), path.join(teamDir, 'team'),
      'add-profile', 'blocked', '--prompt-file', 'prompts/FIND.md']);
    expect(result.code).toBe(75);
    expect((await managerConfig()).profiles.has('blocked')).toBe(false);
  });
});

describe('label messaging', () => {
  test('messages use the pinned connection, styled envelopes, and durable acceptance receipts', async () => {
    const started = await add();
    expect(started.code).toBe(0);
    expect(started.out).not.toContain('1794685278640001');
    const start = (await calls()).find(c => c.command === 'start-async');
    expect(start.args).toContain('--message-title');
    expect(start.args).toContain('--collapsible');
    expect(start.input).toContain('<garcon-manager-message>\nImplement only the assigned module.\n</garcon-manager-message>');
    expect((await team('roster')).out).not.toContain('1794685278640001');
    env.GARCON_CONFIG_DIR = '/other';
    env.GARCON_RUNTIME = 'controller';
    const body = 'Review "quotes", <garcon-manager-reply>example</garcon-manager-reply>, and literal $(touch unwanted).';
    expect(await message('builder', body)).toMatchObject({ code: 0, out: 'Message accepted for builder (new turn).\n' });
    const sent = (await calls()).at(-1);
    expect(sent.args.slice(0, 4)).toEqual(['--config-dir', configDir, '--runtime', 'executor']);
    expect(sent.args.slice(4)).toEqual(['resume-async', '1794685278640001', '--allow-steer', '--json',
      '--message-title', 'Manager message', '--color', '#0F766E', '--collapsible', '-']);
    const [record] = await deliveries();
    expect(sent.input).toBe(`<garcon-manager-message>\n${body}\n</garcon-manager-message>\n`);
    expect(record).toMatchObject({ status: 'accepted', direction: 'message', label: 'builder', content: sent.input,
      envelope: { delivery: 'new-turn', receipt: { turnId: 'message-turn' } } });
    expect((await stat(path.join(teamDir, 'messages', record.reference + '.json'))).mode & 0o777).toBe(0o600);
    expect((await state()).members[0].lastTurnId).toBe('message-turn');
    expect(await stat(path.join(root, 'unwanted')).then(() => true, () => false)).toBe(false);
    settings.busy = true;
    await mock();
    expect((await message()).out).toContain('(steered)');
  });

  test('replies are fixed-destination, styled, ID-free to the agent, and cannot override bindings', async () => {
    await add();
    const file = await replyFile();
    const prompt = (await calls()).find(c => c.command === 'start-async').input;
    const command = prompt.match(/^run (.+) --stdin with plain message text on stdin\.$/m)?.[1];
    expect(command).toBeDefined();
    expect(prompt).not.toContain('GARCON-MANAGER INSTRUCTIONS BEGIN');
    expect(prompt).not.toContain('team message');
    expect(prompt).not.toContain('builder');
    expect(prompt).not.toContain(leadId);
    expect(file).not.toContain(leadId);
    expect((await stat(file)).mode & 0o777).toBe(0o700);
    expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700);
    const before = await state();
    expect(await execute(['sh', '-c', `${command} --stdin`], 'Done; all checks passed.')).toMatchObject({ code: 0,
      out: 'Reply accepted for manager (steered).\n' });
    expect(await state()).toEqual(before);
    const sent = (await calls()).at(-1);
    const [record] = await deliveries();
    expect(sent.input).toBe('<garcon-manager-reply agent="builder">\nDone; all checks passed.\n</garcon-manager-reply>\n');
    expect(sent.args.slice(4)).toEqual(['resume-async', leadId, '--allow-steer', '--json',
      '--message-title', 'builder reply', '--color', '#7C3AED', '--collapsible', '-']);
    expect(record.direction).toBe('reply');
    const previousCalls = await calls();
    for (const args of [[], ['--stdin', 'someone'], ['--stdin', '--from', 'someone'],
      ['--stdin', '--state', '/other/state.json'], ['--stdin', '--runtime', 'controller'], ['--stdin', '--', '--stdin']]) {
      expect((await execute([file, ...args], 'Work')).code).not.toBe(0);
    }
    expect(await calls()).toEqual(previousCalls);
  });

  test.each([false, true])('no-reply omits the launcher and its instructions independently of omit-common=%s', async omit => {
    await writeFile(path.join(teamDir, 'garcon-manager.conf'),
      `[profile:default]\nspec=inherit\nomit-common=${omit}\nprompt=Do the work.\n`);
    expect((await add('builder', ['--disable-reply'])).code).toBe(0);
    expect((await state()).members[0].replyToken).toBeUndefined();
    expect(await stat(path.join(configDir, 'garcon-manager', 'replies')).then(() => true, () => false)).toBe(false);
    const start = (await calls()).find(c => c.command === 'start-async');
    expect(start.input).not.toContain(' --stdin with plain message text');
    expect(start.input).not.toContain(leadId);
    expect(start.input).not.toContain('garcon-cli');
    expect((await message()).code).toBe(0);
  });

  test('children can reply before start acceptance without contending on the roster lock', async () => {
    settings.replyDuringStart = true;
    await mock();
    expect((await add()).code).toBe(0);
    expect(JSON.parse(await readFile(path.join(root, 'immediate-reply.json'), 'utf8'))).toMatchObject({ code: 0 });
    expect((await calls()).filter(c => c.command === 'resume-async')).toHaveLength(1);
    expect((await deliveries())[0].status).toBe('accepted');
    expect((await state()).members[0].status).toBe('active');
  });

  test('reply and journal directory symlinks cannot redirect writes or cause submissions', async () => {
    const outside = path.join(root, 'outside');
    const replies = path.join(configDir, 'garcon-manager', 'replies');
    await mkdir(outside);
    await symlink(outside, replies);
    expect((await add()).code).not.toBe(0);
    expect((await state()).members).toHaveLength(0);
    expect((await calls()).filter(c => c.command === 'start-async')).toHaveLength(0);
    expect(await readdir(outside)).toEqual([]);
    await rm(replies);
    expect((await add()).code).toBe(0);
    await symlink(outside, path.join(teamDir, 'messages'));
    const before = await calls();
    expect((await message()).code).not.toBe(0);
    expect((await execute([await replyFile(), '--stdin'], 'Report')).code).not.toBe(0);
    expect(await calls()).toEqual(before);
    expect(await readdir(outside)).toEqual([]);
  });

  test('setup refuses a corrupted reply token rather than installing outside its directory', async () => {
    await add();
    const saved = await state();
    saved.members[0].replyToken = '../escape';
    await writeFile(path.join(teamDir, 'state.json'), JSON.stringify(saved));
    expect((await init()).err).toContain('invalid reply launcher token');
    expect(await stat(path.join(configDir, 'garcon-manager', 'escape')).then(() => true, () => false)).toBe(false);
  });

  test('removal disables old reply launchers and restoration rotates them', async () => {
    await add();
    const file = await replyFile();
    expect((await team('remove-agent', 'builder')).code).toBe(0);
    const before = await calls();
    expect((await execute([file, '--stdin'], 'Late reply')).code).not.toBe(0);
    expect(await calls()).toEqual(before);
    expect((await register('1794685278640001', 'Resume work', 'builder', [])).code).toBe(0);
    const replacement = await replyFile();
    expect(replacement).not.toBe(file);
    expect((await execute([file, '--stdin'], 'Stale reply')).code).not.toBe(0);
    expect((await execute([replacement, '--stdin'], 'Current reply')).code).toBe(0);
    await rm(replacement);
    expect((await init()).code).toBe(0);
    expect((await execute([replacement, '--stdin'], 'After setup')).code).toBe(0);
  });

  test('removed unresolved starts disable replies until explicit recovery', async () => {
    settings.mode = 'lost';
    await mock();
    await add();
    const file = await replyFile();
    const child = await readFile(path.join(root, 'child.json'), 'utf8');
    await rm(path.join(root, 'child.json'));
    expect((await team('remove-agent', 'builder', '--force')).code).toBe(0);
    expect((await execute([file, '--stdin'], 'Late work')).code).not.toBe(0);
    await writeFile(path.join(root, 'child.json'), child);
    expect((await team('recover', 'builder')).code).toBe(0);
    expect((await execute([file, '--stdin'], 'Recovered work')).code).toBe(0);
  });

  test.each(['pending', 'rejected', 'retired'])('messages refuse %s members without submitting', async status => {
    if (status === 'pending') settings.mode = 'lost';
    if (status === 'rejected') settings.mode = 'rejected';
    await mock();
    await add();
    if (status === 'retired') await team('remove-agent', 'builder');
    const before = await calls();
    expect((await message()).code).not.toBe(0);
    expect((await message('unknown')).code).not.toBe(0);
    expect(await calls()).toEqual(before);
    if (status === 'rejected') expect((await execute([await replyFile(), '--stdin'], 'Reply')).code).not.toBe(0);
  });

  test('invalid input is rejected before either direction submits or creates a journal', async () => {
    await add();
    const file = await replyFile();
    const before = await calls();
    for (const body of ['', ' \n', 'a\0b', 'a'.repeat(61_441), '\u00e9'.repeat(30_721)]) {
      expect((await message('builder', body)).code).not.toBe(0);
      expect((await execute([file, '--stdin'], body)).code).not.toBe(0);
    }
    expect((await team('message', 'builder')).code).not.toBe(0);
    expect((await team('message', 'builder', '--stdin', '--from', leadId)).code).not.toBe(0);
    expect((await team('message', 'builder', '--stdin', '--state', '/other/state.json')).err).toContain('state-bound');
    expect(await calls()).toEqual(before);
    expect(await stat(path.join(teamDir, 'messages')).then(() => true, () => false)).toBe(false);
  });

  test.each([
    { resumeReceipt: { chatId: leadId } }, { resumeReceipt: { commandType: 'chat-start' } },
    { resumeReceipt: { status: 'rejected' } }, { resumeReceipt: { turnId: '' } },
    { delivery: 'queued' }, { resumeOutput: 'connection lost' },
    { resumeOutput: '', resumeExit: 2 }, { resumeOutput: '{}' },
  ])('uncertain delivery keeps evidence and never retries: %j', async failure => {
    await add();
    Object.assign(settings, failure);
    await mock();
    const result = await message();
    expect(result.code).not.toBe(0);
    expect(result.err).toContain('delivery unresolved');
    expect(result.out).toBe('');
    expect((await calls()).filter(c => c.command === 'resume-async')).toHaveLength(1);
    expect((await deliveries())[0].status).toBe('unresolved');
    expect((await state()).members[0].lastTurnId).toBeUndefined();
  });

  test('accepted duplicate receipts win over CLI failure without resubmission', async () => {
    await add();
    settings.resumeReceipt = { status: 'duplicate' };
    settings.resumeExit = 3;
    settings.resumeError = 'post-acceptance diagnostic';
    await mock();
    const result = await message();
    expect(result.code).toBe(0);
    expect(result.err).toContain('Message accepted despite CLI exit 3');
    expect(result.err).toContain(settings.resumeError);
    expect((await calls()).filter(c => c.command === 'resume-async')).toHaveLength(1);
    expect((await deliveries())[0].status).toBe('accepted');
  });

  test.each(['message', 'reply'])('failed %s preserves CLI diagnostics and gives audience-specific guidance', async direction => {
    await add();
    settings.resumeOutput = '';
    settings.resumeError = `chat ${leadId} could not find a valid delivery route; inspect its active turn and paused or queued work in Garcon before retrying`;
    await mock();
    const before = await state();
    const result = direction === 'reply' ? await execute([await replyFile(), '--stdin'], 'Report') : await message();
    expect(result.code).not.toBe(0);
    expect(result.err).toContain('delivery unresolved');
    if (direction === 'reply') {
      expect(result.err).not.toContain(leadId);
      expect(result.err).not.toContain(settings.resumeError);
      expect(result.err).toContain('diagnostic journaled');
      expect(result.err).toContain('state the blocker in this chat and do not resend');
      expect(result.err).not.toContain('inspect the recipient');
    } else {
      expect(result.err).toContain(settings.resumeError);
      expect(result.err).toContain('inspect the recipient');
    }
    const [record] = await deliveries();
    expect(record).toMatchObject({ direction, status: 'unresolved', errors: settings.resumeError + '\n' });
    expect(result.err).toContain(record.reference);
    expect((await calls()).filter(c => c.command === 'resume-async')).toHaveLength(1);
    expect(await state()).toEqual(before);
  });

  test.each(['message', 'reply'])('%s spawn failures retain the cause in stderr and the journal', async direction => {
    await add();
    const file = await replyFile();
    const saved = await state();
    saved.cli = [path.join(root, 'missing-cli')];
    await writeFile(path.join(teamDir, 'state.json'), JSON.stringify(saved));
    const before = await calls();
    const result = direction === 'reply' ? await execute([file, '--stdin'], 'Report') : await message();
    expect(result.code).not.toBe(0);
    expect(result.err).toContain('delivery unresolved');
    if (direction === 'reply') {
      expect(result.err).toContain('diagnostic journaled');
      expect(result.err).toContain('state the blocker in this chat and do not resend');
      expect(result.err).not.toContain('inspect the recipient');
    } else expect(result.err).toContain('missing-cli');
    const [record] = await deliveries();
    expect(record).toMatchObject({ direction, status: 'unresolved' });
    expect(record.errors).toContain('missing-cli');
    expect(await calls()).toEqual(before);
    expect(await state()).toEqual(saved);
  });

  test.each([null, { chatId: leadId, relation: 'delegation' }, { chatId: '1794685278640009', relation: 'delegation' }])
  ('default import onboards a busy chat without applying a profile, replacing parent %j', async previous => {
    settings.busy = true;
    settings.existingParent = previous;
    await mock();
    await writeFile(path.join(teamDir, 'garcon-manager.conf'), 'invalid config');
    const before = await state();
    const count = (await calls()).length;
    expect((await register(undefined, undefined, 'reviewer', [])).code).toBe(0);
    expect((await calls()).slice(count).map(c => c.command)).toEqual(['status', 'status', 'chats', 'set-parent', 'resume-async']);
    expect(JSON.parse(await readFile(path.join(root, 'set-parent-state.json'), 'utf8'))).toEqual(before);
    const member = (await state()).members[0];
    expect(JSON.parse(await readFile(path.join(root, 'parents.json'), 'utf8'))[member.chatId])
      .toEqual({ chatId: leadId, relation: 'delegation' });
    expect(member).toMatchObject({ label: 'reviewer', onboarding: 'accepted', lastTurnId: 'message-turn' });
    expect(member.profile).toBeUndefined();
    expect(member.initialTurnId).toBeUndefined();
    const requests = (await calls()).filter(c => c.command === 'resume-async');
    expect(requests).toHaveLength(1);
    expect(requests[0].input).toContain('Keep your current task and settings');
    expect(requests[0].input).not.toContain(leadId);
    expect(requests[0].input).not.toContain('reviewer');
    expect(requests[0].input).not.toContain('GARCON-MANAGER INSTRUCTIONS BEGIN');
    expect(requests[0].input).not.toContain('team message');
    expect(requests[0].input).toContain(' --stdin with plain message text');
    expect((await calls()).filter(c => c.command === 'start-async')).toHaveLength(0);
    const command = requests[0].input.match(/^run (.+) --stdin with plain message text on stdin\.$/m)?.[1];
    expect(command).toBeDefined();
    expect((await execute(['sh', '-c', `${command} --stdin`], 'Ready')).code).toBe(0);
  });

  test('cross-executor imports require no-reply before reserving or sending', async () => {
    settings.memberChat = { executorId: 'another-executor' };
    await mock();
    const result = await register(undefined, undefined, 'remote', []);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain('use --disable-reply');
    expect((await state()).members).toHaveLength(0);
    expect((await calls()).filter(c => c.command === 'set-parent')).toHaveLength(0);
    expect((await calls()).filter(c => c.command === 'resume-async')).toHaveLength(0);
    expect((await register(undefined, undefined, 'remote')).code).toBe(0);
    expect((await state()).members[0].replyToken).toBeUndefined();
  });

  test('onboarding uncertainty retains registration and exposes the distinction', async () => {
    settings.resumeOutput = 'connection lost';
    await mock();
    const result = await register(undefined, undefined, 'reviewer', []);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain('Registered reviewer.');
    expect(result.err).toContain('registration retained; onboarding not confirmed');
    expect((await state()).members[0]).toMatchObject({ status: 'active', onboarding: 'pending' });
    expect((await team('roster')).out).toContain('onboarding unconfirmed');
    expect((await register(undefined, undefined, 'reviewer', [])).code).not.toBe(0);
    expect((await calls()).filter(c => c.command === 'resume-async')).toHaveLength(1);
  });

  test('explicit onboarding recovery preserves the reply token and never hides a resend in a message', async () => {
    settings.resumeOutput = 'connection lost';
    await mock();
    await register(undefined, undefined, 'reviewer', []);
    const original = (await state()).members[0];
    const duplicate = await register(undefined, undefined, 'reviewer', []);
    expect(duplicate.err).toContain('team onboard');
    expect(duplicate.err).not.toContain('team recover');
    expect((await team('onboard', 'reviewer')).code).not.toBe(0);
    expect((await state()).members[0]).toEqual(original);
    delete settings.resumeOutput;
    await mock();
    expect((await message('reviewer', 'Keep the current assignment.')).code).toBe(0);
    expect((await calls()).at(-1).input).not.toContain(' --stdin with plain message text');
    expect((await state()).members[0].onboarding).toBe('pending');
    const before = (await calls()).filter(c => c.command === 'resume-async').length;
    const result = await team('onboard', 'reviewer');
    expect(result.code).toBe(0);
    expect(result.out).toContain('Reply instructions accepted for reviewer');
    expect((await state()).members[0]).toMatchObject({ onboarding: 'accepted', replyToken: original.replyToken,
      lastTurnId: 'message-turn' });
    const request = (await calls()).at(-1);
    expect(request.input).toContain('Keep your current task and settings');
    expect(request.input).not.toContain(leadId);
    expect(request.input).not.toContain('reviewer');
    const command = request.input.match(/^run (.+) --stdin with plain message text on stdin\.$/m)?.[1];
    expect(command).toBeDefined();
    expect((await team('roster')).out).not.toContain('onboarding unconfirmed');
    expect((await team('onboard', 'reviewer')).code).not.toBe(0);
    expect((await calls()).filter(c => c.command === 'resume-async')).toHaveLength(before + 1);
    expect((await execute(['sh', '-c', `${command} --stdin`], 'Instructions received')).code).toBe(0);
  });

  test('unconfirmed onboarding removal is explicit and restoration rotates the reply token', async () => {
    settings.resumeOutput = 'connection lost';
    await mock();
    await register(undefined, undefined, 'reviewer', []);
    const saved = await state();
    const oldReply = await replyFile('reviewer');
    const before = await calls();
    expect((await team('remove-agent', 'reviewer')).err).toContain('onboarding is unconfirmed');
    expect(await state()).toEqual(saved);
    expect(await calls()).toEqual(before);
    expect((await team('remove-agent', 'reviewer', '--force')).code).toBe(0);
    expect((await state()).members[0]).toMatchObject({ status: 'retired', onboarding: 'pending' });
    expect((await state()).members[0].retirementReason).toBeUndefined();
    expect((await execute([oldReply, '--stdin'], 'Late reply')).code).not.toBe(0);
    expect((await team('recover', 'reviewer')).code).not.toBe(0);
    expect((await team('onboard', 'reviewer')).code).not.toBe(0);
    expect((await team('remove-agent', 'reviewer')).out).toContain('Already removed');
    expect((await calls()).slice(before.length).map(c => c.command)).toEqual(['status', 'archive']);
    delete settings.resumeOutput;
    await mock();
    expect((await register(undefined, undefined, 'reviewer', [])).code).toBe(0);
    const restored = (await state()).members[0];
    expect(restored).toMatchObject({ status: 'active', onboarding: 'accepted' });
    expect(restored.replyToken).not.toBe(saved.members[0].replyToken);
    expect((await execute([oldReply, '--stdin'], 'Old reply')).code).not.toBe(0);
  });

  test('onboard refuses ineligible members and holds the roster lock', async () => {
    await add();
    await register();
    const before = await calls();
    for (const label of ['builder', 'existing', 'unknown']) expect((await team('onboard', label)).code).not.toBe(0);
    expect(await calls()).toEqual(before);
    settings.resumeOutput = 'connection lost';
    await mock();
    await register('1794685278640004', undefined, 'unconfirmed', []);
    const saved = await state();
    const previousCalls = await calls();
    const result = await execute(['flock', path.join(teamDir, '.lock'), path.join(teamDir, 'team'), 'onboard', 'unconfirmed']);
    expect(result.code).toBe(75);
    expect(await state()).toEqual(saved);
    expect(await calls()).toEqual(previousCalls);
  });

  test('rejected and removed-rejected inspections never recommend uncertain-start recovery', async () => {
    settings.mode = 'rejected';
    await mock();
    await add();
    const before = await calls();
    for (const removed of [false, true]) {
      if (removed) await team('remove-agent', 'builder');
      const saved = await state();
      for (const action of ['status', 'export', 'wait']) {
        const result = await team(action, 'builder');
        expect(result.code).not.toBe(0);
        expect(result.err).toContain('no agent chat was accepted');
        expect(result.err).not.toContain('recover');
      }
      expect(await state()).toEqual(saved);
    }
    expect(await calls()).toEqual(before);
  });

  test('unresolved inspections still recommend tagged launch recovery', async () => {
    settings.mode = 'lost';
    await mock();
    await add();
    const before = await calls();
    for (const action of ['status', 'export', 'wait']) {
      expect((await team(action, 'builder')).err).toContain('use team recover first');
    }
    expect(await calls()).toEqual(before);
  });

  test('new labels use letters/digits/dashes while existing labels and profile names remain compatible', async () => {
    const before = await calls();
    for (const label of ['bad_label', 'bad.label', '-bad', 'a'.repeat(65), 'white space', '../escape']) {
      expect((await add(label)).code).not.toBe(0);
      expect((await register(undefined, undefined, label)).code).not.toBe(0);
    }
    expect(await calls()).toEqual(before);
    await writeFile(path.join(teamDir, 'garcon-manager.conf'),
      'default-profile=custom.profile\n[profile:custom.profile]\nspec=inherit\nprompt=Work.\n');
    expect((await add('Agent-1')).code).toBe(0);
    const saved = await state();
    saved.members[0].label = 'old_agent.v1';
    await writeFile(path.join(teamDir, 'state.json'), JSON.stringify(saved));
    expect((await message('old_agent.v1')).code).toBe(0);
    expect((await team('remove-agent', 'old_agent.v1')).code).toBe(0);
    expect((await register('1794685278640001', 'Restored', 'old_agent.v1')).code).toBe(0);
    expect((await state()).members[0].label).toBe('old_agent.v1');
  });

  test('restoration requires the original label but ignores unrelated reservations of the chat ID', async () => {
    await add();
    await team('remove-agent', 'builder');
    settings.mode = 'rejected';
    await mock();
    await add('1794685278640001');
    expect((await register('1794685278640001', 'Work', 'different')).err).toContain('restore it using that label');
    expect((await register('1794685278640001', 'Work', 'builder')).code).toBe(0);
  });

  test('label inspections resolve the chat and exact latest accepted turn without new submissions', async () => {
    await add();
    expect((await team('status', 'builder')).out).toBe('builder: idle; queued: 0; paused: no\n');
    expect((await team('wait', 'builder')).code).toBe(0);
    expect((await calls()).at(-1).args.slice(4)).toEqual(['wait', '1794685278640001', '--turn', 'turn-accepted', '--json']);
    await message();
    expect((await team('wait', 'builder')).code).toBe(0);
    expect((await calls()).at(-1).args.slice(4)).toEqual(['wait', '1794685278640001', '--turn', 'message-turn', '--json']);
    expect((await team('export', 'builder')).code).toBe(0);
    expect((await calls()).at(-1).args.slice(4)).toEqual(['export', '1794685278640001', '--format', 'markdown']);
    await register();
    const before = await calls();
    expect((await team('wait', 'existing')).err).toContain('no accepted turn recorded');
    expect((await team('status', 'unknown')).code).not.toBe(0);
    expect(await calls()).toEqual(before);
  });
});

describe('one-shot agents and idle waits', () => {
  async function nativeProfile(spec = 'claude:test-model:high', reply = false) {
    const bin = path.join(root, 'bin');
    await mkdir(bin, { recursive: true });
    const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    for (const agent of ['codex', 'claude', 'pi', 'opencode']) {
      const file = path.join(bin, agent);
      await writeFile(file, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(path.join(skill, 'tests', 'fake-native.ts'))} ${agent} "$@"\n`, { mode: 0o700 });
    }
    await writeFile(path.join(bin, 'ccp'), `#!/bin/sh\n[ "\${0##*/}" = agy ] || exit 13\nexec ${shellQuote(process.execPath)} ${shellQuote(path.join(skill, 'tests', 'fake-native.ts'))} agy "$@"\n`, { mode: 0o700 });
    await symlink('ccp', path.join(bin, 'agy'));
    delete env.GARCON_ANTIGRAVITY_BINARY;
    env.PATH = `${bin}:${process.env.PATH}`;
    env.HOME = root;
    env.CODEX_HOME = path.join(root, '.codex');
    settings.parent.projectPath = root;
    await mock();
    expect((await team('add-profile', 'oneshot', '--prompt-file', 'prompts/IMPLEMENT.md', '--one-shot', '--spec', spec,
      reply ? '--enable-reply' : '--disable-reply')).code).toBe(0);
  }
  async function nativeCalls() {
    return (await readFile(path.join(root, 'native-calls.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  }
  async function runRecord(label = 'builder') {
    const member = (await state()).members.find((m: any) => m.label === label);
    return JSON.parse(await readFile(path.join(path.dirname(teamDir), 'runs', member.oneShot, 'run.json'), 'utf8'));
  }

  test.each(['codex:model:high', 'claude:model:high', 'pi:vendor:model:high', 'opencode:vendor:model:variant', 'agy:model:high'])('native %s starts asynchronously and automatically delivers its final response', async spec => {
    await nativeProfile(spec);
    settings.nativeGate = true;
    env.ANTHROPIC_API_KEY = 'test-only-do-not-inherit';
    await mock();
    const result = await add('builder', ['--profile', 'oneshot']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('Final response will arrive asynchronously');
    const saved = await state();
    const member = saved.members[0];
    expect(member).toMatchObject({ status: 'active', context: { executor: 'launcher-host', permissions: 'native-cli' } });
    expect(member.chatId).toBeUndefined();
    expect(member.replyToken).toBeUndefined();
    expect((await calls()).some(c => c.command === 'start-async')).toBe(false);
    expect((await team('status', 'builder')).out).toContain('running');
    expect((await team('wait-agent', 'builder', '--timeout-ms', '0')).err).toContain('timed out');
    expect((await message()).err).toContain('cannot receive follow-up');
    expect((await team('remove-agent', 'builder')).err).toContain('one-shot agent is busy');
    expect((await team('describe', 'builder', '--description', member.description)).code).toBe(0);
    saved.members[0].updatedAt = (await state()).members[0].updatedAt;
    await writeFile(path.join(root, 'release-native'), '');
    const waited = await execute([path.join(teamDir, 'wait-agent'), 'builder', '--timeout-ms', '10000']);
    expect(waited.code).toBe(0);
    expect(waited.out).toContain('idle; result: finished; callback: accepted');
    const requests = (await calls()).filter(c => c.command === 'resume-async');
    expect(requests).toHaveLength(1);
    expect(requests[0].args).toContain('--allow-steer');
    expect(requests[0].args[5]).toBe(leadId);
    expect(requests[0].input).toContain('<garcon-manager-reply agent="builder"');
    expect(requests[0].input).toContain('Final native response.');
    expect((await team('export', 'builder')).out).toBe('Final native response.' + (spec.startsWith('claude') || spec.startsWith('pi') ? '\n' : ''));
    expect(await state()).toEqual(saved);
    const native = (await nativeCalls()).find(c => c.args[0] !== 'mcp');
    expect(native.depth).toBe('1');
    expect(native.input).toContain('Your final response is automatically delivered');
    expect(native.input).not.toContain(leadId);
    expect(native.input).not.toContain('builder');
    expect(native.cwd).toContain(member.oneShot);
    expect(native.cwd).not.toContain(leadId);
    if (spec.startsWith('codex')) {
      expect(native.args).toContain('--output-last-message');
      expect(native.args).toContain('--ephemeral');
      expect(native.args).toContain('mcp_servers={"test-server"={enabled=false}}');
    } else if (spec.startsWith('claude')) {
      expect(native.args).toContain('--no-session-persistence');
      expect(native.anthropic).toBeUndefined();
    } else if (spec.startsWith('pi')) expect(native.args).toContain('--no-session');
    else if (spec.startsWith('opencode')) expect(JSON.parse(native.config).agent.manager_report.permission.task).toBe('deny');
    else {
      expect(native.args).toEqual(['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands',
        '--add-dir', root, '--model=model', '--effort', 'high', '--print=']);
      expect(native.autoUpdate).toBe('true');
      const policy = await readFile(path.join(native.cwd, 'policy.md'), 'utf8');
      const task = await readFile(path.join(native.cwd, 'prompt.md'), 'utf8');
      expect(JSON.parse(native.input)).toEqual({ event: 'user', message: { content: policy + '\n\n' + task } });
    }
    expect((await add('builder', ['--profile', 'oneshot'])).code).not.toBe(0);
    expect((await team('remove-agent', 'builder')).code).toBe(0);
    expect((await add('builder', ['--profile', 'oneshot'])).code).not.toBe(0);
    expect((await team('recover', 'builder')).code).not.toBe(0);
  });

  test('optional one-shot progress replies expire at completion but the final callback is independent', async () => {
    await nativeProfile('claude:model:high', true);
    settings.nativeGate = true;
    await mock();
    await add('builder', ['--profile', 'oneshot']);
    const launcher = await replyFile();
    expect((await execute([launcher, '--stdin'], 'Progress only')).code).toBe(0);
    await writeFile(path.join(root, 'release-native'), '');
    expect((await team('wait-agent', 'builder', '--timeout-ms', '10000')).code).toBe(0);
    const before = await calls();
    expect(before.filter(c => c.command === 'resume-async')).toHaveLength(2);
    expect((await execute([launcher, '--stdin'], 'Late duplicate')).code).not.toBe(0);
    expect(await calls()).toEqual(before);
  });

  test.each([{ nativeExit: 9 }, { nativeMissingFinal: true }])('native failures are retained and reported once: %j', async failure => {
    await nativeProfile();
    Object.assign(settings, failure);
    await mock();
    expect((await add('builder', ['--profile', 'oneshot'])).code).toBe(0);
    expect((await team('wait-agent', 'builder', '--timeout-ms', '10000')).out).toContain('result: failed');
    expect((await runRecord()).error).toBeDefined();
    expect((await calls()).filter(c => c.command === 'resume-async')).toHaveLength(1);
    expect((await calls()).at(-1).input).toContain('One-shot failed');
    expect((await add('builder', ['--profile', 'oneshot'])).code).not.toBe(0);
  });

  test('callback failure never restarts native work or retries delivery', async () => {
    await nativeProfile();
    settings.resumeOutput = 'connection lost';
    await mock();
    await add('builder', ['--profile', 'oneshot']);
    expect((await team('wait-agent', 'builder', '--timeout-ms', '10000')).out).toContain('callback: unresolved');
    expect((await runRecord()).callbackError).toContain('delivery unresolved');
    expect((await team('export', 'builder')).out).toContain('Final native response');
    expect((await team('wait-agent', 'builder')).code).toBe(0);
    expect(await nativeCalls()).toHaveLength(1);
    expect((await calls()).filter(c => c.command === 'resume-async')).toHaveLength(1);
  });

  test('large final responses remain fully exportable and generate a bounded notification', async () => {
    await nativeProfile();
    settings.nativeOutput = 'x'.repeat(70_000);
    await mock();
    await add('builder', ['--profile', 'oneshot']);
    expect((await team('wait-agent', 'builder', '--timeout-ms', '10000')).code).toBe(0);
    expect((await team('export', 'builder')).out.trim()).toBe(settings.nativeOutput);
    expect((await calls()).at(-1).input).toContain('use team export builder');
  });

  test('native admission rejects routed inheritance before reserving a label', async () => {
    await nativeProfile('inherit');
    expect((await add('builder', ['--profile', 'oneshot'])).err).toContain('cannot inherit a Garcon API route');
    expect((await state()).members).toHaveLength(0);
    settings.parent.apiProviderId = null;
    settings.parent.modelEndpointId = null;
    settings.parent.modelProtocol = null;
    await mock();
    expect((await add('builder', ['--profile', 'oneshot'])).code).toBe(0);
    expect((await team('wait-agent', 'builder', '--timeout-ms', '10000')).code).toBe(0);
    expect((await state()).members[0].spec).toMatchObject({ agent: 'codex', model: 'parent-model', effort: 'xhigh' });
  });

  test.each(['codex', 'claude', 'pi', 'opencode', 'antigravity'])('native %s maps inherited none without forwarding Garcon-only effort', async agent => {
    await nativeProfile('inherit');
    Object.assign(settings.parent, { agentId: agent, model: ['pi', 'opencode'].includes(agent) ? 'vendor/model' : 'model',
      apiProviderId: null, modelEndpointId: null, modelProtocol: null, thinkingMode: 'none' });
    await mock();
    expect((await add('builder', ['--profile', 'oneshot'])).code).toBe(0);
    expect((await team('wait-agent', 'builder', '--timeout-ms', '10000')).out).toContain('result: finished');
    expect((await state()).members[0].spec.effort).toBe(agent === 'pi' ? 'off' : undefined);
    const native = (await nativeCalls()).find(c => c.args[0] !== 'mcp');
    if (agent === 'pi') expect(native.args.slice(native.args.indexOf('--thinking'), native.args.indexOf('--thinking') + 2)).toEqual(['--thinking', 'off']);
    else expect(native.args.some((arg: string) => /--effort|--variant|model_reasoning_effort/.test(arg))).toBe(false);
  });

  test.each(['codex', 'claude', 'pi', 'opencode', 'antigravity'])('native %s rejects unsupported inherited ultra before reservation', async agent => {
    await nativeProfile('inherit');
    Object.assign(settings.parent, { agentId: agent, model: ['pi', 'opencode'].includes(agent) ? 'vendor/model' : 'model',
      apiProviderId: null, modelEndpointId: null, modelProtocol: null, thinkingMode: 'ultra' });
    await mock();
    const result = await add('builder', ['--profile', 'oneshot']);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain('effort');
    expect((await state()).members).toHaveLength(0);
  });

  test.each([
    ['pi', 'vendor/model', 'xhigh'], ['codex', 'older-model', 'xhigh'],
    ['codex', 'gpt-6-astra', 'max'], ['codex', 'gpt-6.1-sol', 'max'], ['codex', 'gpt-6.1-terra', 'max'],
    ['codex', 'gpt-6-sol', 'max'], ['codex', 'gpt-6-luna', 'max'], ['codex', 'gpt-5.6', 'max'],
    ['codex', 'gpt-5.6-sol', 'max'], ['codex', 'gpt-5.6future', 'xhigh'],
  ])('inherited max matches Garcon for %s %s', async (agent, model, effort) => {
    await nativeProfile('inherit');
    Object.assign(settings.parent, { agentId: agent, model, thinkingMode: 'max',
      apiProviderId: null, modelEndpointId: null, modelProtocol: null });
    await mock();
    expect((await add('builder', ['--profile', 'oneshot'])).code).toBe(0);
    expect((await team('wait-agent', 'builder', '--timeout-ms', '10000')).out).toContain('result: finished');
    expect((await state()).members[0].spec.effort).toBe(effort);
    const native = (await nativeCalls()).find(c => c.args[0] !== 'mcp');
    if (agent === 'pi') expect(native.args.slice(native.args.indexOf('--thinking'), native.args.indexOf('--thinking') + 2)).toEqual(['--thinking', effort]);
    else expect(native.args).toContain(`model_reasoning_effort="${effort}"`);
  });

  test.each(['pi:vendor:model:max', 'codex:older-model:max'])('explicit native max remains unchanged: %s', async spec => {
    await nativeProfile(spec);
    expect((await add('builder', ['--profile', 'oneshot'])).code).toBe(0);
    expect((await team('wait-agent', 'builder', '--timeout-ms', '10000')).out).toContain('result: finished');
    expect((await state()).members[0].spec.effort).toBe('max');
    const native = (await nativeCalls()).find(c => c.args[0] !== 'mcp');
    if (spec.startsWith('pi')) expect(native.args).toContain('max');
    else expect(native.args).toContain('model_reasoning_effort="max"');
  });

  test('explicit OpenCode variants remain unrestricted', async () => {
    await nativeProfile('opencode:vendor:model:ultra');
    expect((await add('builder', ['--profile', 'oneshot'])).code).toBe(0);
    expect((await team('wait-agent', 'builder', '--timeout-ms', '10000')).code).toBe(0);
    expect((await nativeCalls())[0].args).toContain('ultra');
  });

  test('Antigravity snapshots agy-allow per launch and omits settings after clearing it', async () => {
    await nativeProfile('agy:gemini-4-neon:xhigh');
    const rules = ['command(git status)', 'command(regex:git (diff|log) -n [0-9]{1,2})'];
    const allow = JSON.stringify(rules);
    expect((await team('modify-profile', 'oneshot', '--agy-allow', allow)).code).toBe(0);
    expect((await team('profiles')).out).toContain('agy-allow=' + allow);
    expect((await team('modify-profile', 'oneshot', '--omit-common')).code).toBe(0);
    expect((await add('first', ['--profile', 'oneshot'])).code).toBe(0);
    expect((await team('modify-profile', 'oneshot', '--agy-allow', '[]')).code).toBe(0);
    expect((await team('profiles')).out).not.toContain('agy-allow=');
    expect((await team('wait-agent', 'first')).out).toContain('result: finished');
    expect((await add('second', ['--profile', 'oneshot'])).code).toBe(0);
    expect((await team('wait-agent', 'second')).out).toContain('result: finished');
    const [first, second] = await nativeCalls();
    expect(first.args).toEqual(['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands',
      '--add-dir', root, '--model=gemini-4-neon', '--effort', 'xhigh',
      '--settings', JSON.stringify({ permissions: { allow: rules } }), '--print=']);
    expect(first.input).not.toContain(rules[0]);
    expect(second.args).not.toContain('--settings');
    expect(second.args).not.toContain('--dangerously-skip-permissions');
  });

  test('Antigravity profile edits reject invalid permission changes without altering the config', async () => {
    const flags = ['--agy-allow', '["command(git status)"]'];
    expect((await team('add-profile', 'checks', '--prompt-file', 'prompts/REVIEW.md',
      '--spec', 'antigravity:default:default', '--one-shot', ...flags)).code).toBe(0);
    expect((await managerConfig()).profiles.get('checks')?.['agy-allow']).toEqual(['command(git status)']);
    expect((await team('modify-profile', 'checks', '--agy-allow', '["command(git diff --stat)"]')).code).toBe(0);
    const saved = await managerConfig();
    expect(saved.profiles.get('checks')?.['agy-allow']).toEqual(['command(git diff --stat)']);
    for (const change of [['--persistent'], ['--spec', 'claude:other:high'], ['--agy-allow', '{"allow":["command(*)"]}']]) {
      expect((await team('modify-profile', 'checks', ...change)).code).not.toBe(0);
      expect(await managerConfig()).toEqual(saved);
    }
    expect((await add('invalid', flags)).err).toContain('unsupported option');
    expect((await team('modify-profile', 'checks', '--persistent', '--agy-allow', '[]')).code).toBe(0);
    expect((await managerConfig()).profiles.get('checks')?.['agy-allow']).toBeUndefined();
  });

  test('inherited agy-allow requires an Antigravity parent before reserving a label', async () => {
    await nativeProfile('inherit');
    Object.assign(settings.parent, { apiProviderId: null, modelEndpointId: null, modelProtocol: null });
    await mock();
    expect((await team('modify-profile', 'oneshot', '--agy-allow', '["read_file(src)"]')).code).toBe(0);
    expect((await add('builder', ['--profile', 'oneshot'])).err).toContain('agy-allow');
    expect((await state()).members).toHaveLength(0);
    Object.assign(settings.parent, { agentId: 'antigravity', model: null, thinkingMode: 'none' });
    await mock();
    expect((await add('builder', ['--profile', 'oneshot'])).code).toBe(0);
    expect((await team('wait-agent', 'builder')).out).toContain('result: finished');
    const [call] = await nativeCalls();
    expect(call.args).toContain('{"permissions":{"allow":["read_file(src)"]}}');
  });

  test('Antigravity prefers the installed wrapper over a shadowing raw binary and honors an explicit override', async () => {
    await nativeProfile('inherit');
    Object.assign(settings.parent, { agentId: 'antigravity', model: null, thinkingMode: 'none',
      apiProviderId: null, modelEndpointId: null, modelProtocol: null });
    await mock();
    const rawDir = path.join(root, 'raw');
    const raw = path.join(rawDir, 'agy');
    await mkdir(rawDir);
    await writeFile(raw, '#!/bin/sh\ntouch "$MANAGER_TEST_ROOT/raw-called"\nexit 32\n', { mode: 0o700 });
    env.PATH = `${rawDir}:${env.PATH}`;
    expect((await add('builder', ['--profile', 'oneshot'])).code).toBe(0);
    expect((await team('wait-agent', 'builder', '--timeout-ms', '10000')).out).toContain('result: finished');
    const [wrapped] = await nativeCalls();
    expect(wrapped.args.some((s: string) => s.startsWith('--model') || s.startsWith('--effort'))).toBe(false);
    expect(JSON.parse(await readFile(path.join(wrapped.cwd, 'request.json'), 'utf8')).binary).toBe(path.join(root, 'bin', 'agy'));
    settings.nativeExit = 23;
    await mock();
    expect((await add('refused', ['--profile', 'oneshot'])).code).toBe(0);
    expect((await team('wait-agent', 'refused', '--timeout-ms', '10000')).out).toContain('result: failed');
    expect((await runRecord('refused')).error).toContain('exited 23');
    expect(await Bun.file(path.join(root, 'raw-called')).exists()).toBe(false);
    env.GARCON_ANTIGRAVITY_BINARY = raw;
    expect((await add('direct', ['--profile', 'oneshot'])).code).toBe(0);
    expect((await team('wait-agent', 'direct', '--timeout-ms', '10000')).out).toContain('result: failed');
    expect((await runRecord('direct')).error).toContain('exited 32');
    expect(await Bun.file(path.join(root, 'raw-called')).exists()).toBe(true);
    expect(await nativeCalls()).toHaveLength(2);
    env.GARCON_ANTIGRAVITY_BINARY = raw + '-missing';
    expect((await add('no-binary', ['--profile', 'oneshot'])).err).toContain('native harness not found');
    expect((await state()).members).toHaveLength(3);
  });

  test.each(['error', 'interrupted', 'print_timeout', 'denied', 'empty', 'no-model-turn', 'extra-turn', 'missing', 'duplicate', 'malformed', 'nonzero'])(
    'Antigravity %s stream never delivers partial text or retries', async fault => {
      await nativeProfile('agy:default:default');
      const turn: any = { status: 'SUCCESS', response: 'NOT FINAL', num_turns: 1 };
      if (fault === 'denied') turn.denied_actions = [{ action: 'command' }];
      if (fault === 'error') turn.status = 'ERROR';
      if (fault === 'interrupted' || fault === 'print_timeout') turn.finished_reason = fault;
      if (fault === 'empty') turn.response = '   ';
      if (fault === 'no-model-turn') turn.num_turns = 0;
      if (fault === 'extra-turn') turn.num_turns = 2;
      const record = JSON.stringify({ event: 'result', result: turn }) + '\n';
      settings.agyStream = fault === 'malformed' ? '{partial' : fault === 'missing' ? '{"event":"step_update"}\n'
        : fault === 'duplicate' ? record + record : record;
      if (fault === 'nonzero') settings.nativeExit = 3;
      await mock();
      expect((await add('builder', ['--profile', 'oneshot'])).code).toBe(0);
      expect((await team('wait-agent', 'builder', '--timeout-ms', '10000')).out).toContain('result: failed; callback: accepted');
      const sent = (await calls()).filter(c => c.command === 'resume-async');
      expect(sent).toHaveLength(1);
      expect(sent[0].input).toContain('One-shot failed');
      expect(sent[0].input).not.toContain('NOT FINAL');
      if (fault === 'malformed' || fault === 'duplicate') {
        const [native] = await nativeCalls();
        expect((await runRecord()).error).toBe(`invalid Antigravity print stream; inspect ${path.join(native.cwd, 'events.log')}`);
      }
      expect(await nativeCalls()).toHaveLength(1);
    });

  test('Codex skill isolation skips dangling skill symlinks', async () => {
    await nativeProfile('codex:model:high');
    const skills = path.join(root, '.agents', 'skills');
    await mkdir(skills, { recursive: true });
    await symlink(path.join(root, 'missing-skill'), path.join(skills, 'dangling'));
    expect((await add('builder', ['--profile', 'oneshot'])).code).toBe(0);
    expect((await team('wait-agent', 'builder', '--timeout-ms', '10000')).out).toContain('result: finished');
    expect((await team('export', 'builder')).out).toBe('Final native response.');
  });

  test.each(['.agents', '.codex'])('Codex skill isolation skips a %s skill-root symlink to a regular file', async home => {
    await nativeProfile('codex:model:high');
    await mkdir(path.join(root, home), { recursive: true });
    const file = path.join(root, 'not-a-skills-directory');
    await writeFile(file, 'not a directory');
    await symlink(file, path.join(root, home, 'skills'));
    expect((await add('builder', ['--profile', 'oneshot'])).code).toBe(0);
    expect((await team('wait-agent', 'builder', '--timeout-ms', '10000')).out).toContain('result: finished');
    expect((await team('export', 'builder')).out).toBe('Final native response.');
  });

  test.each(['pi:vendor:model:default', 'opencode:vendor:model:default'])('native %s strips enclosing session environment', async spec => {
    await nativeProfile(spec);
    for (const key of ['PI_CODING_AGENT', 'PI_PROVIDER', 'PI_MODEL', 'PI_REASONING_LEVEL', 'PI_CODING_AGENT_SESSION_DIR',
      'PI_SESSION_FILE', 'PI_SESSION_ID', 'OPENCODE_SESSION_ID', 'OPENCODE_PURE']) env[key] = 'outer-session';
    env.OPENCODE_CONFIG = '/user/config.json';
    env.PI_API_KEY = 'native-auth';
    expect((await add('builder', ['--profile', 'oneshot'])).code).toBe(0);
    expect((await team('wait-agent', 'builder', '--timeout-ms', '10000')).out).toContain('result: finished');
    const native = (await nativeCalls())[0];
    if (spec.startsWith('pi:')) {
      for (const key of ['PI_CODING_AGENT', 'PI_PROVIDER', 'PI_MODEL', 'PI_REASONING_LEVEL', 'PI_CODING_AGENT_SESSION_DIR',
        'PI_SESSION_FILE', 'PI_SESSION_ID']) expect(native.nested[key]).toBeUndefined();
      expect(native.nested.PI_API_KEY).toBe('native-auth');
    }
    else {
      expect(native.nested.OPENCODE_SESSION_ID).toBeUndefined();
      expect(native.nested.OPENCODE_PURE).toBeUndefined();
      expect(native.configPath).toBe('/user/config.json');
    }
  });

  test.each(['missing', 'file', 'C:\\project\\repo', '\\\\host\\share\\repo'])('native project admission rejects %s before reservation', async project => {
    await nativeProfile();
    if (project === 'file') {
      settings.parent.projectPath = path.join(root, 'not-directory');
      await writeFile(settings.parent.projectPath, 'file');
    } else if (project === 'missing') settings.parent.projectPath = path.join(root, 'missing');
    else {
      settings.parent.projectPath = project;
      await mkdir(path.join(root, project));
    }
    await mock();
    expect((await add('builder', ['--profile', 'oneshot'])).err).toContain('one-shot project must be a directory on the launcher host');
    expect((await state()).members).toHaveLength(0);
  });

  test('worker claims tolerate a brief concurrent run-lock inspection', async () => {
    await nativeProfile();
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    const flock = quote(Bun.which('flock')!);
    const marker = quote(path.join(root, 'probe-held'));
    await writeFile(path.join(root, 'bin', 'flock'), `#!/bin/sh
case " $* " in
  *" -F "*)
    for arg do case "$arg" in */.lock) lock="$arg";; esac; done
    ${flock} "$lock" sh -c ${quote(`touch ${marker}; sleep 0.2`)} &
    while [ ! -f ${marker} ]; do sleep 0.01; done
    ;;
esac
exec ${flock} "$@"
`, { mode: 0o700 });
    expect((await add('builder', ['--profile', 'oneshot'])).code).toBe(0);
    expect((await team('wait-agent', 'builder', '--timeout-ms', '10000')).out).toContain('result: finished');
  }, 10000);

  test('missing native executables fail without a reservation or launch', async () => {
    await nativeProfile();
    await rm(path.join(root, 'bin', 'claude'));
    env.PATH = path.join(root, 'bin');
    // Keep only flock available; no real harness on PATH can be invoked by this fixture.
    await symlink(Bun.which('flock')!, path.join(root, 'bin', 'flock'));
    expect((await add('builder', ['--profile', 'oneshot'])).err).toContain('native harness not found');
    expect((await state()).members).toHaveLength(0);
  });

  test('unsafe run directories fail without a reservation or redirected files', async () => {
    await nativeProfile();
    const outside = path.join(root, 'outside-runs');
    await mkdir(outside);
    await symlink(outside, path.join(path.dirname(teamDir), 'runs'));
    expect((await add('builder', ['--profile', 'oneshot'])).code).not.toBe(0);
    expect((await state()).members).toHaveLength(0);
    expect(await readdir(outside)).toEqual([]);
  });

  test('native policy and task share the combined prompt limit before reservation', async () => {
    await nativeProfile();
    expect((await execute([path.join(teamDir, 'team'), 'modify-profile', 'oneshot', '--stdin', '--omit-common'],
      'a'.repeat(48 * 1024))).code).toBe(0);
    expect((await add('builder', ['--profile', 'oneshot'])).err).toContain('combined prompt exceeds');
    expect((await state()).members).toHaveLength(0);
    expect(await stat(path.join(path.dirname(teamDir), 'runs')).then(() => true, () => false)).toBe(false);
  });

  test('profile mode changes are explicit and preserve running-agent snapshots', async () => {
    await nativeProfile();
    await add('builder', ['--profile', 'oneshot']);
    const saved = await state();
    expect((await team('modify-profile', 'oneshot', '--persistent', '--spec', 'inherit')).code).toBe(0);
    expect((await managerConfig()).profiles.get('oneshot')?.['one-shot']).toBe('false');
    expect(await state()).toEqual(saved);
    expect((await team('modify-profile', 'oneshot', '--one-shot', '--persistent')).code).not.toBe(0);
    expect((await team('wait-agent', 'builder', '--timeout-ms', '10000')).code).toBe(0);
  });

  test('a dead one-shot worker is unresolved, never idle or reusable', async () => {
    await nativeProfile('claude:model:high', true);
    settings.nativeGate = true;
    await mock();
    await add('builder', ['--profile', 'oneshot']);
    const run = await runRecord();
    process.kill(-run.pid, 'SIGKILL');
    const result = await team('wait-agent', 'builder', '--timeout-ms', '5000');
    expect(result.code).not.toBe(0);
    expect(result.err).toContain('outcome unresolved');
    const member = (await state()).members[0];
    const dir = path.join(path.dirname(teamDir), 'runs', member.oneShot);
    expect(result.err).toContain(dir);
    expect((await team('remove-agent', 'builder')).err).toContain('outcome unresolved');
    const status = await team('status', 'builder');
    expect(status.code).not.toBe(0);
    expect(status.out).toContain(`running; callback: pending; files: ${dir}; unresolved`);
    expect((await team('export', 'builder')).err).toContain(dir);
    expect((await execute([await replyFile(), '--stdin'], 'Stale progress')).code).not.toBe(0);
    expect((await team('remove-agent', 'builder', '--force')).code).toBe(0);
    expect((await state()).members[0]).toMatchObject({ status: 'retired', retirementReason: 'unresolved' });
    const removed = await state();
    for (const flags of [[], ['--force']]) {
      expect(await team('remove-agent', 'builder', ...flags)).toMatchObject({ code: 0, out: 'Already removed: builder\n' });
      expect(await state()).toEqual(removed);
    }
    expect((await team('roster')).out).not.toContain('builder');
    expect((await team('roster', '--all')).out).toContain('builder');
    expect((await add('builder', ['--profile', 'oneshot'])).err).toContain('labels are permanent');
    expect((await calls()).filter(c => c.command === 'resume-async')).toHaveLength(0);
  });

  test('forced removal never disables a live worker', async () => {
    await nativeProfile();
    settings.nativeGate = true;
    await mock();
    expect((await add('builder', ['--profile', 'oneshot'])).code).toBe(0);
    const saved = await state();
    expect((await team('remove-agent', 'builder', '--force')).err).toContain('one-shot agent is busy');
    expect(await state()).toEqual(saved);
  });

  test('settled one-shot removal is an idempotent no-op after removal', async () => {
    await nativeProfile();
    expect((await add('builder', ['--profile', 'oneshot'])).code).toBe(0);
    expect((await team('wait-agent', 'builder', '--timeout-ms', '10000')).code).toBe(0);
    expect((await team('remove-agent', 'builder', '--force')).code).toBe(0);
    const removed = await state();
    expect(removed.members[0].retirementReason).toBeUndefined();
    for (const flags of [[], ['--force']]) {
      expect(await team('remove-agent', 'builder', ...flags)).toMatchObject({ code: 0, out: 'Already removed: builder\n' });
      expect(await state()).toEqual(removed);
    }
    expect((await calls()).filter(c => c.command === 'resume-async')).toHaveLength(1);
  });

  test('a response written before worker death remains discoverable and retained after local removal', async () => {
    await nativeProfile('codex:model:high');
    settings.nativeFinalGate = true;
    await mock();
    expect((await add('builder', ['--profile', 'oneshot'])).code).toBe(0);
    const member = (await state()).members[0];
    const dir = path.join(path.dirname(teamDir), 'runs', member.oneShot);
    const response = path.join(dir, 'response.txt');
    for (let attempt = 0; attempt < 100 && !await Bun.file(response).exists(); attempt++) await Bun.sleep(10);
    expect(await readFile(response, 'utf8')).toBe('Final native response.');
    process.kill((await runRecord()).pid, 'SIGKILL');
    const waiting = await team('wait-agent', 'builder', '--timeout-ms', '5000');
    expect(waiting.err).toContain(dir);
    expect((await team('status', 'builder')).out).toContain(`files: ${dir}; unresolved`);
    expect((await team('export', 'builder')).err).toContain(dir);
    expect((await team('remove-agent', 'builder', '--force')).code).toBe(0);
    expect(await readFile(response, 'utf8')).toBe('Final native response.');
    expect((await calls()).filter(c => c.command === 'resume-async')).toHaveLength(0);
  });

  test.each([{ nativeBadSession: true }, { nativeIncomplete: true }])('OpenCode validates final-session evidence: %j', async failure => {
    await nativeProfile('opencode:vendor:model:high');
    Object.assign(settings, failure);
    await mock();
    await add('builder', ['--profile', 'oneshot']);
    expect((await team('wait-agent', 'builder', '--timeout-ms', '10000')).out).toContain('result: failed');
    expect((await calls()).at(-1).input).toContain('One-shot failed');
    expect((await team('export', 'builder')).code).not.toBe(0);
  });

  test('idle waits observe current Garcon activity rather than an old accepted turn', async () => {
    await add();
    for (const field of ['busy', 'queued', 'paused']) {
      settings[field] = true;
      await mock();
      expect((await team('wait-agent', 'builder', '--timeout-ms', '0')).err).toContain('timed out');
      settings[field] = false;
    }
    await mock();
    expect((await team('wait-agent', 'builder')).out).toBe('builder: idle\n');
    await register();
    expect((await team('wait-agent', 'existing')).out).toBe('existing: idle\n');
    settings.busy = true;
    await mock();
    const waiting = team('wait-agent', 'builder', '--timeout-ms', '5000');
    await Bun.sleep(200);
    expect((await team('describe', 'builder', '--description', 'Still available')).code).toBe(0);
    settings.busy = false;
    await mock();
    expect((await waiting).code).toBe(0);
    expect((await calls()).filter(c => c.command === 'wait')).toHaveLength(0);
    const before = await calls();
    expect((await team('wait-agent', 'builder', '--timeout-ms', '-1')).code).not.toBe(0);
    expect(await calls()).toEqual(before);
  });

  test('short idle deadlines never start a second observation after expiration', async () => {
    await add();
    settings.busy = true;
    await mock();
    const before = (await calls()).length;
    const started = Date.now();
    expect((await team('wait-agent', 'builder', '--timeout-ms', '50')).err).toContain('timed out');
    expect(Date.now() - started).toBeLessThan(250);
    expect((await calls()).slice(before).filter(c => c.command === 'status')).toHaveLength(1);
  });
});

describe('setup CLI relocation', () => {
  let oldCli: string;
  let newCli: string;

  beforeEach(async () => {
    const bin = path.join(root, 'bin');
    const local = path.join(root, '.local', 'bin');
    await mkdir(bin);
    await mkdir(local, { recursive: true });
    oldCli = path.join(bin, 'garcon-cli');
    newCli = path.join(local, 'garcon-cli');
    await writeFile(oldCli, `#!/bin/sh\nexec "${process.execPath}" "$MANAGER_TEST_ROOT/repo/cli/main.ts" "$@"\n`, { mode: 0o700 });
    await symlink(Bun.which('flock')!, path.join(local, 'flock'));
    env.PATH = `${local}:${bin}`;
    await rm(teamDir, { recursive: true });
    expect((await init()).code).toBe(0);
    expect((await state()).cli).toEqual([oldCli]);
  });

  test('rediscovers a moved binary and preserves the roster, config and runtime', async () => {
    expect((await register('1794685278640003')).code).toBe(0);
    const saved = await state();
    const config = await managerConfig();
    await rename(oldCli, newCli);
    env.GARCON_RUNTIME = 'controller';
    const before = (await calls()).length;
    expect((await init()).code).toBe(0);
    expect(await state()).toEqual({ ...saved, cli: [newCli] });
    expect(await managerConfig()).toEqual(config);
    expect((await calls()).slice(before).map(c => [c.command, ...c.args.slice(0, 4)])).toEqual([
      ['--version', '--config-dir', configDir, '--runtime', 'executor'],
      ['status', '--config-dir', configDir, '--runtime', 'executor'],
    ]);
    expect((await team('status', 'existing')).code).toBe(0);
  });

  test('keeps an existing binary even if another is earlier on PATH or the saved one fails', async () => {
    await copyFile(oldCli, newCli);
    expect((await init()).code).toBe(0);
    expect((await state()).cli).toEqual([oldCli]);
    await writeFile(oldCli, '#!/bin/sh\nexit 1\n');
    expect((await init()).err).toContain('CLI verification failed');
    expect((await state()).cli).toEqual([oldCli]);
  });

  test('a dangling binary link can recover only after a replacement passes validation', async () => {
    const saved = await state();
    const working = path.join(root, 'working-cli');
    await rename(oldCli, working);
    await symlink('removed-target', oldCli);
    await writeFile(newCli, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    expect((await init()).err).toContain('CLI verification failed');
    expect(await state()).toEqual(saved);
    await rename(working, newCli);
    settings.offline = true;
    await mock();
    expect((await init()).err).toContain('Garcon status failed');
    expect(await state()).toEqual(saved);
    settings.offline = false;
    await mock();
    expect((await init()).code).toBe(0);
    expect((await state()).cli).toEqual([newCli]);
  });

  test('a missing binary never falls back to a repository or overrides explicit selectors', async () => {
    const saved = await state();
    await rm(oldCli);
    env.HOME = root;
    await symlink(path.join(root, 'repo'), path.join(root, 'garcon'));
    expect((await init()).err).toContain('PATH');
    expect((await init(leadId, ['--garcon-path', path.join(root, 'repo')])).err).toContain('preserves its CLI/runtime');
    expect((await init(leadId, ['--runtime', 'controller'])).err).toContain('preserves its CLI/runtime');
    expect(await state()).toEqual(saved);
  });

  test('a missing repository entry point stays bound to its repository', async () => {
    await rm(teamDir, { recursive: true });
    expect((await init(leadId, ['--garcon-path', path.join(root, 'repo')])).code).toBe(0);
    const saved = await state();
    await rm(saved.cli[1]);
    await writeFile(oldCli, '#!/bin/sh\n: > "$MANAGER_TEST_ROOT/unexpected-cli"\nexit 1\n');
    expect((await init()).err).toContain('ENOENT');
    expect(await Bun.file(path.join(root, 'unexpected-cli')).exists()).toBe(false);
    expect(await state()).toEqual(saved);
  });
});

describe('setup IPC selection', () => {
  const listeners: Bun.SocketListener[] = [];
  let initialCallCount: number;

  beforeEach(async () => {
    await rm(teamDir, { recursive: true });
    env.GARCON_RUNTIME = '';
    initialCallCount = (await calls()).length;
  });

  afterEach(() => {
    for (const listener of listeners.splice(0)) listener.stop(true);
  });

  async function socket(runtime: string) {
    const dir = path.join(configDir, runtime === 'controller' ? '.ipc' : 'executor/.ipc');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'cli.sock');
    listeners.push(Bun.listen({ unix: file, socket: { data() {} } }));
    await chmod(file, 0o600);
    return file;
  }

  function setupRuntime(...args: string[]) {
    return init(leadId, ['--garcon-path', path.join(root, 'repo'), ...args]);
  }

  async function statusRoles() {
    return (await calls()).slice(initialCallCount).filter(c => c.command === 'status').map(c => c.args[3]);
  }

  async function expectFailure(message: string, ...args: string[]) {
    const result = await setupRuntime(...args);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain(message);
    expect(await Bun.file(path.join(teamDir, 'state.json')).exists()).toBe(false);
  }

  test.each(['controller', 'executor'])('auto validates and pins the sole %s socket', async runtime => {
    await socket(runtime);
    expect((await setupRuntime()).code).toBe(0);
    expect((await state()).runtime).toBe(runtime);
    expect(await statusRoles()).toEqual(['auto', runtime]);
  });

  test('an empty config root has no default role', async () => {
    await expectFailure('no controller or executor');
    expect(await statusRoles()).toEqual([]);
  });

  test('auto accepts a 103-byte controller path even when the executor path is too long', async () => {
    const padding = 103 - Buffer.byteLength(path.join(root, 'é/.ipc/cli.sock'));
    configDir = path.join(root, 'é' + 'x'.repeat(padding));
    teamDir = path.join(configDir, 'garcon-manager', leadId);
    await socket('controller');
    await writeFile(path.join(configDir, 'executor'), '');
    expect((await setupRuntime()).code).toBe(0);
    expect((await state()).runtime).toBe('controller');
    configDir += 'x';
    teamDir = path.join(configDir, 'garcon-manager', leadId);
    await expectFailure('103 bytes');
  });

  test('leftover descriptors cannot supply a missing endpoint or override the sole socket', async () => {
    await mkdir(path.join(configDir, 'executor'));
    await writeFile(path.join(configDir, 'executor/runtime.json'), JSON.stringify({
      schemaVersion: 1, kind: 'executor-cli', startedAt: '2030-01-01T00:00:00Z',
    }), { mode: 0o600 });
    await expectFailure('no controller or executor');
    await writeFile(path.join(configDir, 'runtime.json'), 'malformed');
    await socket('controller');
    expect((await setupRuntime()).code).toBe(0);
    expect((await state()).runtime).toBe('controller');
  });

  test('two sockets require a choice even when one may be stale', async () => {
    const executor = await socket('executor');
    await rename(executor, executor + '.stale');
    listeners.pop()!.stop(true);
    await rename(executor + '.stale', executor);
    await socket('controller');
    await expectFailure('--runtime controller or --runtime executor');
    expect(await statusRoles()).toEqual([]);
    env.GARCON_RUNTIME = 'executor';
    expect((await setupRuntime('--runtime', 'controller')).code).toBe(0);
    expect(await statusRoles()).toEqual(['controller']);
    expect((await state()).runtime).toBe('controller');
  });

  test.each(['file', 'symlink', 'directory symlink', 'directory mode', 'socket mode'])(
    'auto rejects an invalid sibling without repairing it (%s), explicit runtime ignores it', async kind => {
      const valid = await socket('executor');
      const dir = path.join(configDir, '.ipc');
      const file = path.join(dir, 'cli.sock');
      if (kind === 'directory symlink') {
        await symlink(path.dirname(valid), dir);
      } else if (kind === 'socket mode') {
        await chmod(await socket('controller'), 0o644);
      } else {
        await mkdir(dir, { mode: 0o700 });
        if (kind === 'directory mode') await chmod(dir, 0o755);
        else if (kind === 'file') await writeFile(file, '', { mode: 0o600 });
        else if (kind === 'symlink') await symlink(valid, file);
      }
      await expectFailure(dir);
      if (kind === 'socket mode') expect((await stat(file)).mode & 0o777).toBe(0o644);
      if (kind === 'directory mode') expect((await stat(dir)).mode & 0o777).toBe(0o755);
      env.GARCON_RUNTIME = 'executor';
      expect((await setupRuntime()).code).toBe(0);
      expect(await statusRoles()).toEqual(['executor']);
    });

  test.each(['auto', 'controller'])('failed %s status stops setup without retrying another role', async role => {
    await socket('controller');
    settings.failRuntime = role;
    await mock();
    await expectFailure('Garcon status failed', '--runtime', 'auto');
    expect(await statusRoles()).toEqual(role === 'auto' ? ['auto'] : ['auto', 'controller']);
  });

  test('a failed explicit selection never tries the other available role', async () => {
    await socket('executor');
    settings.failRuntime = 'controller';
    await mock();
    await expectFailure('Garcon status failed', '--runtime', 'controller');
    expect(await statusRoles()).toEqual(['controller']);
  });

  test('auto refuses a role change during CLI validation', async () => {
    await socket('controller');
    await mkdir(path.join(configDir, 'executor'));
    settings.moveEndpoint = true;
    await mock();
    await expectFailure('endpoint changed');
    expect(await statusRoles()).toEqual(['auto']);
  });

  test('reruns keep the pin through ambiguity and failure even with a different environment', async () => {
    await socket('controller');
    expect((await setupRuntime()).code).toBe(0);
    const saved = await state();
    await socket('executor');
    env.GARCON_RUNTIME = 'executor';
    expect((await setupRuntime('--runtime', 'auto')).code).toBe(0);
    settings.failRuntime = 'controller';
    await mock();
    expect((await setupRuntime()).code).not.toBe(0);
    expect((await setupRuntime('--runtime', 'executor')).code).not.toBe(0);
    expect(await statusRoles()).toEqual(['auto', 'controller', 'controller', 'controller']);
    expect(await state()).toEqual(saved);
  });
});

describe('setup selection', () => {
  test('blank explicit selectors fail before writes; empty environment config defaults to HOME', async () => {
    const fresh = path.join(root, 'uninitialized');
    for (const flag of ['--config-dir', '--runtime', '--garcon-path']) {
      for (const blank of ['', ' ']) expect((await execute([process.execPath, setup, leadId, '--config-dir', fresh, flag, blank])).code).not.toBe(0);
    }
    for (const forbidden of [fresh, path.join(root, 'garcon-manager'), path.join(root, ' ')]) {
      expect(await stat(forbidden).then(() => true, () => false)).toBe(false);
    }
    env.HOME = root;
    env.GARCON_CONFIG_DIR = '';
    expect((await execute([process.execPath, setup, leadId, '--garcon-path', path.join(root, 'repo')])).code).toBe(0);
    expect((await stat(path.join(root, '.garcon', 'garcon-manager', leadId, 'state.json'))).isFile()).toBe(true);
    env.GARCON_CONFIG_DIR = ' ';
    expect((await execute([process.execPath, setup, leadId])).code).not.toBe(0);
    expect(await stat(path.join(root, ' ')).then(() => true, () => false)).toBe(false);
    env.GARCON_RUNTIME = ' ';
    expect((await init()).code).not.toBe(0);
  });
});
