import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  matchScope,
  candidateExtensions,
  scopeToGlob,
  validateInstruction,
  FIXED_EXTS,
  STRUCTURED_EXTS,
} from '../../src/core/index.ts';
import { structuredFormatOf } from '../../src/core/extensionPolicy.ts';
import type { FileScope, Instruction } from '../../src/core/index.ts';

const f = (name: string) => ({ path: `src/${name}`, name });

function ins(id: string, scope: FileScope, enabled = true): Instruction {
  return {
    id,
    enabled,
    engine: scope.mode === 'structured' ? 'structured' : 'text',
    fileScope: scope,
  };
}

function setOf(x: Set<string> | 'all'): string[] {
  assert.notEqual(x, 'all');
  return [...(x as Set<string>)].sort();
}

test('§10.7 structured：.json/.jsonc/.yaml/.yml（大小写不敏感）命中，其他不命中', () => {
  const s: FileScope = { mode: 'structured' };
  for (const n of ['a.json', 'a.jsonc', 'A.JSON', 'a.config.json', 'a.yaml', 'a.yml', 'A.YML']) {
    assert.equal(matchScope(f(n), s), true, n);
  }
  for (const n of ['a.py', 'a.txt', 'Dockerfile', '.env']) {
    assert.equal(matchScope(f(n), s), false, n);
  }
});

test('§10.7 structuredFormatOf：按扩展名选解析器，非结构化后缀返回 null', () => {
  assert.equal(structuredFormatOf('a.json'), 'json');
  assert.equal(structuredFormatOf('a.jsonc'), 'json');
  assert.equal(structuredFormatOf('a.yaml'), 'yaml');
  assert.equal(structuredFormatOf('dir/a.YML'), 'yaml');
  assert.equal(structuredFormatOf('a.txt'), null);
  assert.equal(structuredFormatOf('Dockerfile'), null);
});

test('§10.7 all：所有文件（含点文件、无扩展名）命中', () => {
  const s: FileScope = { mode: 'all' };
  for (const n of ['a.json', '.env', '.gitignore', 'Dockerfile', 'Makefile', 'a.py']) {
    assert.equal(matchScope(f(n), s), true, n);
  }
});

test('§10.7 custom include py/sh：大小写不敏感，md 不命中', () => {
  const s: FileScope = { mode: 'custom', include: ['py', 'sh'] };
  for (const n of ['a.py', 'A.PY', 'a.sh']) assert.equal(matchScope(f(n), s), true, n);
  assert.equal(matchScope(f('a.md'), s), false);
});

test('§10.7 custom 点文件/无扩展名/通配命中', () => {
  const s: FileScope = { mode: 'custom', include: ['.env', 'Dockerfile', 'Makefile', '*.tf*'] };
  for (const n of ['.env', 'Dockerfile', 'Makefile', 'app.tfvars']) {
    assert.equal(matchScope(f(n), s), true, n);
  }
  assert.equal(matchScope(f('a.md'), s), false);
  // 点文件按 basename 精确命中，未被 include 列出的不命中
  assert.equal(matchScope(f('.gitignore'), { mode: 'custom', include: ['.env'] }), false);
  assert.equal(matchScope(f('.gitignore'), { mode: 'custom', include: ['.gitignore'] }), true);
});

test('§10.7 custom exclude 优先于 include；空 include = 全部（除 exclude）', () => {
  const s: FileScope = { mode: 'custom', include: ['py', 'sh'], exclude: ['min.js', '*.lock'] };
  assert.equal(matchScope(f('app.py'), s), true);
  assert.equal(matchScope(f('app.min.js'), s), false);
  assert.equal(matchScope(f('package.lock'), s), false);
  const open: FileScope = { mode: 'custom', exclude: ['*.lock'] };
  assert.equal(matchScope(f('anything.md'), open), true);
  assert.equal(matchScope(f('package.lock'), open), false);
});

test('§10.7 candidateExtensions：并集 / all / 禁用指令不计入', () => {
  const structuredIns = ins('s', { mode: 'structured' });
  const all = ins('a', { mode: 'all' });
  const custom = ins('c', { mode: 'custom', include: ['env', 'sh'] });
  const disabled = ins('d', { mode: 'all' }, false);

  assert.deepEqual(setOf(candidateExtensions([structuredIns])), ['json', 'jsonc', 'yaml', 'yml']);
  assert.equal(candidateExtensions([structuredIns, all]), 'all');
  assert.deepEqual(setOf(candidateExtensions([disabled])), []);
  assert.deepEqual(setOf(candidateExtensions([disabled, custom])), ['env', 'sh']);
});

test('§10.7 scopeToGlob：structured / custom / all', () => {
  assert.deepEqual(scopeToGlob({ mode: 'structured' }), ['**/*.{json,jsonc,yaml,yml}']);
  assert.deepEqual(scopeToGlob({ mode: 'custom', include: ['py', 'sh'] }), ['**/*.{py,sh}']);
  assert.deepEqual(scopeToGlob({ mode: 'all' }), []);
});

test('§10.7 引擎与 fileScope 一致性校验（不一致报错，不静默）', () => {
  assert.equal(validateInstruction(ins('ok', { mode: 'structured' })), null);
  assert.equal(validateInstruction(ins('txt', { mode: 'all' })), null);
  const txtStructured: Instruction = {
    id: 'txt', enabled: true, engine: 'text', fileScope: { mode: 'structured' },
  };
  assert.match(validateInstruction(txtStructured) ?? '', /文本指令/);
  const badStructured: Instruction = {
    id: 'bad', enabled: true, engine: 'structured', fileScope: { mode: 'all' },
  };
  assert.match(validateInstruction(badStructured) ?? '', /structured/);
});

test('FIXED_EXTS / STRUCTURED_EXTS 映射', () => {
  assert.deepEqual(FIXED_EXTS.json, ['json', 'jsonc']);
  assert.deepEqual(FIXED_EXTS.yaml, ['yaml', 'yml']);
  assert.deepEqual([...STRUCTURED_EXTS], ['json', 'jsonc', 'yaml', 'yml']);
});
