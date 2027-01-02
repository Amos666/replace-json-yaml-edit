/**
 * 「模拟整个修改流程」端到端测试（纯 Node，无需 VS Code 进程）：
 *
 *   真实宿主（src/controllers/**，经 module.registerHooks 注入 vscode 桩）
 *        ↕ Webview 消息（stubState.uiDeliver / webviewHandler）
 *   真实前端（src/ui/** 经 esbuild 内存打包后的产物，跑在 jsdom 里，操作真实 DOM）
 *
 * 覆盖 5 个报告缺陷的完整用户路径：
 *   bug1 选择目录弹窗 + 默认工作区根目录 + 可选工作区外目录
 *   bug2 yml 文件在 YAML 格式下被识别、扫描并写回
 *   bug3 筛选框下面的文件列表确实渲染出数据
 *   bug4 筛选条件支持 aaa/bbbb/xs*.yml 这类路径 glob，且勾选仍以 checkbox 为准
 *   bug5 修改值后立即生效（diff 计数、预览、落盘）
 */

import { registerHooks } from 'node:module';
import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import { YQ_SAMPLE } from '../../src/shared/sampleYq.ts';
import { SED_SAMPLE } from '../../src/shared/sampleSed.ts';

/**
 * 0.2.9：Webview 前端已按职责拆成 src/ui/{core,views,ui}/*.js，
 * 由 src/ui/main.js 统一装配。这里用 esbuild 在内存里打包成单文件再喂给 jsdom，
 * 保证测试不依赖 dist 产物（CI 里 npm test 早于 npm run build）。
 */
