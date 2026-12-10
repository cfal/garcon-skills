import path from 'node:path';
import { appendFile, readFile, writeFile } from 'node:fs/promises';

const root = process.env.MANAGER_TEST_ROOT!;
const settings = JSON.parse(await readFile(path.join(root, 'mock.json'), 'utf8'));
const [agent, ...args] = process.argv.slice(2);
const setup = args[0] === 'mcp' || args[0] === 'export';
const input = setup ? '' : await Bun.stdin.text();
await appendFile(path.join(root, 'native-calls.jsonl'), JSON.stringify({ agent, args, input, cwd: process.cwd(),
  depth: process.env.GARCON_AMP_SPECIALIST_DEPTH, anthropic: process.env.ANTHROPIC_API_KEY,
  nested: Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PI_|OPENCODE_SESSION_ID$|OPENCODE_PURE$)/.test(key))),
  configPath: process.env.OPENCODE_CONFIG,
  config: process.env.OPENCODE_CONFIG_CONTENT, autoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE }) + '\n');
if (args[0] === 'mcp') {
  console.log('[{"name":"test-server"}]');
  process.exit(0);
}
if (!setup) {
  if (settings.nativeDelay) await Bun.sleep(settings.nativeDelay);
  if (settings.nativeGate) {
    for (let i = 0; i < 200 && !await Bun.file(path.join(root, 'release-native')).exists(); i++) await Bun.sleep(10);
  }
  if (settings.nativeExit) { console.error('native failure'); process.exit(settings.nativeExit); }
}
const text = settings.nativeOutput ?? 'Final native response.';
if (agent === 'codex') {
  if (!settings.nativeMissingFinal) await writeFile(args[args.indexOf('--output-last-message') + 1], text);
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: settings.nativeMissingFinal ? '' : text } }));
} else if (agent === 'opencode') {
  if (args[0] === 'export') console.log(JSON.stringify({ info: { id: 'ses_test' }, messages: [
    { info: { role: 'assistant', id: 'm1', sessionID: 'ses_test', time: { created: 1, completed: 2 }, finish: settings.nativeIncomplete ? 'tool-calls' : 'stop' },
      parts: [{ type: 'text', text: 'Not final evidence', synthetic: true }, { type: 'text', text }] },
  ] }));
  else console.log(JSON.stringify({ sessionID: settings.nativeBadSession ? 'bad' : 'ses_test', type: 'text' }));
} else if (agent === 'agy') {
  if (settings.agyStream !== undefined) process.stdout.write(settings.agyStream);
  else {
    console.log(JSON.stringify({ event: 'step_update', step_update: { text: 'not the final response' } }));
    console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: text, num_turns: 1 } }));
  }
} else console.log(settings.nativeMissingFinal ? '' : text);
if (!setup && settings.nativeFinalGate) {
  for (let i = 0; i < 200 && !await Bun.file(path.join(root, 'release-native')).exists(); i++) await Bun.sleep(10);
}
