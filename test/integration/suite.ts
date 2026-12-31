/**
 * §10.5 集成测试：在真实 VS Code Extension Host 内执行。
 * 由 test/integration/run.cjs 通过 --extensionTestsPath 加载，导出 run()。
 * 无 mocha：任一用例抛错即 runTests 返回非 0。
 */

import * as vscode from 'vscode';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { planFile, planSession } from '../../src/core/index.ts';
import { applyChanges, restoreSnapshot } from '../../src/controllers/apply.ts';
import { hashText } from '../../src/controllers/scan.ts';
import { createInitialState } from '../../src/controllers/state.ts';
import type { HostConfig, HostState } from '../../src/controllers/types.ts';
import type { Instruction } from '../../src/core/types.ts';

const delay = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

interface Case {
  name: string;
  fn: () => Promise<void>;
}
const cases: Case[] = [];
function test(name: string, fn: () => Promise<void>): void {
  cases.push({ name, fn });
}

function root(): vscode.Uri {
  const folder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(folder, 'no workspace folder opened');
  return folder.uri;
}

async function readText(rel: string): Promise<string> {
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(root(), rel));
  return doc.getText();
}

function extension(): vscode.Extension<unknown> {
  const ext = vscode.extensions.all.find(e => e.packageJSON?.name === 'replace-json-yaml-edit');
  assert.ok(ext, 'extension not loaded in Extension Host');
  return ext;
}

const TARGETS = ['config/app.json', 'config/app.yaml', 'scripts/deploy.sh', 'docs/readme.md'];

interface FindFilesCall {
  include: unknown;
  maxResults: unknown;
}

/** 拦截 workspace.findFiles，记录每次调用的 include 与上限，用于断言扫描范围。 */
async function spyFindFiles<T>(fn: (calls: FindFilesCall[]) => Promise<T>): Promise<T> {
  type AnyFn = (...args: unknown[]) => unknown;
  const ws = vscode.workspace as unknown as { findFiles: AnyFn };
  const original = ws.findFiles.bind(vscode.workspace) as AnyFn;
  const calls: FindFilesCall[] = [];
  ws.findFiles = (...args: unknown[]): unknown => {
    calls.push({ include: args[0], maxResults: args[2] });
    return original(...args);
  };
  try {
    return await fn(calls);
  } finally {
    ws.findFiles = original;
  }
}

/** §10.5 混合会话指令：YAML set + JSON set + sed custom + sed all deleteLine */
function mixedInstructions(): Instruction[] {
  return [
    { id: 'y', enabled: true, engine: 'structured', fileScope: { mode: 'structured' }, kind: 'set', path: '$.image', value: 'new:v2', valueType: 'string' },
    { id: 'j', enabled: true, engine: 'structured', fileScope: { mode: 'structured' }, kind: 'set', path: '$.version', value: '2', valueType: 'string' },
    { id: 's1', enabled: true, engine: 'text', fileScope: { mode: 'custom', include: ['sh', 'md'] }, textOp: 'replace', pattern: 'old:v1', replacement: 'new:v2', flags: 'g' },
    { id: 's2', enabled: true, engine: 'text', fileScope: { mode: 'all' }, textOp: 'deleteLine', pattern: '^\\s*#\\s*TODO', flags: '' },
  ];
}

test('扩展激活并注册全部命令（编辑器面板 + 0.2.7 原生侧栏 TreeView）', async () => {
  const ext = extension();
  await ext.activate();
  const registered = await vscode.commands.getCommands(true);
  for (const id of [
    'structedit.openPanel',
    'structedit.useCursorPath', 'structedit.useSelectionAsPattern',
    'structedit.applyFile', 'structedit.showReport', 'structedit.selectAllMatches',
    'structedit.sequentialReview', 'structedit.undoLast',
    // 0.2.7 U0：侧栏命令
    'structedit.setRoot', 'structedit.resetRoot', 'structedit.refreshTree',
    'structedit.folderSelect', 'structedit.folderDeselect',
    'structedit.treeOpenFile', 'structedit.treeCopyPath',
  ]) {
    assert.ok(registered.includes(id), `command not registered: ${id}`);
  }
  // 0.2.7：侧栏已恢复，viewsContainers/views 已在 package.json 声明
  const pkg = JSON.parse(require('node:fs').readFileSync(
    require('node:path').join(ext.extensionUri.fsPath, 'package.json'), 'utf8'));
  assert.ok(pkg.contributes.viewsContainers?.activitybar?.some((v: any) => v.id === 'structedit'),
    '应声明活动栏图标容器');
  assert.ok(pkg.contributes.views?.structedit?.some((v: any) => v.id === 'structeditFiles'),
    '应声明侧栏 TreeView');
});