async function bundleWebview(): Promise<string> {
  const esbuild = await import('esbuild');
  const result = await esbuild.build({
    entryPoints: [path.join(repoRoot, 'src', 'ui', 'main.js')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    write: false,
    logLevel: 'silent',
  });
  return result.outputFiles[0].text;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');

/* ── 1. 把 `import 'vscode'` 指向桩 ───────────────────────── */

const stubUrl = new URL('./vscodeStub.ts', import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'vscode') return { url: stubUrl, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const stub = await import('./vscodeStub.ts');
const { PanelController } = await import('../../src/controllers/controller.ts');
type TreeNode = import('../../src/shared/protocol.ts').TreeNode;
type HostState = import('../../src/controllers/types.ts').HostState;

type AnyMsg = Record<string, unknown>;

/* ── 2. fixture：一次性临时工作区（test/testdata 已 gitignore） ── */

const wsRoot = path.join(repoRoot, 'test', 'testdata', `flow-${process.pid}`);
/** 工作区之外的目录（bug1：验证可选择/扫描/改写工作区外的目录）。 */
const extRoot = path.join(repoRoot, 'test', 'testdata', `flow-ext-${process.pid}`);

function write(base: string, rel: string, content: string): void {
  const abs = path.join(base, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

function read(rel: string): string {
  return fs.readFileSync(path.join(wsRoot, rel), 'utf8');
}

function setupFixtures(): void {
  fs.rmSync(wsRoot, { recursive: true, force: true });
  fs.rmSync(extRoot, { recursive: true, force: true });
  write(wsRoot, 'config/app.yaml', 'name: demo\nimage: old:v1\n');
  write(wsRoot, 'config/app.json', '{\n  "version": "1",\n  "name": "demo"\n}\n');
  write(wsRoot, 'aaa/bbbb/xs1.yml', 'image: old:v1\nenv: dev\n');
  write(wsRoot, 'aaa/bbbb/xs2.yml', 'image: old:v1\nenv: prod\n');
  write(wsRoot, 'README.md', '# demo\nold:v1\n');
  write(extRoot, 'nested/xs-ext.yml', 'image: old:v1\nenv: ext\n');
}

/* ── 3. jsdom 前端 ─────────────────────────────────────────── */

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`等待超时：${what}`);
    await wait(50);
  }
}

interface Ui {
  dom: JSDOM;
  win: JSDOM['window'];
  boot: () => void;
  q: (sel: string) => Element | null;
  click: (sel: string) => Element;
  type: (sel: string, value: string) => void;
  rows: () => string[];
  lastMessages: () => AnyMsg[];
}

/**
 * 0.2.10：生产 Webview 已移除「文件范围区」（选择/过滤/勾选全部移到侧栏 TreeView）。
 * 但这些端到端测试是通过 Webview 消息协议驱动宿主逻辑的，仍需要一个 scope DOM 来发消息。
 * 因此测试里注入这段 shim（模拟旧版 #scope-body），让 renderScope 正常产出交互元素；
 * 生产 HTML 保持干净、不含任何筛选 UI。
 */
const SCOPE_SHIM = `
<section class="section" id="sec-scope" aria-labelledby="h-scope">
  <div class="sec-head">
    <h2 class="sec-title" id="h-scope"><span class="sec-step" aria-hidden="true">1</span>选要修改文件</h2>
    <div class="sec-head-actions" id="scope-head-actions"></div>
  </div>
  <div class="sec-body" id="scope-body"><div class="state-skeleton"></div></div>
  <div class="review-card" id="review-card" hidden></div>
  <div class="step-footer" id="scope-footer"></div>
</section>
`;

async function createUi(html: string, onPost: (msg: AnyMsg) => void, wizard = true): Promise<Ui> {
  const dom = new JSDOM(html, {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    url: 'https://vscode-resource.example/panel.html',
  });
  const win = dom.window as unknown as {
    document: Document;
    Event: typeof Event;
    MessageEvent: typeof MessageEvent;
    eval: (code: string) => unknown;
    dispatchEvent: (e: Event) => void;
    acquireVsCodeApi?: unknown;
  };
  (win as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
    postMessage: (m: AnyMsg) => onPost(m),
    getState: () => null,
    setState: () => {},
  });
  const panelJs = await bundleWebview();
  const before = stub.stubState.hostMessages.length;
  const q = (sel: string): Element | null => win.document.querySelector(sel);
  const ui: Ui = {
    dom,
    win: win as unknown as JSDOM['window'],
    boot() {
      // 0.2.7 P0：默认 wizard 兼容老流程测试；单页专项测试传 wizard=false。
      if (wizard) (win.document.body as HTMLElement).setAttribute('data-step-mode', 'wizard');
      // 0.2.10：注入测试专用 scope DOM（生产 Webview 已移除），让老端到端测试继续经消息驱动宿主。
      if (!win.document.getElementById('scope-body')) {
        const content = win.document.getElementById('content');
        const ins = win.document.getElementById('sec-instructions');
        if (content && ins) content.insertBefore(
          new (win as unknown as typeof globalThis).DOMParser().parseFromString(SCOPE_SHIM, 'text/html').body.firstElementChild!,
          ins,
        );
      }
      win.eval(panelJs);
      stub.flushQueuedToHost();
    },
    q,
    click(sel) {
      const n = q(sel);
      assert.ok(n, `DOM 缺少元素：${sel}`);
      (n as HTMLElement).click();
      return n!;
    },
    type(sel, value) {
      const n = q(sel) as HTMLInputElement | null;
      assert.ok(n, `DOM 缺少输入框：${sel}`);
      n.value = value;
      n.dispatchEvent(new win.Event('input', { bubbles: true }));
    },
    rows() {
      return [...win.document.querySelectorAll('#scope-tree .tree-row.is-file')]
        .map((n) => n.getAttribute('data-path') ?? '');
    },
    lastMessages: () => stub.stubState.hostMessages.slice(before),
  };
  return ui;
}

/* ── 4. 流程 ───────────────────────────────────────────────── */

test('模拟整个修改流程：选文件 → 编辑值 → 预览 → 应用（覆盖 5 个缺陷）', async (t) => {
  setupFixtures();
  stub.resetStub({ roots: [wsRoot] });

  const ctx = {
    subscriptions: [] as Array<{ dispose(): void }>,
    extensionUri: stub.Uri.file(repoRoot),
    extensionPath: repoRoot,
    asAbsolutePath: (p: string) => path.join(repoRoot, p),
    globalState: { get: () => undefined, update: async () => {} },
    workspaceState: { get: () => undefined, update: async () => {} },
    storagePath: path.join(wsRoot, '.storage'),
    globalStoragePath: path.join(wsRoot, '.gstorage'),
    logPath: path.join(wsRoot, '.log'),
    extensionMode: 1,
  };

  const controller = new PanelController(ctx as never);
  await controller.commandOpenPanel();

  assert.equal(stub.stubState.panelCount, 1, '应创建一个 WebviewPanel');

  const html = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'panel.html'), 'utf8')
    .replace(/\{\{[A-Z_]+\}\}/g, '');
  // 先建 DOM 并接好消息通道，再执行 panel.js（其末尾会立刻 post ready），
  // 否则 init 会在 uiDeliver 就绪前送达而丢失。
  const ui = await createUi(html, (m) => stub.uiToHost(m));
  stub.stubState.uiDeliver = (m) => {
    const w = ui.win as unknown as { MessageEvent: typeof MessageEvent; dispatchEvent: (e: Event) => void; };
    w.dispatchEvent(new w.MessageEvent('message', { data: m }));
  };
  ui.boot();

  await until(
    () => stub.stubState.hostMessages.some((m) => m.type === 'init'),
    '宿主下发 init',
  );

  /** 0.2.0：点击「全选匹配」并等待宿主回发 tree（按钮切换为「取消全选」即生效）。
   * 若当前视图已全选（按钮是 deselectAll）则跳过。 */
  async function selectAllVisible() {
    const btn = ui.q('.pk-result [data-action="batch"][data-op="selectAll"]') as HTMLElement | null;
    if (!btn) return;
    btn.click();
    await until(
      () => !!ui.q('.pk-result [data-action="batch"][data-op="deselectAll"]'),
      '全选匹配生效（按钮切换为取消全选）',
    );
    await wait(250);
  }
  function selectedCount(): string {
    return (ui.q('.pk-result .hit-count')?.textContent ?? '').match(/已选\s*(\d+)/)?.[1] ?? '';
  }


  /* ── bug 1a：默认根目录 = VS Code 打开的工作区根目录 ───── */

  await t.test('bug1 首开异步扫描 + 默认 JSON 隐藏无关文件与空目录', async () => {
    assert.equal(ui.q('[data-action="scan-files"]'), null, '不应再有「扫描文件」按钮');
    assert.equal(ui.q('.ov-scan-text'), null, '概览不应再有「就绪 N/M」数量对比');

    // 0.2.1：首开不点任何按钮，宿主异步后台扫描项目根目录并刷新树
    await until(
      () => stub.stubState.hostMessages.some(
        (m) => m.type === 'state' && (m.payload as AnyMsg)?.phase === 'results',
      ),
      '首开异步自动扫描完成',
    );
    const first = stub.stubState.findFilesCalls[0];
    assert.ok(first, '首开应自动调用 findFiles');
    assert.equal(first.base, null, '默认应扫描工作区根目录（非 RelativePattern）');
    // 后台异步：init 消息早于 results，页面先渲染再刷新树；且只自动扫一次
    const msgs = stub.stubState.hostMessages;
    const initIdx = msgs.findIndex((m) => m.type === 'init');
    const resultsIdx = msgs.findIndex((m) => m.type === 'state' && (m.payload as AnyMsg)?.phase === 'results');
    assert.ok(initIdx >= 0 && resultsIdx > initIdx, 'init 应先下发、results 后异步到达');
    assert.ok(!ui.q('#bottombar [data-action="apply"]'), '首开第①步底栏应只有引导');

    // 结构化修改不区分 JSON/YAML：四类结构化后缀都显示，其它后缀直接隐藏（不再灰显）
    const rows = ui.rows();
    assert.deepEqual(
      rows,
      ['aaa/bbbb/xs1.yml', 'aaa/bbbb/xs2.yml', 'config/app.json', 'config/app.yaml'],
      `结构化模式应显示 4 个 json/yaml 文件，实际：${rows.join(', ')}`,
    );
    assert.equal(
      ui.win.document.querySelectorAll('#scope-tree .tree-row.is-locked').length, 0,
      '无关文件不应再以灰显行出现',
    );
    assert.ok(
      [...ui.win.document.querySelectorAll('#scope-tree .tree-row.is-dir')]
        .filter((n) => /aaa|bbbb|config/.test(n.getAttribute('data-path') || '')).length >= 3,
      '含可见文件的目录应正常显示',
    );
  });

  /* ── 0.2.0：默认全不选、全选/取消全选、清空全部 ───────────── */
  await t.test('默认全不选：全选匹配 / 取消全选 / 清空全部', async () => {
    assert.equal(selectedCount(), '0', '刚打开树默认全部不选中');
    const checked = ui.win.document.querySelectorAll('#scope-tree .tree-row.is-file .tri[aria-checked="true"]');
    assert.equal(checked.length, 0, '树里不应有任何已勾选行');
    assert.ok(ui.q('.pk-result [data-action="batch"][data-op="selectAll"]'), '应有「全选匹配」按钮');
    assert.ok(ui.q('.pk-result [data-action="batch"][data-op="clearAll"]'), '应有「清空全部」按钮');

    await selectAllVisible();
    const after = Number(selectedCount());
    assert.equal(after, 4, `结构化模式下全选 4 个 json/yaml，实际 ${selectedCount()}`);
    assert.equal(
      ui.win.document.querySelectorAll('#scope-tree .tree-row.is-file .tri[aria-checked="true"]').length,
      after, '树里勾选行数应与已选数一致',
    );

    // 再点「取消全选」→ 回到全不选
    (ui.q('.pk-result [data-action="batch"][data-op="deselectAll"]') as HTMLElement).click();
    await until(
      () => !!ui.q('.pk-result [data-action="batch"][data-op="selectAll"]'),
      '取消全选生效',
    );
    await wait(250);
    assert.equal(selectedCount(), '0', '取消全选后回到全部不选中');
  });

  /* 0.1.8：选择器单一动线 —— 结果与向导徽标同源，确认条不重复数字 */
  await t.test('picker 结构精简且计数同源', async () => {
    const result = (ui.q('.pk-result .hit-count')?.textContent ?? '').match(/已选\s*(\d+)/);
    const badge = (ui.q('.wiz-step[aria-current="step"] .wb-n')?.textContent ?? '').trim();
    assert.ok(result, '结果条应显示已选数');
    assert.equal(result[1], badge, '结果条与向导徽标的已选数必须一致');
    assert.match(ui.q('.pk-confirm-info')?.textContent ?? '', /只有勾选的文件会进入修改列表/, '确认条说明只有选中才进修改列表');
    assert.doesNotMatch(ui.q('.pk-confirm-info')?.textContent ?? '', /已选\s*\d/, '确认条不重复已选数字');
    assert.equal(ui.q('[data-action="scan-files"]'), null, '不应有扫描文件按钮');
    assert.ok(ui.q('#filter-input'), '应有唯一主过滤框');
    assert.equal(ui.q('.pk-confirm [data-action="wizard-step"]'), null, '确认条不应重复下一步按钮');
    assert.equal(ui.q('.pk-more')?.hasAttribute('hidden'), true, '更多面板默认折叠');
    // 0.1.9：第①步底栏只有上一步/下一步引导，无预览/应用/回退
    assert.equal(ui.q('#bottombar [data-action="preview-all"]'), null, '前两步不应显示预览全部 Diff');
    assert.equal(ui.q('#bottombar [data-action="apply"]'), null, '前两步不应显示应用');
    assert.equal(ui.q('#bottombar [data-action="undo-last"]'), null, '前两步不应显示一键回退');
    assert.ok(ui.q('#bottombar .bb-nav [data-action="wizard-step"][data-step="2"]'), '第①步底栏应有下一步引导');
  });

  /* ── bug 3：筛选框下面要能显示出数据 ────────────────────── */

  await t.test('bug3 筛选框下方文件列表渲染出数据', async () => {
    const tree = ui.q('#scope-tree');
    assert.ok(tree, '文件范围树容器存在');
    const fileRows = ui.rows();
    assert.ok(fileRows.length >= 4, `结构化模式下应列出 4 个文件，实际 ${fileRows.length}`);
    const dirRows = ui.q('#scope-tree .tree-row.is-dir');
    assert.ok(dirRows, '应渲染目录行');
    // 空态 / 骨架屏都不算「显示数据」
    assert.ok(
      !ui.q('#scope-tree .state-skeleton'),
      '文件列表区域不应还是骨架屏',
    );
    const hitText = ui.q('.hit-count')?.textContent ?? '';
    assert.match(hitText, /匹配\s*4\s*\/\s*5/, `结构化匹配 4 / 总数 5，实际「${hitText}」`);
  });

  /* ── bug 1b：选择目录弹窗（可选工作区外目录） ───────────── */

  await t.test('bug1 点「选择目录」弹窗，默认工作区根目录，可选工作区外目录并恢复', async () => {
    const pickBtn = ui.q('[data-action="pick-directory"]');
    assert.ok(pickBtn, '第 ① 步应有「选择目录…」按钮');

    // 弹窗默认定位到 VS Code 打开的根目录
    stub.stubState.openDialogResult = [extRoot];
    ui.click('[data-action="pick-directory"]');
    await until(() => stub.stubState.openDialogCalls.length >= 1, 'showOpenDialog 被调用');

    const opts = stub.stubState.openDialogCalls[0];
    assert.equal(opts.canSelectFolders, true, '弹窗应可选择文件夹');
    assert.equal(opts.canSelectMany, false, '单选目录');
    assert.equal(opts.defaultPath, wsRoot, '弹窗默认目录应为 VS Code 打开的根目录');

    await until(
      () => stub.stubState.findFilesCalls.some((c) => c.base === extRoot),
      '按所选目录作为根重新 findFiles',
    );
    // 必须等到**新根目录的文件**出现（旧树行此刻仍在 DOM 中，不能只判 rows.length > 0）
    await until(
      () => ui.rows().includes('nested/xs-ext.yml'),
      `所选目录下文件渲染，实际：${ui.rows().join(', ')}`,
    );

    const rows = ui.rows();
    assert.ok(rows.includes('nested/xs-ext.yml'), `工作区外目录应以其为根列出文件，实际：${rows.join(', ')}`);
    assert.ok(!rows.includes('config/app.yaml'), '根目录之外的文件不应出现');

    // 根目录徽标 + 恢复按钮
    assert.ok(
      ui.q('[data-action="reset-scope-root"]'),
      '选定目录后应显示「恢复工作区根目录」入口',
    );
    assert.match(
      ui.q('.scope-root-badge')?.textContent ?? '',
      /xs-ext|flow-ext/,
      '根目录徽标应显示所选目录',
    );

    ui.click('[data-action="reset-scope-root"]');
    await until(
      () => ui.rows().includes('config/app.yaml'),
      '恢复工作区根目录后重新列出根目录文件',
    );
    assert.ok(
      ui.q('[data-action="pick-directory"]'),
      '恢复后仍可再次选择目录',
    );
  });

  /* ── bug 4：路径 glob 筛选；勾选仍以 checkbox 为准 ──────── */

  await t.test('bug4 筛选支持 aaa/bbbb/xs*.yml 路径 glob，筛选只是范围、勾选为准', async () => {
    ui.type('#filter-input', 'aaa/bbbb/xs*.yml');
    await until(
      () => ui.rows().length === 2 && ui.rows().every((p) => p.includes('bbb')),
      `路径 glob 筛选后应只剩 2 个 yml，实际：${ui.rows().join(', ')}`,
    );

    // 0.2.0：默认全不选，筛选只影响显示、不改变勾选集：已选恒为 0。
    const selected = (ui.q('.hit-count')?.textContent ?? '').match(/已选\s*(\d+)/);
    assert.ok(selected, `统计栏应显示已选数量，实际「${ui.q('.hit-count')?.textContent}」`);
    assert.equal(selected[1], '0', `筛选不改变勾选，已选应仍为 0，实际 ${selected[1]}`);

    // 文件名（不带路径）glob 也要认：前端/宿主匹配必须一致
    ui.type('#filter-input', 'xs*.yml');
    await until(
      () => ui.rows().length === 2,
      `文件名 glob 筛选后应剩 2 个文件，实际：${ui.rows().join(', ')}`,
    );

    // 排除条件
    ui.type('#filter-input', 'aaa/bbbb/xs*.yml !xs2.yml');
    await until(
      () => ui.rows().length === 1 && ui.rows()[0].endsWith('xs1.yml'),
      `排除条件应生效，实际：${ui.rows().join(', ')}`,
    );

    ui.type('#filter-input', '');
    await until(() => ui.rows().length === 4, '清空筛选恢复 4 个 json/yaml 文件');
    // 0.2.0：结果条「匹配 N」与「全选匹配 N」必须同源（同源同渲染，杜绝旧帧分裂）
    const matchN = (ui.q('.pk-result .hit-count')?.textContent ?? '').match(/匹配\s*(\d+)/)?.[1];
    const allN = (ui.q('.pk-result [data-action="batch"][data-op="selectAll"]')?.textContent ?? '').match(/(\d+)/)?.[1];
    assert.ok(matchN && allN, `应同时显示匹配数与全选按钮数，实际 match=${matchN} all=${allN}`);
    // 隐藏的不可选文件不计入全选按钮数（5 个文件里只有 4 个结构化后缀可选）
    assert.ok(Number(allN) <= Number(matchN), '全选按钮的可选数不应超过匹配数');
    assert.equal(allN, '4', `结构化模式下 4 个 json/yaml 可选，实际 ${allN}`);
    // 0.1.8：过滤后结果条与向导徽标仍同源
    const r1 = (ui.q('.pk-result .hit-count')?.textContent ?? '').match(/已选\s*(\d+)/);
    const b1 = (ui.q('.wiz-step[aria-current="step"] .wb-n')?.textContent ?? '').trim();
    assert.equal(r1?.[1], b1, '过滤后结果条与向导徽标已选数仍须一致');

    // 结构化模式：json 与 yaml/yml 都在树里，非结构化后缀（md）直接隐藏（不再灰显）
    const rows4 = ui.rows();
    assert.equal(rows4.length, 4, `应剩 4 个 json/yaml，实际：${rows4.join(', ')}`);
    assert.equal(rows4.filter((p) => /\.md$/i.test(p)).length, 0, 'md 不应出现在树中');
    assert.ok(rows4.includes('config/app.json'), 'json 文件应与 yaml 一起可选');
    assert.equal(
      ui.win.document.querySelectorAll('#scope-tree .tree-row.is-locked').length, 0,
      '不应再有灰显行（无关文件已隐藏）',
    );
    assert.equal(ui.q('.panel.policy .policy-lock'), null, '不应再有「扩展名策略（只读）」面板');
  });

  /* ── 0.1.9：底栏按步骤分支 + 无重复引导 ───────────────────── */
  await t.test('底栏分步：前两步引导、第③步操作、无重复引导', async () => {
    // 第②步：只有上一步/下一步
    ui.click('[data-action="wizard-step"][data-step="2"]');
    assert.equal(ui.q('#bottombar [data-action="preview-all"]'), null, '第②步不应显示预览');
    assert.equal(ui.q('#bottombar [data-action="apply"]'), null, '第②步不应显示应用');
    assert.ok(ui.q('#bottombar .bb-nav [data-action="wizard-step"][data-step="1"]'), '第②步应有上一步');
    assert.ok(ui.q('#bottombar .bb-nav [data-action="wizard-step"][data-step="3"]'), '第②步应有下一步');
    // 页面上不应再有重复的前/后一步按钮（向导条、ins-footer、pk-confirm）
    assert.equal(ui.q('#wizard .wiz-actions'), null, '向导条不应再放上一步按钮');
    assert.equal(ui.q('#ins-footer [data-action="wizard-next"]'), null, '指令区不应重复下一步');
    assert.equal(ui.q('.pk-confirm [data-action="wizard-step"]'), null, '确认条不应重复下一步');

    // 第③步：只显示三个操作按钮，不再显示引导
    ui.click('[data-action="wizard-step"][data-step="3"]');
    assert.ok(ui.q('#bottombar [data-action="preview-all"]'), '第③步应显示预览全部 Diff');
    assert.ok(ui.q('#bottombar [data-action="apply"]'), '第③步应显示应用');
    assert.ok(ui.q('#bottombar [data-action="undo-last"]'), '第③步应显示一键回退');
    assert.equal(ui.q('#bottombar .bb-nav'), null, '第③步不应再显示上一步/下一步引导');
    // 回到第①步，供后续用例继续使用
    ui.click('[data-action="wizard-step"][data-step="1"]');
  });

  /* ── bug 2：YAML 格式下 yml 文件被识别 ──────────────────── */

  await t.test('bug2 结构化模式下 yml/json 同时进入候选并可匹配筛选', async () => {
    // 结构化规则不区分 JSON/YAML：四类结构化后缀都可选，md 隐藏
    const structRows = ui.rows();
    assert.equal(structRows.length, 4, `应显示 4 个 json/yaml/yml，实际：${structRows.join(', ')}`);
    assert.equal(structRows.filter((p) => /\.md$/i.test(p)).length, 0, 'md 应隐藏');
    // 0.2.0：换筛选条件逐步多次添加，每次选择逻辑一致（累积不清空）
    // 先只筛出一个子集，全选一次；再放宽条件，新出现的文件默认不选，再全选追加。
    ui.type('#filter-input', 'app.yaml');
    await until(() => ui.rows().length === 1, '先筛出单个 app.yaml');
    assert.equal(selectedCount(), '0', '新筛选结果默认全不选');
    await selectAllVisible(); // 第一次：加入 1 个
    const firstSel = Number(selectedCount());
    assert.equal(firstSel, 1, `首次全选应选中 1 个，实际 ${selectedCount()}`);
    ui.type('#filter-input', '');
    await until(() => ui.rows().length === 4, '放宽条件恢复 4 个结构化文件');
    assert.equal(selectedCount(), String(firstSel), '换筛选条件不应清空已选（累积保留）');
    // 新出现的文件此刻仍未勾选
    const unchecked = ui.win.document.querySelectorAll('#scope-tree .tree-row.is-file:not(.is-locked) .tri[aria-checked="false"]');
    assert.ok(unchecked.length > 0, '放宽条件后新出现的文件应默认不选中');
    await selectAllVisible(); // 第二次：同一套逻辑，追加新出现的文件
    const secondSel = Number(selectedCount());
    assert.ok(secondSel > firstSel, `第二次全选应追加新文件，${firstSel} → ${secondSel}`);
    assert.equal(secondSel, 4, `两次累积应得到 4 个可选文件，实际 ${secondSel}`);

    ui.click('[data-action="wizard-step"][data-step="2"]');
    ui.click('[data-action="add-ins"]');
    assert.ok(ui.q('[data-ins-row]'), '应新增一条指令行');

    // 指令行不再有 JSON/YAML 过滤：范围固定为「按扩展名选解析器，作用于勾选的文件」
    assert.equal(ui.q('[data-ins-row] [data-action="ins-format"]'), null, '结构化指令不应再有 JSON/YAML 过滤');
    const scopeStatic = ui.q('[data-ins-row] .ins-scope-static')?.textContent ?? '';
    assert.match(scopeStatic, /JSON \+ YAML/, `结构化指令范围应显示 JSON + YAML，实际「${scopeStatic}」`);

    ui.type('[data-ins-field="path"]', '$.image');
    ui.type('[data-ins-field="value"]', 'new:v2');
    await wait(900); // UI 防抖 300ms + 宿主防抖 200ms

    await until(
      () => /变更\s*4/.test(ui.q('#ov-stats')?.textContent ?? ''),
      // 0.2.19：宽松 set 缺失目标按 yq = 语义深创建，无 image 键的 json 也会新增
      `4 个已选文件全部产生变更（json 深创建 image），概览：${ui.q('#ov-stats')?.textContent}`,
    );

    // 筛选快捷片 *.yaml 也应能匹配 .yml（同义扩展名，bug2）
    ui.click('[data-action="wizard-step"][data-step="1"]');
    const chips = [...ui.win.document.querySelectorAll('[data-action="chip"]')];
    const chip = chips.find((n) => n.getAttribute('data-value') === '*.yaml');
    assert.ok(chip, '筛选快捷片应提供 *.yaml');
    assert.notEqual(chip?.getAttribute('aria-disabled'), 'true', '结构化模式下 *.yaml 片应可用');
    (chip as HTMLElement).click();
    await until(
      () => ui.rows().length === 3 && ui.rows().every((p) => /\.ya?ml$/.test(p)),
      `yaml 筛选片应命中 3 个 yaml/yml 文件，实际：${ui.rows().join(', ')}`,
    );
    ui.type('#filter-input', '');
    await until(() => ui.rows().length === 4, '恢复 4 个结构化文件');
  });

  /* ── 0.2.2：切换目标格式 / Sed 时，可见文件一律按「可选」渲染，无灰显 ── */
  await t.test('0.2.2 切 JSON/YAML/Sed 时可选文件样式一致（无置灰）', async () => {
    // 回到第 ① 步并清空筛选
    ui.click('[data-action="wizard-step"][data-step="1"]');
    ui.click('[data-action="clear-filter"]');
    await until(() => ui.rows().length === 4, '结构化模式列出 4 个 json/yaml');

    function assertNoGray(label: string) {
      const rows = [...ui.win.document.querySelectorAll('#scope-tree .tree-row.is-file')];
      assert.ok(rows.length > 0, `${label} 应有可见文件行`);
      for (const r of rows) {
        assert.ok(!r.classList.contains('is-noncandidate'),
          `${label} 不应有 is-noncandidate 灰显：${r.getAttribute('data-path')}`);
        assert.ok(!r.classList.contains('is-locked'),
          `${label} 可见文件不应是 locked 灰显：${r.getAttribute('data-path')}`);
        const tri = r.querySelector('.tri');
        assert.notEqual(tri?.getAttribute('aria-disabled'), 'true',
          `${label} 勾选框应可选：${r.getAttribute('data-path')}`);
      }
    }
    assertNoGray('结构化');

    // JSON / YAML 不再各自收窄后缀：两者都列出全部 4 个结构化文件，且都可勾选
    ui.click('[data-action="target-format"][data-format="json"]');
    await until(() => ui.rows().length === 4, 'JSON 目标格式仍列出 4 个结构化文件');
    assertNoGray('JSON');

    ui.click('[data-action="target-format"][data-format="yaml"]');
    await until(() => ui.rows().length === 4, 'YAML 目标格式仍列出 4 个结构化文件');
    assertNoGray('YAML');

    // 切到 Sed：全部后缀都可选，且都不灰显
    ui.click('[data-action="target-format"][data-format="sed"]');
    await until(() => ui.rows().length >= 5, 'Sed 模式应显示全部 5 个文件');
    assertNoGray('Sed');

    // 恢复结构化模式，供后续用例继续
    ui.click('[data-action="target-format"][data-format="json"]');
    await until(() => ui.rows().length === 4, '恢复结构化模式');
  });

  /* ── bug 5：修改值后立即生效 ────────────────────────────── */

  await t.test('bug5 修改值后 diff 计数更新、预览可见、应用落盘', async () => {
    ui.click('[data-action="wizard-step"][data-step="2"]');
    // 输入新值后**立即**进入第 ③ 步（不等待防抖），模拟真实快速操作
    ui.type('[data-ins-field="value"]', 'new:v3');
    ui.click('[data-action="wizard-step"][data-step="3"]');
    await wait(900);

    await until(
      () => /变更\s*4/.test(ui.q('#ov-stats')?.textContent ?? ''),
      `改值后变更计数应为 4（含 json 深创建），概览：${ui.q('#ov-stats')?.textContent}`,
    );

    // 第 ③ 步结果区：0.2.12 对齐原型 §2.3 —— 只保留文件 diff 预览（无第二棵结果树，
    // 变更文件清单由侧栏 TreeView 行尾徽标承载）
    assert.ok(!ui.q('#sec-results')?.classList.contains('wizard-hidden'), '第 ③ 步应显示结果区');
    assert.equal(ui.q('#group-changes'), null, '结果区不应再有第二棵只读结果树');
    assert.ok(ui.q('.preview-head'), '应有结果预览头（计数 pill）');
    // 0.2.5：改值进第③步后，宿主应主动推送新 diff（无需手点「预览全部 Diff」），
    // 右侧 Diff 区在未手动预览前就应显示新值，而不是上一轮的旧内容。
    await until(
      () => /new:v3/.test(ui.q('#results-body .diff-scroll')?.textContent ?? ''),
      '进入第③步后右侧 Diff 应已自动刷新为新值（宿主主动推送）',
    );

    // 预览 diff：显示的必须是新值
    ui.click('[data-action="preview-all"]');
    await until(() => !!ui.q('.diff-line'), 'diff 预览渲染');
    const diffText = ui.q('#results-body')?.textContent ?? '';
    assert.match(diffText, /new:v3/, 'diff 预览应包含新值 new:v3');
    assert.doesNotMatch(diffText.slice(0, 4000), /new:v2/, 'diff 预览不应残留旧值');

    // 应用
    const applyBtn = ui.q('[data-action="apply"]') as HTMLElement | null;
    assert.ok(applyBtn, '应有应用按钮');
    assert.notEqual(applyBtn?.getAttribute('aria-disabled'), 'true', '应用按钮不应被禁用');
    applyBtn!.click();
    // 0.1.4：点「应用」直接保存，不再弹逐条明细确认框（文件多时无法核对）
    assert.equal(
      ui.q('#confirm-modal')?.hasAttribute('hidden'),
      true,
      '点应用不应弹出确认对话框',
    );
    await until(
      () => stub.stubState.applyEditCalls > 0,
      'applyChanges 提交 WorkspaceEdit',
    );
    await until(
      () => stub.stubState.hostMessages.some((m) => m.type === 'report'),
      '宿主下发执行报告',
    );

    // 磁盘落盘（bug5 最终判据）+ bug2 的 yml 写回
    assert.equal(read('aaa/bbbb/xs1.yml'), 'image: new:v3\nenv: dev\n', 'xs1.yml 应写入新值');
    assert.equal(read('aaa/bbbb/xs2.yml'), 'image: new:v3\nenv: prod\n', 'xs2.yml 应写入新值');
    assert.equal(read('config/app.yaml'), 'name: demo\nimage: new:v3\n', 'app.yaml 应写入新值');
    assert.equal(
      read('config/app.json'),
      '{\n  "version": "1",\n  "name": "demo",\n  "image": "new:v3"\n}\n',
      // 0.2.19：宽松 set 缺失目标按 yq = 语义深创建，app.json 新增 image 键
      'app.json 应深创建 image 键',
    );
    assert.equal(read('README.md'), '# demo\nold:v1\n', 'README.md 不应被改动');
  });

  /* ── 附加：报告 / 一次撤销语义由集成测试覆盖，这里只验证宿主状态机 ── */

  await t.test('应用后宿主进入 report 阶段并给出统计', async () => {
    const report = stub.stubState.hostMessages.find((m) => m.type === 'report');
    assert.ok(report, '应收到 report 消息');
    const payload = report!.payload as AnyMsg;
    assert.equal(payload.changedFiles, 4, '变更文件数应为 4');
    assert.equal(payload.changes, 4, '变更处数应为 4');
    assert.match(stub.stubState.infoMessages.join(' '), /已修改 4 个文件/, '应弹出完成提示');
  });

  /* ── 组合：工作区外目录里选文件 → 改值 → 预览 → 应用落盘 ── */

  await t.test('bug1+bug5 对工作区外目录里的 yml 改值并应用（真实落盘）', async () => {
    stub.stubState.openDialogResult = [extRoot];
    ui.click('[data-action="pick-directory"]');
    await until(
      () => ui.rows().includes('nested/xs-ext.yml'),
      `切到工作区外目录后列出其文件，实际：${ui.rows().join(', ')}`,
    );
    // 0.2.0：新目录文件默认不选，点全选加入修改列表
    await selectAllVisible();
    assert.equal(selectedCount(), '1', '外目录唯一文件应被选中');

    // 改值：第 ② 步输入新值后直接进第 ③ 步（防抖窗口内，考验 flushPending）
    ui.click('[data-action="wizard-step"][data-step="2"]');
    ui.type('[data-ins-field="value"]', 'new:v9');
    ui.click('[data-action="wizard-step"][data-step="3"]');
    await until(
      () => /变更\s*1/.test(ui.q('#ov-stats')?.textContent ?? ''),
      `外目录下唯一文件应产生 1 处变更，概览：${ui.q('#ov-stats')?.textContent}`,
    );

    // 预览必须显示新值（宿主侧 flushRecompute 保证不拿旧补丁）；
    // 旧预览还留在 DOM 里，必须等到**本轮** diff 渲染出来。
    ui.click('[data-action="preview-all"]');
    await until(
      () => /new:v9/.test(ui.q('#results-body')?.textContent ?? ''),
      `diff 预览应更新为新值 new:v9，实际：${(ui.q('#results-body')?.textContent ?? '').slice(0, 300)}`,
    );
    const diffText = ui.q('#results-body')?.textContent ?? '';
    assert.match(diffText, /new:v9/, 'diff 预览应包含新值 new:v9');
    assert.match(diffText, /xs-ext\.yml/, 'diff 预览应指向 xs-ext.yml');

    const applyBefore = stub.stubState.applyEditCalls;
    const reportBefore = stub.stubState.hostMessages.filter((m) => m.type === 'report').length;
    (ui.q('[data-action="apply"]') as HTMLElement).click();
    await until(
      () => stub.stubState.applyEditCalls > applyBefore,
      '外目录文件的 WorkspaceEdit 已提交',
    );
    await until(
      () => stub.stubState.hostMessages.filter((m) => m.type === 'report').length > reportBefore,
      '外目录应用产生新的执行报告',
    );

    // 工作区外的真实文件必须被写回
    const extAbs = path.join(extRoot, 'nested', 'xs-ext.yml');
    assert.equal(
      fs.readFileSync(extAbs, 'utf8'),
      'image: new:v9\nenv: ext\n',
      '工作区外的 xs-ext.yml 应写入新值',
    );
    // 工作区内的文件本轮不应再被改动（范围已切到外目录）
    assert.equal(read('aaa/bbbb/xs1.yml'), 'image: new:v3\nenv: dev\n', '工作区文件保持上一轮结果');
  });

  /* ── 0.1.4：应用不再弹确认，删除类批量同样直接保存 ───────── */

  await t.test('删除类批量变更（>20 处）点「应用」直接保存，不弹确认框', async () => {
    // 造 30 个 yml，让删除类变更远超旧守卫的 20 处阈值（旧逻辑此处必弹明细确认框）
    for (let i = 0; i < 30; i += 1) {
      write(wsRoot, `bulk/b${String(i).padStart(2, '0')}.yml`, 'image: old:v1\nenv: dev\n');
    }
    assert.ok(
      ui.q('[data-action="reset-scope-root"]'),
      '上一用例后应处于自选扫描根状态',
    );
    ui.click('[data-action="reset-scope-root"]');
    await until(
      () => ui.rows().some((p) => p.startsWith('bulk/')),
      `恢复工作区根目录后应列出新建的 bulk 文件，实际：${ui.rows().join(', ')}`,
    );
    // 0.2.0：把可见文件全部加入修改列表（含新建的 30 个 bulk）
    await selectAllVisible();

    // 新增第二条指令：结构化删除 $.env（YAML）
    ui.click('[data-action="wizard-step"][data-step="2"]');
    ui.click('[data-action="add-ins"]');
    const lastInsRow = (): HTMLElement => {
      const rs = [...ui.win.document.querySelectorAll('[data-ins-row]')];
      assert.ok(rs.length >= 2, `应有两条指令行，实际 ${rs.length}`);
      return rs[rs.length - 1] as HTMLElement;
    };
    let row = lastInsRow();
    const pathInput = row.querySelector('[data-ins-field="path"]') as HTMLInputElement;
    assert.ok(pathInput, '应有路径输入框');
    pathInput.value = '$.env';
    pathInput.dispatchEvent(new ui.win.Event('input', { bubbles: true }));
    row = lastInsRow(); // kind 变更会重渲染行，必须重新取
    const opSel = row.querySelector('select[data-ins-field="kind"]') as HTMLSelectElement;
    assert.ok(opSel, '应有操作类型下拉');
    opSel.value = 'delete';
    opSel.dispatchEvent(new ui.win.Event('change', { bubbles: true }));

    // 切到第 ③ 步：set + delete 合计应 ≥20 处（超过旧守卫阈值）
    ui.click('[data-action="wizard-step"][data-step="3"]');
    await until(
      () => /变更\d{2,}/.test(ui.q('#ov-stats')?.textContent ?? ''),
      `删除类变更应 ≥20 处，概览：${ui.q('#ov-stats')?.textContent}`,
    );

    const applyBefore = stub.stubState.applyEditCalls;
    const reportBefore = stub.stubState.hostMessages.filter((m) => m.type === 'report').length;
    (ui.q('[data-action="apply"]') as HTMLElement).click();

    // 核心断言：不弹任何确认框，直接进入应用
    assert.equal(
      ui.q('#confirm-modal')?.hasAttribute('hidden'),
      true,
      '删除类批量变更也不应弹确认对话框',
    );
    await until(
      () => stub.stubState.applyEditCalls > applyBefore,
      '删除类批量 WorkspaceEdit 已提交',
    );
    await until(
      () => stub.stubState.hostMessages.filter((m) => m.type === 'report').length > reportBefore,
      '删除类批量应用产生执行报告',
    );
    assert.equal(
      ui.q('#confirm-modal')?.hasAttribute('hidden'),
      true,
      '应用完成后确认框仍不应出现',
    );

    // 落盘核验：env 被删、image 被改写
    const bulk0 = read('bulk/b00.yml');
    assert.match(bulk0, /image: new:v9/, `bulk 文件应写入新值，实际「${bulk0}」`);
    assert.doesNotMatch(bulk0, /env:/, `bulk 文件的 env 行应被删除，实际「${bulk0}」`);
    assert.equal(read('bulk/b29.yml'), 'image: new:v9\n', '第 30 个 bulk 文件同样写入');
    const xs1 = read('aaa/bbbb/xs1.yml');
    assert.match(xs1, /image: new:v9/, `xs1 应同时完成 set，实际「${xs1}」`);
    assert.doesNotMatch(xs1, /env:/, `xs1 的 env 行应被删除，实际「${xs1}」`);
  });

  /* ── 0.1.5：应用即全部保存 + 一键回退整体还原 ─────────────── */
  await t.test('应用即全部保存，点「一键回退」整体还原并保存', async () => {
    const saveBefore = stub.stubState.byteWriteCalls;
    assert.ok(saveBefore > 0, '应用后应已字节写入落盘（应用即全部保存）');
    const undoBtn = ui.q('[data-action="undo-last"]') as HTMLElement | null;
    assert.ok(undoBtn, '底栏应有一键回退按钮');
    assert.notEqual(undoBtn!.getAttribute('aria-disabled'), 'true', '上次应用后回退按钮应可用');

    const applyBefore = stub.stubState.applyEditCalls;
    undoBtn!.click();
    await until(
      () => stub.stubState.applyEditCalls > applyBefore,
      '回退提交 WorkspaceEdit',
    );
    await until(
      () => stub.stubState.hostMessages.some(
        (m) => m.type === 'undoState' && !(m.payload as AnyMsg).available,
      ),
      '回退后下发 undoState(available=false)',
    );
    assert.ok(stub.stubState.byteWriteCalls > saveBefore, '回退后同样立即字节写入落盘');

    // 最后一次应用的原文应被整体还原：被删的 env 行回来、image 回到上一轮值
    const xs1 = read('aaa/bbbb/xs1.yml');
    assert.match(xs1, /image: new:v3/, `回退应还原 set 前的值，实际「${xs1}」`);
    assert.match(xs1, /env: dev/, `回退应还原被删除的 env 行，实际「${xs1}」`);
    const bulk0 = read('bulk/b00.yml');
    assert.equal(bulk0, 'image: old:v1\nenv: dev\n', 'bulk 文件应还原为应用前原文');
  });

  /* ── 多级筛选：条件行 / AND-OR / 目录层级 / 只看已选 / Shift 范围 ── */
  await t.test('多级筛选与选择逻辑优化', async () => {
    // 0.2.5：字节写入让前序回退/应用完成更快，留下在途 postTree；先等其处理完再操作，
    // 避免刚加的筛选条件行被迟到的 scope 重渲染覆盖（测试稳定性，非产品逻辑）。
    await wait(350);
    ui.click('[data-action="wizard-step"][data-step="1"]');
    ui.click('[data-action="clear-filter"]');
    await until(() => ui.rows().length >= 30, '清除全部筛选后应列出全部 yml 文件');

    // 条件行 1：xs1（子串）→ 只留 1 个文件
    ui.click('[data-action="filter-add"]');
    assert.ok(ui.q('.filter-cond-row'), '应新增一条筛选条件行');
    ui.type('.filter-cond-row .cond-value', 'xs1');
    await until(
      () => ui.rows().length === 1 && /xs1\.yml/.test(ui.rows()[0]),
      `单条 xs1 条件应只留 xs1.yml，实际：${ui.rows().join(', ')}`,
    );
    assert.ok(ui.q('.cond-count'), '条件行应显示实时命中数');

    // 条件行 2：app.yaml；AND 下两个条件互斥 → 0 行
    ui.click('[data-action="filter-add"]');
    let condRows = [...ui.win.document.querySelectorAll('.filter-cond-row')];
    assert.equal(condRows.length, 2, '应有两条条件行');
    const val2 = condRows[1].querySelector('[data-filter-field="value"]') as HTMLInputElement;
    val2.value = 'app.yaml';
    val2.dispatchEvent(new ui.win.Event('input', { bubbles: true }));
    await until(() => ui.rows().length === 0, `AND 下互斥条件应为 0 行，实际：${ui.rows().join(', ')}`);

    // 切 OR → 两个文件都可见
    ui.click('[data-action="filter-mode"][data-mode="or"]');
    await until(
      () => ui.rows().length === 2 && ui.rows().some((p) => /xs1\.yml/.test(p)) && ui.rows().some((p) => /app\.yaml/.test(p)),
      `OR 下应同时看到两个文件，实际：${ui.rows().join(', ')}`,
    );

    // 排除条件：排除 app.yaml → 只剩 xs1.yml
    ui.click('[data-action="filter-add"]');
    condRows = [...ui.win.document.querySelectorAll('.filter-cond-row')];
    const op3 = condRows[2].querySelector('[data-filter-field="op"]') as HTMLSelectElement;
    op3.value = 'exclude';
    op3.dispatchEvent(new ui.win.Event('change', { bubbles: true }));
    condRows = [...ui.win.document.querySelectorAll('.filter-cond-row')];
    const val3 = condRows[2].querySelector('[data-filter-field="value"]') as HTMLInputElement;
    val3.value = 'app.yaml';
    val3.dispatchEvent(new ui.win.Event('input', { bubbles: true }));
    await until(
      () => ui.rows().length === 1 && /xs1\.yml/.test(ui.rows()[0]),
      `排除条件应移除 app.yaml，实际：${ui.rows().join(', ')}`,
    );

    // 目录层级聚焦：点树中目录的聚焦按钮，出现面包屑并收窄范围
    const focusBtn = ui.q('#scope-tree [data-action="focus-dir"]') as HTMLElement | null;
    assert.ok(focusBtn, '树目录行应有「逐级聚焦」按钮');
    const focusDir = (focusBtn as HTMLElement).getAttribute('data-path') || '';
    (focusBtn as HTMLElement).click();
    await until(
      () => ui.rows().every((p) => p.indexOf(focusDir + '/') === 0),
      `聚焦后应只显示 ${focusDir} 下的文件，实际：${ui.rows().join(', ')}`,
    );
    assert.ok(ui.q('.crumb.is-active'), '应出现层级面包屑');
    assert.ok(ui.q('[data-action="filter-crumb-clear"]'), '应可清除层级');
    ui.click('[data-action="filter-crumb-clear"]');

    // 只看已选：行数等于勾选行数
    const onlySel = ui.q('[data-action="filter-only-selected"]') as HTMLInputElement | null;
    assert.ok(onlySel, '应有「只看已选」开关');
    (onlySel as HTMLInputElement).checked = true;
    (onlySel as HTMLInputElement).dispatchEvent(new ui.win.Event('change', { bubbles: true }));
    await until(
      () => {
        const rows = ui.rows().length;
        const checked = ui.win.document.querySelectorAll('#scope-tree .tree-row.is-file .tri[aria-checked="true"]').length;
        return rows === checked;
      },
      '「只看已选」应只留下已勾选文件',
    );
    (onlySel as HTMLInputElement).checked = false;
    (onlySel as HTMLInputElement).dispatchEvent(new ui.win.Event('change', { bubbles: true }));

    // Shift 范围勾选：先点一行设锚点，再 Shift 点第三行，宿主应收到多条 select
    ui.click('[data-action="clear-filter"]');
    await until(() => ui.rows().length >= 30, '清除筛选后恢复全量 yml 列表');
    const tris = [...ui.win.document.querySelectorAll('#scope-tree .tree-row.is-file .tri')];
    assert.ok(tris.length >= 3, '应有多行可供范围选择');
    (tris[0] as HTMLElement).click();
    const before = stub.stubState.uiMessages.filter((m) => m.type === 'select').length;
    (tris[2] as HTMLElement).dispatchEvent(new ui.win.MouseEvent('click', { bubbles: true, shiftKey: true }));
    await until(
      () => stub.stubState.uiMessages.filter((m) => m.type === 'select').length >= before + 3,
      'Shift 范围勾选应批量下发 select',
    );
  });

  /* ── 0.2.6 需求1：源预览结构节点视图 + 复制路径 ── */
  await t.test('0.2.6 源预览可切换结构节点并复制路径', async () => {
    // 注入一个带 nodes 的 fileContent（宿主已生成节点清单）
    stub.hostToUi({
      type: 'fileContent',
      payload: {
        uri: 'file:///tmp/demo.json', path: 'demo.json', ext: 'json',
        text: '{\n  "aa": { "bb": 1 }\n}\n', truncated: false,
        nodes: [
          { path: '$.aa', line: 2, type: 'object', preview: '{…}' },
          { path: '$.aa.bb', line: 2, type: 'number', preview: '1' },
        ],
      },
    });
    await until(() => !!ui.q('[data-action="pv-view"][data-view="structure"]'),
      '有节点时预览应出现「结构节点」切换');
    ui.click('[data-action="pv-view"][data-view="structure"]');
    await until(() => ui.win.document.querySelectorAll('.pv-node-row').length === 2,
      '结构视图应渲染 2 个节点行');
    const copyBtn = ui.q('[data-action="copy-node-path"][data-path="$.aa.bb"]');
    assert.ok(copyBtn, '深层节点应有复制路径按钮，路径为 $.aa.bb');
    // jsdom 无 navigator.clipboard → 走 fallback，宿主收到 copyToClipboard
    const before = stub.stubState.uiMessages.filter((m) => m.type === 'copyToClipboard').length;
    (copyBtn as HTMLElement).click();
    await until(
      () => stub.stubState.uiMessages.some((m) =>
        m.type === 'copyToClipboard' && (m as AnyMsg).text === '$.aa.bb'),
      '点击复制应下发 copyToClipboard($.aa.bb)',
    );
    assert.ok(stub.stubState.uiMessages.filter((m) => m.type === 'copyToClipboard').length > before);
  });

  /* ── 0.2.6 需求2：表达式/条件 UI 写入指令并下发宿主 ── */
  await t.test('0.2.6 指令可配置派生值表达式与条件并下发', async () => {
    ui.click('[data-action="wizard-step"][data-step="2"]');
    ui.click('[data-action="add-ins"]');
    const rows = [...ui.win.document.querySelectorAll('[data-ins-row]')];
    const last = rows[rows.length - 1] as HTMLElement;
    const id = last.getAttribute('data-id')!;
    // 展开高级区
    (last.querySelector('[data-action="toggle-ins-adv"]') as HTMLElement).click();
    await until(() => !!ui.q('[data-advanced-of="' + id + '"]'), '新指令应展开高级区');
    // 切到表达式模式
    const exprBtn = ui.q('[data-advanced-of="' + id + '"] [data-action="ins-valmode"][data-mode="expr"]') as HTMLElement;
    assert.ok(exprBtn, '高级区应有「表达式」切换');
    exprBtn.click();
    await until(() => {
      const inp = ui.q('[data-advanced-of="' + id + '"] [data-ins-field="valueExpr"]') ||
        [...ui.win.document.querySelectorAll('[data-ins-field="valueExpr"]')]
          .find((n) => n.closest('[data-ins-row]')?.getAttribute('data-id') === id);
      return !!inp;
    }, '新指令应渲染 valueExpr 输入框');
    const exprInput = [...ui.win.document.querySelectorAll('[data-ins-field="valueExpr"]')]
      .find((n) => n.closest('[data-ins-row]')?.getAttribute('data-id') === id) as HTMLInputElement;
    exprInput.value = '${$.a} + 1';
    exprInput.dispatchEvent(new ui.win.Event('input', { bubbles: true }));
    // 添加条件
    (ui.q('[data-advanced-of="' + id + '"] [data-action="add-when"]') as HTMLElement).click();
    await until(() => [...ui.win.document.querySelectorAll('[data-when-field="path"]')]
      .some((n) => n.closest('[data-ins-row]')?.getAttribute('data-id') === id), '应可添加条件行');
    const sent = stub.stubState.uiMessages.filter((m) => m.type === 'setInstructions');
    const lastSent = sent[sent.length - 1] as AnyMsg;
    const ins = (lastSent.instructions as AnyMsg[]).find((i) => i.id === id);
    assert.ok(ins, '下发的指令应包含新加的指令');
    assert.equal(ins!.valueExpr, '${$.a} + 1', '表达式应下发宿主');
    assert.ok(Array.isArray(ins!.when) && ins!.when.length === 1, '条件应下发宿主');
  });

});


