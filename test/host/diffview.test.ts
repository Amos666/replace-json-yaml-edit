/**
 * 0.2.20 结果预览行内 diff 高亮测试（对齐 VS Code/git 提交对比观感）：
 * esbuild 内存打包 src/ui/views/results.js → jsdom 里直接调 renderDiffLines。
 * 覆盖：行尾/行中加逗号、值替换、单字符替换、行内多段变更、整行重写、
 * 纯增删行、2删2增块、split 与文本视图。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');

type L = { kind: 'context' | 'remove' | 'add'; text: string; oldNo?: number; newNo?: number };
type DiffView = {
  renderDiffLines: (lines: L[], opts?: { split?: boolean }) => string;
};

async function loadDiffView(): Promise<DiffView> {
  const esbuild = await import('esbuild');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    runScripts: 'outside-only',
    url: 'http://localhost/',
  });
  const win = dom.window as unknown as {
    document: Document;
    eval: (code: string) => unknown;
    acquireVsCodeApi?: unknown;
    __T?: DiffView;
  };
  // results.js 依赖链里的 core/api.js 在导入期 acquireVsCodeApi()
  (win as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
    postMessage() {}, getState: () => ({}), setState() {},
  });
  const result = await esbuild.build({
    stdin: {
      contents: 'import { renderDiffLines } from "./src/ui/views/results.js";\n' +
        'globalThis.__T = { renderDiffLines };',
      resolveDir: repoRoot,
      loader: 'js',
    },
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    write: false,
    logLevel: 'silent',
  });
  // 打包产物为本地构建的可信代码（等价于 webview 加载 dist/ui/panel.js）
  win.eval(result.outputFiles[0].text);
  return win.__T!;
}

const t = await loadDiffView();
const R = t.renderDiffLines;

/** 抽出单个 diff-line 的 text 段，mark 用 ⟨-…⟩/⟨+…⟩ 标出便于断言。 */
function textOf(html: string, kind: 'del' | 'add' | 'ctx', index = 0): string {
  const re = new RegExp('<div class="diff-line ' + kind + '[^"]*"[^>]*>.*?<span class="text">([\\s\\S]*?)</span>', 'g');
  let m: RegExpExecArray | null;
  let n = 0;
  while ((m = re.exec(html)) !== null) {
    if (n === index) {
      return m[1]
        .replace(/<mark class="word-del">([\s\S]*?)<\/mark>/g, '⟨-$1⟩')
        .replace(/<mark class="word-add">([\s\S]*?)<\/mark>/g, '⟨+$1⟩')
        .replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
    }
    n += 1;
  }
  throw new Error(`未找到第 ${index} 个 ${kind} 行`);
}

test('行尾加逗号：只高亮逗号，旧行不高亮（JSON 插入新 key 的典型 diff）', () => {
  const html = R([
    { kind: 'remove', text: '"image": "old:v1"', oldNo: 2 },
    { kind: 'add', text: '"image": "old:v1",', newNo: 2 },
    { kind: 'add', text: '"port": 8080,', newNo: 3 },
  ] as L[]);
  assert.equal(textOf(html, 'del'), '"image": "old:v1"', '被替换行（无字符删除）不应有行内高亮');
  assert.equal(textOf(html, 'add', 0), '"image": "old:v1"⟨+,⟩');
  assert.equal(textOf(html, 'add', 1), '"port": 8080,', '纯新增行不应有行内高亮');
});

test('行中插逗号：只高亮插入的逗号', () => {
  const html = R([
    { kind: 'remove', text: 'abc def', oldNo: 1 },
    { kind: 'add', text: 'abc, def', newNo: 1 },
  ] as L[]);
  assert.equal(textOf(html, 'del'), 'abc def');
  assert.equal(textOf(html, 'add'), 'abc⟨+,⟩ def');
});

test('值替换：公共前缀/后缀不染色，只有真正变化的字符染色', () => {
  const html = R([
    { kind: 'remove', text: '"image": "old:v1"', oldNo: 2 },
    { kind: 'add', text: '"image": "new:v2"', newNo: 2 },
  ] as L[]);
  assert.equal(textOf(html, 'del'), '"image": "⟨-old⟩:v⟨-1⟩"');
  assert.equal(textOf(html, 'add'), '"image": "⟨+new⟩:v⟨+2⟩"');
});