test('Webview 资源随包分发；首开异步扫描项目根目录一次', async () => {
  const ext = extension();
  for (const rel of [
    'dist/ui/panel.html', 'dist/ui/panel.css', 'dist/ui/panel.js',
    'dist/ui/codicon.css', 'dist/ui/codicon.ttf',
    // 0.2.16：侧栏 WebviewView 的样式 / 脚本外提为独立文件，随包分发
    'dist/ui/sidebar.html', 'dist/ui/sidebar.css', 'dist/ui/sidebar.js',
  ]) {
    await vscode.workspace.fs.stat(vscode.Uri.joinPath(ext.extensionUri, rel));
  }

  // 0.2.1：首开未自选目录时，异步后台扫描当前项目根目录恰好一次；
  // 无指令时只 findFiles 建树、不读盘（runScan 的 applicableFor 为空路径）。
  await spyFindFiles(async (calls) => {
    await vscode.commands.executeCommand('structedit.openPanel');
    await delay(2000);
    assert.equal(calls.length, 1, `首开应只自动扫描一次，实际 ${calls.length} 次：${JSON.stringify(calls)}`);
    assert.equal(typeof calls[0].include, 'string');
  });
});

test('有启用指令时 findFiles 按 fileScope 收窄且遵守 maxFiles', async () => {
  await spyFindFiles(async (calls) => {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(root(), 'config/app.json'));
    const editor = await vscode.window.showTextDocument(doc);
    const line = 1; // "version": "1"
    const idx = doc.lineAt(line).text.indexOf('version');
    assert.ok(idx >= 0, 'fixture config/app.json missing version key');
    editor.selection = new vscode.Selection(line, idx, line, idx + 'version'.length);

    // useCursorPath 会 await 客户端 ready；5s 未就绪直接失败，避免用例无限挂起。
    await Promise.race([
      vscode.commands.executeCommand('structedit.useCursorPath'),
      delay(5000).then(() => { throw new Error('useCursorPath 超时：Webview 未就绪'); }),
    ]);
    await delay(2000);

    assert.ok(calls.length >= 1, '加入指令后应触发一次 findFiles');
    const last = calls[calls.length - 1];
    assert.equal(typeof last.include, 'string');
    assert.notEqual(last.include, '**/*', `include 未按 fileScope 收窄：${String(last.include)}`);
    assert.ok(String(last.include).includes('json'), `include 应包含 json：${String(last.include)}`);
    assert.equal(last.maxResults, 5000, 'maxFiles 默认值应为 5000');
  });
});

test('0.2.7 恢复侧栏图标；主/备快捷键仍启动编辑器面板', async () => {
  const ext = extension();
  const pkgUri = vscode.Uri.joinPath(ext.extensionUri, 'package.json');
  const pkg = JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(pkgUri))) as {
    contributes?: {
      viewsContainers?: unknown;
      views?: unknown;
      menus?: Record<string, unknown>;
      keybindings?: Array<{ command: string; key: string; when?: string }>;
      configuration?: { properties?: Record<string, unknown> };
    };
  };
  assert.ok(pkg.contributes?.viewsContainers, '应声明 activitybar 容器');
  assert.ok(pkg.contributes?.views, '应声明侧栏 TreeView');
  // 0.2.15：侧栏标题栏右侧按钮已按需求删除 —— view/title 菜单不应存在；
  // 过滤/换根目录/刷新/清空等操作由侧栏 webview 内的下拉与行内菜单提供
  assert.ok(!pkg.contributes?.menus?.['view/title'], '0.2.15 后不应再有 view/title 菜单（标题栏按钮已删除）');
  const kbs = pkg.contributes?.keybindings ?? [];
  assert.equal(kbs.length, 3, `快捷键应为主键 + 备用键 + 一键回退，实际 ${kbs.length} 个`);
  assert.equal(kbs[0].command, 'structedit.openPanel');
  assert.equal(kbs[0].key, 'ctrl+alt+b');
  assert.equal(kbs[1].command, 'structedit.openPanel');
  assert.equal(kbs[1].key, 'ctrl+alt+shift+b');
  assert.equal(kbs[1].when, 'config.batchReplace.enableAltShortcut', '备用键应由设置项开关控制');
  assert.equal(kbs[2].command, 'structedit.undoLast');
  assert.equal(kbs[2].key, 'ctrl+alt+z');
  assert.ok(pkg.contributes?.configuration?.properties?.['batchReplace.enableAltShortcut'],
    '应声明备用键开关配置项，供用户在 settings.json 自定义');
  await vscode.commands.executeCommand('structedit.openPanel');
  await delay(400);
});

