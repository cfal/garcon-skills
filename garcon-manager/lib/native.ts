import path from 'node:path';
import { homedir } from 'node:os';
import { createReadStream } from 'node:fs';
import { open, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import type { Spec } from './config.ts';

const codexIsolation = [
  'apps', 'browser_use', 'browser_use_external', 'browser_use_full_cdp_access', 'computer_use',
  'enable_mcp_apps', 'external_agent_memory_import', 'goals', 'hooks', 'in_app_browser', 'memories',
  'multi_agent', 'multi_agent_v2', 'plugins', 'recommended_plugins', 'remote_plugin',
  'skill_mcp_dependency_install', 'skill_search', 'tool_suggest',
].flatMap(feature => ['--disable', feature]).concat(['--enable', 'skip_host_skill_discovery']);

async function disabledSkills(cwd: string): Promise<string> {
  const home = homedir();
  const codexHome = process.env.CODEX_HOME || path.join(home, '.codex');
  const roots = [path.join(codexHome, 'skills'), path.join(codexHome, 'skills', '.system'),
    path.join(home, '.agents', 'skills'), '/etc/codex/skills'];
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    roots.push(path.join(dir, '.agents', 'skills'), path.join(dir, '.codex', 'skills'));
    if (dir === path.dirname(dir)) break;
  }
  const visited = new Set<string>();
  const skills = new Set<string>();
  const missing = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
  async function walk(dir: string) {
    let canonical: string;
    try { canonical = await realpath(dir); } catch (error) { if (missing(error)) return; throw error; }
    if (visited.has(canonical)) return;
    visited.add(canonical);
    const file = path.join(canonical, 'SKILL.md');
    try { if ((await stat(file)).isFile()) skills.add(await realpath(file)); } catch (error) { if (!missing(error)) throw error; }
    const entries = await readdir(canonical, { withFileTypes: true }).catch(error => {
      if (missing(error)) return [];
      throw error;
    });
    for (const item of entries) {
      if (item.name.startsWith('.')) continue;
      const child = path.join(canonical, item.name);
      try {
        if (item.isDirectory() || (item.isSymbolicLink() && (await stat(child)).isDirectory())) await walk(child);
      } catch (error) { if (!missing(error)) throw error; }
    }
  }
  for (const root of roots) await walk(root);
  return `skills.config=[${[...skills].sort().map(file => `{path=${JSON.stringify(file)},enabled=false}`).join(',')}]`;
}

export interface NativeRequest {
  spec: Spec;
  binary: string;
  projectPath: string;
  policy: string;
  prompt: string;
  agyAllow?: string[];
}

export async function resolveNativeBinary(agent: string): Promise<string> {
  let executable = agent;
  if (agent === 'antigravity') {
    executable = process.env.GARCON_ANTIGRAVITY_BINARY || 'agy';
    if (!process.env.GARCON_ANTIGRAVITY_BINARY) {
      const router = Bun.which('ccp');
      const wrapper = router && Bun.which(path.join(path.dirname(router), 'agy'));
      // Prefer an installed transparent launcher even when a raw agy shadows it on PATH.
      if (router && wrapper && await realpath(router) === await realpath(wrapper)) return wrapper;
    }
  }
  const binary = Bun.which(executable);
  if (!binary) throw new Error(`native harness not found on launcher host: ${executable}`);
  return binary;
}

