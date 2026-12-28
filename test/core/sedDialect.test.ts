import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseSed, parseSedScript, sedRhsToJs, jsRhsToSed, sedToLiteral, instructionsToSed,
  planFile,
} from '../../src/core/index.ts';

test('§10.2 s/foo/bar/g 与标志组合（含 sed 的 I/M 映射）', () => {
  const r = parseSed('s/foo/bar/g');
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.deepEqual(r.fields, {
      engine: 'text', textOp: 'replace', pattern: 'foo', replacement: 'bar', flags: 'g', perLine: true,
    });
  }
  const gi = parseSed('s/foo/bar/gi');
  assert.equal(gi.ok, true);
  if (gi.ok) assert.equal(gi.fields.flags, 'gi');
  const sedI = parseSed('s/foo/bar/I');
  assert.equal(sedI.ok, true);
  if (sedI.ok) assert.equal(sedI.fields.flags, 'i'); // sed I → JS i
  const sedM = parseSed('s/foo/bar/M');
  assert.equal(sedM.ok, true);
  if (sedM.ok) assert.equal(sedM.fields.flags, 'm'); // sed M → JS m
});

test('§10.2 自定义分隔符 s|a|b| 与 ~', () => {
  const pipe = parseSed('s|foo|bar|g');
  assert.equal(pipe.ok, true);
  if (pipe.ok) assert.equal(pipe.fields.pattern, 'foo');
  const tilde = parseSed('s~foo~bar~i');
  assert.equal(tilde.ok, true);
  if (tilde.ok) assert.equal(tilde.fields.flags, 'i');
});

test('§10.2 \\1 转 $1、pattern 中 \\sep 原样保留（不破坏 JS 正则）', () => {
  const r = parseSed('s/registry\\.acme\\/payments:v1/\\1-x/g');
  assert.equal(r.ok, true);
  if (r.ok) {
    // pattern 里的 \/ 保留（JS 正则中 \/ 与 / 等价），replacement 里 \1 → $1
    assert.equal(r.fields.pattern, 'registry\\.acme\\/payments:v1');
    assert.equal(r.fields.replacement, '$1-x');
    // 保留的 \/ 不改变匹配语义
    assert.ok(new RegExp(r.fields.pattern ?? '', 'g').test('x registry.acme/payments:v1 y'));
  }
});

test('§10.2 /pat/d 识别为 deleteLine', () => {
  const r = parseSed('/^\\s*#\\s*TODO.*$/d');
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.fields.textOp, 'deleteLine');
    assert.equal(r.fields.pattern, '^\\s*#\\s*TODO.*$');
  }
});

test('§10.2 非法 flag / 非法正则报错', () => {
  const badFlag = parseSed('s/foo/bar/z');
  assert.equal(badFlag.ok, false);
  if (!badFlag.ok) assert.match(badFlag.error, /flag/);
  const badRe = parseSed('s/(/x/g');
  assert.equal(badRe.ok, false);
  if (!badRe.ok) assert.match(badRe.error, /正则/);
});

test('§10.2 不支持特性给友好报错（; / p / w / \\U）', () => {
  for (const expr of ['s/a/b/g;h', '/pat/p', '/pat/w', 's/a/\\Ub/g', '1,10d']) {
    const r = parseSed(expr);
    assert.equal(r.ok, false, expr);
    if (!r.ok) assert.ok(r.error.length > 0, expr);
  }
});

test('§5.3 无 g 时仅首个命中（保留原 flags）', () => {
  const r = parseSed('s/foo/bar/');
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.fields.flags, '');
});

