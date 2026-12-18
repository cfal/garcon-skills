import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const root = process.env.MANAGER_TEST_ROOT!;
const settings = JSON.parse(await readFile(path.join(root, 'mock.json'), 'utf8'));
const args = process.argv.slice(2);
const commandArgs = args.slice(4);
const [command, target] = commandArgs;
const input = ['start-async', 'resume-async'].includes(command) ? await Bun.stdin.text() : '';
await appendFile(path.join(root, 'calls.jsonl'), `${JSON.stringify({ args, command, input })}\n`);
const value = (flag: string) => commandArgs[commandArgs.indexOf(flag) + 1];
const childId = '1794685278640001';
const parent = settings.parent;
const schemaVersion = settings.schemaVersion ?? 2;
const lineage = settings.lineage ?? null;
const parentsFile = path.join(root, 'parents.json');
const parents = JSON.parse(await readFile(parentsFile, 'utf8').catch(() => '{}'));
const archivesFile = path.join(root, 'archives.json');
const archives = JSON.parse(await readFile(archivesFile, 'utf8').catch(() => '{}'));
const forksFile = path.join(root, 'forks.json');
const forks = JSON.parse(await readFile(forksFile, 'utf8').catch(() => '{}'));
let result: any;
if (command === '--version') {
  console.log('garcon-cli test');
  process.exit(0);
} else if (command === 'status') {
  const [, configDir, , runtime] = args;
  if (settings.offline || settings.failRuntime === runtime) process.exit(3);
  if (settings.moveEndpoint && runtime === 'auto') {
    await rename(path.join(configDir, '.ipc'), path.join(configDir, 'executor/.ipc'));
  }
  if (target !== parent.id && settings.missing) { console.error('SESSION_NOT_FOUND'); process.exit(2); }
  if (target !== parent.id && settings.statusExit2) process.exit(2);
  if (target !== parent.id && settings.statusFailure) process.exit(3);
  if (forks[target] && settings.forkStatusFailure) process.exit(3);
  let tags: string[] = [];
  try {
    const child = JSON.parse(await readFile(path.join(root, 'child.json'), 'utf8'));
    if (child.chatId === target) tags = child.tags;
  } catch {}
  if (forks[target]) tags = forks[target].tags;
  result = { chat: target === parent.id ? parent : { ...parent, id: target, tags, ...settings.memberChat,
    ...(forks[target] ? settings.forkMemberChat : {}) },
    processingPhase: target === parent.id || settings.busy ? 'running' : null,
    control: { queue: { entries: settings.queued ? [{}] : [], steeringEntryId: null,
      pause: settings.paused ? {} : null } } };
  if (settings.omitQueueField) delete result.control.queue[settings.omitQueueField];
} else if (command === 'archive' || command === 'unarchive') {
  const isArchived = command === 'archive';
  const changed = (archives[target] ?? settings.archives?.[target] ?? false) !== isArchived;
  archives[target] = isArchived;
  await writeFile(archivesFile, JSON.stringify(archives));
  result = { success: true, chatId: target, isArchived, changed, isPinned: false,
    orderGroup: isArchived ? 'archived' : 'normal', ...settings.archiveResponse };
  if (settings.archiveBlockSave) {
    const file = path.join(root, 'config', 'garcon-manager', parent.id, 'state.json');
    await rename(file, file + '.before-archive');
    await mkdir(file);
  }
} else if (command === 'set-parent') {
  const stateFile = path.join(root, 'config', 'garcon-manager', parent.id, 'state.json');
  await writeFile(path.join(root, 'set-parent-state.json'), await readFile(stateFile));
  if (settings.parentError) { console.error(settings.parentError); process.exit(3); }
  const previous = parents[target] ?? settings.existingParent ?? null;
  if (schemaVersion === 1 && previous && previous.relation !== 'delegation') {
    console.error('CHAT_PARENT_LINEAGE_LOCKED: Fork and handoff ancestry cannot be changed');
    process.exit(3);
  }
  const parentChat = { chatId: commandArgs[2], relation: 'delegation' };
  parents[target] = parentChat;
  await writeFile(parentsFile, JSON.stringify(parents));
  if (settings.parentBlockSave) {
    await rename(stateFile, stateFile + '.before-set-parent');
    await mkdir(stateFile);
  }
  if (settings.parentOutput !== undefined) {
    console.log(settings.parentOutput);
    process.exit(settings.parentExit ?? 3);
  }
  result = { success: true, chatId: target,
    ...(schemaVersion === 1 ? { parentChat } : { parentChatId: parentChat.chatId }),
    changed: previous?.chatId !== parentChat.chatId,
    ...settings.parentResponse };
} else if (command === 'fork') {
  const stateFile = path.join(root, 'config', 'garcon-manager', parent.id, 'state.json');
  await writeFile(path.join(root, 'fork-state.json'), await readFile(stateFile));
  if (settings.forkError) { console.error(settings.forkError); process.exit(3); }
  if (settings.forkDelay) await Bun.sleep(settings.forkDelay);
  const id = settings.forkChatId ?? '1794685278640004';
  let tags: string[] = [];
  try {
    const child = JSON.parse(await readFile(path.join(root, 'child.json'), 'utf8'));
    if (child.chatId === target) tags = child.tags;
  } catch {}
  const fork = { chatId: id, parentChatId: null, tags,
    lineage: { kind: 'fork', sourceChatId: target, transcriptViewId: 'source-view', ordinal: 7 } };
  forks[id] = fork;
  await writeFile(forksFile, JSON.stringify(forks));
  if (settings.forkBlockSave) {
    await rename(stateFile, stateFile + '.before-fork');
    await mkdir(stateFile);
  }
  if (settings.forkBlockJournal) {
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    const journal = path.join(path.dirname(stateFile), 'forks', `${state.members.at(-1).fork.reference}.json`);
    await rename(journal, journal + '.before-fork');
    await mkdir(journal);
  }
  if (settings.forkOutput !== undefined) {
    console.log(settings.forkOutput);
    process.exit(settings.forkExit ?? 3);
  }
  result = { schemaVersion, command, sourceChatId: target,
    chat: { id, parentChatId: null, lineage: fork.lineage, ...settings.forkChat }, ...settings.forkEnvelope };
} else if (command === 'start-async') {
  if (settings.delay) await Bun.sleep(settings.delay);
  const child = { chatId: childId, parentChatId: parent.id,
    ...(schemaVersion === 1 ? { parentRelation: 'delegation' } : { lineage }),
    tags: [value('--tag')], isProcessing: false };
  if (settings.mode !== 'rejected') await writeFile(path.join(root, 'child.json'), JSON.stringify(child));
  if (settings.mode === 'lost') { console.log('connection lost'); process.exit(3); }
  if (settings.mode === 'rejected') { console.error('unsupported model'); process.exit(2); }
  if (settings.replyDuringStart) {
    const state = JSON.parse(await readFile(path.join(root, 'config', 'garcon-manager', parent.id, 'state.json'), 'utf8'));
    const file = path.join(root, 'config', 'garcon-manager', 'replies', state.members.at(-1).replyToken, 'reply');
    const reply = Bun.spawn([file, '--stdin'], { stdin: new Blob(['Immediate report']), stdout: 'pipe', stderr: 'pipe' });
    await writeFile(path.join(root, 'immediate-reply.json'), JSON.stringify({ code: await reply.exited,
      out: await new Response(reply.stdout).text(), err: await new Response(reply.stderr).text() }));
  }
  result = { schemaVersion, command, receipt: { commandType: settings.commandType ?? 'chat-start',
    clientRequestId: 'request-1', acceptedAt: '2026-11-14T00:00:00Z', chatId: childId,
    turnId: 'turn-accepted', status: settings.duplicate ? 'duplicate' : 'accepted' },
    ...(schemaVersion !== 1
      ? { parentChatId: settings.wrongParent ? childId : parent.id, lineage }
      : { parentChat: { chatId: settings.wrongParent ? childId : parent.id, relation: 'delegation' } }),
    titleUpdate: settings.mode === 'title-failure' ? { status: 'failed' } : { status: 'succeeded' } };
  if (settings.omitStartLineage) delete result.lineage;
} else if (command === 'resume-async') {
  await writeFile(path.join(root, 'resume-state.json'), await readFile(path.join(root, 'config', 'garcon-manager', parent.id, 'state.json')));
  if (settings.resumeError) console.error(settings.resumeError);
  if (settings.resumeOutput !== undefined) {
    console.log(settings.resumeOutput);
    process.exit(settings.resumeExit ?? 3);
  }
  const delivery = settings.delivery ?? (target === parent.id || settings.busy ? 'steer' : 'new-turn');
  result = { schemaVersion, command, delivery,
    ...(schemaVersion === 1 ? {} : { parentChatId: parents[target]?.chatId ?? null, lineage }),
    receipt: { commandType: delivery === 'steer' ? 'steer' : 'agent-run',
      clientRequestId: 'message-request', acceptedAt: '2026-11-14T00:00:00Z', chatId: target,
      turnId: 'message-turn', status: 'accepted', ...settings.resumeReceipt } };
} else if (command === 'list' && target === 'models') {
  result = { models: settings.models ?? [{ value: parent.model, rawModel: parent.model,
    providerId: parent.apiProviderId, endpointId: parent.modelEndpointId, protocol: parent.modelProtocol }] };
  if (settings.removeCliAfterCatalog) await rm(process.argv[1]);
} else if (command === 'chats') {
  if (settings.offline) process.exit(3);
  const offset = commandArgs.includes('--offset') ? Number(value('--offset')) : 0;
  const limit = commandArgs.includes('--limit') ? Number(value('--limit')) : 50;
  if (settings.catalogFailureOffset === offset) process.exit(3);
  if (settings.catalogPages?.[offset] !== undefined) {
    console.log(JSON.stringify(settings.catalogPages[offset]));
    process.exit(0);
  }
  let children: any[] = [];
  try { children = [JSON.parse(await readFile(path.join(root, 'child.json'), 'utf8'))]; } catch {}
  children = settings.catalogChats ?? [...children, ...Object.values(forks)];
  const filter = value('--filter');
  if (filter.startsWith('id:') && filter.includes('|')) {
    for (const chatId of filter.slice(3).split('|')) {
      if (!children.some(child => child.chatId === chatId)) children.push({ chatId, tags: [] });
    }
  }
  children = children.map(child => ({ title: 'Existing chat', executorId: 'executor-1',
    isProcessing: false, ...child,
    isArchived: archives[child.chatId] ?? settings.archives?.[child.chatId] ?? child.isArchived ?? false,
    ...(schemaVersion !== 1 && parents[child.chatId] ? { parentChatId: parents[child.chatId].chatId } : {}) }));
  for (const term of filter.split(' ')) {
    const [field, expected] = term.split(':');
    children = children.filter(child => {
      switch (field) {
        case 'parent': return child.parentChatId === expected;
        case 'tag': return child.tags.includes(expected);
        case 'id': return expected.split('|').includes(child.chatId);
        default: return false;
      }
    });
  }
  if (settings.missing) children = [];
  if (settings.multiple) children.push(...children);
  const chats = children.slice(offset, offset + limit);
  const nextOffset = offset + chats.length;
  const hasMore = nextOffset < children.length;
  result = { chats, page: { offset, limit, total: children.length, hasMore, nextOffset: hasMore ? nextOffset : null } };
} else {
  result = { args: commandArgs };
}
console.log(JSON.stringify(result));
if (command === 'resume-async') process.exit(settings.resumeExit ?? 0);
if (command === 'set-parent') process.exit(settings.parentExit ?? 0);
if (command === 'archive' || command === 'unarchive') process.exit(settings.archiveExit ?? 0);
if (command === 'fork') process.exit(settings.forkExit ?? 0);
process.exit(settings.mode === 'title-failure' && command === 'start-async' ? 3 : 0);
