import path from 'node:path';
import { constants } from 'node:fs';
import { open, readFile, realpath } from 'node:fs/promises';

const skillPath = path.resolve(import.meta.dir, '..');

export interface Spec {
  agent: string;
  model: string;
  provider?: string;
  endpoint?: string;
  protocol?: string;
  effort?: string;
}

export interface Profile {
  spec: string;
  prompt?: string;
  'prompt-file'?: string;
  'omit-common'?: 'true' | 'false';
  'one-shot'?: 'true' | 'false';
  'agy-allow'?: string[];
  reply?: 'true' | 'false';
  provider?: string;
  endpoint?: string;
}

export interface Config {
  defaultProfile: string;
  profiles: Map<string, Profile>;
  aliases: Map<string, string>;
}

const namePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const efforts = new Set(['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const reservedAliases = new Set(['inherit', 'codex', 'claude', 'pi', 'opencode', 'antigravity', 'agy', 'amp', 'cursor',
  'factory', 'shell', 'direct-openai-compatible', 'direct-openai-responses-compatible',
  'direct-anthropic-compatible']);

function isCompleteSpec(target: string, oneShot = false): boolean {
  try {
    return parseSpec(target, new Map(), oneShot) !== 'inherit';
  } catch {
    return false;
  }
}

export function name(value: string, kind = 'label'): string {
  if (!namePattern.test(value)) throw new Error(`invalid ${kind}: ${value}`);
  return value;
}

export function brief(value: string): string {
  if (!value.trim() || /[\x00-\x1f\x7f]/.test(value) || [...value].length > 240) {
    throw new Error('description must be a nonblank single line of at most 240 characters');
  }
  return value.trim();
}

function validatePromptPath(file: string) {
  if (file !== file.trim()) throw new Error('prompt-file cannot have surrounding whitespace');
  if (/[\x00-\x1f\x7f]/.test(file)) throw new Error('prompt-file cannot contain control characters');
  if (path.isAbsolute(file)) return;
  const parts = file.split('/').filter(part => part && part !== '.');
  if (path.win32.isAbsolute(file) || file.includes('\\') || parts.length < 2 || parts.includes('..')
    || file.startsWith('~') || file.startsWith('$')) {
    throw new Error('prompt-file must be an absolute path on this host or a relative subpath inside the skill directory');
  }
}

