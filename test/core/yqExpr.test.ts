import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseYqSubset, instructionsToYq } from '../../src/core/yqExpr.ts';
import { planFile } from '../../src/core/engine.ts';
import { applyPatches } from '../../src/core/merge.ts';
import { evalExpr } from '../../src/core/expression.ts';
import { YQ_SAMPLE } from '../../src/shared/sampleYq.ts';

test('yq 子集：赋值/删除/+= 解析为指令', () => {
  const r = parseYqSubset('# 注释\n.service.timeout = 45\ndel(.service.legacyMode)\n.retries += 1\n');
  assert.equal(r.errors.length, 0);
  assert.equal(r.instructions.length, 3);
  assert.equal(r.instructions[0].kind, 'set');
  assert.equal(r.instructions[0].path, '.service.timeout');
  assert.equal(r.instructions[0].value, '45');
  assert.equal(r.instructions[1].kind, 'delete');
  // += 生成 ${} 包裹的 valueExpr（裸路径求值器不识别）
  assert.equal(r.instructions[2].valueExpr, '${$.retries} + 1');
  assert.deepEqual(evalExpr({ retries: 3 }, r.instructions[2].valueExpr), { ok: true, value: 4, valueType: 'number' });
});

test('yq 子集：示例脚本全部行可解析且派生表达式可求值（载入示例护栏）', () => {
  const r = parseYqSubset(YQ_SAMPLE);
  assert.deepEqual(r.errors, []);
  assert.equal(r.instructions.length, 11);
  // 派生值 / 追加行在示例文档上必须能求值（应用时表达式错误会整条跳过）
  const doc = {
    service: {
      baseRetries: 2, host: 'svc.local', port: 8080, retries: 1,
      endpoints: [{ url: '/x', weight: 1 }, { url: '/y', weight: 2 }],
    },
  };
  const exprs = r.instructions.filter((i) => i.valueExpr);
  assert.ok(exprs.length >= 3, '示例应包含派生值与追加行');
  for (const ins of exprs) {
    const got = evalExpr(doc, ins.valueExpr!);
    assert.equal(got.ok, true, `示例表达式应可求值：${ins.valueExpr} → ${got.error}`);
  }
  // 生成 → 解析往返：示例不含表达式无法表达的特征，来回不应产生丢失项
  const gen = instructionsToYq(r.instructions);
  assert.deepEqual(gen.lost, []);
  assert.deepEqual(parseYqSubset(gen.script).errors, []);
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
