import { appendFile, readFile, rm, writeFile } from 'node:fs/promises';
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
let result: any;
if (command === '--version') {
  console.log('garcon-cli test');
  process.exit(0);
} else if (command === 'status') {
  if (settings.offline) process.exit(3);
  if (target !== parent.id && settings.missing) { console.error('SESSION_NOT_FOUND'); process.exit(2); }
  if (target !== parent.id && settings.statusExit2) process.exit(2);
  if (target !== parent.id && settings.statusFailure) process.exit(3);
  let tags: string[] = [];
  try {
    const child = JSON.parse(await readFile(path.join(root, 'child.json'), 'utf8'));
    if (child.chatId === target) tags = child.tags;
  } catch {}
  result = { chat: target === parent.id ? parent : { ...parent, id: target, tags, ...settings.memberChat },
    processingPhase: target === parent.id || settings.busy ? 'running' : null,
    control: { queue: { entries: settings.queued ? [{}] : [], steeringEntryId: null,
      pause: settings.paused ? {} : null } } };
} else if (command === 'start-async') {
  if (settings.delay) await Bun.sleep(settings.delay);
  const child = { chatId: childId, parentChatId: parent.id, parentRelation: 'delegation',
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
  result = { schemaVersion: 1, command, receipt: { commandType: settings.commandType ?? 'chat-start',
    clientRequestId: 'request-1', acceptedAt: '2026-11-14T00:00:00Z', chatId: childId,
    turnId: 'turn-accepted', status: settings.duplicate ? 'duplicate' : 'accepted' },
    parentChat: { chatId: settings.wrongParent ? childId : parent.id, relation: 'delegation' },
    titleUpdate: settings.mode === 'title-failure' ? { status: 'failed' } : { status: 'succeeded' } };
} else if (command === 'resume-async') {
  if (settings.resumeError) console.error(settings.resumeError);
  if (settings.resumeOutput !== undefined) {
    console.log(settings.resumeOutput);
    process.exit(settings.resumeExit ?? 3);
  }
  const delivery = settings.delivery ?? (target === parent.id || settings.busy ? 'steer' : 'new-turn');
  result = { schemaVersion: 1, command, delivery,
    receipt: { commandType: delivery === 'steer' ? 'steer' : 'agent-run',
      clientRequestId: 'message-request', acceptedAt: '2026-11-14T00:00:00Z', chatId: target,
      turnId: 'message-turn', status: 'accepted', ...settings.resumeReceipt } };
} else if (command === 'list' && target === 'models') {
  result = { models: settings.models ?? [{ value: parent.model, rawModel: parent.model,
    providerId: parent.apiProviderId, endpointId: parent.modelEndpointId, protocol: parent.modelProtocol }] };
  if (settings.removeCliAfterCatalog) await rm(process.argv[1]);
} else if (command === 'chats') {
  if (settings.offline) process.exit(3);
  let children: any[] = [];
  try { children = [JSON.parse(await readFile(path.join(root, 'child.json'), 'utf8'))]; } catch {}
  const filter = value('--filter');
  for (const term of filter.split(' ')) {
    const [field, expected] = term.split(':');
    children = children.filter(child => {
      switch (field) {
        case 'parent': return child.parentChatId === expected;
        case 'tag': return child.tags.includes(expected);
        case 'id': return child.chatId === expected;
        default: return false;
      }
    });
  }
  if (settings.missing) children = [];
  if (settings.multiple) children.push(...children);
  result = { chats: children, page: { hasMore: false, nextOffset: null } };
} else {
  result = { args: commandArgs };
}
console.log(JSON.stringify(result));
if (command === 'resume-async') process.exit(settings.resumeExit ?? 0);
process.exit(settings.mode === 'title-failure' && command === 'start-async' ? 3 : 0);