/* ── 0.2.4：空 error-strip 常驻会露出「页面中上方玫红细线」 ── */
test('0.2.4 无错误时 error-strip[hidden] 不占位、有错误时仍可见', () => {
  const css = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'panel.css'), 'utf8');
  const html = `<!DOCTYPE html><html><head><style>${css}</style></head><body>
    <div class="error-strip" id="err-hidden" hidden></div>
    <div class="error-strip" id="err-shown"></div>
  </body></html>`;
  const dom = new JSDOM(html, { pretendToBeVisual: true });
  const w = dom.window;
  const hiddenEl = w.document.getElementById('err-hidden');
  const shownEl = w.document.getElementById('err-shown');
  assert.ok(hiddenEl, '应含 #err-hidden 节点');
  assert.ok(shownEl, '应含 #err-shown 节点');
  const hidden = w.getComputedStyle(hiddenEl).display;
  const shown = w.getComputedStyle(shownEl).display;
  assert.equal(hidden, 'none', '带 hidden 的空错误条必须 display:none，否则常驻露出玫红 border-bottom');
  assert.equal(shown, 'flex', '真正有错误时错误条仍应可见（提示功能不回退）');
  w.close();
});


/* ── 0.2.7 P0：单页模式（侧栏为唯一文件选择器，Webview 三段同屏） ── */
test('0.2.7 P0 单页模式：三段同显、动作条常驻、范围摘要、隐藏向导', async () => {
  const html = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'panel.html'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window as unknown as {
    document: Document;
    MessageEvent: typeof MessageEvent;
    dispatchEvent: (e: Event) => void;
    eval: (code: string) => unknown;
    acquireVsCodeApi?: unknown;
  };
  (w as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
    postMessage: () => {}, getState: () => null, setState: () => {},
  });
  const panelJs = await bundleWebview();
  w.eval(panelJs);

  assert.ok(w.document.body.classList.contains('single-page'), '默认应为单页模式');
  assert.ok(w.document.querySelector('#ov-summary'), '应有范围摘要元素');
  // 注入一个 init 让三段渲染
  const msg = (type: string, payload: unknown) =>
    w.dispatchEvent(new w.MessageEvent('message', { data: { type, payload } }));
  msg('init', {
    title: 't', expressionSetVersion: 3, instructions: [], selection: {},
    filter: { raw: '', include: [], exclude: [], view: 'tree' },
    candidateExtensions: 'all', equivalentGlob: [], tree: [], flat: [],
    counts: { changes: 0, files: 0, warnings: 0, parseErrors: 0, conflicts: 0, scanned: 0, total: 0 },
    phase: 'input',
  });
  // 0.2.10：生产 Webview 的「文件范围区」已移除（筛选在侧栏 TreeView），单页只剩指令 + 预览两段
  assert.equal(w.document.getElementById('sec-scope'), null, '单页生产 DOM 不应再有文件范围区');
  for (const id of ['sec-instructions', 'sec-results']) {
    const sec = w.document.getElementById(id);
    assert.ok(sec, `应有 ${id}`);
    assert.ok(!sec!.classList.contains('wizard-hidden') ||
      w.document.body.classList.contains('single-page'), `${id} 在单页下应可见`);
  }
  // 动作条含唯一主按钮
  const bb = w.document.getElementById('bottombar');
  assert.ok(bb && /应用修改/.test(bb.textContent || ''), '动作条应有「应用修改」主按钮');
  // 一级模式文案
  assert.ok(/结构化修改/.test(w.document.body.textContent || ''), '应显示「结构化修改」');
  assert.ok(/文本替换/.test(w.document.body.textContent || ''), '应显示「文本替换」');
  dom.window.close();
});


/* ── 0.2.8 UI 对齐原型（mode=structured&editor=expr）：顶栏副标题 / big-code 编辑器 / 双色高亮 / 预览头 ── */
test('0.2.8 UI 对齐原型：副标题镜像、带行号编辑器、约束块、双色高亮、预览头', async () => {
  const html = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'panel.html'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window as unknown as {
    document: Document; MessageEvent: typeof MessageEvent; Event: typeof Event;
    dispatchEvent: (e: Event) => void; eval: (code: string) => unknown;
    acquireVsCodeApi?: unknown;
  };
  (w as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
    postMessage: () => {}, getState: () => null, setState: () => {},
  });
  const panelJs = await bundleWebview();
  w.eval(panelJs);
  const msg = (type: string, payload: unknown) =>
    w.dispatchEvent(new w.MessageEvent('message', { data: { type, payload } }));

  // 顶栏副标题存在；0.2.23：根目录按钮已移除（根目录管理在侧栏完成）
  assert.ok(w.document.querySelector('#tb-subtitle'), '应有顶栏副标题');
  assert.equal(w.document.querySelector('#tb-root-label'), null, '不应再有根目录按钮标签');
  assert.equal(w.document.querySelector('.btn-root'), null, '不应再有根目录按钮');

  // 注入结构化 instructions + flat（含已选），触发表达式模式
  const exprIns = [{
    id: 'y1', enabled: true, engine: 'structured', format: 'yaml',
    fileScope: { mode: 'fixed', format: 'yaml' }, kind: 'set', path: '',
    yqScript: '.service.timeout = 45\ndel(.service.legacyMode)',
  }];
  msg('init', {
    title: '批量修改', expressionSetVersion: 3, instructions: exprIns,
    selection: {}, filter: { raw: '', include: [], exclude: [], view: 'tree' },
    candidateExtensions: 'all', equivalentGlob: [], tree: [],
    flat: [{ uri: 'file:///a.yml', path: 'a.yml', ext: 'yml', checked: true, changeCount: 2, instructionCount: 1, applicable: true, name: 'a.yml', hitRanges: [], parseErrors: [], conflictIds: [], scanned: true }],
    counts: { changes: 2, files: 1, warnings: 0, parseErrors: 0, conflicts: 0, scanned: 1, total: 1 },
    phase: 'results',
  });
  // 默认 insSubMode='form'；切到 expr
  w.eval("document.querySelector('[data-action=\"ins-submode\"][data-mode=\"expr\"]')?.click();");
  // big-code 编辑器：行号 gutter + 高亮影子 + textarea
  assert.ok(w.document.querySelector('.big-code .gutter'), '应有带行号编辑器');
  assert.ok(w.document.querySelector('#yq-hl'), '应有语法高亮影子层');
  const ta = w.document.querySelector('#yq-input') as HTMLTextAreaElement | null;
  assert.ok(ta && /timeout = 45/.test(ta.value), 'textarea 应含表达式内容');
  // 语言标签 + 0.2.24 指令模板按钮（载入示例升级为模板库；样式与「添加」按钮一致）
  assert.ok(/yq v4/.test(w.document.body.textContent || ''), '应显示 yq v4 语言标签');
  const tplBtn = w.document.querySelector('[data-action="show-templates"]');
  assert.ok(tplBtn, '应有指令模板按钮');
  assert.ok((tplBtn as HTMLElement).classList.contains('btn-primary'), '指令模板按钮应与「添加」按钮同为 btn-primary 样式');
  assert.equal(w.document.querySelector('[data-action="load-example"]'), null, '不应再有载入示例按钮');
  // 约束块
  assert.ok(w.document.querySelector('.constraints'), '应有兼容性与结果约束块');

  // 注入 diffs，验证预览头 + 双色高亮 + diff-foot
  msg('preview', { diffs: [{
    uri: 'file:///a.yml', path: 'a.yml', failed: false,
    lines: [
      { kind: 'ctx', oldNo: 8, newNo: 8, text: '  name: gateway' },
      { kind: 'remove', oldNo: 10, newNo: null, text: 'timeout: 30' },
      { kind: 'add', oldNo: null, newNo: 10, text: 'timeout: 45' },
    ],
  }] });
  assert.ok(w.document.querySelector('.preview-head .pill'), '应有结果预览 pill');
  assert.ok(/双击左侧文件：无修改看原文，有修改看对比/.test(w.document.body.textContent || ''), '应有「双击看原文/对比」提示');
  assert.ok(w.document.querySelector('.diff-line .word-del'), '删除行应有 word-del 红底高亮');
  assert.ok(w.document.querySelector('.diff-line .word-add'), '新增行应有 word-add 绿底高亮');
  assert.ok(w.document.querySelector('.diff-foot'), '应有 diff-foot 备份提示');
  dom.window.close();
});


/* ── 0.2.9 UI 对齐原型 + 分层：三处计数一致（U8） ── */
test('0.2.9 切换修改模式后三处「已选」计数一致', async () => {
  const html = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'panel.html'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window as unknown as {
    document: Document; MessageEvent: typeof MessageEvent; Event: typeof Event;
    dispatchEvent: (e: Event) => void; eval: (code: string) => unknown;
    acquireVsCodeApi?: unknown;
  };
  (w as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
    postMessage: () => {}, getState: () => null, setState: () => {},
  });
  const panelJs = await bundleWebview();
  w.eval(panelJs);
  const msg = (type: string, payload: unknown) =>
    w.dispatchEvent(new w.MessageEvent('message', { data: { type, payload } }));

  // 两个 YAML 文件（结构化 JSON 白名单下会被锁定 → 计数必须排除锁定项）
  const flat = [
    { uri: 'file:///a.yml', path: 'a.yml', ext: 'yml', checked: true, changeCount: 1, instructionCount: 1, applicable: true, name: 'a.yml', hitRanges: [], parseErrors: [], conflictIds: [], scanned: true },
    { uri: 'file:///b.yml', path: 'b.yml', ext: 'yml', checked: true, changeCount: 1, instructionCount: 1, applicable: true, name: 'b.yml', hitRanges: [], parseErrors: [], conflictIds: [], scanned: true },
  ];
  msg('init', {
    title: '批量修改', expressionSetVersion: 3, instructions: [], selection: {},
    filter: { raw: '', include: [], exclude: [], view: 'tree' },
    candidateExtensions: 'all', equivalentGlob: [], tree: [], flat,
    counts: { changes: 2, files: 2, warnings: 0, parseErrors: 0, conflicts: 0, scanned: 1, total: 2 },
    phase: 'results',
  });

  // 切到「文本替换」（目标格式变 sed → 白名单失效 → 文件全部可选）
  w.eval("document.querySelector('[data-action=\"engine-tab\"][data-engine=\"text\"]')?.click();");
  await until(() => !!w.document.querySelector('[data-action="text-submode"]'),
    '切到文本模式后应出现「字面量 / sed」二级切换');

  const num = (text: string, re: RegExp, label: string) => {
    const m = text.match(re);
    assert.ok(m, label + ' 应有计数（实际文本：' + text.slice(0, 120) + '）');
    return parseInt(m![1], 10);
  };
  const subTxt = (w.document.querySelector('#tb-subtitle')?.textContent) || '';
  const ovTxt = (w.document.querySelector('#ov-summary')?.textContent) || '';
  const bbTxt = (w.document.querySelector('#bottombar')?.textContent) || '';
  // 标题块副标题 / 概览摘要 / 底栏 三处「已选」必须相同
  const sub = num(subTxt, /(\d+)\s*个文件已选/, '标题块副标题');
  const scope = num(ovTxt, /已选\s*(\d+)/, '概览摘要');
  const bb = num(bbTxt, /已选\s*(\d+)/, '底栏');
  assert.equal(sub, scope, '标题块与概览摘要的已选数应一致');
  assert.equal(bb, scope, '底栏与概览摘要的已选数应一致（sub=' + sub + ' scope=' + scope + ' bb=' + bb + '）');
  assert.equal(scope, 2, 'sed 模式下两个 YAML 文件都应可选 → 已选 2（实际 ' + scope + '）');
});


/* ── 文本替换：一条指令一个面板，可添加多条 ── */
test('文本替换支持多条指令：每条指令一个独立面板，互不覆盖', async () => {
  const html = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'panel.html'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window as unknown as {
    document: Document; MessageEvent: typeof MessageEvent; Event: typeof Event;
    dispatchEvent: (e: Event) => void; eval: (code: string) => unknown;
  };
  const posted: AnyMsg[] = [];
  (w as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
    postMessage: (m: unknown) => { posted.push(m as AnyMsg); },
    getState: () => null, setState: () => {},
  });
  w.eval(await bundleWebview());
  const msg = (type: string, payload: unknown) =>
    w.dispatchEvent(new w.MessageEvent('message', { data: { type, payload } }));

  msg('init', {
    title: '批量修改', expressionSetVersion: 3, instructions: [], selection: {},
    filter: { raw: '', include: [], exclude: [], view: 'tree' },
    candidateExtensions: 'all', equivalentGlob: [], tree: [], flat: [],
    counts: { changes: 0, files: 0, warnings: 0, parseErrors: 0, conflicts: 0, scanned: 0, total: 0 },
    phase: 'results',
  });

  w.eval("document.querySelector('[data-action=\"engine-tab\"][data-engine=\"text\"]')?.click();");
  await until(() => !!w.document.querySelector('.text-panel'), '文本模式应渲染指令面板');

  const panels = (): HTMLElement[] => [...w.document.querySelectorAll('.text-panel')] as HTMLElement[];
  const sentInstructions = (): AnyMsg[] => {
    const last = [...posted].reverse().find((m) => m.type === 'setInstructions');
    return (last?.instructions as AnyMsg[] | undefined) ?? [];
  };
  // 0.2.21：sed 镜像指令（sedScript 字段，enabled:false）随载荷下发，不计入文本指令数
  const sentText = (): AnyMsg[] => sentInstructions().filter((i) => i.sedScript === undefined);
  const typeInto = (row: Element, field: string, value: string): void => {
    const input = row.querySelector('[data-ins-field="' + field + '"]') as HTMLInputElement | null;
    assert.ok(input, `面板缺少输入框 ${field}`);
    input!.value = value;
    input!.dispatchEvent(new w.Event('input', { bubbles: true }));
  };

  // 空态：单个占位面板，不绑定任何指令
  assert.equal(panels().length, 1, '无指令时应只有一个占位面板');
  assert.equal(panels()[0].getAttribute('data-id'), '', '占位面板不应绑定指令');

  // 在占位面板输入 → 自动建一条指令并回填到该面板
  typeInto(panels()[0], 'literalFind', 'timeout: 30');
  await until(
    () => panels().length === 1 && panels()[0].getAttribute('data-id') !== '',
    '占位面板应升级为绑定指令的面板',
  );
  const firstId = panels()[0].getAttribute('data-id');
  typeInto(panels()[0], 'literalReplace', 'timeout: 45');
  await wait(400); // setInstructions 防抖 300ms
  assert.equal(sentText().length, 1, '应只有 1 条指令');
  assert.equal(sentText()[0].id, firstId, '面板绑定的应是刚创建的指令');
  assert.equal(sentText()[0].pattern, 'timeout: 30', '字面量查找应转成 pattern');
  assert.equal(sentText()[0].replacement, 'timeout: 45', '字面量替换应转成 replacement');

  // 点「添加指令」→ 第二个独立面板，两条指令互不覆盖
  w.eval("document.querySelector('[data-action=\"add-ins\"]')?.click();");
  await until(() => panels().length === 2, '点「添加指令」应新增第二个面板');
  const secondId = panels()[1].getAttribute('data-id');
  assert.ok(secondId && secondId !== firstId, `两个面板应绑定不同指令，实际 ${firstId} / ${secondId}`);
  typeInto(panels()[1], 'literalFind', 'old:v1');
  await wait(400);
  const two = sentText();
  assert.equal(two.length, 2, '应有 2 条文本指令');
  assert.equal(two.find((i) => i.id === firstId)?.pattern, 'timeout: 30', '第一条指令不应被第二条覆盖');
  assert.equal(two.find((i) => i.id === secondId)?.pattern, 'old:v1', '第二条指令应写入自己的面板');
  assert.ok(two.every((i) => i.engine === 'text'), '两条都应是文本指令');

  // 切到 sed 子模式：会话级脚本编辑器，预填由字面量指令生成的 sed 命令（语义无损，静默切换）
  w.eval("document.querySelector('[data-action=\"text-submode\"][data-mode=\"sed\"]')?.click();");
  await until(() => !!w.document.querySelector('[data-ins-field="sedScript"]'), 'sed 子模式应渲染脚本编辑器');
  const scriptArea = () => w.document.querySelector('[data-ins-field="sedScript"]') as HTMLTextAreaElement;
  assert.equal(
    scriptArea().value,
    's/timeout: 30/timeout: 45/g\ns/old:v1//g',
    '脚本应包含由 2 条字面量指令生成的 s 命令',
  );
  await wait(400);
  // 切换本身不改变指令语义：载荷 = 2 条文本指令 + sed 镜像（enabled:false，宿主忽略）
  const afterSwitch = sentInstructions();
  assert.equal(afterSwitch.filter((i) => i.sedScript === undefined).length, 2, '切换后仍应是 2 条文本指令');
  const mirror = afterSwitch.find((i) => i.sedScript !== undefined);
  assert.ok(mirror && mirror.enabled === false, 'sed 脚本应以镜像指令（停用）下发');

  // 脚本侧追加 /pat/d 删除行 → 解析回 3 条文本指令（s 命令带 perLine 语义）
  scriptArea().value = 's/timeout: 30/timeout: 45/g\ns/old:v1//g\n/^#\\s*TODO/d';
  scriptArea().dispatchEvent(new w.Event('input', { bubbles: true }));
  await wait(400);
  const three = sentInstructions().filter((i) => i.sedScript === undefined);
  assert.equal(three.length, 3, '脚本应解析出 3 条文本指令');
  assert.equal(three[0].pattern, 'timeout: 30');
  assert.equal(three[0].perLine, true, 'sed s 命令应是每行语义');
  assert.equal(three[1].pattern, 'old:v1');
  assert.equal(three[2].textOp, 'deleteLine', '/pat/d 应解析为删除行');
  assert.equal(three[2].pattern, '^#\\s*TODO');

  // 切回字面量：/pat/d 无法转换 → 弹确认框，确认后只转换其中的替换命令
  w.eval("document.querySelector('[data-action=\"text-submode\"][data-mode=\"literal\"]')?.click();");
  await until(
    () => !(w.document.getElementById('confirm-modal') as HTMLDialogElement | null)?.hidden,
    '含 /pat/d 时切回字面量应弹确认框',
  );
  assert.match(w.document.body.textContent ?? '', /无法转换为字面量/, '确认框应说明只转换替换命令');
  w.eval("document.querySelector('[data-action=\"confirm-ok\"]')?.click();");
  await until(() => panels().length === 2, '确认后应只剩 2 个可转换的字面量面板');
  await wait(400);
  const back = sentInstructions().filter((i) => i.sedScript === undefined);
  assert.equal(back.length, 2, '删除行被丢弃，剩 2 条字面量指令');
  assert.ok(back.every((i) => i.literal === true), '转换产物应是字面量指令');
  assert.equal(back.find((i) => i.litFind === 'timeout: 30')?.litReplace, 'timeout: 45', '字面量字段应完整还原');
  // 脚本镜像同步重生成（丢弃的删除行从两边消失）
  const mirrorBack = sentInstructions().find((i) => i.sedScript !== undefined);
  assert.equal(mirrorBack?.sedScript, 's/timeout: 30/timeout: 45/g\ns/old:v1//g', '镜像应按转换后的指令重生成');
  dom.window.close();
});

/* ── 0.2.24 指令模板：默认示例（原载入示例）载入回归 + 保存交互 ── */
test('0.2.24 指令模板：内置默认示例载入 yq / sed（原载入示例回归）', async () => {
  const html = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'panel.html'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window as unknown as {
    document: Document; MessageEvent: typeof MessageEvent; Event: typeof Event;
    dispatchEvent: (e: Event) => void; eval: (code: string) => unknown;
  };
  const posted: AnyMsg[] = [];
  (w as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
    postMessage: (m: unknown) => { posted.push(m as AnyMsg); },
    getState: () => null, setState: () => {},
  });
  w.eval(await bundleWebview());
  const msg = (type: string, payload: unknown) =>
    w.dispatchEvent(new w.MessageEvent('message', { data: { type, payload } }));

  msg('init', {
    title: '批量修改', expressionSetVersion: 3, instructions: [], selection: {},
    filter: { raw: '', include: [], exclude: [], view: 'tree' },
    candidateExtensions: 'all', equivalentGlob: [], tree: [], flat: [],
    counts: { changes: 0, files: 0, warnings: 0, parseErrors: 0, conflicts: 0, scanned: 0, total: 0 },
    phase: 'results',
  });

  // 指令为空时保存模板只提示、不发 saveTemplates（有名称、无内容 → 提示空指令）
  w.eval("document.querySelector('[data-action=\"show-templates\"]')?.click();");
  await until(() => !(w.document.getElementById('tpl-modal') as HTMLDialogElement | null)?.hidden, '应打开指令模板弹框');
  assert.ok(w.document.querySelector('[data-action="tpl-load"][data-id="builtin:yq"]'), '结构化引擎应列出内置 yq 默认示例');
  w.eval("document.getElementById('tpl-name-input').value = '空指令模板';");
  w.eval("document.querySelector('[data-action=\"tpl-save\"]')?.click();");
  await wait(30);
  assert.ok(/没有可保存的内容/.test(w.document.getElementById('toast')?.textContent || ''), '空指令保存应只提示');
  assert.ok(!posted.some((m) => m.type === 'saveTemplates'), '空指令保存不应回写模板');

  // 结构化引擎（默认）：载入内置示例 → 表达式编辑器应填入 yq 示例全文（回归：原载入示例填充逻辑）
  w.eval("document.querySelector('[data-action=\"tpl-load\"][data-id=\"builtin:yq\"]')?.click();");
  await until(() => !!w.document.querySelector('#yq-input'), '应切换到表达式并渲染 yq 编辑器');
  assert.equal(
    (w.document.querySelector('#yq-input') as HTMLTextAreaElement).value,
    YQ_SAMPLE,
    '表达式应填入 yq 示例全文',
  );

  // 切到文本引擎：已有示例指令 → 弹清空确认
  w.eval("document.querySelector('[data-action=\"engine-tab\"][data-engine=\"text\"]')?.click();");
  await until(
    () => !(w.document.getElementById('confirm-modal') as HTMLDialogElement | null)?.hidden,
    '切引擎应弹清空确认框',
  );
  w.eval("document.querySelector('[data-action=\"confirm-ok\"]')?.click();");
  await until(() => !!w.document.querySelector('.text-panel'), '应渲染文本面板');

  // 文本引擎：载入内置 sed 示例 → sed 脚本编辑器填入全文，并解析出替换 + 删除行两条指令
  w.eval("document.querySelector('[data-action=\"show-templates\"]')?.click();");
  await until(() => !!w.document.querySelector('[data-action="tpl-load"][data-id="builtin:sed"]'), '文本引擎应列出内置 sed 默认示例');
  w.eval("document.querySelector('[data-action=\"tpl-load\"][data-id=\"builtin:sed\"]')?.click();");
  await until(() => !!w.document.querySelector('[data-ins-field="sedScript"]'), '应切换到 sed 子模式渲染脚本编辑器');
  assert.equal(
    (w.document.querySelector('[data-ins-field="sedScript"]') as HTMLTextAreaElement).value,
    SED_SAMPLE,
    'sed 脚本应填入示例全文',
  );
  await wait(400);
  const sent = [...posted].reverse().find((m) => m.type === 'setInstructions');
  // 引擎切换语义保留结构化 valueExpr 指令（3 条），只统计 sed 解析出的文本指令
  const textIns = ((sent?.instructions as AnyMsg[]) ?? [])
    .filter((i) => i.engine === 'text' && i.sedScript === undefined);
  assert.equal(textIns.length, 2, 'sed 示例应解析出 2 条文本指令');
  assert.equal(textIns[0].textOp, 'replace');
  assert.equal(textIns[0].pattern, 'timeout: 30');
  assert.equal(textIns[1].textOp, 'deleteLine');
  assert.equal(textIns[1].pattern, '^#\\s*TODO');
  dom.window.close();
});