export async function runNative(dir: string, request: NativeRequest): Promise<string> {
  const { spec, binary } = request;
  const policy = path.join(dir, 'policy.md');
  const input = path.join(dir, 'prompt.md');
  const output = path.join(dir, 'events.log');
  const errors = path.join(dir, 'stderr.log');
  const response = path.join(dir, 'response.txt');
  await writeFile(policy, request.policy, { mode: 0o600, flag: 'wx' });
  await writeFile(input, request.prompt, { mode: 0o600, flag: 'wx' });
  const env: Record<string, string | undefined> = { ...process.env, GARCON_AMP_SPECIALIST_DEPTH: '1' };
  async function execute(args: string[], destination = output, stdin = input) {
    const out = await open(destination, 'w', 0o600);
    const err = await open(errors, 'a', 0o600);
    const source = await open(stdin, 'r');
    try {
      const child = Bun.spawn([binary, ...args], { cwd: dir, env, stdin: source.fd, stdout: out.fd, stderr: err.fd });
      const code = await child.exited;
      if (code !== 0) throw new Error(`${spec.agent} exited ${code}; inspect ${errors} and ${destination}`);
    } finally { await source.close(); await err.close(); await out.close(); }
  }
  let result: string;
  if (spec.agent === 'codex') {
    await execute(['mcp', 'list', '--json', ...codexIsolation], path.join(dir, 'mcp.json'), '/dev/null');
    const servers = JSON.parse(await readFile(path.join(dir, 'mcp.json'), 'utf8'));
    if (!Array.isArray(servers) || servers.some(s => typeof s?.name !== 'string' || !s.name)) throw new Error('invalid Codex MCP server list');
    const names = [...new Set<string>(servers.map(s => s.name))].sort();
    const args = ['-c', `model_instructions_file=${JSON.stringify(policy)}`,
      '-c', await disabledSkills(dir), '-c', 'skills.include_instructions=false', '-c', 'skills.bundled.enabled=false',
      '-c', `mcp_servers={${names.map(n => `${JSON.stringify(n)}={enabled=false}`).join(',')}}`,
      ...codexIsolation, '--ask-for-approval', 'never', '--sandbox', 'danger-full-access', '--cd', dir,
      'exec', '--skip-git-repo-check', '--ephemeral', '--model', spec.model, '--json', '--output-last-message', response];
    if (spec.effort) args.unshift('-c', `model_reasoning_effort=${JSON.stringify(spec.effort)}`);
    await execute([...args, '-']);
    result = await readFile(response, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
    if (!result.trim()) {
      for (const line of (await readFile(output, 'utf8')).split(/\r?\n/).filter(Boolean)) {
        const event = JSON.parse(line);
        if (event.type === 'item.completed' && event.item?.type === 'agent_message') result = event.item.text ?? '';
      }
    }
  } else if (spec.agent === 'claude') {
    for (const key of Object.keys(env)) if (/^(ANTHROPIC_|CLAUDE_|CLAUDECODE$)/.test(key)) delete env[key];
    const tools = 'Bash,Edit,Glob,Grep,Read,Write';
    const args = ['-p', '--safe-mode', '--model', spec.model, '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
      '--no-session-persistence', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--disable-slash-commands',
      '--disallowed-tools', 'Agent,Task', '--no-chrome', '--append-system-prompt-file', policy,
      '--add-dir', '/', '--tools', tools, '--allowed-tools', tools];
    if (spec.effort) args.push('--effort', spec.effort);
    await execute(args);
    result = await readFile(output, 'utf8');
  } else if (spec.agent === 'pi') {
    for (const key of Object.keys(env)) {
      if (/^PI_SESSION_/.test(key) || ['PI_CODING_AGENT', 'PI_PROVIDER', 'PI_MODEL', 'PI_REASONING_LEVEL',
        'PI_CODING_AGENT_SESSION_DIR'].includes(key)) delete env[key];
    }
    const args = ['-p', '--provider', spec.provider!, '--model', spec.model, '--no-session',
      '--tools', 'read,grep,find,ls,bash,edit,write', '--no-skills', '--no-prompt-templates', '--no-themes',
      '--no-context-files', '--no-mcp', '--append-system-prompt', policy, '--no-approve'];
    if (spec.effort) args.push('--thinking', spec.effort);
    await execute(args);
    result = await readFile(output, 'utf8');
  } else if (spec.agent === 'opencode') {
    delete env.OPENCODE_SESSION_ID;
    delete env.OPENCODE_PURE;
    Object.assign(env, {
      OPENCODE_AUTO_SHARE: 'false', OPENCODE_DISABLE_CLAUDE_CODE: 'true', OPENCODE_DISABLE_EXTERNAL_SKILLS: 'true',
      OPENCODE_DISABLE_LSP_DOWNLOAD: 'true', OPENCODE_DISABLE_PROJECT_CONFIG: 'true', OPENCODE_ENABLE_PARALLEL: 'false',
      OPENCODE_ENABLE_QUESTION_TOOL: 'false', OPENCODE_EXPERIMENTAL: 'false', OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS: 'false',
      OPENCODE_EXPERIMENTAL_CODE_MODE: 'false', OPENCODE_EXPERIMENTAL_EVENT_SYSTEM: 'false', OPENCODE_EXPERIMENTAL_PARALLEL: 'false',
      OPENCODE_EXPERIMENTAL_PLAN_MODE: 'false', OPENCODE_EXPERIMENTAL_WORKSPACES: 'false',
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ autoupdate: false, share: 'disabled', subagent_depth: 0,
        skills: { paths: [], urls: [] }, agent: { manager_report: { description: 'One-shot report', mode: 'primary',
          prompt: request.policy, tools: { skill: false }, permission: { '*': 'deny', read: 'allow', edit: 'allow',
            bash: 'allow', glob: 'allow', grep: 'allow', list: 'allow', external_directory: 'allow', 'mcp_*': 'deny',
            skill: 'deny', task: 'deny', code_mode: 'deny', parallel: 'deny', question: 'deny', plan_enter: 'deny', plan_exit: 'deny' } } } }),
    });
    const args = ['run', '--pure', '--dir', dir, '--model', `${spec.provider}/${spec.model}`, '--agent', 'manager_report', '--format', 'json'];
    if (spec.effort) args.push('--variant', spec.effort);
    await execute(args);
    const ids = new Set<string>();
    for (const line of (await readFile(output, 'utf8')).split(/\r?\n/).filter(Boolean)) {
      const event = JSON.parse(line);
      if (typeof event.sessionID !== 'string') throw new Error('OpenCode emitted an event without session identity');
      ids.add(event.sessionID);
    }
    const [id] = ids;
    if (ids.size !== 1 || !/^ses_[A-Za-z0-9_-]{1,64}$/.test(id ?? '')) throw new Error('OpenCode emitted no consistent session identity');
    const exported = path.join(dir, 'export.json');
    await execute(['export', '--pure', id], exported, '/dev/null');
    const data = JSON.parse(await readFile(exported, 'utf8'));
    if (data?.info?.id !== id || !Array.isArray(data.messages)) throw new Error('invalid OpenCode session export');
    const messages = data.messages.filter((m: any) => m?.info?.role === 'assistant' && m.info.summary !== true);
    if (messages.some((m: any) => typeof m.info.id !== 'string' || !Number.isFinite(m.info.time?.created))) throw new Error('invalid OpenCode assistant message');
    messages.sort((a: any, b: any) => {
      const time = b.info.time.created - a.info.time.created;
      if (time || a.info.id === b.info.id) return time;
      return a.info.id > b.info.id ? -1 : 1;
    });
    const final = messages[0];
    if (!final || final.info.sessionID !== id || final.info.error || final.info.finish !== 'stop'
      || !Number.isFinite(final.info.time?.completed) || !Array.isArray(final.parts)) throw new Error('OpenCode did not complete its final response');
    result = final.parts.filter((p: any) => p?.type === 'text' && p.synthetic !== true && p.ignored !== true && typeof p.text === 'string')
      .map((p: any) => p.text).join('\n');
  } else if (spec.agent === 'antigravity') {
    env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
    // With stream input both raw agy and the profile wrapper accept --print= without a prompt in argv.
    const stdin = path.join(dir, 'input.jsonl');
    await writeFile(stdin, JSON.stringify({ event: 'user', message: { content: request.policy + '\n\n' + request.prompt } }) + '\n',
      { mode: 0o600, flag: 'wx' });
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands',
      '--add-dir', request.projectPath];
    if (spec.model !== 'default') args.push(`--model=${spec.model}`);
    if (spec.effort) args.push('--effort', spec.effort);
    if (request.agyAllow?.length) {
      args.push('--settings', JSON.stringify({ permissions: { allow: request.agyAllow } }));
    }
    await execute([...args, '--print='], output, stdin);
    let final: string | undefined;
    const invalidStream = `invalid Antigravity print stream; inspect ${output}`;
    for await (const line of createInterface({ input: createReadStream(output), crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      let event;
      try { event = JSON.parse(line); } catch { throw new Error(invalidStream); }
      if (final !== undefined || typeof event?.event !== 'string') throw new Error(invalidStream);
      if (event.event !== 'result') continue;
      const turn = event.result;
      if (turn?.denied_actions !== undefined && (!Array.isArray(turn.denied_actions) || turn.denied_actions.length)) {
        throw new Error(`Antigravity reported denied actions; inspect ${output} and the profile's tool permissions`);
      }
      if (turn?.status !== 'SUCCESS' || turn.finished_reason !== undefined || turn.error || turn.num_turns !== 1
        || typeof turn.response !== 'string') throw new Error(`Antigravity did not complete a model turn; inspect ${output}`);
      final = turn.response;
    }
    result = final ?? '';
  } else throw new Error(`unsupported one-shot harness: ${spec.agent}`);
  if (!result.trim()) throw new Error(`${spec.agent} completed without a final response`);
  await writeFile(response, result, { mode: 0o600 });
  return result;
}