test('0.2.21 sedRhsToJs：\\1→$1、\\0→$&、\\&→&、裸 &→$&、裸 $→$$、\\n\\t、\\\\', () => {
  assert.equal(sedRhsToJs('\\1-x\\2'), '$1-x$2');
  assert.equal(sedRhsToJs('\\0'), '$&');
  assert.equal(sedRhsToJs('a&b'), 'a$&b');
  assert.equal(sedRhsToJs('\\&'), '&');
  assert.equal(sedRhsToJs('a$b'), 'a$$b'); // sed 的 $ 是字面量
  assert.equal(sedRhsToJs('\\n\\t'), '\n\t');
  assert.equal(sedRhsToJs('a\\\\b'), 'a\\b');
  assert.equal(sedRhsToJs('s\\/x'), 's/x'); // 转义分隔符还原
});

test('0.2.21 jsRhsToSed：sedRhsToJs 的逆（往返一致）', () => {
  for (const rhs of ['$1-x', '$&', 'a&b', '$$', 'plain', '$1 $& $$']) {
    assert.equal(sedRhsToJs(jsRhsToSed(rhs)), rhs, rhs);
  }
  assert.equal(jsRhsToSed('a&b'), 'a\\&b'); // JS 字面量 & → sed \&
  assert.equal(jsRhsToSed('a\\b'), 'a\\\\b');
});

test('0.2.21 parseSedScript：多行脚本、注释、; 连接与行号报错', () => {
  const r = parseSedScript([
    '# 注释行',
    's/timeout: 30/timeout: 45/g',
    '/^#\\s*TODO/d',
    's|a|b|;s/c/d/',
    's/(/x/g',
    'nonsense',
  ].join('\n'));
  assert.equal(r.instructions.length, 4); // 2 主命令 + 2 个 ; 连接命令
  assert.equal(r.instructions[0].textOp, 'replace');
  assert.equal(r.instructions[0].perLine, true);
  assert.equal(r.instructions[1].textOp, 'deleteLine');
  assert.equal(r.instructions[2].pattern, 'a');
  assert.equal(r.instructions[3].pattern, 'c');
  assert.equal(r.errors.length, 2);
  assert.match(r.errors[0], /第 5 行/);
  assert.match(r.errors[1], /第 6 行/);
});

test('0.2.21 parseSedScript：空行与纯注释脚本产出空指令', () => {
  const r = parseSedScript('\n# 只有注释\n\n');
  assert.deepEqual(r.instructions, []);
  assert.deepEqual(r.errors, []);
});

test('0.2.21 sedToLiteral：纯文本查找 + 无 $ 引用可转；正则/反向引用不可转', () => {
  const ok = sedToLiteral({ pattern: 'timeout: 30', replacement: 'timeout: 45', flags: 'g' });
  assert.ok(ok);
  if (ok) {
    assert.equal(ok.find, 'timeout: 30');
    assert.equal(ok.replace, 'timeout: 45');
    assert.equal(ok.caseSensitive, true);
    assert.equal(ok.firstOnly, false);
  }
  // 转义元字符的字面量可转（还原为纯文本）
  const esc = sedToLiteral({ pattern: 'a\\.b\\*', replacement: '', flags: '' });
  assert.ok(esc);
  if (esc) { assert.equal(esc.find, 'a.b*'); assert.equal(esc.firstOnly, true); }
  // 正则类 / 反向引用 / $& 不可转
  assert.equal(sedToLiteral({ pattern: '\\d+', replacement: 'x', flags: '' }), null);
  assert.equal(sedToLiteral({ pattern: '(a)\\1', replacement: 'x', flags: '' }), null);
  assert.equal(sedToLiteral({ pattern: 'a|b', replacement: 'x', flags: '' }), null);
  assert.equal(sedToLiteral({ pattern: 'a', replacement: '$1x', flags: '' }), null);
  assert.equal(sedToLiteral({ pattern: 'a', replacement: '$&x', flags: '' }), null);
});