/* ── 0.2.24 指令模板：保存 / 覆盖确认 / 重命名 / 删除（自定义模板 CRUD） ── */
test('0.2.24 指令模板：自定义模板保存、覆盖确认、重命名与删除', async () => {
  const html = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'panel.html'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window as unknown as {
    document: Document; MessageEvent: typeof MessageEvent; Event: typeof Event;
    dispatchEvent: (e: Event) => void; eval: (code: string) => unknown;
  };
  const posted: AnyMsg[] = [];
  (w as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
    postMessage: (m: unknown) => { posted.push(m as AnyMsg); },
    getState: () => null, setState: () => {},
  });
  w.eval(await bundleWebview());
  const msg = (type: string, payload: unknown) =>
    w.dispatchEvent(new w.MessageEvent('message', { data: { type, payload } }));

  msg('init', {
    title: '批量修改', expressionSetVersion: 3, instructions: [], selection: {},
    filter: { raw: '', include: [], exclude: [], view: 'tree' },
    candidateExtensions: 'all', equivalentGlob: [], tree: [], flat: [],
    counts: { changes: 0, files: 0, warnings: 0, parseErrors: 0, conflicts: 0, scanned: 0, total: 0 },
    phase: 'results',
  });

  // 载入内置示例 → 表达式子模式有脚本内容
  w.eval("document.querySelector('[data-action=\"show-templates\"]')?.click();");
  await until(() => !(w.document.getElementById('tpl-modal') as HTMLDialogElement | null)?.hidden, '应打开指令模板弹框');
  w.eval("document.querySelector('[data-action=\"tpl-load\"][data-id=\"builtin:yq\"]')?.click();");
  await until(() => !!w.document.querySelector('#yq-input'), '应切换到表达式并渲染 yq 编辑器');

  // 保存当前指令为模板
  w.eval("document.querySelector('[data-action=\"show-templates\"]')?.click();");
  await until(() => !(w.document.getElementById('tpl-modal') as HTMLDialogElement | null)?.hidden, '模板弹框应再次打开');
  w.eval("document.getElementById('tpl-name-input').value = '我的模板';");
  w.eval("document.querySelector('[data-action=\"tpl-save\"]')?.click();");
  await until(() => posted.some((m) => m.type === 'saveTemplates'), '保存模板应回写 saveTemplates');
  const first = [...posted].reverse().find((m) => m.type === 'saveTemplates') as AnyMsg & { templates: AnyMsg[] };
  assert.equal(first.templates.length, 1, '应保存 1 条用户模板');
  assert.equal(first.templates[0].name, '我的模板');
  assert.equal(first.templates[0].engine, 'structured');
  assert.equal(first.templates[0].script, YQ_SAMPLE, '模板应保存当前 yq 脚本全文');
  // 清单立即出现用户模板行 + 覆盖/删除按钮
  const row = w.document.querySelector('[data-action="tpl-load"][data-id="' + first.templates[0].id + '"]');
  assert.ok(row, '保存后清单应立即出现该模板');
  assert.ok(w.document.querySelector('[data-action="tpl-delete"]'), '用户模板应有删除按钮');

  // 行内「覆盖为当前指令」：改当前脚本 → 点覆盖 → 模板脚本被更新（id/名称不变）
  assert.ok(w.document.querySelector('[data-action="tpl-overwrite"]'), '用户模板应有覆盖为当前指令按钮');
  w.eval("document.getElementById('yq-input').value = '.a.b = 1';");
  w.eval("document.getElementById('yq-input').dispatchEvent(new Event('input', { bubbles: true }));");
  w.eval("document.querySelector('[data-action=\"tpl-overwrite\"]')?.click();");
  await until(() => {
    const last = [...posted].reverse().find((m) => m.type === 'saveTemplates') as AnyMsg & { templates: AnyMsg[] } | undefined;
    return last !== undefined && last.templates[0]?.script === '.a.b = 1';
  }, '覆盖按钮应把当前脚本写回模板');
  const updated = [...posted].reverse().find((m) => m.type === 'saveTemplates') as AnyMsg & { templates: AnyMsg[] };
  assert.equal(updated.templates.length, 1, '覆盖仍应只有 1 条模板');
  assert.equal(updated.templates[0].id, first.templates[0].id, '覆盖应保留原模板 id');
  assert.equal(updated.templates[0].name, '我的模板', '覆盖不改模板名');
  assert.ok(/已更新模板/.test(w.document.getElementById('toast')?.textContent || ''), '覆盖后应有更新提示');

  // 同名再保存 → 覆盖确认 → 确认后仍只有 1 条（id 不变，脚本更新）
  w.eval("document.getElementById('tpl-name-input').value = '我的模板';");
  w.eval("document.querySelector('[data-action=\"tpl-save\"]')?.click();");
  await until(
    () => !(w.document.getElementById('confirm-modal') as HTMLDialogElement | null)?.hidden,
    '同名保存应弹覆盖确认',
  );
  assert.match(w.document.getElementById('confirm-body')?.textContent || '', /已存在/);
  w.eval("document.querySelector('[data-action=\"confirm-ok\"]')?.click();");
  await wait(60);
  const second = [...posted].reverse().find((m) => m.type === 'saveTemplates') as AnyMsg & { templates: AnyMsg[] };
  assert.equal(second.templates.length, 1, '覆盖后仍应只有 1 条模板');
  assert.equal(second.templates[0].id, first.templates[0].id, '覆盖应保留原模板 id');

  // 重命名：pencil → 行内输入框 → Enter 提交
  w.eval("document.querySelector('[data-action=\"tpl-rename\"]')?.click();");
  await until(() => !!w.document.getElementById('tpl-rename-input'), '应出现重命名输入框');
  w.eval("document.getElementById('tpl-rename-input').value = '改名后';");
  w.eval("document.getElementById('tpl-rename-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));");
  await wait(60);
  const third = [...posted].reverse().find((m) => m.type === 'saveTemplates') as AnyMsg & { templates: AnyMsg[] };
  assert.equal(third.templates.length, 1, '重命名后仍应只有 1 条模板');
  assert.equal(third.templates[0].name, '改名后', '重命名应生效');

  // 删除：trash → 确认 → 清单只剩内置示例，saveTemplates 回写空表
  w.eval("document.querySelector('[data-action=\"tpl-delete\"]')?.click();");
  await until(
    () => !(w.document.getElementById('confirm-modal') as HTMLDialogElement | null)?.hidden,
    '删除应弹确认框',
  );
  w.eval("document.querySelector('[data-action=\"confirm-ok\"]')?.click();");
  await wait(60);
  const fourth = [...posted].reverse().find((m) => m.type === 'saveTemplates') as AnyMsg & { templates: AnyMsg[] };
  assert.equal(fourth.templates.length, 0, '删除后回写空模板表');
  assert.equal(w.document.querySelector('[data-action="tpl-delete"]'), null, '清单应不再有用户模板');
  assert.ok(w.document.querySelector('[data-action="tpl-load"][data-id="builtin:yq"]'), '内置默认示例仍在');
  dom.window.close();
});


/* ── 0.2.10 侧栏能力：过滤框复用宿主 filter 语义；生产 Webview 不含筛选区 ── */
test('0.2.10 侧栏过滤 API 与生产 Webview 无筛选区', async () => {
  const html = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'panel.html'), 'utf8');

  // 生产 HTML 不应再包含文件范围/筛选区的 DOM
  assert.doesNotMatch(html, /id="sec-scope"/, '生产 Webview 不应有文件范围区');
  assert.doesNotMatch(html, /id="filter-input"/, '生产 Webview 不应有过滤输入框');
  assert.doesNotMatch(html, /data-action="target-format"/, '生产 Webview 不应有目标格式切换');

  // 侧栏 filter API：controller.sidebarSetFilter 走 host 既有 setFilter 语义
  setupFixtures();
  stub.resetStub({ roots: [wsRoot] });
  const ctx = {
    subscriptions: [] as Array<{ dispose(): void }>,
    extensionUri: stub.Uri.file(repoRoot), extensionPath: repoRoot,
    asAbsolutePath: (p: string) => path.join(repoRoot, p),
    globalState: { get: () => undefined, update: async () => {} },
    workspaceState: { get: () => undefined, update: async () => {} },
    storagePath: path.join(wsRoot, '.storage'), globalStoragePath: path.join(wsRoot, '.gstorage'),
    logPath: path.join(wsRoot, '.log'), extensionMode: 1,
  };
  const controller = new PanelController(ctx as never);
  await controller.commandOpenPanel();

  controller.sidebarSetFilter('conf *.yaml !legacy');
  assert.equal(controller.getSidebarFilterText(), 'conf *.yaml !legacy', '侧栏过滤串应写入宿主 filter');
  controller.sidebarSetFilter('');
  assert.equal(controller.getSidebarFilterText(), '', '清除过滤后 filter 串为空');
});

/* ── 0.2.14 侧栏过滤框直接过滤树显示：不匹配的行隐藏，勾选态不变 ── */
test('0.2.14 getSidebarNodes 按过滤框显示过滤树', async () => {
  setupFixtures();
  stub.resetStub({ roots: [wsRoot] });
  const ctx = {
    subscriptions: [] as Array<{ dispose(): void }>,
    extensionUri: stub.Uri.file(repoRoot), extensionPath: repoRoot,
    asAbsolutePath: (p: string) => path.join(repoRoot, p),
    globalState: { get: () => undefined, update: async () => {} },
    workspaceState: { get: () => undefined, update: async () => {} },
    storagePath: path.join(wsRoot, '.storage'), globalStoragePath: path.join(wsRoot, '.gstorage'),
    logPath: path.join(wsRoot, '.log'), extensionMode: 1,
  };
  const controller = new PanelController(ctx as never);
  await controller.commandOpenPanel();
  await controller.sidebarRefresh();

  const rels = (nodes: TreeNode[]): string[] => {
    const out: string[] = [];
    const walk = (list: typeof nodes): void => {
      for (const n of list) {
        if (n.kind === 'file') out.push(n.path);
        walk(n.children ?? []);
      }
    };
    walk(nodes);
    return out.sort();
  };

  // 无过滤 → 全量树
  const all = rels(controller.getSidebarNodes());
  assert.ok(all.length >= 4, '无过滤应返回全部文件（实际 ' + all.length + '）');
  assert.ok(all.includes('config/app.yaml'), '无过滤应含 config/app.yaml');

  // 关键词过滤 bbb → 只剩 aaa/bbbb 下两个文件，config 目录整枝隐藏
  controller.sidebarSetFilter('bbb');
  const bbb = rels(controller.getSidebarNodes());
  assert.deepEqual(bbb, ['aaa/bbbb/xs1.yml', 'aaa/bbbb/xs2.yml'], '过滤 bbb 应只留 aaa/bbbb 下文件');
  const dirNames = controller.getSidebarNodes().map((n) => n.name);
  assert.ok(!dirNames.includes('config'), '不匹配的目录整枝隐藏');

  // 排除 !bbb → 其余文件保留
  controller.sidebarSetFilter('!bbb');
  const notBbb = rels(controller.getSidebarNodes());
  assert.ok(notBbb.includes('config/app.yaml'), '排除 bbb 后应保留 config/app.yaml');
  assert.ok(!notBbb.some((p) => p.startsWith('aaa/bbbb/')), '排除 bbb 后不应有 aaa/bbbb 文件');

  // 清除 → 恢复全量
  controller.sidebarSetFilter('');
  assert.equal(rels(controller.getSidebarNodes()).length, all.length, '清除过滤后恢复全量树');
});

/* ── 0.2.14 结果预览双击：无改动显原文，输入指令命中后显修改前后对比 ── */
test('0.2.14 结果预览：无改动显原文，命中指令后显对比', async () => {
  const html = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'panel.html'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window as unknown as {
    document: Document; MessageEvent: typeof MessageEvent; Event: typeof Event;
    dispatchEvent: (e: Event) => void; eval: (code: string) => unknown;
    acquireVsCodeApi?: unknown;
  };
  const posted: Array<Record<string, unknown>> = [];
  (w as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
    postMessage: (m: Record<string, unknown>) => { posted.push(m); },
    getState: () => null, setState: () => {},
  });
  const panelJs = await bundleWebview();
  w.eval(panelJs);
  const msg = (type: string, payload: unknown) =>
    w.dispatchEvent(new w.MessageEvent('message', { data: { type, payload } }));

  msg('init', {
    title: 't', expressionSetVersion: 3, instructions: [], selection: {},
    filter: { raw: '', include: [], exclude: [], view: 'tree' },
    candidateExtensions: 'all', equivalentGlob: [], tree: [],
    flat: [{ uri: 'file:///plain.yml', path: 'plain.yml', ext: 'yml', checked: true, changeCount: 0, instructionCount: 0, applicable: true, name: 'plain.yml', hitRanges: [], parseErrors: [], conflictIds: [], scanned: true }],
    counts: { changes: 0, files: 1, warnings: 0, parseErrors: 0, conflicts: 0, scanned: 1, total: 1 },
    phase: 'results',
  });

  // 双击无改动文件 → webview 请求宿主读原文（into=results），结果区出现原始内容面板
  msg('focusDiff', { uri: 'file:///plain.yml' });
  const req = posted.find((m) => m.type === 'previewFile') as { into?: string; uri?: string; path?: string } | undefined;
  assert.ok(req, '应向宿主请求原始文件内容');
  assert.equal(req!.into, 'results', '请求应标记 into=results');
  assert.equal(req!.path, 'plain.yml');
  assert.match(w.document.body.textContent || '', /正在读取原始文件/, '结果区应立即给出读取中面板');

  // 宿主回发原文 → 行号 + 只读文本渲染，且不出现 diff 删除行
  msg('fileContent', { uri: 'file:///plain.yml', path: 'plain.yml', ext: 'yml', text: 'name: demo\nimage: old:v1\n', truncated: false, into: 'results' });
  const pane = w.document.querySelector('.preview-block');
  assert.ok(pane && /原始文件/.test(pane.textContent || ''), '结果区应有原始内容面板');
  assert.ok(!pane!.querySelector('.diff-line.del'), '无改动不应有删除行');
  assert.match(pane!.textContent || '', /name: demo/, '应显示原文件文本');
  assert.ok(pane!.querySelector('.gutter'), '原始内容应有行号 gutter');

  // 指令命中该文件 → 自动切到修改前后对比
  msg('preview', { diffs: [{
    uri: 'file:///plain.yml', path: 'plain.yml', failed: false,
    lines: [
      { kind: 'ctx', oldNo: 1, newNo: 1, text: 'name: demo' },
      { kind: 'remove', oldNo: 2, newNo: null, text: 'image: old:v1' },
      { kind: 'add', oldNo: null, newNo: 2, text: 'image: new:v2' },
    ],
  }] });
  const pane2 = w.document.querySelector('.preview-block');
  assert.ok(pane2 && pane2!.querySelector('.diff-line.del'), '命中指令后应显示对比（删除行）');
  assert.ok(!/原始文件 · 尚无修改/.test(pane2!.textContent || ''), '原文 pill 应消失');
  dom.window.close();
});

/* ── 0.2.18 侧栏过滤框「全选过滤项」：0.2.23 起为切换（再点一次 = 全部取消） ── */
test('0.2.23 sidebarSelectFiltered 切换：一次全选、再次全部取消', async () => {
  setupFixtures();
  stub.resetStub({ roots: [wsRoot] });
  const ctx = {
    subscriptions: [] as Array<{ dispose(): void }>,
    extensionUri: stub.Uri.file(repoRoot), extensionPath: repoRoot,
    asAbsolutePath: (p: string) => path.join(repoRoot, p),
    globalState: { get: () => undefined, update: async () => {} },
    workspaceState: { get: () => undefined, update: async () => {} },
    storagePath: path.join(wsRoot, '.storage'), globalStoragePath: path.join(wsRoot, '.gstorage'),
    logPath: path.join(wsRoot, '.log'), extensionMode: 1,
  };
  const controller = new PanelController(ctx as never);
  await controller.commandOpenPanel();
  await controller.sidebarRefresh();

  controller.sidebarSetFilter('bbb');
  await controller.sidebarRefresh();
  controller.sidebarSelectFiltered();
  await wait(500); // onSelectFolder 同步写 selection，recompute 异步刷新树勾选态

  const filesOf = (nodes: TreeNode[]): TreeNode[] => {
    const out: TreeNode[] = [];
    const walk = (list: TreeNode[]): void => {
      for (const n of list) {
        if (n.kind === 'file') out.push(n);
        walk(n.children ?? []);
      }
    };
    walk(nodes);
    return out;
  };
  const checked = filesOf(controller.getSidebarNodes())
    .filter((n) => n.checked === true).map((n) => n.path);
  assert.deepEqual(checked, ['aaa/bbbb/xs1.yml', 'aaa/bbbb/xs2.yml'], '过滤 bbb 后全选应只勾选 aaa/bbbb 下文件');
  assert.equal(controller.areAllFilteredSelected(), true, '全选后 areAllFilteredSelected 应为 true');

  // 0.2.23 切换：再次点击 = 取消全部勾选（原来无响应）
  controller.sidebarSelectFiltered();
  await wait(500);
  const checked2 = filesOf(controller.getSidebarNodes())
    .filter((n) => n.checked === true).map((n) => n.path);
  assert.deepEqual(checked2, [], '再次点击全选应取消全部勾选');
  assert.equal(controller.areAllFilteredSelected(), false, '取消后 areAllFilteredSelected 应为 false');

  // 清除过滤后可见其余文件仍未勾选
  controller.sidebarSetFilter('');
  await controller.sidebarRefresh();
  const allChecked = filesOf(controller.getSidebarNodes())
    .filter((n) => n.checked === true).map((n) => n.path);
  assert.ok(!allChecked.some((p) => p.startsWith('config/')), 'config 下文件不应被误勾选');
});

/* ── 0.2.23 默认排除：. 开头隐藏文件与隐藏目录都不进树（规则可在侧栏修改） ── */
test('0.2.23 默认排除隐藏文件与隐藏目录', async () => {
  setupFixtures();
  stub.resetStub({ roots: [wsRoot] });
  write(wsRoot, '.hidden/x.yml', 'image: old:v1\n');
  write(wsRoot, 'sub/.deep/y.yml', 'image: old:v1\n');
  write(wsRoot, '.gitignore', 'node_modules\n');
  write(wsRoot, '.env', 'KEY=old:v1\n');
  const ctx = {
    subscriptions: [] as Array<{ dispose(): void }>,
    extensionUri: stub.Uri.file(repoRoot), extensionPath: repoRoot,
    asAbsolutePath: (p: string) => path.join(repoRoot, p),
    globalState: { get: () => undefined, update: async () => {} },
    workspaceState: { get: () => undefined, update: async () => {} },
    storagePath: path.join(wsRoot, '.storage'), globalStoragePath: path.join(wsRoot, '.gstorage'),
    logPath: path.join(wsRoot, '.log'), extensionMode: 1,
  };
  const controller = new PanelController(ctx as never);
  await controller.sidebarRefresh();
  const rels = controller.getSidebarFlat().map((f) => f.path);
  assert.ok(!rels.includes('.hidden/x.yml'), '隐藏目录下的文件应被默认排除');
  assert.ok(!rels.includes('sub/.deep/y.yml'), '深层隐藏目录也应被排除');
  assert.ok(!rels.includes('.gitignore'), '隐藏文件 .gitignore 应被默认排除（**/.* 规则）');
  assert.ok(!rels.includes('.env'), '隐藏文件 .env 应被默认排除（**/.* 规则）');
});

/* ── 0.2.23 排除规则管理：新增 / 修改 / 删除持久化到 batchReplace.defaultExclude ── */
test('0.2.23 排除规则管理：新增、修改、删除与非法规则拦截', async () => {
  setupFixtures();
  stub.resetStub({ roots: [wsRoot] });
  write(wsRoot, 'build/out.yml', 'image: old:v1\n');
  const ctx = {
    subscriptions: [] as Array<{ dispose(): void }>,
    extensionUri: stub.Uri.file(repoRoot), extensionPath: repoRoot,
    asAbsolutePath: (p: string) => path.join(repoRoot, p),
    globalState: { get: () => undefined, update: async () => {} },
    workspaceState: { get: () => undefined, update: async () => {} },
    storagePath: path.join(wsRoot, '.storage'), globalStoragePath: path.join(wsRoot, '.gstorage'),
    logPath: path.join(wsRoot, '.log'), extensionMode: 1,
  };
  const controller = new PanelController(ctx as never);
  await controller.sidebarRefresh();

  // 默认值（未自定义时）：内置 5 条，含隐藏目录与隐藏文件排除
  assert.deepEqual(
    controller.getSidebarExcludes(),
    ['**/node_modules/**', '**/dist/**', '**/out/**', '**/.*/**', '**/.*'],
    '未自定义时应返回内置默认排除规则',
  );

  // 新增 → 写入用户设置并重扫生效
  controller.sidebarAddExclude('**/build/**');
  await until(
    () => (stub.stubState.config['batchReplace.defaultExclude'] as string[] | undefined)?.includes('**/build/**') === true,
    '新规则应写穿到用户设置',
  );
  assert.ok(controller.getSidebarExcludes().includes('**/build/**'), '生效清单应含新规则');
  await until(
    () => !controller.getSidebarFlat().some((f) => f.path === 'build/out.yml'),
    '新规则应把 build/ 挡在文件树之外',
  );

  // 重复新增 → 提示「已存在」，不产生重复项
  controller.sidebarAddExclude('**/build/**');
  await wait(80);
  assert.equal(
    stub.stubState.infoMessages.filter((m) => m.includes('已存在')).length, 1,
    '重复规则应提示已存在',
  );
  const cfgRules = () => stub.stubState.config['batchReplace.defaultExclude'] as string[];
  assert.equal(cfgRules().filter((r) => r === '**/build/**').length, 1, '不应重复写入');

  // 修改 → 旧规则被替换
  controller.sidebarUpdateExclude('**/build/**', '**/build-output/**');
  await until(
    () => cfgRules()?.includes('**/build-output/**') === true,
    '修改后的规则应写入设置',
  );
  assert.ok(!cfgRules().includes('**/build/**'), '旧规则应被替换掉');

  // 非法规则（逗号会破坏 {a,b} 括号展开）→ 报错且不落盘
  const before = [...cfgRules()];
  stub.stubState.errorMessages.length = 0;
  controller.sidebarAddExclude('a,b');
  await wait(80);
  assert.ok(
    stub.stubState.errorMessages.some((m) => m.includes('逗号')),
    '含逗号的规则应报错',
  );
  assert.deepEqual(cfgRules(), before, '非法规则不应写入设置');

  // 删除 → 从设置移除并恢复树
  controller.sidebarRemoveExclude('**/build-output/**');
  await until(
    () => cfgRules()?.includes('**/build-output/**') === false,
    '删除后应从设置移除',
  );
});