test('§10.5 多文件 WorkspaceEdit：git diff 仅目标行，一次 Ctrl+Z 全量逐字节还原', async () => {
  const before: Record<string, string> = {};
  for (const rel of TARGETS) before[rel] = await readText(rel);

  // 按 fileScope 为每种文件挑选适用指令（与宿主扫描同逻辑）
  const byFile: Record<string, Instruction[]> = {
    'config/app.json': [mixedInstructions()[1]],
    'config/app.yaml': [mixedInstructions()[0]],
    'scripts/deploy.sh': [mixedInstructions()[2]],
    'docs/readme.md': [mixedInstructions()[2], mixedInstructions()[3]],
  };

  const docs = new Map<string, vscode.TextDocument>();
  const we = new vscode.WorkspaceEdit();
  for (const rel of TARGETS) {
    const uri = vscode.Uri.joinPath(root(), rel);
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc);
    docs.set(rel, doc);
    const plan = planFile(doc.getText(), rel, byFile[rel]);
    assert.ok(plan.patches.length > 0, `${rel}: no patches produced`);
    const edits = plan.patches.map(p =>
      new vscode.TextEdit(
        new vscode.Range(doc.positionAt(p.start), doc.positionAt(p.end)),
        p.newText,
      ),
    );
    we.set(uri, edits);
  }
  assert.ok(await vscode.workspace.applyEdit(we), 'workspace.applyEdit failed');

  // 断言逐文件内容（最小补丁：未命中内容不动）
  assert.equal(await readText('config/app.json'), before['config/app.json'].replace('"version": "1"', '"version": "2"'));
  assert.equal(await readText('config/app.yaml'), before['config/app.yaml'].replace('old:v1', 'new:v2'));
  assert.equal(await readText('scripts/deploy.sh'), before['scripts/deploy.sh'].replace('old:v1', 'new:v2'));
  assert.equal(await readText('docs/readme.md'), 'new:v2\n');

  // 逐个显式保存，确保变更落到磁盘后再做 git diff 断言
  for (const [rel, doc] of docs) {
    assert.ok(await doc.save(), `${rel}: doc.save() failed`);
  }
  for (const rel of TARGETS) {
    const disk = readFileSync(vscode.Uri.joinPath(root(), rel).fsPath, 'utf8');
    assert.equal(disk, await readText(rel), `${rel}: disk content differs from in-memory`);
  }
  const cwd = root().fsPath;
  const diff = execFileSync('git', ['diff', '--unified=0'], { cwd, encoding: 'utf8' });
  assert.equal((diff.match(/^diff --git /gm) ?? []).length, TARGETS.length, 'unexpected files in git diff');
  assert.ok(diff.includes('"version": "2"'), 'JSON target line missing from diff');
  assert.ok(!diff.includes('"name": "demo"'), 'unrelated JSON line changed');

  // 一次撤销 = 一次 Ctrl+Z（§7.5）
  await vscode.commands.executeCommand('undo');
  await delay(500);
  for (const rel of TARGETS) {
    assert.equal(await readText(rel), before[rel], `${rel} not restored by single undo`);
  }
});

test('§10.5 补例：混合会话中结构化指令按扩展名选解析器，文本指令按 fileScope 命中', async () => {
  const files = TARGETS.map(rel => ({
    uri: rel,
    name: rel.split('/').pop() ?? rel,
    text: '' ,
  }));
  // 用磁盘原文，避免依赖上一用例的撤销状态
  for (const file of files) {
    file.text = await readText(file.uri);
  }
  const { plans, skipped } = planSession(files, mixedInstructions());
  assert.equal(plans.length, TARGETS.length, 'all four files should participate');
  assert.equal(skipped.length, 0, 'no cross-format parse failures expected');

  const byUri = new Map(plans.map(p => [p.uri, p]));
  const jsonPlan = byUri.get('config/app.json');
  const yamlPlan = byUri.get('config/app.yaml');
  assert.ok(jsonPlan && yamlPlan);
  // 0.2.19：宽松 set 缺失目标按 yq = 语义深创建 —— 两条结构化指令在 JSON/YAML 上各产 2 处补丁
  // （JSON 深创建 image、YAML 深创建 version；文本指令按 fileScope 命中不受影响）
  assert.equal(jsonPlan.patches.length, 2, 'JSON 文件应被 $.version（修改）+ $.image（深创建）改动');
  assert.equal(yamlPlan.patches.length, 2, 'YAML 文件应被 $.image（修改）+ $.version（深创建）改动');
});