test('0.2.21 instructionsToSed：字面量/正则指令 → sed 脚本，再解析回等义指令', () => {
  const gen = instructionsToSed([
    { id: 'a', enabled: true, engine: 'text', fileScope: { mode: 'all' }, textOp: 'replace', pattern: 'timeout: 30', replacement: 'timeout: 45', flags: 'g' },
    { id: 'b', enabled: true, engine: 'text', fileScope: { mode: 'all' }, textOp: 'replace', pattern: 'a\\.b', replacement: 'c', flags: '' },
    { id: 'c', enabled: true, engine: 'text', fileScope: { mode: 'all' }, textOp: 'deleteLine', pattern: '^#\\s*TODO', flags: '' },
    { id: 'd', enabled: false, engine: 'text', fileScope: { mode: 'all' }, textOp: 'replace', pattern: 'off', replacement: '', flags: 'g' },
  ] as never[]);
  assert.equal(gen.lost.length, 0);
  assert.equal(gen.script, 's/timeout: 30/timeout: 45/g\ns/a\\.b/c/\n/^#\\s*TODO/d');
  const r = parseSedScript(gen.script);
  assert.equal(r.instructions.length, 3);
  assert.deepEqual(r.errors, []);
  assert.equal(r.instructions[0].pattern, 'timeout: 30');
  assert.equal(r.instructions[0].flags, 'g');
  assert.equal(r.instructions[1].flags, '');
  assert.equal(r.instructions[2].textOp, 'deleteLine');
});

test('0.2.21 instructionsToSed：pattern/replacement 含 / 时自动换分隔符', () => {
  const gen = instructionsToSed([
    { id: 'a', enabled: true, engine: 'text', fileScope: { mode: 'all' }, textOp: 'replace', pattern: '\\/usr\\/local', replacement: '/opt', flags: 'g' },
  ] as never[]);
  // 分隔符换为 |：pattern 里的 \/ 原样保留；replacement 的 / 不与 | 冲突，无需转义
  assert.equal(gen.script, 's|\\/usr\\/local|/opt|g');
  const r = parseSedScript(gen.script);
  assert.deepEqual(r.errors, []);
  assert.equal(r.instructions[0].pattern, '\\/usr\\/local');
  assert.equal(r.instructions[0].replacement, '/opt');
});

test('0.2.21 planFile 展开 sedScript 镜像；perLine 无 g = 每行首次', () => {
  const text = 'timeout: 30\ntimeout: 30\ntimeout: 30';
  // 有 g：每行都替换
  const planG = planFile(text, 'a.txt', [
    { id: 'mirror', enabled: true, engine: 'text', fileScope: { mode: 'all' }, sedScript: 's/timeout: 30/timeout: 45/g' },
  ] as never);
  assert.equal(planG.patches.length, 3);
  // 无 g：每行只替换首次（此处每行一个命中，结果同 3 处）——改用一行多命中验证
  const line3 = 'old old old';
  const plan1 = planFile(line3, 'a.txt', [
    { id: 'mirror', enabled: true, engine: 'text', fileScope: { mode: 'all' }, sedScript: 's/old/new/' },
  ] as never);
  assert.equal(plan1.patches.length, 1); // sed 无 g：仅每行首次
  const planAll = planFile(line3, 'a.txt', [
    { id: 'mirror', enabled: true, engine: 'text', fileScope: { mode: 'all' }, sedScript: 's/old/new/g' },
  ] as never);
  assert.equal(planAll.patches.length, 3);
  // 与真实 sed CLI 行为对照（有 g vs 无 g 的新文本）
  assert.equal(plan1.patches[0].newText, 'new');
});

test('0.2.21 planFile：sedScript 解析错误行记入 parseErrors，其余命令照常', () => {
  const plan = planFile('x', 'a.txt', [
    { id: 'mirror', enabled: true, engine: 'text', fileScope: { mode: 'all' }, sedScript: 's/x/y/\ns/(/z/' },
  ] as never);
  assert.equal(plan.patches.length, 1);
  assert.ok((plan.parseErrors || []).some(function (e) { return /第 2 行/.test(e); }));
});