/* ── 0.2.25 只显示规则：includeOnly 白名单（OR）与排除规则同时生效 ── */
test('0.2.25 只显示规则：白名单过滤、与排除规则同时生效、非法与重复拦截', async () => {
  setupFixtures();
  stub.resetStub({ roots: [wsRoot] });
  write(wsRoot, 'src/app/config.json', '{}\n');
  write(wsRoot, 'src/app/config.yaml', 'a: 1\n');
  write(wsRoot, 'src/app/main.ts', 'const a = 1;\n');
  write(wsRoot, 'build/out.json', '{}\n');
  const ctx = {
    subscriptions: [] as Array<{ dispose(): void }>,
    extensionUri: stub.Uri.file(repoRoot), extensionPath: repoRoot,
    asAbsolutePath: (p: string) => path.join(repoRoot, p),
    globalState: { get: () => undefined, update: async () => {} },
    workspaceState: { get: () => undefined, update: async () => {} },
    storagePath: path.join(wsRoot, '.storage'), globalStoragePath: path.join(wsRoot, '.gstorage'),
    logPath: path.join(wsRoot, '.log'), extensionMode: 1,
  };
  const controller = new PanelController(ctx as never);
  await controller.sidebarRefresh();

  // 默认空 = 不限制，显示全部（排除规则仍生效）
  assert.deepEqual(controller.getSidebarIncludes(), [], '未配置时只显示规则应为空');
  assert.ok(controller.getSidebarFlat().some((f) => f.path === 'src/app/main.ts'), '未配置时应显示全部文件');

  // 新增只显示 **/*.json → 树里只剩 json
  controller.sidebarAddInclude('**/*.json');
  await until(
    () => (stub.stubState.config['batchReplace.includeOnly'] as string[] | undefined)?.includes('**/*.json') === true,
    '只显示规则应写穿到用户设置',
  );
  await until(
    () => {
      const rels = controller.getSidebarFlat().map((f) => f.path);
      return rels.length > 0 && rels.every((p) => p.endsWith('.json'));
    },
    '设置只显示规则后文件树应只剩 json',
  );
  assert.ok(controller.getSidebarFlat().some((f) => f.path === 'build/out.json'), '未被排除的 json 应保留');

  // 再加排除 **/build/** → 两组规则同时生效
  controller.sidebarAddExclude('**/build/**');
  await until(
    () => !controller.getSidebarFlat().some((f) => f.path === 'build/out.json'),
    '排除规则应与只显示规则同时生效',
  );
  assert.ok(controller.getSidebarFlat().some((f) => f.path === 'src/app/config.json'), '命中的 json 应保留');
  assert.ok(!controller.getSidebarFlat().some((f) => f.path === 'src/app/config.yaml'), '非 json 仍被只显示规则挡住');

  // 修改只显示规则 → *.yaml（0.2.27 严格匹配：只命中 .yaml，不再同义互认 .yml）
  controller.sidebarUpdateInclude('**/*.json', '*.yaml');
  await until(
    () => controller.getSidebarFlat().some((f) => f.path === 'src/app/config.yaml'),
    '修改后的只显示规则应生效（*.yaml 命中深层 yaml）',
  );
  assert.ok(!controller.getSidebarFlat().some((f) => f.path === 'src/app/config.json'), 'json 不再显示');
  const incRules = () => stub.stubState.config['batchReplace.includeOnly'] as string[];

  // 重复新增 → 提示已存在，不产生重复项
  controller.sidebarAddInclude('*.yaml');
  await wait(80);
  assert.equal(
    stub.stubState.infoMessages.filter((m) => m.includes('已存在')).length, 1,
    '重复只显示规则应提示已存在',
  );
  assert.equal(incRules().filter((r) => r === '*.yaml').length, 1, '不应重复写入');

  // 非法规则（花括号）→ 报错且不落盘
  const before = [...incRules()];
  stub.stubState.errorMessages.length = 0;
  controller.sidebarAddInclude('a{b}');
  await wait(80);
  assert.ok(
    stub.stubState.errorMessages.some((m) => m.includes('花括号')),
    '含花括号的规则应报错',
  );
  assert.deepEqual(incRules(), before, '非法规则不应写入设置');

  // 删除 → 恢复显示全部（排除规则不受影响）
  controller.sidebarRemoveInclude('*.yaml');
  await until(
    () => controller.getSidebarFlat().some((f) => f.path === 'src/app/config.json'),
    '删除只显示规则后 json 应重新出现',
  );
  assert.ok(!controller.getSidebarFlat().some((f) => f.path === 'build/out.json'), '排除规则不随只显示规则删除而失效');
});

/* ── 0.2.26 settings.json 直接改规则（不经面板）→ 立即重扫生效 ── */
test('0.2.26 配置变更监听：settings.json 直改规则立即生效，面板写入期间事件被忽略', async () => {
  setupFixtures();
  stub.resetStub({ roots: [wsRoot] });
  write(wsRoot, 'src/index.ts', 'export {};\n');
  write(wsRoot, 'deploy/values.yml', 'b: 2\n');
  const ctx = {
    subscriptions: [] as Array<{ dispose(): void }>,
    extensionUri: stub.Uri.file(repoRoot), extensionPath: repoRoot,
    asAbsolutePath: (p: string) => path.join(repoRoot, p),
    globalState: { get: () => undefined, update: async () => {} },
    workspaceState: { get: () => undefined, update: async () => {} },
    storagePath: path.join(wsRoot, '.storage'), globalStoragePath: path.join(wsRoot, '.gstorage'),
    logPath: path.join(wsRoot, '.log'), extensionMode: 1,
  };
  const controller = new PanelController(ctx as never);
  await controller.sidebarRefresh();
  assert.ok(controller.getSidebarFlat().some((f) => f.path === 'config/app.yaml'), '初始应显示全部');

  // 用户直接编辑 settings.json：只改配置，不发任何面板消息 → 树应自动跟随
  stub.stubState.config['batchReplace.includeOnly'] = ['*.json'];
  controller.refreshForRuleChange();
  await until(
    () => {
      const rels = controller.getSidebarFlat().map((f) => f.path);
      return rels.length > 0 && rels.every((p) => p.endsWith('.json'));
    },
    'settings.json 直改只显示规则应立即重扫生效',
  );

  // 同路径验证排除规则
  stub.stubState.config['batchReplace.includeOnly'] = [];
  stub.stubState.config['batchReplace.defaultExclude'] = ['**/aaa/**'];
  controller.refreshForRuleChange();
  await until(
    () => !controller.getSidebarFlat().some((f) => f.path.startsWith('aaa/'))
      && controller.getSidebarFlat().some((f) => f.path === 'config/app.yaml')
      && controller.getSidebarFlat().some((f) => f.path === 'src/index.ts'),
    'settings.json 直改排除规则应立即重扫生效（yaml/ts 回来、aaa/ 消失）',
  );

  // 守卫：面板写入进行中（ruleWriteDepth > 0）到达的配置事件不应再触发重扫
  const depth = controller as unknown as { ruleWriteDepth: number };
  depth.ruleWriteDepth = 1;
  const flatBefore = controller.getSidebarFlat().length;
  stub.stubState.config['batchReplace.includeOnly'] = ['*.json'];
  controller.refreshForRuleChange();
  await wait(150);
  assert.equal(controller.getSidebarFlat().length, flatBefore, '面板写入期间的配置事件应被忽略（防双重扫描）');
  depth.ruleWriteDepth = 0;
  controller.refreshForRuleChange();
  await until(
    () => {
      const rels = controller.getSidebarFlat().map((f) => f.path);
      return rels.length > 0 && rels.every((p) => p.endsWith('.json'));
    },
    '写入结束后的事件应正常触发重扫',
  );
});

/* ── 0.2.24 指令模板：宿主 globalState 持久化、非法项归一化与 init 下发 ── */
test('0.2.24 指令模板：saveTemplates 持久化、归一化与 init 下发', async () => {
  setupFixtures();
  stub.resetStub({ roots: [wsRoot] });
  const store = new Map<string, unknown>();
  const ctx = {
    subscriptions: [] as Array<{ dispose(): void }>,
    extensionUri: stub.Uri.file(repoRoot), extensionPath: repoRoot,
    asAbsolutePath: (p: string) => path.join(repoRoot, p),
    globalState: {
      get: (k: string) => store.get(k),
      update: async (k: string, v: unknown) => { store.set(k, v); },
    },
    workspaceState: { get: () => undefined, update: async () => {} },
    storagePath: path.join(wsRoot, '.storage'), globalStoragePath: path.join(wsRoot, '.gstorage'),
    logPath: path.join(wsRoot, '.log'), extensionMode: 1,
  };
  const controller = new PanelController(ctx as never);
  await controller.commandOpenPanel();
  stub.uiToHost({ type: 'ready' });
  await wait(50);

  // webview 整表回写：合法 + 非法混排 → 非法项丢弃、空白修剪，只存 1 条
  stub.uiToHost({ type: 'saveTemplates', templates: [
    { id: 't1', name: '  批量改超时  ', engine: 'structured', script: '.a.b = 1', ts: 123 },
    { name: '缺 id', engine: 'structured', script: 'x' },
    { id: 't2', name: '脚本非串', engine: 'text', script: 42 },
    { id: 't3', name: '   ', engine: 'text', script: 'x' },
    { id: 't4', name: '引擎未知', engine: 'json', script: 'x' },
    'junk',
  ] });
  await wait(50);
  const saved = controller.readTemplates();
  assert.equal(saved.length, 1, '非法项应被归一化丢弃');
  assert.equal(saved[0]?.id, 't1');
  assert.equal(saved[0]?.name, '批量改超时', '名称应去首尾空白');
  assert.equal(saved[0]?.ts, 123);
  assert.deepEqual(store.get('structedit.instructionTemplates'), saved, '应持久化到 globalState');

  // init 下发：重发 init 的 payload 应携带归一化后的模板
  const initsBefore = stub.stubState.hostMessages.filter((m) => m.type === 'init').length;
  stub.uiToHost({ type: 'setLocale', locale: 'en' });
  await wait(50);
  const initMsgs = stub.stubState.hostMessages.filter((m) => m.type === 'init') as Array<{ payload: { templates?: Array<{ id: string }> } }>;
  assert.ok(initMsgs.length > initsBefore, 'setLocale 应重发 init');
  const lastInit = initMsgs[initMsgs.length - 1];
  assert.equal(lastInit?.payload.templates?.[0]?.id, 't1', 'init 应携带模板清单');

  // 全部删除：空表也应回写
  stub.uiToHost({ type: 'saveTemplates', templates: [] });
  await wait(50);
  assert.deepEqual(controller.readTemplates(), [], '空表应持久化为空数组');
});

/* ── 0.2.18 树状目录单子目录链合并显示（aaa/bbbb 不再逐级展开树桩） ── */
test('0.2.18 mergeSingleDirChains：单子目录链合并连接显示', async () => {
  const { mergeSingleDirChains } = await import('../../src/controllers/scan.ts');
  const file = (p: string): TreeNode => ({
    path: p, name: p.split('/').pop()!, kind: 'file', checked: false,
    applicable: true, changeCount: 0, ext: '.yml',
  });
  const tree: TreeNode[] = [
    {
      path: 'aaa', name: 'aaa', kind: 'dir', checked: false, applicable: true, changeCount: 0, ext: '',
      children: [{
        path: 'aaa/bbbb', name: 'bbbb', kind: 'dir', checked: false, applicable: true, changeCount: 0, ext: '',
        children: [file('aaa/bbbb/xs1.yml'), file('aaa/bbbb/xs2.yml')],
      }],
    },
    {
      path: 'config', name: 'config', kind: 'dir', checked: false, applicable: true, changeCount: 0, ext: '',
      children: [file('config/app.json'), file('config/app.yaml')],
    },
    file('README.md'),
  ];
  const merged = mergeSingleDirChains(tree);
  assert.equal(merged.length, 3, '顶层节点数不变');
  const aaa = merged[0]!;
  assert.equal(aaa.name, 'aaa/bbbb', '单子目录链合并为连接名');
  assert.equal(aaa.path, 'aaa/bbbb', '合并节点保留叶子真实 path（勾选/复制路径不受影响）');
  assert.equal(aaa.children?.length, 2, '合并后 children 为叶子目录下的文件');
  assert.equal(merged[1]!.name, 'config', '多个子文件的目录不合并');
  assert.equal(merged[2]!.kind, 'file', '文件行不动');
});

/* ── 0.2.18 diff 行标注：结构化补丁行带节点路径与新值（悬停提示/复制用） ── */
test('0.2.18 makeFileDiff：结构化补丁行标注节点路径与新值', async () => {
  const { makeFileDiff } = await import('../../src/controllers/scan.ts');

  const rec = (patches: import('../../src/core/types.ts').MinimalPatch[]): import('../../src/controllers/types.ts').FileRecord => ({
    uri: 'file:///a.yml', relPath: 'a.yml', name: 'a.yml', ext: 'yml',
    applicable: true, instructionCount: 1, changeCount: patches.length, checked: true,
    hitRanges: [], hash: 'h', patches, parseErrors: [], conflictIds: [], scanned: true,
  });

  // 单补丁：替换 '  timeout: 30'（offset 23..36）→ '  timeout: 45'
  const text = 'name: gateway\nservice:\n  timeout: 30\n  retries: 2\n';
  const diff = makeFileDiff(rec([{
    match: {
      instructionId: 'i1', engine: 'structured', segs: ['service', 'timeout'],
      range: { start: 23, end: 36 }, oldValue: '30', line: 3,
    },
    start: 23, end: 36, newText: '  timeout: 45',
  }]), text);
  const rem = diff.lines.find((l) => l.kind === 'remove');
  const add = diff.lines.find((l) => l.kind === 'add');
  assert.ok(rem && add, '应有删除/新增行');
  assert.equal(rem!.path, '$.service.timeout', '删除行应标注节点路径');
  assert.equal(rem!.value, 'timeout: 45', '删除行应标注新值');
  assert.equal(add!.path, '$.service.timeout', '新增行应标注节点路径');

  // 0.2.18 反馈：上下文行（未修改节点）也标注所在 key 路径（悬停提示 + 双击复制）
  const ctxName = diff.lines.find((l) => l.kind === 'context' && l.text === 'name: gateway');
  const ctxRetries = diff.lines.find((l) => l.kind === 'context' && l.text === '  retries: 2');
  assert.equal(ctxName?.path, '$.name', '上下文行应标注所在 key 路径');
  assert.equal(ctxRetries?.path, '$.service.retries', '深层上下文行应标注完整 key 路径');
  assert.ok(!ctxName!.value, '上下文行不标注新值');

  // 多补丁跨行插入：后续补丁的行号映射需计入前面的行数差（delta）
  const text2 = 'a: 1\nb: 2\nc: 3\n';
  const diff2 = makeFileDiff(rec([
    {
      match: { instructionId: 'i1', engine: 'structured', segs: ['a'], range: { start: 0, end: 4 }, oldValue: '1', line: 1 },
      start: 0, end: 4, newText: 'a: 1\nx: 9',
    },
    {
      match: { instructionId: 'i2', engine: 'structured', segs: ['c'], range: { start: 10, end: 14 }, oldValue: '3', line: 3 },
      start: 10, end: 14, newText: 'c: 4',
    },
  ]), text2);
  const addC = diff2.lines.find((l) => l.kind === 'add' && l.text === 'c: 4');
  assert.ok(addC, '应渲染出 c: 4 新增行');
  assert.equal(addC!.path, '$.c', 'delta 偏移后 c 补丁的新增行应正确标注 $.c');
  const remC = diff2.lines.find((l) => l.kind === 'remove' && l.text === 'c: 3');
  assert.equal(remC!.path, '$.c', 'c 补丁的删除行应正确标注 $.c');

  // 文本引擎补丁（无 segs）：不标注新值；但 yml 文件的行仍带 key 路径（0.2.18 反馈）
  const diff3 = makeFileDiff(rec([{
    match: { instructionId: 't1', engine: 'text', range: { start: 0, end: 4 }, oldValue: 'a: 1', line: 1 },
    start: 0, end: 4, newText: 'a: 2',
  }]), text2);
  assert.ok(!diff3.lines.some((l) => l.value), '文本补丁行不应标注新值');
  assert.equal(diff3.lines.find((l) => l.text === 'b: 2')?.path, '$.b', '结构化文件的行仍标注 key 路径');
  assert.equal(diff3.lines.find((l) => l.kind === 'add' && l.text === 'a: 2')?.path, '$.a', '新增行按修改后文本取路径');
});

/* ── 0.2.18 反馈：原文预览载荷逐行 key 路径（悬停提示 + 双击复制） ── */
test('0.2.18 onPreviewFile：fileContent 载荷携带逐行 key 路径', async () => {
  setupFixtures();
  stub.resetStub({ roots: [wsRoot] });
  const ctx = {
    subscriptions: [] as Array<{ dispose(): void }>,
    extensionUri: stub.Uri.file(repoRoot),
    extensionPath: repoRoot,
    asAbsolutePath: (p: string) => path.join(repoRoot, p),
    globalState: { get: () => undefined, update: async () => {} },
    workspaceState: { get: () => undefined, update: async () => {} },
    storagePath: path.join(wsRoot, '.storage'),
    extensionMode: 1,
  };
  const controller = new PanelController(ctx as never);
  await controller.commandOpenPanel();
  // 宿主只向已 ready 的 webview 广播：先发 ready（真实 webview boot 时的首条消息）
  stub.uiToHost({ type: 'ready' });
  await until(() => stub.stubState.hostMessages.some((m) => m.type === 'init'), 'ready 后下发 init');
  stub.uiToHost({
    type: 'previewFile',
    uri: stub.Uri.file(path.join(wsRoot, 'config', 'app.json')).toString(),
    path: 'config/app.json',
    into: 'results',
  });
  await until(
    () => stub.stubState.hostMessages.some((m) => m.type === 'fileContent'),
    '宿主回发 fileContent',
  );
  const fc = stub.stubState.hostMessages.filter((m) => m.type === 'fileContent').pop() as
    | { payload?: { linePaths?: string[]; nodes?: unknown[] } }
    | undefined;
  const lp = fc?.payload?.linePaths;
  assert.ok(Array.isArray(lp) && lp.length >= 4, `linePaths 应按行给出，实际 ${JSON.stringify(lp)}`);
  assert.equal(lp![1], '$.version', '第 2 行 key 路径应为 $.version');
  assert.equal(lp![2], '$.name', '第 3 行 key 路径应为 $.name');
  assert.ok((fc?.payload?.nodes ?? []).length >= 2, '结构节点清单也应存在');
});

/* ── 0.2.18 反馈：git 式逐行对齐 —— 变化区内公共行保留为 context，不整段标红绿 ── */
test('0.2.18 diffLines：变化区内公共行对齐为 context（git 式逐行对比）', async () => {
  const { diffLines, makeFileDiff } = await import('../../src/controllers/scan.ts');

  const before = ['{', '  "a": "1",', '  "keep": {', '    "x": 1,', '  },', '  "b": "2",', '}'];
  const after = ['{', '  "a": "9",', '  "keep": {', '    "x": 1,', '  },', '  "b": "8",', '}'];
  const lines = diffLines(before, after);
  assert.deepEqual(
    lines.map((l) => l.kind),
    ['context', 'remove', 'add', 'context', 'context', 'context', 'remove', 'add', 'context'],
    '两处单行修改之间的公共行应保留为 context（而非整段 remove+add）',
  );
  assert.equal(lines[3].text, '  "keep": {', '公共行内容对齐');
  assert.equal(lines[1].oldNo, 2, '删除行保留原行号');
  assert.equal(lines[2].newNo, 2, '新增行保留新行号');
  assert.equal(lines[6].oldNo, 6, '第二处删除行行号正确');
  assert.equal(lines[7].newNo, 6, '第二处新增行行号正确');

  // 纯插入/删除不产生成对 remove+add
  assert.deepEqual(
    diffLines(['a', 'b', 'c'], ['a', 'X', 'b', 'c']).map((l) => l.kind),
    ['context', 'add', 'context', 'context'],
  );
  assert.deepEqual(
    diffLines(['a', 'b', 'c'], ['a', 'c']).map((l) => l.kind),
    ['context', 'remove', 'context'],
  );

  // makeFileDiff：两个补丁之间夹公共行 → 公共行仍是 context 且带 key 路径
  const rec = (patches: import('../../src/core/types.ts').MinimalPatch[]): import('../../src/controllers/types.ts').FileRecord => ({
    uri: 'file:///a.json', relPath: 'a.json', name: 'a.json', ext: 'json',
    applicable: true, instructionCount: 1, changeCount: patches.length, checked: true,
    hitRanges: [], hash: 'h', patches, parseErrors: [], conflictIds: [], scanned: true,
  });
  const text = [
    '{',
    '  "service": {',
    '    "timeout": 30,',
    '    "port": 80,',
    '    "retries": 2',
    '  }',
    '}',
  ].join('\n');
  const s1 = text.indexOf('"timeout": 30');
  const s2 = text.indexOf('"retries": 2');
  const diff = makeFileDiff(rec([
    {
      match: { instructionId: 'i1', engine: 'structured', segs: ['service', 'timeout'], range: { start: s1, end: s1 + 13 }, oldValue: '30', line: 3 },
      start: s1, end: s1 + 13, newText: '"timeout": 45',
    },
    {
      match: { instructionId: 'i2', engine: 'structured', segs: ['service', 'retries'], range: { start: s2, end: s2 + 12 }, oldValue: '2', line: 5 },
      start: s2, end: s2 + 12, newText: '"retries": 5',
    },
  ]), text);
  const portCtx = diff.lines.find((l) => l.kind === 'context' && l.text === '    "port": 80,');
  assert.ok(portCtx, '两个补丁之间的 port 行应保留为 context（而非整段标红绿）');
  assert.equal(portCtx!.path, '$.service.port', '公共行悬停仍可看 key 路径');
  const dels = diff.lines.filter((l) => l.kind === 'remove');
  const adds = diff.lines.filter((l) => l.kind === 'add');
  assert.equal(dels.length, 2, '只标真正被修改的两行');
  assert.equal(adds.length, 2, '只标真正被修改的两行');
  assert.ok(dels.every((l) => l.path), '删除行带节点路径');
});