test('§10.5 应用即全部保存 + 一键回退落盘还原（0.1.5）', async () => {
  const rel = `config/save-probe-${Date.now()}.yaml`;
  const uri = vscode.Uri.joinPath(root(), rel);
  const original = 'name: demo\nimage: old:v1\nconfig:\n  host: localhost\n  port: 8080\n';
  writeFileSync(uri.fsPath, original, 'utf8');

  const ins: Instruction[] = [
    { id: 'set', enabled: true, engine: 'structured', fileScope: { mode: 'structured' }, kind: 'set', path: '$.image', value: 'new:v2', valueType: 'string' },
    { id: 'del', enabled: true, engine: 'structured', fileScope: { mode: 'structured' }, kind: 'delete', path: '$.config' },
    { id: 'ins', enabled: true, engine: 'structured', fileScope: { mode: 'structured' }, kind: 'insert', path: '$.added', value: '42', valueType: 'number' },
  ];
  const plan = planFile(original, rel, ins);
  assert.equal(plan.patches.length, 3, `应有 3 处补丁，实际 ${plan.patches.length}`);

  const state: HostState = createInitialState();
  const uriStr = uri.toString();
  state.records.set(uriStr, {
    uri: uriStr, relPath: rel, name: rel.split('/').pop()!, ext: 'yaml',
    applicable: true, instructionCount: 3, changeCount: 3, checked: true,
    hitRanges: [], hash: hashText(original), patches: plan.patches,
    parseErrors: [], conflictIds: [], scanned: true,
  });
  const cfg: HostConfig = { maxMatches: 2000, maxFileSizeMB: 5, maxFiles: 5000, defaultExclude: [], includeOnly: [] };

  const result = await applyChanges(state, cfg, [uriStr]);
  assert.equal(result.appliedUris.length, 1, '应应用 1 个文件');
  assert.equal(result.saveFailures.length, 0, '不应有保存失败');

  // 关键：直接读磁盘，证明 apply 已保存（此前只改内存 buffer，用户必须逐个打开文件保存）
  const onDisk = readFileSync(uri.fsPath, 'utf8');
  assert.equal(onDisk, 'name: demo\nimage: new:v2\nadded: 42\n', '应用后磁盘应已写入全部三类变更');
  const doc = await vscode.workspace.openTextDocument(uri);
  assert.equal(doc.isDirty, false, '应用后文档不应仍是未保存状态');

  // 一键回退：整文件还原 + 立即保存
  const undo = await restoreSnapshot(result.snapshot);
  assert.equal(undo.restored.length, 1, '应还原 1 个文件');
  assert.equal(readFileSync(uri.fsPath, 'utf8'), original, '回退后磁盘内容应逐字节还原');
  assert.equal((await vscode.workspace.openTextDocument(uri)).isDirty, false, '回退后文档应已保存');
});

/** 0.2.5：apply 不应把被改文件打开到编辑区（fs.writeFile，不经 TextDocument）。 */
test('0.2.5 应用字节写入不在编辑区打开被改文件', async () => {
  const rel = `config/no-open-probe-${Date.now()}.json`;
  const uri = vscode.Uri.joinPath(root(), rel);
  const original = '{\n  "a": 1\n}\n';
  writeFileSync(uri.fsPath, original, 'utf8');

  const state: HostState = createInitialState();
  const uriStr = uri.toString();
  state.records.set(uriStr, {
    uri: uriStr, relPath: rel, name: rel.split('/').pop()!, ext: 'json',
    applicable: true, instructionCount: 1, changeCount: 1, checked: true,
    hitRanges: [], hash: hashText(original),
    patches: planFile(original, rel, [{ id: 's', enabled: true, engine: 'structured', kind: 'set', path: '$.a', value: '2', valueType: 'number', fileScope: { mode: 'structured' } }]).patches,
    parseErrors: [], conflictIds: [], scanned: true,
  });
  const cfg: HostConfig = { maxMatches: 2000, maxFileSizeMB: 5, maxFiles: 5000, defaultExclude: [], includeOnly: [] };

  const openedBefore = vscode.window.tabGroups.all.flatMap(g => g.tabs)
    .filter(t => (t.input as { uri?: vscode.Uri })?.uri?.toString() === uriStr).length;
  assert.equal(openedBefore, 0, '前置条件：目标文件本就未打开');

  const result = await applyChanges(state, cfg, [uriStr]);
  await delay(400);
  assert.equal(result.appliedUris.length, 1, '应应用 1 个文件');
  assert.equal(readFileSync(uri.fsPath, 'utf8'), '{\n  "a": 2\n}\n', '应字节写入落盘');

  const openedAfter = vscode.window.tabGroups.all.flatMap(g => g.tabs)
    .filter(t => (t.input as { uri?: vscode.Uri })?.uri?.toString() === uriStr).length;
  assert.equal(openedAfter, 0, '应用后被改文件不应出现在编辑区标签');
});

export async function run(): Promise<void> {
  const failures: string[] = [];
  for (const c of cases) {
    try {
      await c.fn();
      console.log(`PASS  ${c.name}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      failures.push(`${c.name}: ${msg}`);
      console.error(`FAIL  ${c.name}\n${e instanceof Error ? e.stack : e}`);
    }
  }
  console.log(`\nintegration: ${cases.length - failures.length}/${cases.length} passed`);
  if (failures.length) throw new Error(`integration failures:\n- ${failures.join('\n- ')}`);
}
