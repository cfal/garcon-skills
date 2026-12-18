import { describe, expect, test } from 'bun:test';
import { brief, formatConfig, name, parseConfig, parseSpec } from '../lib/config.ts';

const config = `[profile:default]\nspec=inherit\nprompt=Own the work.\n`;

describe('configuration', () => {
  test('one-shot is strict, profile-scoped, and defaults off', () => {
    expect(parseConfig(config).profiles.get('default')?.['one-shot']).toBeUndefined();
    for (const value of ['true', 'false'] as const) expect(parseConfig(config + `one-shot=${value}\n`).profiles.get('default')?.['one-shot']).toBe(value);
    for (const value of ['yes', 'TRUE', '1', '']) expect(() => parseConfig(config + `one-shot=${value}\n`)).toThrow();
    expect(() => parseConfig('one-shot=true\n' + config)).toThrow('unknown config key');
    expect(() => parseConfig(config + 'one-shot=true\none-shot=false\n')).toThrow('duplicate');
  });

  test('one-shot specs use the native harness grammar without loosening Garcon specs', () => {
    const profile = (spec: string) => parseConfig(`[profile:default]\none-shot=true\nspec=${spec}\nprompt=Work.\n`);
    for (const spec of ['codex:model:minimal', 'claude:opus:high', 'pi:anthropic:sonnet:off', 'opencode:vendor:model:custom-variant', 'inherit']) {
      expect(profile(spec).profiles.get('default')?.spec).toBe(spec);
    }
    for (const spec of ['codex:model:ultra', 'claude:opus:off', 'pi:model:high', 'shell:model:high']) expect(() => profile(spec)).toThrow();
    expect(() => parseSpec('codex:model:minimal')).toThrow();
    expect(() => parseConfig('[profile:default]\none-shot=true\nspec=codex:model:high\nprovider=p\nprompt=Work.\n')).toThrow('native CLI authentication');
    expect(parseConfig('[spec-alias]\nnative=pi:anthropic:sonnet:off\n[profile:default]\none-shot=true\nspec=native\nprompt=Work.\n').aliases.get('native')).toBe('pi:anthropic:sonnet:off');
  });

  test.each(['pi:vendor: model:high', 'opencode:vendor: model:high', 'opencode:vendor:model: high'])
  ('native model and variant fields reject surrounding whitespace: %s', spec => {
    expect(() => parseSpec(spec, new Map(), true)).toThrow();
  });

  test.each([false, true])('Antigravity canonicalizes its agent name and validates mode-specific selections (one-shot=%s)', oneShot => {
    for (const agent of ['antigravity', 'agy']) {
      expect(parseSpec(`${agent}:gemini-3.1-pro-high:default`, new Map(), oneShot))
        .toEqual({ agent: 'antigravity', model: 'gemini-3.1-pro-high' });
      expect(parseSpec('worker:default', new Map([['worker', agent + ':default']]), oneShot))
        .toEqual({ agent: 'antigravity', model: 'default' });
      for (const suffix of ['model:ultra', 'provider:model:default', 'a,b:default']) {
        expect(() => parseSpec(`${agent}:${suffix}`, new Map(), oneShot)).toThrow();
      }
      for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
        const parse = () => parseSpec(`${agent}:model:${effort}`, new Map(), oneShot);
        if (oneShot) expect(parse()).toEqual({ agent: 'antigravity', model: 'model', effort });
        else expect(parse).toThrow('use :default');
      }
      expect(() => parseConfig(config.replace('inherit', agent + ':default:default') + `provider=route\none-shot=${oneShot}\n`))
        .toThrow('provider/endpoint');
    }
  });

  test('agy-allow round-trips native rules for one-shot aliases and inherited profiles', () => {
    const rules = ['command(git status)', 'command(regex:git (diff|log) -n [0-9]{1,2})', 'read_file(/path with spaces)'];
    for (const spec of ['neon:xhigh', 'inherit']) {
      const parsed = parseConfig('[spec-alias]\nneon=agy:gemini-4-neon\n' + config.replace('inherit', spec)
        + 'one-shot=true\nagy-allow=' + JSON.stringify(rules) + '\n');
      expect(parsed.profiles.get('default')?.['agy-allow']).toEqual(rules);
      expect(parseConfig(formatConfig(parsed))).toEqual(parsed);
    }
  });

  test('agy-allow rejects malformed rules, arbitrary settings and incompatible profiles', () => {
    const agy = config.replace('inherit', 'agy:model:default');
    for (const value of ['bad', '{}', 'null', '{"allow":["command(*)"]}', '[1]', '[""]', '["command"]',
      '["unknown(foo)"]', '["command( )"]', '["command(git\\nstatus)"]', '["command(git\\u0000)"]']) {
      expect(() => parseConfig(agy + 'one-shot=true\nagy-allow=' + value + '\n')).toThrow('agy-allow');
    }
    const field = 'agy-allow=["command(git status)"]\n';
    expect(() => parseConfig(agy + field)).toThrow('Antigravity one-shot');
    expect(() => parseConfig(config.replace('inherit', 'claude:model:high') + 'one-shot=true\n' + field))
      .toThrow('Antigravity one-shot');
    expect(() => parseConfig(field + agy)).toThrow('unknown config key');
    expect(() => parseConfig(agy + 'one-shot=true\n' + field + field)).toThrow('duplicate');
  });

  test('inline profile prompts reject NUL and excessive bytes', () => {
    for (const prompt of ['text\0binary', 'a'.repeat(48 * 1024 + 1)]) {
      expect(() => parseConfig(`[profile:default]\nspec=inherit\nprompt=${prompt}\n`)).toThrow('prompt must contain no NUL');
    }
  });
  test('inherit is the default and literal prompts preserve punctuation', () => {
    const parsed = parseConfig(config.replace('Own the work.', 'key=value # literal'));
    expect(parsed.defaultProfile).toBe('default');
    expect(parsed.profiles.get('default')?.prompt).toBe('key=value # literal');
    expect(parseSpec('inherit')).toBe('inherit');
    expect(parsed.profiles.get('default')?.['omit-common']).toBeUndefined();
  });

  test.each(['true', 'false'])('accepts per-profile omit-common=%s', value => {
    expect(parseConfig(config + `omit-common=${value}\n`).profiles.get('default')?.['omit-common']).toBe(value);
  });

  test.each(['yes', 'no', '1', '0', 'TRUE', 'False', ''])('rejects invalid omit-common=%j', value => {
    expect(() => parseConfig(config + `omit-common=${value}\n`)).toThrow();
  });

  test('omit-common is profile-scoped and cannot be duplicated', () => {
    expect(() => parseConfig('omit-common=true\n' + config)).toThrow('unknown config key');
    expect(() => parseConfig(config + 'omit-common=true\nomit-common=false\n')).toThrow('duplicate');
  });

  test.each(['true', 'false'])('accepts per-profile reply=%s', value => {
    expect(parseConfig(config + `reply=${value}\n`).profiles.get('default')?.reply).toBe(value);
  });

  test.each(['yes', 'no', '1', '0', 'TRUE', 'False', ''])('rejects invalid reply=%j', value => {
    expect(() => parseConfig(config + `reply=${value}\n`)).toThrow();
  });

  test('reply is profile-scoped, singular, and cannot be duplicated', () => {
    expect(parseConfig(config).profiles.get('default')?.reply).toBeUndefined();
    expect(() => parseConfig('reply=false\n' + config)).toThrow('unknown config key');
    expect(() => parseConfig(config + 'reply=true\nreply=false\n')).toThrow('duplicate');
    expect(() => parseConfig(config + 'replies=false\n')).toThrow('unknown profile key');
  });

  test('config formatting preserves profiles, aliases, routing, and literal values', () => {
    const parsed = parseConfig('default-profile=custom\n[spec-alias]\nfast=codex:model\n' + config
      + '[profile:custom]\nspec=fast:high\nprovider=Exact Provider\nendpoint=east\nprompt=Literal # = ${HOME}\nreply=false\nomit-common=true\n');
    expect(parseConfig(formatConfig(parsed))).toEqual(parsed);
    parsed.profiles.get('custom')!['prompt-file'] = '/path\n[profile:injected]';
    expect(() => formatConfig(parsed)).toThrow('single-line');
  });

  test('aliases resolve complete specs or model prefixes', () => {
    const aliases = new Map([['fast', 'codex:example'], ['review', 'claude:example:high'],
      ['remote', 'pi:provider/example']]);
    expect(parseSpec('fast:ultra', aliases)).toEqual({ agent: 'codex', model: 'example', effort: 'ultra' });
    expect(parseSpec('review', aliases)).toEqual({ agent: 'claude', model: 'example', effort: 'high' });
    expect(parseSpec('remote:high', aliases)).toEqual({ agent: 'pi', model: 'provider/example', effort: 'high' });
    expect(parseSpec('codex:example:default')).toEqual({ agent: 'codex', model: 'example' });
    expect(() => parseSpec('review:low', aliases)).toThrow('already includes an effort');
    expect(parseConfig('[spec-alias]\nremote=pi:provider/example\n' + config).aliases.get('remote'))
      .toBe('pi:provider/example');
    expect(parseSpec('codex:endpoint:raw:model:high')).toEqual({ agent: 'codex', model: 'endpoint:raw:model', effort: 'high' });
  });

  test.each(['default', 'high', 'ultra'])('alias model names may equal effort %s', model => {
    const source = `[spec-alias]\nworker=amp:${model}\n[profile:default]\nspec=worker:max\nprompt=Own work.\n`;
    const parsed = parseConfig(source);
    expect(parseSpec('worker:max', parsed.aliases)).toEqual({ agent: 'amp', model, effort: 'max' });
  });

  test('aliases cannot append model segments or shadow built-in agents', () => {
    expect(() => parseSpec('worker:extra:high', new Map([['worker', 'codex:model']]))).toThrow('single');
    for (const alias of ['amp', 'cursor', 'factory', 'shell', 'direct-openai-compatible', 'antigravity', 'agy']) {
      expect(() => parseConfig(`[spec-alias]\n${alias}=codex:model\n` + config)).toThrow('reserved');
    }
  });

  test('config validates complete aliases and model prefixes even when unused', () => {
    for (const target of ['codex:model:high', 'codex:model', 'amp:high', 'codex:endpoint:high:default']) {
      expect(parseConfig(`[spec-alias]\nworker=${target}\n` + config).aliases.get('worker')).toBe(target);
    }
    for (const target of ['inherit', 'codex', 'codex: model', 'codex:', 'codex:model\tname:high']) {
      expect(() => parseConfig(`[spec-alias]\nworker=${target}\n` + config)).toThrow();
    }
  });

  test.each([
    config + '[profile:default]\nspec=inherit\nprompt=duplicate',
    config + 'spec=inherit',
    config + 'typo=bad',
    config + 'prompt-file=./prompt.md',
    config.replace('prompt=Own the work.', ''),
    config.replace('spec=inherit', ''),
    'default-profile=unknown\n' + config,
    '[unknown]\n' + config,
    config + 'endpoint=without-provider',
    config.replace('prompt=Own the work.', 'prompt_file=prompts/FIND.md'),
  ])('rejects malformed config %#', source => {
    expect(() => parseConfig(source)).toThrow();
  });

  test.each(['SKILL.md', './prompt.md', '~/custom.md', '$HOME/prompts/custom.md', '../outside.md',
    'prompts/../../outside.md', 'C:/prompts/custom.md', 'prompts\\custom.md'])('rejects invalid prompt-file syntax during config parsing: %j', file => {
    expect(() => parseConfig(config.replace('prompt=Own the work.', `prompt-file=${file}`)))
      .toThrow('relative subpath');
  });

  test.each(['prompts/cu\0stom.md', 'prompts/cu\tstom.md', 'prompts/cu\x7fstom.md',
    '/custom/cu\0stom.md', '/custom/cu\tstom.md', '/custom/cu\x7fstom.md'])('rejects control characters in prompt-file: %j', file => {
    expect(() => parseConfig(config.replace('prompt=Own the work.', `prompt-file=${file}`)))
      .toThrow('control characters');
  });

  test.each(['/custom/agents/review.md', '/custom agents/review #1.md', '/custom/$literal.md'])('accepts absolute prompt-file syntax without requiring an existing file: %s', file => {
    expect(parseConfig(config.replace('prompt=Own the work.', `prompt-file=${file}`))
      .profiles.get('default')?.['prompt-file']).toBe(file);
  });

  test('valid prompt subpaths can be configured before their files are created', () => {
    const file = './prompts/custom/new-role.md';
    expect(parseConfig(config.replace('prompt=Own the work.', `prompt-file=${file}`))
      .profiles.get('default')?.['prompt-file']).toBe(file);
  });

  test('accepts explicit provider and endpoint', () => {
    expect(parseConfig(config.replace('inherit', 'codex:model:high') + 'provider=Exact Provider Name\nendpoint=east')
      .profiles.get('default')?.endpoint).toBe('east');
  });

  test('validates labels, descriptions, and malformed specs', () => {
    expect(name('review-1')).toBe('review-1');
    expect(() => name('../bad')).toThrow();
    expect(() => name('a'.repeat(65))).toThrow();
    expect(brief('  Own tests  ')).toBe('Own tests');
    for (const value of ['', 'a\nb', 'a\tb', 'a'.repeat(241)]) expect(() => brief(value)).toThrow();
    for (const value of ['', 'codex:model', 'codex::high', 'x:y:z:a:b', 'codex:model:typo']) expect(() => parseSpec(value)).toThrow();
  });
});