/* ── 0.2.18 反馈：结构化「表单 ⇄ 表达式」双向同步 + 切换丢失确认 ── */
test('0.2.18 表单⇄表达式双向同步：表单生成脚本、脚本回填表单、复杂行切换需确认', async () => {
  const html = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'panel.html'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window as unknown as {
    document: Document; MessageEvent: typeof MessageEvent; Event: typeof Event;
    dispatchEvent: (e: Event) => void; eval: (code: string) => unknown;
    acquireVsCodeApi?: unknown;
  };
  const posted: Array<Record<string, unknown>> = [];
  (w as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
    postMessage: (m: Record<string, unknown>) => { posted.push(m); },
    getState: () => null, setState: () => {},
  });
  const panelJs = await bundleWebview();
  w.eval(panelJs);
  const msg = (type: string, payload: unknown) =>
    w.dispatchEvent(new w.MessageEvent('message', { data: { type, payload } }));
  const modal = () => w.document.querySelector('#confirm-modal') as HTMLElement;
  const lastIns = (): Array<Record<string, unknown>> | null => {
    for (let i = posted.length - 1; i >= 0; i -= 1) {
      if (posted[i].type === 'setInstructions') return posted[i].instructions as Array<Record<string, unknown>>;
    }
    return null;
  };

  msg('init', {
    title: '批量修改', expressionSetVersion: 3, instructions: [], selection: {},
    filter: { raw: '', include: [], exclude: [], view: 'tree' },
    candidateExtensions: 'all', equivalentGlob: [], tree: [], flat: [],
    counts: { changes: 0, files: 0, warnings: 0, parseErrors: 0, conflicts: 0, scanned: 0, total: 0 },
    phase: 'input',
  });

  // 表单模式：添加一条指令 $.aa.bb = 112
  w.eval(`document.querySelector('[data-action="add-ins"]')?.click();`);
  await until(() => !!w.document.querySelector('.ins-row .ins-path'), '应出现表单指令行');
  const pathInput = w.document.querySelector('.ins-row .ins-path') as HTMLInputElement;
  pathInput.value = '$.aa.bb';
  pathInput.dispatchEvent(new w.Event('input', { bubbles: true }));
  const valInput = w.document.querySelector('.ins-value') as HTMLInputElement;
  valInput.value = '112';
  valInput.dispatchEvent(new w.Event('input', { bubbles: true }));

  // 切到表达式：无丢失 → 不弹框静默切换，脚本与表单同步
  w.eval(`document.querySelector('[data-action="ins-submode"][data-mode="expr"]')?.click();`);
  await until(() => !!w.document.querySelector('#yq-input'), '应出现表达式编辑器');
  assert.ok(!modal().hidden === false, '无丢失内容时切换不弹确认框');
  const yq = w.document.querySelector('#yq-input') as HTMLTextAreaElement;
  assert.equal(yq.value, '.aa.bb = 112\n', '表达式应与表单同步生成（yq 原生路径不带 $ 前缀）');
  // 下发载荷：表单权威 + 脚本镜像（enabled:false，宿主规划忽略）
  const pl = lastIns();
  assert.ok(pl && pl.length === 2, `载荷应为 表单+镜像 两条，实际 ${JSON.stringify(pl)}`);
  assert.equal(pl![1].enabled, false, '脚本镜像应停用（不参与规划）');

  // 表达式编辑：追加 del 行 → 表单侧自动回填
  yq.value = '.aa.bb = 112\ndel(.aa.cc)\n';
  yq.dispatchEvent(new w.Event('input', { bubbles: true }));
  w.eval(`document.querySelector('[data-action="ins-submode"][data-mode="form"]')?.click();`);
  await until(() => w.document.querySelectorAll('.ins-row').length === 2, '脚本应同步出两条表单指令');
  const paths = Array.from(w.document.querySelectorAll('.ins-row .ins-path'))
    .map((n) => (n as HTMLInputElement).value);
  assert.deepEqual(paths, ['.aa.bb', '.aa.cc'], 'set 与 del 都应回填到表单（路径按输入形式保留）');

  // 复杂行（一期不支持的 //=）：切回表单弹确认框，确认后丢弃无法转换的行
  w.eval(`document.querySelector('[data-action="ins-submode"][data-mode="expr"]')?.click();`);
  await until(() => !!w.document.querySelector('#yq-input'), '应回到表达式编辑器');
  const yq2 = w.document.querySelector('#yq-input') as HTMLTextAreaElement;
  yq2.value = '$.aa.bb = 112\n$.aa.bb //= 5\n';
  yq2.dispatchEvent(new w.Event('input', { bubbles: true }));
  // 载荷切到「脚本权威」：只下发 yq 指令（enabled），避免表单子集造成重复修改
  await until(() => {
    const p = lastIns();
    return !!p && p.length === 1 && typeof p[0].yqScript === 'string' && p[0].enabled === true;
  }, '含无法解析行的脚本应整体下发 yq 指令');
  w.eval(`document.querySelector('[data-action="ins-submode"][data-mode="form"]')?.click();`);
  await until(() => !modal().hidden, '应弹出转换丢失确认框');
  assert.ok(
    (w.document.querySelector('#confirm-body')?.textContent || '').includes('无法转换为表单'),
    '确认框应说明会丢失行',
  );
  w.eval(`document.querySelector('[data-action="confirm-ok"]')?.click();`);
  await until(() => w.document.querySelectorAll('.ins-row .ins-path').length === 1, '确认后回到表单');
  const paths2 = Array.from(w.document.querySelectorAll('.ins-row .ins-path'))
    .map((n) => (n as HTMLInputElement).value);
  assert.deepEqual(paths2, ['$.aa.bb'], '无法解析的行确认后被丢弃');

  // 0.2.19：严格策略以「# (严格)」注解往返（不再丢失）——切表达式静默完成
  const strictSel = w.document.querySelector('.ins-row .ins-strict') as HTMLSelectElement;
  strictSel.value = '1';
  strictSel.dispatchEvent(new w.Event('change', { bubbles: true }));
  w.eval(`document.querySelector('[data-action="ins-submode"][data-mode="expr"]')?.click();`);
  await until(() => !!w.document.querySelector('#yq-input'), '严格策略注解往返：切表达式不弹确认框');
  assert.equal(modal().hidden, true, '严格策略可往返，不应弹确认框');
  const yq3 = w.document.querySelector('#yq-input') as HTMLTextAreaElement;
  assert.equal(yq3.value, '# (严格) .aa.bb = 112\n', '严格策略以注解保留在脚本中');

  // 表单含表达式不支持的功能（执行条件）→ 切表达式弹确认；确认后脚本行保留、条件仅存表单
  w.eval(`document.querySelector('[data-action="ins-submode"][data-mode="form"]')?.click();`);
  await until(() => !!w.document.querySelector('.ins-row'), '回到表单');
  w.eval(`document.querySelector('.ins-row [data-action="toggle-ins-adv"]')?.click();`);
  await until(() => !!w.document.querySelector('[data-action="add-when"]'), '应展开高级区');
  w.eval(`document.querySelector('[data-action="add-when"]')?.click();`);
  await until(() => !!w.document.querySelector('.when-row'), '应出现条件行');
  const whenPath = w.document.querySelector('.when-path') as HTMLInputElement;
  whenPath.value = '$.env';
  whenPath.dispatchEvent(new w.Event('input', { bubbles: true }));
  w.eval(`document.querySelector('[data-action="ins-submode"][data-mode="expr"]')?.click();`);
  await until(() => !modal().hidden, '表单含执行条件时切表达式应弹确认框');
  assert.ok(
    (w.document.querySelector('#confirm-body')?.textContent || '').includes('执行条件'),
    '确认框应列出丢失项',
  );
  w.eval(`document.querySelector('[data-action="confirm-ok"]')?.click();`);
  await until(() => !!w.document.querySelector('#yq-input'), '确认后进入表达式模式');
  const yq4 = w.document.querySelector('#yq-input') as HTMLTextAreaElement;
  assert.equal(yq4.value, '# (严格) .aa.bb = 112\n', '脚本只含可转换行（执行条件不写入脚本）');
  const pl2 = lastIns();
  assert.ok(pl2 && pl2.length === 2, '表单仍保留完整设置（非破坏性切换）');
  assert.ok(Array.isArray(pl2![0].when) && (pl2![0].when as unknown[]).length === 1, '表单侧执行条件仍在');
  assert.equal(pl2![1].enabled, false, '脚本镜像停用');
});

/* ── 0.2.18 结果预览默认左右对比：配对行、悬停路径提示、双击复制 key 路径 ── */
test('0.2.18 结果预览默认左右对比 + 悬停提示 + 双击复制路径', async () => {
  const html = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'panel.html'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window as unknown as {
    document: Document; MessageEvent: typeof MessageEvent; MouseEvent: typeof MouseEvent;
    dispatchEvent: (e: Event) => void; eval: (code: string) => unknown;
    acquireVsCodeApi?: unknown;
  };
  const posted: Array<Record<string, unknown>> = [];
  (w as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
    postMessage: (m: Record<string, unknown>) => { posted.push(m); },
    getState: () => null, setState: () => {},
  });
  const panelJs = await bundleWebview();
  w.eval(panelJs);
  const msg = (type: string, payload: unknown) =>
    w.dispatchEvent(new w.MessageEvent('message', { data: { type, payload } }));

  msg('init', {
    title: 't', expressionSetVersion: 3, instructions: [], selection: {},
    filter: { raw: '', include: [], exclude: [], view: 'tree' },
    candidateExtensions: 'all', equivalentGlob: [], tree: [],
    flat: [{ uri: 'file:///a.yml', path: 'a.yml', ext: 'yml', checked: true, changeCount: 2, instructionCount: 1, applicable: true, name: 'a.yml', hitRanges: [], parseErrors: [], conflictIds: [], scanned: true }],
    counts: { changes: 2, files: 1, warnings: 0, parseErrors: 0, conflicts: 0, scanned: 1, total: 1 },
    phase: 'results',
  });
  msg('preview', { diffs: [{
    uri: 'file:///a.yml', path: 'a.yml', failed: false,
    lines: [
      { kind: 'ctx', oldNo: 1, newNo: 1, text: 'service:' },
      { kind: 'remove', oldNo: 2, newNo: null, text: '  timeout: 30', path: '$.service.timeout', value: 'timeout: 45' },
      { kind: 'add', oldNo: null, newNo: 2, text: '  timeout: 45', path: '$.service.timeout', value: 'timeout: 45' },
      { kind: 'add', oldNo: null, newNo: 3, text: '  extra: 1' },
    ],
  }] });

  // 默认左右对比：remove+add 配对成一行，孤新增行左侧补空格子
  const rows = [...w.document.querySelectorAll('.sbs-row')];
  assert.ok(rows.length >= 3, `应渲染左右对比行，实际 ${rows.length}`);
  const pair = rows.find((r) => r.querySelector('.diff-line.del'))!;
  assert.ok(pair, 'remove+add 应配对成一行');
  assert.ok(pair.querySelector('.diff-line.sbs-left.del'), '配对行左侧为删除行');
  assert.ok(pair.querySelector('.diff-line.sbs-right.add'), '配对行右侧为新增行');
  const lone = rows.find((r) => r.querySelector('.sbs-empty'));
  assert.ok(lone && lone.querySelector('.sbs-right.add'), '单侧缺行应补 sbs-empty 格子');

  // 结构化命中行：data-path + 悬停 title（路径 → 新值）+ 行尾复制按钮
  const hit = w.document.querySelector('.diff-line.has-path') as HTMLElement | null;
  assert.ok(hit, '结构化命中的行应有 has-path 标注');
  assert.equal(hit!.getAttribute('data-path'), '$.service.timeout');
  assert.match(hit!.getAttribute('title') || '', /\$\.service\.timeout/, '悬停 title 应含节点路径');
  assert.match(hit!.getAttribute('title') || '', /timeout: 45/, '悬停 title 应含修改值');
  const copyBtn = hit!.querySelector('.line-copy[data-action="copy-node-path"]');
  assert.ok(copyBtn, '行尾应有复制路径按钮');

  // 双击命中行 → 复制 key 路径（jsdom 无 clipboard → 走宿主 copyToClipboard 通道）
  const span = hit!.querySelector('.text') as HTMLElement;
  span.dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true }));
  const copyMsg = posted.find((m) => m.type === 'copyToClipboard') as { text?: string } | undefined;
  assert.ok(copyMsg, '双击应触发复制');
  assert.equal(copyMsg!.text, '$.service.timeout', '应复制节点 key 路径');

  // 视图切换：默认 split 高亮；点文本视图 → 纯文本渲染
  const splitBtn = w.document.querySelector('[data-action="diff-mode"][data-view="split"]');
  assert.ok(splitBtn && splitBtn.classList.contains('on'), '默认左右对比按钮高亮');
  (w.document.querySelector('[data-action="diff-mode"][data-view="text"]') as HTMLElement).click();
  assert.ok(w.document.querySelector('.diff-textmode'), '文本视图应渲染纯文本 diff');
  (w.document.querySelector('[data-action="diff-mode"][data-view="split"]') as HTMLElement).click();

  // 0.2.18 反馈：原文预览（无改动文件）行带 key 路径 → 悬停 title + 双击复制
  msg('fileContent', {
    uri: 'file:///a.yml', path: 'a.yml', ext: 'yml', truncated: false,
    text: 'service:\n  timeout: 30\n',
    linePaths: ['', '$.service.timeout', ''],
    into: 'results',
  });
  const plainHit = w.document.querySelector('#results-body .diff-line.has-path[data-path="$.service.timeout"]') as HTMLElement | null;
  assert.ok(plainHit, '原文预览的 timeout 行应有 has-path + data-path');
  assert.match(plainHit!.getAttribute('title') || '', /\$\.service\.timeout/, '原文预览行悬停 title 应含路径');
  (plainHit!.querySelector('.text') as HTMLElement).dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true }));
  assert.ok(posted.some((m) => m.type === 'copyToClipboard' && m.text === '$.service.timeout'),
    '原文预览行双击应复制 key 路径');

  // 预览弹框文本视图：带路径行 has-path + title，双击同样复制
  msg('fileContent', {
    uri: 'file:///b.json', path: 'b.json', ext: 'json', truncated: false,
    text: '{\n  "aa": {\n    "bb": 1\n  }\n}\n',
    linePaths: ['', '$.aa', '$.aa.bb', '', ''],
  });
  const pvHit = w.document.querySelector('#preview-body .pv-line.has-path[data-path="$.aa.bb"]') as HTMLElement | null;
  assert.ok(pvHit, '弹框文本视图带路径行应有 has-path');
  assert.match(pvHit!.getAttribute('title') || '', /\$\.aa\.bb/, '弹框文本行 title 应含路径');
  (pvHit!.querySelector('.pv-text') as HTMLElement).dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true }));
  assert.ok(posted.some((m) => m.type === 'copyToClipboard' && m.text === '$.aa.bb'), '弹框文本行双击应复制路径');
  dom.window.close();
});

/* ── 0.2.11 侧栏改为按原型 HTML 渲染的 WebviewView（防止退回只改标题/注脚的假对齐） ── */
test('0.2.11 侧栏 WebviewView 按原型 HTML 渲染，而非原生 TreeView', async () => {
  const sidebarSrc = fs.readFileSync(path.join(repoRoot, 'src', 'controllers', 'sidebarView.ts'), 'utf8');
  const sidebarHtml = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'sidebar.html'), 'utf8');
  const sidebarCss = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'sidebar.css'), 'utf8');
  const sidebarDom = sidebarHtml + fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'sidebar.js'), 'utf8');
  const extSrc = fs.readFileSync(path.join(repoRoot, 'src', 'extension.ts'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));

  // 侧栏 HTML 必须包含原型 root-bar / 行内过滤框 / 树 / 注脚 的真实结构
  for (const marker of [
    'class="root-bar"', 'id="filter-input"', 'id="filter-select-all"',
    'class="side-scope"', 'id="side-tree"', 'class="side-note"',
    'class="tree-row', 'class="badge"', 'class="chg',
  ]) {
    assert.ok(sidebarDom.includes(marker), '侧栏 HTML 缺少原型结构：' + marker);
  }
  assert.ok(sidebarCss.includes('.tree-row') && sidebarCss.includes('.cb'), '侧栏样式应外提到 sidebar.css');
  // 侧栏交互必须委托既有 controller API（勾选/过滤/根目录/打开文件）
  for (const api of [
    'sidebarSelect(', 'sidebarSelectFolder(', 'sidebarSetFilter(',
    'sidebarSelectFiltered(', 'sidebarChooseRoot(', 'sidebarFocusFile(',
  ]) {
    assert.ok(sidebarSrc.includes(api), '侧栏未复用 controller API：' + api);
  }

  // 扩展入口注册的是 WebviewView，不再是原生 TreeView
  assert.ok(extSrc.includes('registerWebviewViewProvider'), '应注册 WebviewViewProvider');
  assert.ok(extSrc.includes("registerWebviewViewProvider('structeditFiles'"), 'WebviewView 应占据 structeditFiles');
  assert.doesNotMatch(extSrc, /createTreeView\s*\(/, '不应再创建原生 TreeView（无法承载原型侧栏）');

  // 打开侧栏视图时激活扩展
  assert.ok(pkg.activationEvents.includes('onView:structeditFiles'), '应有 onView:structeditFiles 激活事件');
});

/* ── 0.2.13 侧栏根目录下拉：最近使用 / 设为根目录 / 新建文件夹 ── */
test('0.2.13 侧栏根目录下拉：最近使用、设为根目录、新建文件夹', async () => {
  const sidebarSrc = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'sidebar.html'), 'utf8')
    + fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'sidebar.js'), 'utf8');
  for (const marker of [
    'id="root-dd"', 'id="root-q"', 'id="root-list"',
    '最近使用', '选择其他文件夹…', '新建文件夹…', '设为根目录',
    "post('setRoot'", "post('newFolder')", "post('chooseRoot')",
  ]) {
    assert.ok(sidebarSrc.includes(marker), '侧栏下拉缺少原型结构：' + marker);
  }

  setupFixtures();
  stub.resetStub({ roots: [wsRoot] });
  const store = new Map<string, unknown>();
  const ctx = {
    subscriptions: [] as Array<{ dispose(): void }>,
    extensionUri: stub.Uri.file(repoRoot),
    extensionPath: repoRoot,
    asAbsolutePath: (p: string) => path.join(repoRoot, p),
    globalState: {
      get: (k: string) => store.get(k),
      update: async (k: string, v: unknown) => { store.set(k, v); },
    },
    workspaceState: { get: () => undefined, update: async () => {} },
    storagePath: path.join(wsRoot, '.storage'),
    globalStoragePath: path.join(wsRoot, '.gstorage'),
    logPath: path.join(wsRoot, '.log'),
    extensionMode: 1,
  };
  const controller = new PanelController(ctx as never);
  await controller.commandOpenPanel();

  // 默认：当前根 = 工作区根，没有最近目录
  let roots = controller.getSidebarRoots();
  assert.equal(roots.current?.path, wsRoot, '默认应以工作区根目录为当前根');
  assert.equal(roots.workspace, null, '当前根即工作区根时不重复列出');
  assert.equal(roots.recents.length, 0, '初始无最近目录');

  // 切到工作区外目录 → 当前根更新，工作区根成为候选
  await controller.sidebarSetRoot(extRoot);
  assert.equal(controller.getScopeRoot(), extRoot, '应切换扫描根');
  roots = controller.getSidebarRoots();
  assert.equal(roots.current?.path, extRoot);
  assert.equal(roots.workspace?.path, wsRoot, '工作区根目录应作为候选');
  assert.equal(roots.recents.length, 0, '当前根不重复出现在最近使用');

  // 切回工作区根 → extRoot 进入最近使用，且恢复默认 scopeRoot
  await controller.sidebarSetRoot(wsRoot);
  assert.equal(controller.getScopeRoot(), null, '回到工作区根应恢复默认（scopeRoot=null）');
  roots = controller.getSidebarRoots();
  assert.equal(roots.recents.length, 1, '应记录 1 个最近目录');
  assert.equal(roots.recents[0]?.path, extRoot, '上次用过的目录应进入最近使用');
  assert.ok(
    roots.recents[0]?.label.endsWith(path.basename(extRoot)),
    `最近目录标签应含目录名，实际「${roots.recents[0]?.label}」`,
  );

  // 新建文件夹：在当前根目录下创建
  stub.stubState.inputBoxResult = 'newdir';
  await controller.sidebarNewFolder();
  assert.deepEqual(stub.stubState.createdDirs, [path.join(wsRoot, 'newdir')], '应在根目录下新建文件夹');
  assert.ok(fs.existsSync(path.join(wsRoot, 'newdir')), '新目录应真实存在');

  // 取消输入 → 不创建
  stub.stubState.inputBoxResult = undefined;
  await controller.sidebarNewFolder();
  assert.equal(stub.stubState.createdDirs.length, 1, '取消输入不应创建目录');
});

/* ── 0.2.13 侧栏下拉交互冒烟：真实侧栏 HTML 跑在 jsdom 里 ── */
test('0.2.13 侧栏根目录下拉：搜索 / 键盘 / 选中 / 取消（jsdom 冒烟）', async () => {
  setupFixtures();
  stub.resetStub({ roots: [wsRoot] });
  const ctx = {
    subscriptions: [] as Array<{ dispose(): void }>,
    extensionUri: stub.Uri.file(repoRoot),
    extensionPath: repoRoot,
    asAbsolutePath: (p: string) => path.join(repoRoot, p),
    globalState: { get: () => undefined, update: async () => {} },
    workspaceState: { get: () => undefined, update: async () => {} },
    storagePath: path.join(wsRoot, '.storage'),
    globalStoragePath: path.join(wsRoot, '.gstorage'),
    logPath: path.join(wsRoot, '.log'),
    extensionMode: 1,
  };
  const controller = new PanelController(ctx as never);
  const { SidebarViewProvider } = await import('../../src/controllers/sidebarView.ts');
  new SidebarViewProvider(controller as never);
  // 侧栏资源已外提：按生产方式填充 sidebar.html 模板，再把外部脚本注入 jsdom 执行
  const { fillWebviewTemplate } = await import('../../src/controllers/html.ts');
  const html = fillWebviewTemplate(
    { asWebviewUri: (u: unknown) => u, cspSource: 'https://test/' } as never,
    stub.Uri.file(repoRoot) as never,
    fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'sidebar.html'), 'utf8'),
    'sidebar',
  );
  const sidebarScript = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'sidebar.js'), 'utf8');

  const posted: AnyMsg[] = [];
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      (window as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
        postMessage: (m: AnyMsg) => { posted.push(m); },
      });
    },
  });
  const w = dom.window as unknown as JSDOM['window'] & {
    MessageEvent: typeof MessageEvent;
    KeyboardEvent: typeof KeyboardEvent;
    Event: typeof Event;
  };
  w.eval(sidebarScript);
  const doc = w.document;
  const q = (sel: string) => doc.querySelector(sel);
  const items = () => [...doc.querySelectorAll('#root-list .q-item')] as HTMLElement[];
  const lastMsg = () => {
    const m = (posted.at(-1) ?? {}) as { type?: string; path?: string };
    return { type: m.type, path: m.path };
  };
  const itemTexts = () => items().map((n) => n.textContent ?? '');
  const fire = (el: Element, type: string, init?: Record<string, unknown>) =>
    el.dispatchEvent(new (type === 'keydown' ? w.KeyboardEvent : w.Event)(type, { bubbles: true, ...init }));

  // 宿主下发渲染数据
  w.dispatchEvent(new w.MessageEvent('message', {
    data: {
      type: 'render',
      nodes: [
        {
          path: 'config', name: 'config', kind: 'dir', checked: 'mixed', applicable: true, changeCount: 0, ext: '',
          children: [
            { path: 'config/app.yml', name: 'app.yml', kind: 'file', checked: true, applicable: true, changeCount: 4, ext: 'yml' },
            { path: 'config/legacy.yml', name: 'legacy.yml', kind: 'file', checked: false, applicable: true, changeCount: 0, ext: 'yml', reason: '解析失败' },
          ],
        },
      ],
      scopeText: '根目录 config · 已选 1/2 个文件',
      filterText: '',
      rootName: 'config',
      roots: {
        current: { path: '/w/config', label: 'config', desc: '当前根目录 · 2 个文件' },
        workspace: { path: '/w', label: '/w', desc: '工作区根目录' },
        recents: [{ path: '/x/platform/config', label: 'platform/config', ts: Date.now() - 3 * 60_000 }],
      },
    },
  }));

  assert.equal(q('#root-name')?.textContent, 'config', '根目录名应回显');
  assert.match(q('#side-scope')?.textContent ?? '', /已选\s*1\s*\/\s*2/, '范围摘要应渲染');
  assert.equal(doc.querySelectorAll('#side-tree .tree-row').length, 3, '应渲染目录 + 2 个文件行');
  assert.match(q('#side-tree')?.textContent ?? '', /4 处/, '行尾应显示命中数');
  assert.match(q('#side-tree')?.textContent ?? '', /失败/, '解析失败应标红');

  // 打开下拉：当前根 / 工作区根 / 最近使用 / 操作
  (q('#btn-root') as HTMLElement).click();
  assert.ok(q('#root-dd')?.classList.contains('on'), '点击根目录条应展开下拉');
  const texts = itemTexts();
  assert.ok(texts.some((t) => t.includes('当前根目录')), '应有当前根目录项');
  assert.ok(texts.some((t) => t.includes('工作区根目录')), '应有工作区根目录项');
  assert.ok(texts.some((t) => t.includes('platform/config') && t.includes('分钟前')), '最近使用应带相对时间');
  assert.ok(texts.some((t) => t.includes('选择其他文件夹')), '应有「选择其他文件夹…」');
  assert.ok(texts.some((t) => t.includes('新建文件夹')), '应有「新建文件夹…」');
  assert.deepEqual(
    [...doc.querySelectorAll('#root-list .q-group')].map((n) => n.textContent),
    ['工作区', '最近使用', '操作'],
    '分组顺序应为 工作区 / 最近使用 / 操作',
  );

  // 搜索：只留匹配的最近目录
  const input = q('#root-q') as HTMLInputElement;
  input.value = 'plat';
  fire(input, 'input');
  assert.equal(items().length, 1, '搜索应过滤到 1 项');
  assert.match(items()[0].textContent ?? '', /platform\/config/);

  // 输入未匹配的路径 → 提供「按输入的路径扫描」
  input.value = '/tmp/other-root';
  fire(input, 'input');
  assert.equal(items().length, 1, '无匹配时应给出按路径扫描项');
  assert.match(items()[0].textContent ?? '', /按输入的路径扫描/);
  (items()[0] as HTMLElement).click();
  assert.deepEqual(lastMsg(), { type: 'setRoot', path: '/tmp/other-root' }, '回车/点击应发 setRoot');
  assert.ok(!q('#root-dd')?.classList.contains('on'), '选中后下拉应关闭');

  // 0.2.28：右侧更换图标 → 直接发 chooseRoot（系统文件夹选择器），不展开下拉
  (q('#btn-root-alt') as HTMLElement).click();
  assert.deepEqual(lastMsg(), { type: 'chooseRoot', path: undefined }, '右侧更换图标应直接发 chooseRoot');
  assert.ok(!q('#root-dd')?.classList.contains('on'), '右侧更换图标不应展开下拉');

  // 键盘：↑↓ 移动 + ↵ 确认 + esc 取消（由名称按钮展开下拉）
  (q('#btn-root') as HTMLElement).click();
  assert.ok(q('#root-dd')?.classList.contains('on'), '名称按钮应展开下拉');
  input.value = '';
  fire(input, 'input');
  assert.ok(items()[0].classList.contains('on'), '初始高亮在首项');
  fire(input, 'keydown', { key: 'ArrowDown' });
  assert.ok(items()[1].classList.contains('on'), '↓ 后高亮应落在第 2 项');
  assert.ok(!items()[0].classList.contains('on'), '首项应取消高亮');
  fire(input, 'keydown', { key: 'ArrowUp' });
  assert.ok(items()[0].classList.contains('on'), '↑ 应移回首项');
  fire(input, 'keydown', { key: 'Escape' });
  assert.ok(!q('#root-dd')?.classList.contains('on'), 'esc 应关闭下拉');
  assert.equal(posted.filter((m) => m.type === 'setRoot').length, 1, 'esc 不应触发切换');

  // 再次打开 → 点「选择其他文件夹…」「新建文件夹…」
  (q('#btn-root') as HTMLElement).click();
  input.value = '选择其他';
  fire(input, 'input');
  (items()[0] as HTMLElement).click();
  assert.deepEqual(lastMsg(), { type: 'chooseRoot', path: undefined }, '应发 chooseRoot（系统文件夹选择器）');

  (q('#btn-root') as HTMLElement).click();
  input.value = '新建';
  fire(input, 'input');
  (items()[0] as HTMLElement).click();
  assert.deepEqual(lastMsg(), { type: 'newFolder', path: undefined }, '应发 newFolder');

  // 点外部关闭
  (q('#btn-root') as HTMLElement).click();
  assert.ok(q('#root-dd')?.classList.contains('on'));
  (q('#side-tree') as HTMLElement).click();
  assert.ok(!q('#root-dd')?.classList.contains('on'), '点下拉外部应关闭');

  // 勾选 / 过滤：侧栏脚本恢复执行后应真正向宿主发消息
  const fileCb = doc.querySelector('#side-tree .tree-row[data-kind="file"] .cb') as HTMLElement;
  fileCb.click();
  assert.deepEqual(lastMsg(), { type: 'select', path: 'config/app.yml' }, '点复选框应发 select');
  const filterInput = q('#filter-input') as HTMLInputElement;
  filterInput.value = 'app.yml';
  fire(filterInput, 'input');
  await wait(260);
  assert.deepEqual(lastMsg(), { type: 'filter', path: undefined }, '过滤框应防抖后发 filter');
  assert.equal((posted.at(-1) as { raw?: string }).raw, 'app.yml', '过滤串应原样上送');

  // 文件夹菜单「设为根目录」→ setRoot（相对路径由宿主按当前根解析）
  const dirRow = doc.querySelector('#side-tree .tree-row[data-kind="dir"]') as HTMLElement;
  (dirRow.querySelector('.row-menu') as HTMLElement).click();
  const setRootItem = doc.querySelector('#ctx .mi[data-act="setroot"]') as HTMLElement;
  setRootItem.click();
  assert.deepEqual(lastMsg(), { type: 'setRoot', path: 'config' }, '文件夹菜单应发 setRoot');
});

