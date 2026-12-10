import { mkdir, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';

const [role, model, effort, policyPath] = Bun.argv.slice(2);

async function main() {
  const tools = ['read_file', 'list_dir', 'grep_search', 'find_by_name'];
  const allow = ['read_file(*)'];
  if (role !== 'finder') {
    tools.push('run_command', 'command_status', 'write_file', 'edit_file');
    allow.push('command(*)', 'write_file(*)');
  }
  if (role === 'librarian') {
    tools.push('search_web', 'read_url_content');
    allow.push('read_url(*)');
  }

  // Concurrent Oracle reviewers share a private CWD. Never replace another reviewer's definition.
  const name = `garcon-amp-${role}-${crypto.randomUUID()}`;
  const policy = await Bun.file(policyPath!).text();
  await mkdir('.agents/agents', { recursive: true, mode: 0o700 });
  await writeFile(`.agents/agents/${name}.md`, [
    '---', `name: ${name}`, `description: Garcon-Amp ${role}`, `tools: ${JSON.stringify(tools)}`,
    'mainAgent: true', 'subagent: false', '---', '', policy,
  ].join('\n'), { flag: 'wx', mode: 0o600 });

  const message = { event: 'user', message: { content: await Bun.stdin.text() } };
  const child = Bun.spawn([
    'agy', '--agent', name, '--model', model!, ...(effort === 'default' ? [] : ['--effort', effort!]),
    '--settings', JSON.stringify({ permissions: { allow } }), '--disable-slash-commands',
    '--input-format', 'stream-json', '--output-format', 'stream-json', '--print=',
  ], { stdin: new Blob([JSON.stringify(message), '\n']), stdout: 'pipe', stderr: 'inherit' });

  let answer: string | undefined;
  let error: string | undefined;
  let sawResult = false;
  const lines = createInterface({ input: Readable.fromWeb(child.stdout), crlfDelay: Infinity });
  for await (const line of lines) {
    if (error || !line.trim()) continue;
    try {
      const frame = JSON.parse(line);
      if (typeof frame?.event !== 'string') throw new Error();
      if (sawResult) error = 'unexpected event after terminal result';
      else if (frame.event === 'result') {
        sawResult = true;
        const result = frame.result;
        if (result?.status !== 'SUCCESS') error = `unsuccessful result: ${result?.error || result?.status || 'missing status'}`;
        else if (typeof result.response !== 'string' || !result.response.trim()) error = 'empty final response';
        else answer = result.response;
      }
    } catch {
      error = 'invalid stream-json event';
    }
  }
  const status = await child.exited;
  if (status !== 0 || error || answer === undefined) {
    console.error(`${role}: agy: ${error ?? (status ? `process exited ${status}` : 'missing terminal result')}`);
    process.exitCode = status || 1;
    return;
  }
  process.stdout.write(answer.endsWith('\n') ? answer : answer + '\n');
}

main().catch((error: Error) => {
  console.error(`${role}: agy: ${error.message}`);
  process.exitCode = 1;
});
