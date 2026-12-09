import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseYqSubset } from '../../src/core/yqExpr.ts';
import { planFile } from '../../src/core/engine.ts';
import { applyPatches } from '../../src/core/merge.ts';

test('yq 子集：赋值/删除/+= 解析为指令', () => {
  const r = parseYqSubset('# 注释\n.service.timeout = 45\ndel(.service.legacyMode)\n.retries += 1\n');
  assert.equal(r.errors.length, 0);
  assert.equal(r.instructions.length, 3);
  assert.equal(r.instructions[0].kind, 'set');
  assert.equal(r.instructions[0].path, '.service.timeout');
  assert.equal(r.instructions[0].value, '45');
  assert.equal(r.instructions[1].kind, 'delete');
  assert.equal(r.instructions[2].valueExpr, '.retries + 1');
});

test('yq 子集：非法行记错误不产指令', () => {
  const r = parseYqSubset('bogus(...)');
  assert.equal(r.instructions.length, 0);
  assert.ok(r.errors.length > 0);
});

test('yq 子集：经 planFile 生效（JSON）', () => {
  const before = '{\n  "a": 1,\n  "b": 2\n}\n';
  const ins = [{ id: 'y', enabled: true, engine: 'structured', format: 'json',
    fileScope: { mode: 'fixed', format: 'json' }, kind: 'set', path: '', yqScript: '.a = 9' }] as any;
  const r = planFile(before, 'a.json', ins);
  assert.equal(applyPatches(before, r.patches), '{\n  "a": 9,\n  "b": 2\n}\n');
});