/* ── 0.2.23 侧栏排除规则面板：列表 / 新增 / 编辑 / 删除 / 校验 + 全选按钮切换态 ── */
test('0.2.23 侧栏排除规则面板与全选按钮切换态', async () => {
  const { fillWebviewTemplate } = await import('../../src/controllers/html.ts');
  const html = fillWebviewTemplate(
    { asWebviewUri: (u: unknown) => u, cspSource: 'https://test/' } as never,
    stub.Uri.file(repoRoot) as never,
    fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'sidebar.html'), 'utf8'),
    'sidebar',
  );
  const sidebarScript = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'sidebar.js'), 'utf8');

  const posted: AnyMsg[] = [];
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      (window as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
        postMessage: (m: AnyMsg) => { posted.push(m); },
      });
    },
  });
  const w = dom.window as unknown as JSDOM['window'] & { MessageEvent: typeof MessageEvent };
  w.eval(sidebarScript);
  const doc = w.document;
  const q = (sel: string) => doc.querySelector(sel);
  const lastMsg = () => posted.at(-1) as AnyMsg;
  const xItems = () => [...doc.querySelectorAll('#exclude-list .x-item')] as HTMLElement[];

  // 宿主下发渲染数据：两条规则 + 过滤命中未全选
  w.dispatchEvent(new w.MessageEvent('message', {
    data: {
      type: 'render',
      nodes: [],
      scopeText: '根目录 工作区根目录 · 已选 0/0 个文件',
      filterText: 'bbb',
      rootName: '工作区根目录',
      roots: { current: null, workspace: null, recents: [] },
      excludes: ['**/node_modules/**', '**/dist/**'],
      allFilteredSelected: false,
    },
  }));

  // 全选按钮初始态：check-all 图标 + 「全选」提示
  assert.ok(q('#filter-select-all .codicon-check-all'), '未全选时应显示 check-all 图标');
  assert.equal(
    q('#filter-select-all')?.getAttribute('title'), '全选过滤命中的文件',
    '未全选时提示应为全选',
  );

  // 打开排除规则面板
  (q('#btn-exclude') as HTMLElement).click();
  assert.ok(q('#exclude-dd')?.classList.contains('on'), '点击排除按钮应展开面板');
  assert.equal(q('#btn-exclude')?.getAttribute('aria-expanded'), 'true', '按钮 aria-expanded 应同步');
  assert.equal(xItems().length, 2, '应渲染 2 条规则');
  assert.match(xItems()[0].textContent ?? '', /node_modules/, '规则文本应回显');

  // 新增规则：上送 addExclude 并本地即时入列
  const xInput = q('#exclude-input') as HTMLInputElement;
  xInput.value = '**/build/**';
  (q('#exclude-add') as HTMLElement).click();
  assert.deepEqual(
    { type: lastMsg().type, rule: (lastMsg() as { rule?: string }).rule },
    { type: 'addExclude', rule: '**/build/**' },
    '添加规则应上送 addExclude',
  );
  assert.equal(xItems().length, 3, '本地列表应立即包含新规则');

  // 非法规则（含逗号）→ 本地校验拦截，不上送
  xInput.value = 'a,b';
  (q('#exclude-add') as HTMLElement).click();
  assert.match(q('#exclude-msg')?.textContent ?? '', /逗号|花括号/, '非法规则应提示错误');
  assert.equal(xItems().length, 3, '非法规则不应入列');

  // 空规则 → 拦截
  xInput.value = '  ';
  (q('#exclude-add') as HTMLElement).click();
  assert.match(q('#exclude-msg')?.textContent ?? '', /不能为空/, '空规则应提示错误');

  // 编辑第一条：规则回填底部输入框并选中（持久元素，不被列表重渲染打断），行高亮
  (xItems()[0].querySelector('.x-edit') as HTMLElement).click();
  assert.equal(xInput.value, '**/node_modules/**', '点编辑应把规则回填到输入框');
  assert.ok(xItems()[0].classList.contains('on'), '编辑中的规则行应高亮');
  assert.equal(xInput.getAttribute('placeholder'), '修改规则，↵ 保存，esc 取消', '编辑态提示应切换');
  assert.equal(q('#exclude-add')?.getAttribute('title'), '保存修改', '确认按钮应切为保存');
  assert.ok(q('#exclude-add .codicon-edit'), '编辑态确认按钮应为修改图标（非加号）');
  xInput.value = '**/node_modules2/**';
  (q('#exclude-add') as HTMLElement).click();
  assert.deepEqual(
    { type: lastMsg().type, old: (lastMsg() as { old?: string }).old, rule: (lastMsg() as { rule?: string }).rule },
    { type: 'updateExclude', old: '**/node_modules/**', rule: '**/node_modules2/**' },
    '保存应上送 updateExclude（old + 新规则）',
  );
  assert.equal(xInput.value, '', '保存后输入框应清空并回到新增态');
  assert.equal(q('#exclude-add')?.getAttribute('title'), '添加规则', '确认按钮应切回添加');
  assert.ok(q('#exclude-add .codicon-add'), '新增态确认按钮应为加号图标');

  // ↵ 保存编辑、esc 取消编辑（编辑态键位）
  (xItems()[0].querySelector('.x-edit') as HTMLElement).click();
  xInput.value = '**/node3/**';
  xInput.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  assert.deepEqual(
    { type: lastMsg().type, rule: (lastMsg() as { rule?: string }).rule },
    { type: 'updateExclude', rule: '**/node3/**' },
    '编辑态按 ↵ 应保存修改',
  );
  (xItems()[0].querySelector('.x-edit') as HTMLElement).click();
  assert.equal(xInput.value, '**/node3/**', '再次点编辑应回填当前规则');
  xInput.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(xInput.value, '', 'esc 应取消编辑并清空输入框');
  assert.ok(!xItems()[0].classList.contains('on'), '取消后行高亮应移除');

  // 宿主渲染把正在编辑的规则移除 → 编辑态自动退出（不留幽灵编辑行）
  (xItems()[0].querySelector('.x-edit') as HTMLElement).click();
  w.dispatchEvent(new w.MessageEvent('message', {
    data: {
      type: 'render', nodes: [], scopeText: '', filterText: '',
      rootName: '工作区根目录', roots: { current: null, workspace: null, recents: [] },
      excludes: ['**/dist/**'], allFilteredSelected: false,
    },
  }));
  assert.ok(!doc.querySelector('#exclude-list .x-item.on'), '宿主移除编辑中的规则后不应残留编辑态');

  // 删除规则 → removeExclude（编辑中的规则被删除时同样退出编辑态）
  const distRow = xItems().find((n) => (n.getAttribute('data-rule') === '**/dist/**'))!;
  (distRow.querySelector('.x-del') as HTMLElement).click();
  assert.deepEqual(
    { type: lastMsg().type, rule: (lastMsg() as { rule?: string }).rule },
    { type: 'removeExclude', rule: '**/dist/**' },
    '删除应上送 removeExclude',
  );

  // esc 关闭面板；点外部关闭
  xInput.value = '';
  (xInput as HTMLElement).dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.ok(!q('#exclude-dd')?.classList.contains('on'), 'esc 应关闭面板');
  (q('#btn-exclude') as HTMLElement).click();
  (q('#side-tree') as HTMLElement).click();
  assert.ok(!q('#exclude-dd')?.classList.contains('on'), '点面板外部应关闭');

  // 宿主下发「已全选」→ 按钮切换为 clear-all + 取消提示
  w.dispatchEvent(new w.MessageEvent('message', {
    data: {
      type: 'render',
      nodes: [],
      scopeText: '',
      filterText: 'bbb',
      rootName: '工作区根目录',
      roots: { current: null, workspace: null, recents: [] },
      excludes: [],
      allFilteredSelected: true,
    },
  }));
  assert.ok(q('#filter-select-all .codicon-clear-all'), '已全选时应显示 clear-all 图标');
  assert.equal(
    q('#filter-select-all')?.getAttribute('title'), '取消全选过滤命中',
    '已全选时提示应为取消全选',
  );
  dom.window.close();
});

/* ── 0.2.25 侧栏只显示规则：与排除规则同面板、双区块独立增删改互不串扰 ── */
test('0.2.25 侧栏只显示规则面板：双区块独立管理、校验互不串扰', async () => {
  const { fillWebviewTemplate } = await import('../../src/controllers/html.ts');
  const html = fillWebviewTemplate(
    { asWebviewUri: (u: unknown) => u, cspSource: 'https://test/' } as never,
    stub.Uri.file(repoRoot) as never,
    fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'sidebar.html'), 'utf8'),
    'sidebar',
  );
  const sidebarScript = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'sidebar.js'), 'utf8');
  const posted: AnyMsg[] = [];
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      (window as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
        postMessage: (m: AnyMsg) => { posted.push(m); },
      });
    },
  });
  const w = dom.window as unknown as JSDOM['window'] & { MessageEvent: typeof MessageEvent };
  w.eval(sidebarScript);
  const doc = w.document;
  const q = (sel: string) => doc.querySelector(sel);
  const lastMsg = () => posted.at(-1) as AnyMsg;
  const iItems = () => [...doc.querySelectorAll('#include-list .x-item')] as HTMLElement[];
  const xRows = () => [...doc.querySelectorAll('#exclude-list .x-item')] as HTMLElement[];

  w.dispatchEvent(new w.MessageEvent('message', {
    data: {
      type: 'render', nodes: [], scopeText: '', filterText: '',
      rootName: '工作区根目录', roots: { current: null, workspace: null, recents: [] },
      excludes: ['**/dist/**'], includes: ['*.json'], allFilteredSelected: false,
    },
  }));

  // 打开面板：排除与只显示两个区块并存，各自渲染
  (q('#btn-exclude') as HTMLElement).click();
  assert.ok(q('#exclude-dd')?.classList.contains('on'), '点击过滤按钮应展开面板');
  assert.equal(xRows().length, 1, '排除区块应渲染 1 条');
  assert.equal(iItems().length, 1, '只显示区块应渲染 1 条');
  assert.ok(q('#include-list .codicon-eye'), '只显示规则行应使用 eye 图标');
  assert.equal(
    (q('#include-input') as HTMLInputElement).getAttribute('placeholder'), '新增规则，如 *.json',
    '只显示输入框应提示示例',
  );

  // 新增只显示规则 → addInclude，且不影响排除区块
  const iInput = q('#include-input') as HTMLInputElement;
  iInput.value = '**/*.yml';
  (q('#include-add') as HTMLElement).click();
  assert.deepEqual(
    { type: lastMsg().type, rule: (lastMsg() as { rule?: string }).rule },
    { type: 'addInclude', rule: '**/*.yml' },
    '添加只显示规则应上送 addInclude',
  );
  assert.equal(iItems().length, 2, '只显示本地列表应立即入列');
  assert.equal(xRows().length, 1, '排除区块不受影响');

  // 非法与重复：错误提示落在只显示区块，排除区块消息不受干扰
  iInput.value = 'a,b';
  (q('#include-add') as HTMLElement).click();
  assert.match(q('#include-msg')?.textContent ?? '', /逗号|花括号/, '非法只显示规则应在本区块提示');
  assert.equal(q('#exclude-msg')?.textContent, '', '排除区块消息不应被串扰');
  iInput.value = '*.json';
  (q('#include-add') as HTMLElement).click();
  assert.match(q('#include-msg')?.textContent ?? '', /已存在/, '重复只显示规则应提示已存在');

  // 编辑只显示规则：回填本区块输入框，↵ 保存 → updateInclude；确认按钮图标随态切换
  (iItems()[0].querySelector('.x-edit') as HTMLElement).click();
  assert.equal(iInput.value, '*.json', '点编辑应把规则回填到只显示输入框');
  assert.ok(iItems()[0].classList.contains('on'), '编辑中的只显示规则行应高亮');
  assert.ok(q('#include-add .codicon-edit'), '编辑态确认按钮应为修改图标（非加号）');
  iInput.value = '*.jsonc';
  iInput.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  assert.deepEqual(
    { type: lastMsg().type, old: (lastMsg() as { old?: string }).old, rule: (lastMsg() as { rule?: string }).rule },
    { type: 'updateInclude', old: '*.json', rule: '*.jsonc' },
    '编辑态按 ↵ 应上送 updateInclude',
  );
  assert.ok(q('#include-add .codicon-add'), '保存后确认按钮应切回加号图标');

  // 宿主渲染移除正在编辑的只显示规则 → 编辑态退出，排除区块编辑态不受影响
  (iItems()[0].querySelector('.x-edit') as HTMLElement).click();
  const xInput2 = q('#exclude-input') as HTMLInputElement;
  (xRows()[0].querySelector('.x-edit') as HTMLElement).click();
  assert.equal(xInput2.value, '**/dist/**', '排除区块编辑回填正常');
  w.dispatchEvent(new w.MessageEvent('message', {
    data: {
      type: 'render', nodes: [], scopeText: '', filterText: '',
      rootName: '工作区根目录', roots: { current: null, workspace: null, recents: [] },
      excludes: ['**/dist/**'], includes: ['**/*.yml'], allFilteredSelected: false,
    },
  }));
  assert.ok(!doc.querySelector('#include-list .x-item.on'), '宿主移除编辑中的只显示规则后不应残留编辑态');
  assert.equal(iInput.value, '', '编辑被移除后只显示输入框应清空回到新增态');
  assert.equal(xInput2.value, '**/dist/**', '排除区块编辑态不受宿主重渲染影响');

  // 删除只显示规则 → removeInclude
  const row = iItems().find((n) => n.getAttribute('data-rule') === '**/*.yml')!;
  (row.querySelector('.x-del') as HTMLElement).click();
  assert.deepEqual(
    { type: lastMsg().type, rule: (lastMsg() as { rule?: string }).rule },
    { type: 'removeInclude', rule: '**/*.yml' },
    '删除应上送 removeInclude',
  );

  // 只显示输入框内 esc 同样关闭面板
  (iInput as HTMLElement).dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.ok(!q('#exclude-dd')?.classList.contains('on'), '只显示输入框 esc 应关闭面板');
  dom.window.close();
});

/* ── 0.2.25 树全展开/全折叠切换按钮：一次全展开，再点全折叠，随手风同步 ── */
test('0.2.25 侧栏树全展开/全折叠切换按钮', async () => {
  const { fillWebviewTemplate } = await import('../../src/controllers/html.ts');
  const html = fillWebviewTemplate(
    { asWebviewUri: (u: unknown) => u, cspSource: 'https://test/' } as never,
    stub.Uri.file(repoRoot) as never,
    fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'sidebar.html'), 'utf8'),
    'sidebar',
  );
  const sidebarScript = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'sidebar.js'), 'utf8');
  const posted: AnyMsg[] = [];
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      (window as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
        postMessage: (m: AnyMsg) => { posted.push(m); },
      });
    },
  });
  const w = dom.window as unknown as JSDOM['window'] & { MessageEvent: typeof MessageEvent };
  w.eval(sidebarScript);
  const doc = w.document;
  const q = (sel: string) => doc.querySelector(sel);
  const dirRows = () => [...doc.querySelectorAll('#side-tree .tree-row[data-kind="dir"]')] as HTMLElement[];
  const nodes = [
    {
      kind: 'dir', path: 'a', name: 'a', checked: false,
      children: [
        {
          kind: 'dir', path: 'a/b', name: 'b', checked: false,
          children: [{ kind: 'file', path: 'a/b/c.yml', name: 'c.yml', ext: 'yml', checked: false, applicable: true, changeCount: 0 }],
        },
        { kind: 'file', path: 'a/x.yml', name: 'x.yml', ext: 'yml', checked: false, applicable: true, changeCount: 0 },
      ],
    },
    { kind: 'file', path: 'top.yml', name: 'top.yml', ext: 'yml', checked: false, applicable: true, changeCount: 0 },
  ];
  w.dispatchEvent(new w.MessageEvent('message', {
    data: {
      type: 'render', nodes, scopeText: '', filterText: '',
      rootName: '工作区根目录', roots: { current: null, workspace: null, recents: [] },
      excludes: [], includes: [], allFilteredSelected: false,
    },
  }));

  // 初始全展开：嵌套目录行都可见，按钮为 collapse-all /「全部折叠」
  assert.equal(dirRows().length, 2, '初始应渲染 2 个目录行（全展开）');
  assert.ok(q('#btn-tree-fold .codicon-collapse-all'), '全展开态按钮应为 collapse-all 图标');
  assert.equal(q('#btn-tree-fold')?.getAttribute('title'), '全部折叠', '全展开态提示应为全部折叠');

  // 点击 → 全折叠：只剩顶层目录行，右箭头，按钮切为 expand-all /「全部展开」
  (q('#btn-tree-fold') as HTMLElement).click();
  assert.equal(dirRows().length, 1, '全折叠后应只渲染顶层目录行');
  assert.ok(q('#side-tree .tree-row[data-kind="dir"] .twisty .codicon-chevron-right'), '折叠行应显示右箭头');
  assert.ok(q('#btn-tree-fold .codicon-expand-all'), '全折叠态按钮应为 expand-all 图标');
  assert.equal(q('#btn-tree-fold')?.getAttribute('title'), '全部展开', '全折叠态提示应为全部展开');

  // 再点 → 全展开恢复
  (q('#btn-tree-fold') as HTMLElement).click();
  assert.equal(dirRows().length, 2, '再次点击应恢复全展开');
  assert.ok(q('#btn-tree-fold .codicon-collapse-all'), '按钮应切回 collapse-all');

  // 手动折叠单个目录 → 按钮同步为可全展开态；再点按钮恢复全展开
  (doc.querySelector('#side-tree .tree-row[data-path="a"] .twisty') as HTMLElement).click();
  assert.equal(dirRows().length, 1, '手动折叠 a 后只剩顶层目录行');
  assert.ok(q('#btn-tree-fold .codicon-expand-all'), '手动折叠后按钮应同步为 expand-all');
  (q('#btn-tree-fold') as HTMLElement).click();
  assert.equal(dirRows().length, 2, '点按钮应全展开（含手动折叠的目录）');
  dom.window.close();
});

/* ── 0.2.25 webview 资源缓存穿透：同版本重装不再回放旧 JS/CSS（只显示规则「加了没反应」的根因） ── */
test('0.2.25 webview 资源地址带 mtime 缓存穿透参数', async () => {
  const { fillWebviewTemplate, buildWebviewHtml } = await import('../../src/controllers/html.ts');
  const template = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'sidebar.html'), 'utf8');
  const webview = { asWebviewUri: (u: unknown) => u, cspSource: 'https://test/' } as never;

  // 不传 ver → 行为不变（资源地址无 v= 查询参数；nonce 的 base64 可能撞上 v=，只查资源行）
  const plain = fillWebviewTemplate(webview, stub.Uri.file(repoRoot) as never, template, 'sidebar');
  assert.match(plain, /sidebar\.js/, '应包含脚本地址');
  assert.ok(
    !/sidebar\.js\?/.test(plain) && !/sidebar\.css\?/.test(plain) && !/codicon\.css\?/.test(plain),
    '未传 ver 时资源地址不应带查询参数',
  );

  // 传 ver → JS / CSS / codicon 三个资源地址都带 v=
  const withVer = fillWebviewTemplate(webview, stub.Uri.file(repoRoot) as never, template, 'sidebar', '111-222-333');
  assert.match(withVer, /sidebar\.js\?v=111-222-333/, 'JS 地址应带 v=');
  assert.match(withVer, /sidebar\.css\?v=111-222-333/, 'CSS 地址应带 v=');
  assert.match(withVer, /codicon\.css\?v=111-222-333/, 'codicon 地址应带 v=');

  // buildWebviewHtml（走 stub fs）→ 资源地址自动带 mtime 版本参数
  const html = await buildWebviewHtml(
    { asWebviewUri: (u: unknown) => u, cspSource: 'https://test/' } as never,
    stub.Uri.file(repoRoot) as never,
    'sidebar',
  );
  assert.match(html, /\?v=\d/, 'buildWebviewHtml 生成的资源地址应带 mtime 版本参数');
  assert.match(html, /sidebar\.js\?v=/, '侧栏 JS 地址应带版本参数');
});

/* ── 0.2.26 端到端全链路：真实侧栏 UI → 真实 SidebarViewProvider → 控制器 → 扫描 → 树回渲染。
 * 复刻用户反馈场景（加 *.json 和 *.yaml 过滤）：与前述 controller 直调测试不同，
 * 这里连 UI 输入、消息派发（SidebarViewProvider.onMessage）一起走真实代码，
 * 生产 HTML 装配（含 ?v= 缓存穿透）也一并验证。 ── */
