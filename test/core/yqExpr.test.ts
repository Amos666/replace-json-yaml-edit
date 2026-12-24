import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseYqSubset, instructionsToYq } from '../../src/core/yqExpr.ts';
import { planFile } from '../../src/core/engine.ts';
import { applyPatches } from '../../src/core/merge.ts';
import { evalExpr, getPathValue } from '../../src/core/expression.ts';
import { compilePath, parsePath, pathToString } from '../../src/core/pathLang.ts';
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
  // 派生值行在示例文档上必须能求值（应用时表达式错误会整条跳过）；
  // 相对更新（|= / 通配 op=）按目标自身原值求值（与适配器一致的 self 语义）
  const doc = {
    service: {
      host: 'svc.local', port: 8080, retries: 1,
      endpoints: [{ url: '/x', weight: 1 }, { url: '/y', weight: 2 }],
    },
  };
  const exprs = r.instructions.filter((i) => i.valueExpr);
  assert.ok(exprs.length >= 3, '示例应包含派生值与相对更新行');
  for (const ins of exprs) {
    let got;
    if (ins.selfExpr) {
      // 相对更新按目标自身原值求值；通配路径取第一个具体目标模拟适配器的逐目标求值
      const p = ins.path!.replace(/\[\*\]|\[\]/, '[0]');
      const gv = getPathValue(doc, pathToString(parsePath(p)));
      assert.ok(gv.found, `相对更新目标应存在：${ins.path}`);
      got = evalExpr(gv.value, ins.valueExpr!, gv.value);
    } else {
      got = evalExpr(doc, ins.valueExpr!);
    }
    assert.equal(got.ok, true, `示例表达式应可求值：${ins.valueExpr} → ${got.error}`);
  }
  // 生成 → 解析往返：示例不含表达式无法表达的特征，来回不应产生丢失项
  const gen = instructionsToYq(r.instructions);
  assert.deepEqual(gen.lost, []);
  assert.deepEqual(parseYqSubset(gen.script).errors, []);
});

test('0.2.19 yq 原生语法：裸路径右值 / |= 相对更新 / 运算赋值 / 行尾注释 / 字面量类型', () => {
  const r = parseYqSubset([
    '.b = .a',
    '.n |= . + 1',
    '.items[*].v |= . * 2',
    '.c -= 1',
    '.d *= 2',
    '.e /= 4',
    '.flag = true # 行尾注释',
    '.z = null',
    '.pi = 3.14',
    '.word = hello',
    '.s = "quoted string"',
    '.obj = {"k": [1, 2]}',
  ].join('\n') + '\n');
  assert.deepEqual(r.errors, [], `应全部解析：${r.errors.join('；')}`);
  const [copy, rel, wildRel, sub, mul, div, flag, z, pi, word, s, obj] = r.instructions;
  assert.equal(copy.valueExpr, '${$.a}');
  assert.equal(copy.selfExpr, undefined);
  assert.equal(rel.valueExpr, '${$this} + 1');
  assert.equal(rel.selfExpr, true);
  assert.equal(wildRel.valueExpr, '${$this} * 2');
  assert.equal(wildRel.selfExpr, true);
  assert.equal(wildRel.path, '.items[*].v');
  assert.equal(sub.valueExpr, '${$.c} - 1');
  assert.equal(mul.valueExpr, '${$.d} * 2');
  assert.equal(div.valueExpr, '${$.e} / 4');
  assert.equal(flag.value, 'true');
  assert.equal(flag.valueType, 'boolean');
  assert.equal(z.value, 'null');
  assert.equal(z.valueType, 'null');
  assert.equal(pi.valueType, 'number');
  assert.equal(word.value, 'hello');
  assert.equal(word.valueType, 'string');
  assert.equal(s.value, 'quoted string');
  assert.equal(obj.value, '{"k":[1,2]}');
  assert.equal(obj.valueType, 'object');
  // 相对更新在文档上按目标自身求值
  assert.deepEqual(evalExpr(5, rel.valueExpr!, 5), { ok: true, value: 6, valueType: 'number' });
});

test('0.2.19 yq 原生语法：[] 通配归一 / (停用)(严格) 注解往返', () => {
  const r = parseYqSubset([
    'del(.service.deprecated[])',
    '# (停用) .service.name = "x"',
    '# (严格) .service.timeout = 45',
  ].join('\n') + '\n');
  assert.deepEqual(r.errors, []);
  assert.equal(r.instructions[0].path, '.service.deprecated[*]');
  assert.equal(r.instructions[1].enabled, false);
  assert.equal(r.instructions[2].strict, true);
  const gen = instructionsToYq(r.instructions);
  assert.deepEqual(gen.lost, [], '停用/严格都应写入注解不丢失');
  assert.match(gen.script, /# \(停用\) \.service\.name = "x"/);
  assert.match(gen.script, /# \(严格\) \.service\.timeout = 45/);
  const re = parseYqSubset(gen.script);
  assert.deepEqual(re.errors, []);
  assert.equal(re.instructions[1].enabled, false);
  assert.equal(re.instructions[2].strict, true);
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

test('0.2.19 yq 脚本端到端：|= 通配相对更新 + = 深创建 + del 数组元素（JSON）', () => {
  const before = '{\n  "items": [1, 2],\n  "list": [7, 8, 9]\n}\n';
  const ins = [{ id: 'y', enabled: true, engine: 'structured', fileScope: { mode: 'structured' },
    kind: 'set', path: '', yqScript: '.items[*] |= . * 10\n.new.deep = "x"\ndel(.list[1])\n' }] as any;
  const r = planFile(before, 'a.json', ins);
  assert.deepEqual(r.parseErrors ?? [], []);
  assert.equal(
    applyPatches(before, r.patches),
    '{\n  "items": [10, 20],\n  "list": [7, 9],\n  "new": {\n    "deep": "x"\n  }\n}\n',
  );
});

test('0.2.19 yq 脚本端到端：YAML 相对更新与深创建', () => {
  const before = 'items:\n  - 1\n  - 2\nservice:\n  retries: 4\n';
  const ins = [{ id: 'y', enabled: true, engine: 'structured', fileScope: { mode: 'structured' },
    kind: 'set', path: '', yqScript: '.items[] |= . + 1\n.service.timeout = 45\n' }] as any;
  const r = planFile(before, 'a.yaml', ins);
  assert.deepEqual(r.parseErrors ?? [], []);
  assert.equal(
    applyPatches(before, r.patches),
    'items:\n  - 2\n  - 3\nservice:\n  retries: 4\n  timeout: 45\n',
  );
});