test('单字符替换：只高亮该字符', () => {
  const html = R([
    { kind: 'remove', text: '"version": "1"', oldNo: 2 },
    { kind: 'add', text: '"version": "2"', newNo: 2 },
  ] as L[]);
  assert.equal(textOf(html, 'del'), '"version": "⟨-1⟩"');
  assert.equal(textOf(html, 'add'), '"version": "⟨+2⟩"');
});

test('行内多段变更：按最小对齐染色，公共段（-c）不染', () => {
  const html = R([
    { kind: 'remove', text: 'a-b-c', oldNo: 1 },
    { kind: 'add', text: 'a=X-c=Y', newNo: 1 },
  ] as L[]);
  assert.equal(textOf(html, 'del'), 'a⟨--b⟩-c');
  assert.equal(textOf(html, 'add'), 'a⟨+=X⟩-c⟨+=Y⟩');
});

test('整行重写（完全不同的两行）：无行内高亮，只留整行底色（VS Code 同款）', () => {
  const html = R([
    { kind: 'remove', text: 'aaaaaaaaaaaaaaaaaaaaaaaaaa', oldNo: 1 },
    { kind: 'add', text: 'zzzzzzzzzzzzzzzzzzzzzzzzzz', newNo: 1 },
  ] as L[]);
  assert.equal(textOf(html, 'del'), 'aaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.equal(textOf(html, 'add'), 'zzzzzzzzzzzzzzzzzzzzzzzzzz');
  assert.ok(!html.includes('<mark'), '整行重写不应出现 mark');
});

test('2删2增块：按序号配对，行尾加逗号逐行高亮', () => {
  const html = R([
    { kind: 'remove', text: '"a": 1', oldNo: 1 },
    { kind: 'remove', text: '"b": 2', oldNo: 2 },
    { kind: 'add', text: '"a": 1,', newNo: 1 },
    { kind: 'add', text: '"b": 2,', newNo: 2 },
  ] as L[]);
  assert.equal(textOf(html, 'del'), '"a": 1');
  assert.equal(textOf(html, 'del', 1), '"b": 2');
  assert.equal(textOf(html, 'add'), '"a": 1⟨+,⟩');
  assert.equal(textOf(html, 'add', 1), '"b": 2⟨+,⟩');
});

test('空行删除 + 文本新增：新增文本整段染色', () => {
  const html = R([
    { kind: 'remove', text: '', oldNo: 1 },
    { kind: 'add', text: '  "key": "value"', newNo: 1 },
  ] as L[]);
  assert.equal(textOf(html, 'del'), '');
  assert.equal(textOf(html, 'add'), '⟨+  "key": "value"⟩');
});

test('split 左右对比：配对成行且高亮一致', () => {
  const html = R([
    { kind: 'remove', text: '"version": "1"', oldNo: 2 },
    { kind: 'add', text: '"version": "2"', newNo: 2 },
  ] as L[], { split: true });
  assert.ok(html.includes('sbs-row'), 'split 视图应生成 sbs-row');
  assert.ok(html.includes('sbs-left') && html.includes('sbs-right'));
  assert.equal(textOf(html, 'del'), '"version": "⟨-1⟩"');
  assert.equal(textOf(html, 'add'), '"version": "⟨+2⟩"');
});

test('上下文行：无高亮、无 sign 染色类', () => {
  const html = R([
    { kind: 'context', text: '  "name": "demo"', oldNo: 3, newNo: 4 },
    { kind: 'remove', text: 'x', oldNo: 4 },
    { kind: 'add', text: 'y', newNo: 5 },
  ] as L[]);
  assert.equal(textOf(html, 'ctx'), '  "name": "demo"');
  assert.equal(textOf(html, 'del'), '⟨-x⟩');
  assert.equal(textOf(html, 'add'), '⟨+y⟩');
});