export function parseSpec(value: string, aliases = new Map<string, string>(), oneShot = false): Spec | 'inherit' {
  if (value !== value.trim()) throw new Error('spec cannot have surrounding whitespace');
  if (value === 'inherit') return value;
  const fields = value.split(':');
  const alias = aliases.get(fields[0]);
  if (alias && fields.length > 2) throw new Error('alias accepts only a single :effort suffix');
  if (alias && fields.length > 1 && isCompleteSpec(alias, oneShot)) {
    throw new Error(`alias ${fields[0]} already includes an effort`);
  }
  const resolved = alias ? [alias, ...fields.slice(1)].join(':') : value;
  const first = resolved.indexOf(':');
  const last = resolved.lastIndexOf(':');
  if (first < 1 || first === last || /[\x00-\x1f\x7f]/.test(resolved)) {
    throw new Error(`invalid spec: ${value}; use agent:model:effort or inherit`);
  }
  const agent = resolved.slice(0, first);
  const model = resolved.slice(first + 1, last);
  if (!model.trim() || model !== model.trim()) throw new Error('model must be nonblank without surrounding whitespace');
  name(agent, 'agent');
  const effort = resolved.slice(last + 1);
  if (agent === 'antigravity' || agent === 'agy') {
    if (/[:,]/.test(model)) throw new Error('invalid Antigravity model ID');
    if (effort !== 'default' && (!oneShot || !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort))) {
      throw new Error(oneShot ? `invalid Antigravity native effort: ${effort}` : 'Garcon Antigravity effort is part of the model ID; use :default');
    }
    return { agent: 'antigravity', model, ...(effort === 'default' ? {} : { effort }) };
  }
  if (oneShot) {
    let nativeModel = model;
    let provider: string | undefined;
    if (agent === 'pi' || agent === 'opencode') {
      const separator = model.indexOf(':');
      provider = model.slice(0, separator);
      nativeModel = model.slice(separator + 1);
      if (separator < 1 || !/^[A-Za-z0-9._-]+$/.test(provider)) throw new Error('native spec requires agent:provider:model:level');
    } else if (!['codex', 'claude'].includes(agent)) throw new Error(`unsupported one-shot harness: ${agent}`);
    if (!nativeModel || nativeModel !== nativeModel.trim() || /[:,]/.test(nativeModel)) throw new Error('invalid native model');
    const levels = agent === 'codex' ? ['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
      : agent === 'claude' ? ['default', 'low', 'medium', 'high', 'xhigh', 'max']
      : ['default', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    if (agent !== 'opencode' && !levels.includes(effort)) throw new Error(`invalid ${agent} native effort: ${effort}`);
    if (!effort || effort !== effort.trim() || /[:,]/.test(effort)) throw new Error('invalid native effort or variant');
    return { agent, model: nativeModel, ...(provider ? { provider } : {}), ...(effort === 'default' ? {} : { effort }) };
  }
  if (!efforts.has(effort)) throw new Error(`invalid Garcon reasoning effort: ${effort}`);
  return { agent, model, ...(effort === 'default' ? {} : { effort }) };
}

export function parseAgyAllow(value: string): string[] {
  let rules: unknown;
  try {
    rules = JSON.parse(value);
  } catch {
    throw new Error('agy-allow must be a JSON array of permission rules');
  }
  if (!Array.isArray(rules)) throw new Error('agy-allow must be a JSON array of permission rules');
  const pattern = /^(?:command|read_file|write_file|read_url|execute_url|mcp|unsandboxed)\((.+)\)$/u;
  for (const rule of rules) {
    if (typeof rule !== 'string' || /[\x00-\x1f\x7f]/.test(rule) || !pattern.exec(rule)?.[1].trim()) {
      throw new Error('agy-allow requires Antigravity action(target) strings with nonblank targets');
    }
  }
  return rules;
}

export function parseConfig(source: string): Config {
  const sections = new Map<string, Map<string, string>>([['', new Map()]]);
  let section = sections.get('')!;
  for (const [index, raw] of source.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const header = /^\[(spec-alias|profile:([A-Za-z0-9][A-Za-z0-9._-]{0,63}))\]$/.exec(line);
    if (header) {
      if (sections.has(header[1])) throw new Error(`duplicate section: ${header[1]}`);
      section = new Map();
      sections.set(header[1], section);
      continue;
    }
    const equal = line.indexOf('=');
    if (equal < 1) throw new Error(`invalid config line ${index + 1}`);
    const key = line.slice(0, equal).trim();
    const value = line.slice(equal + 1).trim();
    if (!value || section.has(key)) throw new Error(`empty or duplicate config key: ${key}`);
    section.set(key, value);
  }
  const root = sections.get('')!;
  for (const key of root.keys()) {
    if (key !== 'default-profile') throw new Error(`unknown config key: ${key}`);
  }
  const aliases = sections.get('spec-alias') ?? new Map<string, string>();
  for (const [alias, target] of aliases) {
    name(alias, 'alias');
    if (reservedAliases.has(alias)) {
      throw new Error(`reserved alias: ${alias}`);
    }
    if (!isCompleteSpec(target) && !isCompleteSpec(target, true)) {
      try { parseSpec(`${target}:default`); } catch { parseSpec(`${target}:default`, new Map(), true); }
    }
  }
  const profiles = new Map<string, Profile>();
  for (const [key, values] of sections) {
    if (!key.startsWith('profile:')) continue;
    for (const field of values.keys()) {
      if (!['spec', 'prompt', 'prompt-file', 'omit-common', 'one-shot', 'agy-allow', 'reply', 'provider', 'endpoint'].includes(field)) {
        throw new Error(`unknown profile key: ${field}`);
      }
    }
    if (!values.has('spec') || values.has('prompt') === values.has('prompt-file')) {
      throw new Error(`${key} requires spec and exactly one of prompt or prompt-file`);
    }
    const profile = Object.fromEntries(values) as unknown as Profile;
    if (profile.prompt && (profile.prompt.includes('\0') || Buffer.byteLength(profile.prompt) > 48 * 1024)) {
      throw new Error(`${key}: prompt must contain no NUL and be at most 48 KiB`);
    }
    for (const field of ['omit-common', 'one-shot', 'reply'] as const) {
      if (profile[field] !== undefined && !['true', 'false'].includes(profile[field])) {
        throw new Error(`${key}: ${field} must be true or false`);
      }
    }
    if (profile['prompt-file']) validatePromptPath(profile['prompt-file']);
    const spec = parseSpec(profile.spec, aliases, profile['one-shot'] === 'true');
    const allow = values.get('agy-allow');
    if (allow !== undefined) {
      if (profile['one-shot'] !== 'true' || (spec !== 'inherit' && spec.agent !== 'antigravity')) {
        throw new Error(`${key}: agy-allow requires an Antigravity one-shot profile`);
      }
      profile['agy-allow'] = parseAgyAllow(allow);
    }
    if (profile['one-shot'] === 'true' && (profile.provider || profile.endpoint)) {
      throw new Error(`${key}: one-shot profiles use native CLI authentication, not Garcon provider/endpoint overrides`);
    }
    if (spec !== 'inherit' && spec.agent === 'antigravity' && (profile.provider || profile.endpoint)) {
      throw new Error(`${key}: Antigravity does not accept Garcon provider/endpoint overrides`);
    }
    if ((profile.provider || profile.endpoint) && spec === 'inherit') {
      throw new Error(`${key}: inherit cannot override provider or endpoint`);
    }
    if (profile.endpoint && !profile.provider) {
      throw new Error(`${key}: endpoint requires provider`);
    }
    if ([profile.provider, profile.endpoint].some(value => value && /[\x00-\x1f\x7f]/.test(value))) {
      throw new Error(`${key}: routing values cannot contain control characters`);
    }
    profiles.set(key.slice('profile:'.length), profile);
  }
  const defaultProfile = root.get('default-profile') ?? 'default';
  if (!profiles.has(defaultProfile)) throw new Error(`missing default profile: ${defaultProfile}`);
  return { defaultProfile, profiles, aliases };
}

export function formatConfig(config: Config): string {
  const lines = [`default-profile=${config.defaultProfile}`, ''];
  if (config.aliases.size) {
    lines.push('[spec-alias]');
    for (const [alias, spec] of config.aliases) lines.push(`${alias}=${spec}`);
    lines.push('');
  }
  for (const [profileName, profile] of config.profiles) {
    lines.push(`[profile:${profileName}]`);
    for (const [key, setting] of Object.entries(profile)) {
      const value = Array.isArray(setting) ? JSON.stringify(setting) : setting;
      if (/[\r\n]/.test(value)) throw new Error('config values must be single-line; use --stdin for multiline prompts');
      lines.push(`${key}=${value}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export async function loadProfile(configPath: string, selected?: string) {
  const config = parseConfig(await readFile(configPath, 'utf8'));
  const profileName = selected ?? config.defaultProfile;
  const profile = config.profiles.get(profileName);
  if (!profile) throw new Error(`unknown profile: ${profileName}`);
  let prompt = profile.prompt;
  if (profile['prompt-file']) {
    prompt = await readPromptFile(profile['prompt-file']);
  }
  if (!prompt?.trim()) throw new Error(`empty initial prompt for profile: ${profileName}`);
  const oneShot = profile['one-shot'] === 'true';
  const spec = parseSpec(profile.spec, config.aliases, oneShot);
  if (spec !== 'inherit') {
    if (profile.provider) spec.provider = profile.provider;
    if (profile.endpoint) spec.endpoint = profile.endpoint;
  }
  return {
    profileName, spec, prompt, oneShot, agyAllow: profile['agy-allow'],
    omitCommon: profile['omit-common'] === 'true', reply: profile.reply !== 'false',
  };
}

export async function readPromptFile(file: string): Promise<string> {
  validatePromptPath(file);
  const root = await realpath(skillPath);
  const target = await realpath(path.isAbsolute(file) ? file : path.resolve(root, file));
  if (!path.isAbsolute(file)) {
    const relative = path.relative(root, target);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error('prompt-file resolves outside the skill directory');
    }
  }
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('prompt-file must be a regular file');
    const buffer = Buffer.alloc(48 * 1024 + 1);
    if (info.size >= buffer.length) throw new Error('prompt-file exceeds 48 KiB');
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length >= buffer.length) throw new Error('prompt-file exceeds 48 KiB');
    let prompt: string;
    try { prompt = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)); }
    catch { throw new Error(`prompt-file must be valid UTF-8: ${file}`); }
    if (prompt.includes('\0')) throw new Error('prompt-file must contain no NUL');
    if (!prompt.trim()) throw new Error(`empty prompt-file: ${file}`);
    return prompt;
  } finally { await handle.close(); }
}