test('0.2.26 端到端：侧栏输入 *.json / *.yaml 后树只留 json/yaml（真实 provider 接线）', async () => {
  setupFixtures();
  stub.resetStub({ roots: [wsRoot] });
  write(wsRoot, 'package.json', '{}\n');
  write(wsRoot, 'README.md', '# demo\n');
  write(wsRoot, 'src/index.ts', 'export {};\n');
  write(wsRoot, 'src/app/config.json', '{}\n');
  write(wsRoot, 'src/app/config.yaml', 'a: 1\n');
  write(wsRoot, 'deploy/values.yml', 'b: 2\n');
  write(wsRoot, 'docs/guide.yaml', 'c: 3\n');

  const ctx = {
    subscriptions: [] as Array<{ dispose(): void }>,
    extensionUri: stub.Uri.file(repoRoot), extensionPath: repoRoot,
    asAbsolutePath: (p: string) => path.join(repoRoot, p),
    globalState: { get: () => undefined, update: async () => {} },
    workspaceState: { get: () => undefined, update: async () => {} },
    storagePath: path.join(wsRoot, '.storage'), globalStoragePath: path.join(wsRoot, '.gstorage'),
    logPath: path.join(wsRoot, '.log'), extensionMode: 1,
  };
  const controller = new PanelController(ctx as never);
  const { SidebarViewProvider } = await import('../../src/controllers/sidebarView.ts');
  const provider = new SidebarViewProvider(controller as never, '0.2.27', stub.Uri.file(repoRoot) as never);
  controller.setTreeRefresh(() => provider.refresh());

  // 侧栏与面板是两个 webview：侧栏消息入口单独记录，不与 stubState.webviewHandler（面板）混用
  let sidebarHandler: ((m: AnyMsg) => void) | null = null;
  const view = {
    webview: {
      options: {} as unknown,
      cspSource: 'https://test/',
      asWebviewUri: (u: unknown) => u,
      html: '',
      onDidReceiveMessage(cb: (m: AnyMsg) => void): { dispose(): void } {
        sidebarHandler = (m) => { void cb(m); };
        return { dispose() {} };
      },
      postMessage(m: AnyMsg): Promise<boolean> { stub.hostToUi(m); return Promise.resolve(true); },
    },
    visible: true,
    onDidChangeVisibility(): { dispose(): void } { return { dispose() {} }; },
  };
  await provider.resolveWebviewView(view as never);
  assert.match(
    (view as unknown as { webview: { html: string } }).webview.html,
    /sidebar\.js\?v=/,
    'resolveWebviewView 装配的生产 HTML 应带缓存穿透参数',
  );

  // jsdom 跑真实 sidebar.js；postMessage 路由到侧栏专属 handler（模拟真实 WebviewView 通道）
  const dom = new JSDOM(
    (view as unknown as { webview: { html: string } }).webview.html,
    {
      runScripts: 'dangerously',
      pretendToBeVisual: true,
      beforeParse(window) {
        (window as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
          postMessage: (m: AnyMsg) => {
            stub.stubState.uiMessages.push(m);
            if (sidebarHandler) sidebarHandler(m);
            else stub.stubState.queuedToHost.push(m);
          },
        });
      },
    },
  );
  const w = dom.window as unknown as JSDOM['window'] & { MessageEvent: typeof MessageEvent };
  stub.stubState.uiDeliver = (m) => {
    w.dispatchEvent(new w.MessageEvent('message', { data: m }));
  };
  w.eval(fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'sidebar.js'), 'utf8'));
  const doc = w.document;
  const q = (sel: string) => doc.querySelector(sel);
  const fileRows = () => [...doc.querySelectorAll('#side-tree .tree-row[data-kind="file"]')] as HTMLElement[];
  const paths = () => fileRows().map((r) => r.getAttribute('data-path'));

  // 模拟面板 ready（真实入口：侧栏可见联动打开面板 → 面板 ready → 自动扫描 250ms）
  await wait(50);
  assert.equal(stub.stubState.panelCount, 1, '侧栏可见应联动打开编辑面板');
  stub.uiToHost({ type: 'ready' });
  await until(() => paths().length === 11, '自动扫描后首屏应显示全部 11 个文件（夹具 4 + 用户场景 7）');
  assert.ok(paths().includes('README.md') && paths().includes('src/index.ts'),
    '未配置时 md/ts 应显示');

  // UI 里加只显示规则 *.json：真实输入框 → addInclude → provider → 控制器 → 重扫 → 树回渲染
  (q('#btn-exclude') as HTMLElement).click();
  const iInput = q('#include-input') as HTMLInputElement;
  iInput.value = '*.json';
  (q('#include-add') as HTMLElement).click();
  await until(
    () => paths().length === 3 && paths().every((p) => p?.endsWith('.json')),
    '加 *.json 后树应只剩 3 个 json（md/ts/yaml 全部隐藏）',
  );
  assert.deepEqual([...paths()].sort(), ['config/app.json', 'package.json', 'src/app/config.json']);

  // 再加 *.yaml（用户的确切规则）→ 0.2.27 严格匹配：只回来 .yaml，.yml 不受影响
  iInput.value = '*.yaml';
  (q('#include-add') as HTMLElement).click();
  await until(() => paths().length === 6, '加 *.yaml 后 json+yaml 共 6 个文件应显示');
  assert.deepEqual([...paths()].sort(), [
    'config/app.json', 'config/app.yaml', 'docs/guide.yaml',
    'package.json', 'src/app/config.json', 'src/app/config.yaml',
  ], 'md/ts/.yml 应保持隐藏（*.yaml 严格只命中 .yaml）');
  assert.deepEqual(
    stub.stubState.config['batchReplace.includeOnly'], ['*.json', '*.yaml'],
    '两条规则应写穿到用户设置',
  );

  // 排除 + 只显示同时生效（UI 里加排除 docs/**）
  const xInput = q('#exclude-input') as HTMLInputElement;
  xInput.value = '**/docs/**';
  (q('#exclude-add') as HTMLElement).click();
  await until(() => paths().length === 5, '排除 docs 后应剩 5 个文件');
  assert.ok(!paths().some((p) => p?.includes('docs/')), '排除规则应与只显示规则同时生效');

  // 面板清单回显：两条只显示规则 + 一条排除规则
  const iRules = () => [...doc.querySelectorAll('#include-list .x-item')].map((n) => n.getAttribute('data-rule'));
  const xRules = () => [...doc.querySelectorAll('#exclude-list .x-item')].map((n) => n.getAttribute('data-rule'));
  await until(
    () => iRules().length === 2 && iRules().includes('*.json') && iRules().includes('*.yaml')
      && xRules().includes('**/docs/**'),
    '面板应回显全部已生效规则',
  );

  // 注脚版本（用户自检构建版本的入口）
  assert.equal(q('#side-ver')?.textContent?.trim(), 'v0.2.27', '注脚应显示构建版本供用户自检');
  dom.window.close();
});

/* ── 0.2.30 表达式集保存根目录 + 过滤条件（勾选状态不保存），导入自动恢复 ── */
test('0.2.30 单元：normalizeExpressionSet 读取 scopeRoot；finalizeExportSet 以宿主为准并清空勾选', async () => {
  const { normalizeExpressionSet } = await import('../../src/controllers/expressionSet.ts');
  const { finalizeExportSet } = await import('../../src/controllers/state.ts');

  const sel = { include: [], exclude: [], treeFilter: '', overrides: { add: [], remove: [] } };
  const n1 = normalizeExpressionSet({ version: 3, selection: sel, instructions: [], scopeRoot: ' /tmp/ws/config ' });
  assert.equal(n1.set.scopeRoot, '/tmp/ws/config', 'scopeRoot 应原样保留（去首尾空白）');
  const n2 = normalizeExpressionSet({ version: 3, selection: sel, instructions: [], scopeRoot: '' });
  assert.equal(n2.set.scopeRoot, undefined, '空串 → 视为未保存');
  const n3 = normalizeExpressionSet({ version: 3, selection: sel, instructions: [], scopeRoot: 123 });
  assert.equal(n3.set.scopeRoot, undefined, '非字符串 → 视为未保存');

  const fakeState = { filter: { raw: 'app' }, scopeRoot: '/ws/config' } as never;
  const out = finalizeExportSet(
    {
      version: 3, name: 'x',
      selection: { include: [], exclude: [], treeFilter: 'stale-mirror', overrides: { add: ['u1'], remove: [] } },
      instructions: [],
    },
    fakeState,
  ) as { selection: { treeFilter: string; overrides: { add: string[]; remove: string[] } }; scopeRoot: string };
  assert.equal(out.selection.treeFilter, 'app', '过滤条件应取宿主权威值（面板镜像可能滞后）');
  assert.deepEqual(out.selection.overrides, { add: [], remove: [] }, '勾选状态不随集导出');
  assert.equal(out.scopeRoot, '/ws/config', '根目录取宿主当前值');
});

test('0.2.30 端到端：导出带根目录/过滤条件（勾选不导出），导入自动切根/过滤/清勾选', async () => {
  setupFixtures();
  stub.resetStub({ roots: [wsRoot] });

  const ctx = {
    subscriptions: [] as Array<{ dispose(): void }>,
    extensionUri: stub.Uri.file(repoRoot), extensionPath: repoRoot,
    asAbsolutePath: (p: string) => path.join(repoRoot, p),
    globalState: { get: () => undefined, update: async () => {} },
    workspaceState: { get: () => undefined, update: async () => {} },
    storagePath: path.join(wsRoot, '.storage'), globalStoragePath: path.join(wsRoot, '.gstorage'),
    logPath: path.join(wsRoot, '.log'), extensionMode: 1,
  };
  const controller = new PanelController(ctx as never);
  await controller.commandOpenPanel();

  const html = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'panel.html'), 'utf8')
    .replace(/\{\{[A-Z_]+\}\}/g, '');
  const ui = await createUi(html, (m) => stub.uiToHost(m), false);
  stub.stubState.uiDeliver = (m) => {
    const w = ui.win as unknown as { MessageEvent: typeof MessageEvent; dispatchEvent: (e: Event) => void };
    w.dispatchEvent(new w.MessageEvent('message', { data: m }));
  };

  // 面板打开前预置一个宿主过滤条件 → 首次 init 让面板本地持有它（模拟「面板镜像滞后」）
  const { parseTreeFilter } = await import('../../src/core/index.ts');
  (controller as unknown as { state: HostState }).state.filter = parseTreeFilter('oldcond', 'tree');
  ui.boot();
  await until(() => stub.stubState.hostMessages.some((m) => m.type === 'init'), '宿主下发 init');

  const st = (): HostState => (controller as unknown as { state: HostState }).state;
  const subRoot = path.join(wsRoot, 'config');
  await (controller as unknown as { applyScopeRoot(dir: string): Promise<void> }).applyScopeRoot(subRoot);
  await until(() => st().flat.length > 0, '以 config 为根扫描出文件');
  controller.sidebarSetFilter('app');
  await until(() => st().filter.raw === 'app', '过滤条件更新');

  // 勾选一个文件（导出时应被忽略）。overrides 是权威勾选集（flat.checked 由重算异步刷新）
  const item = st().flat.find((f) => f.path === 'app.json');
  assert.ok(item, 'config 根下应有 app.json');
  controller.sidebarSelect(item.uri, true);
  await until(() => st().selection.overrides.add.size > 0, '前置：已勾选一个文件');

  /* 导出：webview 本地镜像还是 oldcond，宿主权威值 app 必须胜出 */
  fs.mkdirSync(path.join(wsRoot, '.batchedit'), { recursive: true });
  const exportTarget = path.join(wsRoot, '.batchedit', 'exported.json');
  const origSave = stub.window.showSaveDialog;
  stub.window.showSaveDialog = async () => stub.Uri.file(exportTarget);
  ui.click('[data-action="export"]');
  await until(() => fs.existsSync(exportTarget), '导出文件落盘');
  const exported = JSON.parse(fs.readFileSync(exportTarget, 'utf8')) as {
    version: number; scopeRoot?: string; selection: { treeFilter: string; overrides: { add: string[]; remove: string[] } };
  };
  assert.equal(exported.version, 3, '导出为 v3');
  assert.equal(exported.selection.treeFilter, 'app', '过滤条件应取宿主权威值，而非面板滞后的镜像');
  assert.equal(exported.scopeRoot, subRoot, '根目录应随集导出');
  assert.deepEqual(exported.selection.overrides, { add: [], remove: [] }, '勾选状态不应导出');
  stub.window.showSaveDialog = origSave;

  /* 导入：切根 + 过滤 + 指令恢复 + 勾选清空 + 面板不回发旧条件 */
  const setPath = path.join(wsRoot, '.batchedit', 'import-me.json');
  fs.writeFileSync(setPath, JSON.stringify({
    version: 3, name: 't',
    selection: { include: [], exclude: [], treeFilter: 'json', overrides: { add: [], remove: [] } },
    instructions: [{
      id: 'i1', enabled: true, engine: 'structured', fileScope: { mode: 'structured' },
      kind: 'set', path: '$.a', value: '99', valueType: 'number', scope: 'all',
    }],
    scopeRoot: subRoot,
  }, null, 2));
  stub.stubState.openDialogResult = [setPath];
  const h1 = stub.stubState.hostMessages.length;
  const u1 = stub.stubState.uiMessages.length;
  ui.click('[data-action="import"]');
  await until(
    () => stub.stubState.hostMessages.slice(h1).some(
      (m) => m.type === 'init' && (m.payload as { filterReset?: boolean }).filterReset === true,
    ),
    '导入后 init 应带 filterReset',
  );
  assert.equal(controller.getScopeRoot(), subRoot, '根目录应恢复为集内保存的目录');
  assert.equal(controller.getSidebarFilterText(), 'json', '过滤条件应恢复为集内保存的条件');
  assert.ok(st().instructions.some((i) => i.path === '$.a' && i.value === '99'), '指令应导入生效');
  assert.ok(st().flat.length > 0 && st().flat.every((f) => !f.checked), '勾选状态应清空（文件不选中，等待用户全选）');
  assert.ok(
    !stub.stubState.uiMessages.slice(u1).some((m) => m.type === 'setFilter'),
    'filterReset 后面板不应把本地旧条件 setFilter 发回（否则覆盖刚导入的条件）',
  );

  /* 根目录不存在：保留当前根并提示 */
  const badPath = path.join(wsRoot, '.batchedit', 'bad-root.json');
  fs.writeFileSync(badPath, JSON.stringify({
    version: 3, name: 't2',
    selection: { include: [], exclude: [], treeFilter: 'json', overrides: { add: [], remove: [] } },
    instructions: [],
    scopeRoot: '/nonexistent/dir-xyz-123',
  }, null, 2));
  stub.stubState.openDialogResult = [badPath];
  const h2 = stub.stubState.hostMessages.length;
  ui.click('[data-action="import"]');
  await until(
    () => stub.stubState.hostMessages.slice(h2).some(
      (m) => m.type === 'init' && (m.payload as { filterReset?: boolean }).filterReset === true,
    ),
    '坏根目录导入也应完成重扫',
  );
  assert.equal(controller.getScopeRoot(), subRoot, '坏根目录应保留当前根目录');
  assert.ok(
    stub.stubState.infoMessages.some((x) => x.includes('表达式集的根目录不存在')),
    '应提示根目录不存在',
  );
});

/* ── 0.2.16 视觉对齐 VS Code 原生工作台：颜色 / 图标 / CSP 硬约束回归 ── */
const uiDir = path.join(repoRoot, 'src', 'ui');
const stripCssComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '');

test('0.2.16 样式：无硬编码色值，字体走 editor-font-*，三类主题/动效/读屏齐全', () => {
  const colorLiteral = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/;
  for (const file of ['panel.css', 'sidebar.css']) {
    const css = stripCssComments(fs.readFileSync(path.join(uiDir, file), 'utf8'));
    const bad = css.split('\n').filter((l) => colorLiteral.test(l));
    assert.deepEqual(bad, [], file + ' 存在硬编码色值（应改用 var(--vscode-*)）');
    assert.match(css, /--vscode-editor-font-family/, file + ' 字体应使用 --vscode-editor-font-family');
    assert.match(css, /--vscode-editor-font-size/, file + ' 字号应使用 --vscode-editor-font-size');
  }
  // sidebar.css 逐项：原型硬编码色 → 官方 token
  const side = stripCssComments(fs.readFileSync(path.join(uiDir, 'sidebar.css'), 'utf8'));
  for (const token of [
    '--vscode-sideBar-background', '--vscode-input-background', '--vscode-input-border',
    '--vscode-list-hoverBackground', '--vscode-list-activeSelectionBackground',
    '--vscode-list-activeSelectionForeground', '--vscode-focusBorder', '--vscode-descriptionForeground',
    '--vscode-icon-foreground', '--vscode-list-errorForeground', '--vscode-menu-background',
    '--vscode-menu-selectionBackground', '--vscode-widget-shadow', '--vscode-checkbox-background',
    '--vscode-contrastBorder',
  ]) {
    assert.ok(side.includes(token), 'sidebar.css 缺少官方 token：' + token);
  }
  for (const themeHook of [
    'body.vscode-high-contrast', 'body.vscode-high-contrast-light', 'body.vscode-light', 'body.vscode-dark',
    'body.vscode-reduce-motion', 'body.vscode-using-screen-reader',
  ]) {
    assert.ok(side.includes(themeHook), 'sidebar.css 缺少主题/无障碍钩子：' + themeHook);
  }
  // panel.css 的 body class 与 VS Code 一致；不出现自造的 --vscode-* 变量名
  const panel = stripCssComments(fs.readFileSync(path.join(uiDir, 'panel.css'), 'utf8'));
  assert.ok(panel.includes('body.vscode-reduce-motion') && panel.includes('body.vscode-using-screen-reader'),
    'panel.css 应响应 vscode-reduce-motion / vscode-using-screen-reader');
});

test('0.2.16 图标：Webview 内只用 codicon，且 ID 均存在于官方 codicon.css', () => {
  const codiconCss = fs.readFileSync(path.join(repoRoot, 'node_modules', '@vscode', 'codicons', 'dist', 'codicon.css'), 'utf8');
  const known = new Set([...codiconCss.matchAll(/\.codicon-([a-z0-9-]+):before/g)].map((m) => m[1]));
  const sources = ['panel.html', 'sidebar.html', 'sidebar.js']
    .concat(['views', 'ui', 'core'].flatMap((d) => fs.readdirSync(path.join(uiDir, d)).map((f) => `${d}/${f}`)))
    .map((f) => fs.readFileSync(path.join(uiDir, f), 'utf8'));
  for (const src of sources) {
    assert.ok(!/<svg[\s>]/i.test(src), '不应出现自绘 <svg>，统一改用 codicon');
    for (const m of src.matchAll(/codicon-([a-z0-9-]+)/g)) {
      assert.ok(known.has(m[1]), `codicon ID 不存在：codicon-${m[1]}`);
    }
  }
});

test('0.2.16 CSP：样式/脚本外提，script 仅 nonce，资源经 asWebviewUri', async () => {
  const { fillWebviewTemplate } = await import('../../src/controllers/html.ts');
  const fake = {
    asWebviewUri: (u: unknown) => ({ toString: () => `webview://test/${String((u as { path?: string }).path ?? u)}` }),
    cspSource: 'https://csp.test',
  } as never;
  for (const name of ['panel', 'sidebar'] as const) {
    const out = fillWebviewTemplate(fake, stub.Uri.file(repoRoot) as never,
      fs.readFileSync(path.join(uiDir, `${name}.html`), 'utf8'), name);
    assert.ok(!out.includes('{{'), name + ' 模板占位符未全部替换');
    const csp = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(out)?.[1] ?? '';
    assert.match(csp, /script-src 'nonce-[^']+'/, name + ' script-src 应仅允许 nonce');
    assert.ok(!/script-src[^;]*unsafe-inline/.test(csp), name + ' script-src 不应含 unsafe-inline');
    assert.match(csp, /font-src https:\/\/csp\.test/, name + ' 需放行 codicon 字体源');
    assert.match(csp, /style-src https:\/\/csp\.test/, name + ' 需放行外部样式源');
    assert.ok(!/<style[\s>]/i.test(out), name + ' 不应有内联 <style>');
    assert.ok(!/<script(?![^>]*nonce=)[\s>]/i.test(out), name + ' 不应有未带 nonce 的 <script>');
    assert.match(out, new RegExp(`${name}\\.(css|js)`), name + ' 样式/脚本应为外部文件');
  }
  // 侧栏完全无内联 style；主面板仅保留 JS 渲染的数据型宽度（style-src-attr），<style> 块仍需 CSP 源
  const sidebarHtml = fs.readFileSync(path.join(uiDir, 'sidebar.html'), 'utf8');
  assert.ok(!/style="/.test(sidebarHtml), 'sidebar.html 不应有内联 style 属性');
  const panelCsp = /Content-Security-Policy" content="([^"]*)"/.exec(fs.readFileSync(path.join(uiDir, 'panel.html'), 'utf8'))?.[1] ?? '';
  assert.match(panelCsp, /style-src \{\{CSP_SOURCE\}\}; style-src-attr 'unsafe-inline';/,
    '主面板 style-src 不应整体放开 unsafe-inline');
});

test('0.2.16 原生贡献点：命令图标用 codicon，主题/字体变化联动重绘', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
    contributes: { commands: Array<{ command: string; icon?: unknown }>; viewsContainers?: { activitybar?: Array<{ icon?: string }> } };
  };
  const withIcon = pkg.contributes.commands.filter((c) => c.icon);
  assert.ok(withIcon.length >= 2, '过滤 / 清除过滤命令应带图标');
  for (const c of withIcon) {
    assert.equal(typeof c.icon, 'string', c.command + ' 图标应为 ThemeIcon 语法');
    assert.match(String(c.icon), /^\$\([a-z0-9-]+\)$/, c.command + ' 图标应为 $(codicon-id)');
  }
  // 活动栏容器图标是 VS Code 要求的文件路径（不支持 codicon），必须保留为单色 SVG 资源
  const container = pkg.contributes.viewsContainers?.activitybar?.[0]?.icon ?? '';
  assert.match(container, /\.svg$/, '活动栏容器图标需为 SVG 文件');
  for (const removed of ['resources/filter.svg', 'resources/clear-filter.svg']) {
    assert.ok(!fs.existsSync(path.join(repoRoot, removed)), '自绘命令图标应删除：' + removed);
  }
  const extSrc = fs.readFileSync(path.join(repoRoot, 'src', 'extension.ts'), 'utf8');
  assert.ok(extSrc.includes("onDidChangeConfiguration"), '应监听配置变化');
  assert.ok(extSrc.includes("affectsConfiguration('workbench.colorTheme')"), '应监听 workbench.colorTheme');
  assert.ok(extSrc.includes("affectsConfiguration('editor.fontFamily')"), '应监听字体设置');
});

/* ── 0.2.18 中英文自适应 + 手动切换语言 ───────────────────── */

test('0.2.18 en 偏好：init 下发 language=en，Webview 整体切到英文', async () => {
  setupFixtures();
  stub.resetStub({ roots: [wsRoot] });
  const ctx = {
    subscriptions: [] as Array<{ dispose(): void }>,
    extensionUri: stub.Uri.file(repoRoot),
    extensionPath: repoRoot,
    asAbsolutePath: (p: string) => path.join(repoRoot, p),
    globalState: { get: () => 'en', update: async () => {} },
    workspaceState: { get: () => undefined, update: async () => {} },
    storagePath: path.join(wsRoot, '.storage'),
    extensionMode: 1,
  };
  const controller = new PanelController(ctx as never);
  await controller.commandOpenPanel();
  const html = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'panel.html'), 'utf8')
    .replace(/\{\{[A-Z_]+\}\}/g, '');
  const ui = await createUi(html, (m) => stub.uiToHost(m));
  stub.stubState.uiDeliver = (m) => {
    const w = ui.win as unknown as { MessageEvent: typeof MessageEvent; dispatchEvent: (e: Event) => void; };
    w.dispatchEvent(new w.MessageEvent('message', { data: m }));
  };
  ui.boot();
  await until(() => stub.stubState.hostMessages.some((m) => m.type === 'init'), '宿主下发 init');
  await until(
    () => ui.q('[data-action="import"] .btn-label')?.textContent === 'Import',
    '工具栏按钮已翻译为英文',
  );
  assert.equal(ui.q('#plug-title')?.textContent, 'Batch Replace for JSON & YAML', '标题块取宿主下发 DISPLAY_NAME');
  assert.equal(ui.q('#h-instructions [data-i18n]')?.textContent, 'Command that writes the changes', '区块标题应翻译');
  assert.equal(ui.q('#tab-structured')?.textContent, 'Structured edit', '模式标签应翻译');
  const init = stub.stubState.hostMessages.find((m) => m.type === 'init') as
    | { payload?: { language?: string; locale?: string } }
    | undefined;
  assert.equal(init?.payload?.language, 'en', 'init payload 应携带 language=en');
  assert.equal(init?.payload?.locale, 'en', 'init payload 应携带 locale=en');
});

test('0.2.18 setLocale：设置浮层切换 English → 持久化 + 重发 init + 界面即时切英文', async (t) => {
  setupFixtures();
  stub.resetStub({ roots: [wsRoot] });
  const saved: Array<unknown> = [];
  const ctx = {
    subscriptions: [] as Array<{ dispose(): void }>,
    extensionUri: stub.Uri.file(repoRoot),
    extensionPath: repoRoot,
    asAbsolutePath: (p: string) => path.join(repoRoot, p),
    globalState: { get: () => undefined, update: async (_k: string, v: unknown) => { saved.push(v); } },
    workspaceState: { get: () => undefined, update: async () => {} },
    storagePath: path.join(wsRoot, '.storage'),
    extensionMode: 1,
  };
  const controller = new PanelController(ctx as never);
  await controller.commandOpenPanel();
  const html = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'panel.html'), 'utf8')
    .replace(/\{\{[A-Z_]+\}\}/g, '');
  const ui = await createUi(html, (m) => stub.uiToHost(m));
  stub.stubState.uiDeliver = (m) => {
    const w = ui.win as unknown as { MessageEvent: typeof MessageEvent; dispatchEvent: (e: Event) => void; };
    w.dispatchEvent(new w.MessageEvent('message', { data: m }));
  };
  ui.boot();
  await until(() => stub.stubState.hostMessages.some((m) => m.type === 'init'), '宿主下发 init');
  assert.equal(ui.q('[data-action="import"] .btn-label')?.textContent, '导入', '默认中文');

  // 打开设置浮层 → 点击 English 按钮
  ui.click('[data-action="settings"]');
  await until(() => !!ui.q('#settings-modal:not([hidden]) .lang-btn'), '设置浮层含语言按钮');
  ui.click('[data-action="set-locale"][data-locale="en"]');
  await until(() => ui.q('[data-action="import"] .btn-label')?.textContent === 'Import', '切换后界面变英文');
  await until(
    () => saved.includes('en'),
    'globalState.update 应持久化 en',
  );
  const inits = stub.stubState.hostMessages.filter((m) => m.type === 'init') as
    Array<{ payload?: { language?: string; locale?: string } }>;
  assert.equal(inits.length >= 2, true, '切换后应重发 init');
  assert.equal(inits[inits.length - 1]?.payload?.language, 'en', '重发的 init 应携带 language=en');
  // 切回中文
  ui.click('[data-action="set-locale"][data-locale="zh"]');
  await until(() => ui.q('[data-action="import"] .btn-label')?.textContent === '导入', '切回中文即时生效');
});
