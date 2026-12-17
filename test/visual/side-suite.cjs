/**
 * 侧栏视觉核验套件：在 Extension Host 里打开侧栏 TreeView，与外部截图脚本握手。
 * 外部驱动（CDP）截图后写 ack.json，本套件收到才继续。
 */

const fs = require('node:fs');
const path = require('node:path');

const delay = ms => new Promise(r => setTimeout(r, ms));

async function waitAck(dir) {
  const ack = path.join(dir, 'ack.json');
  for (let i = 0; i < 400; i += 1) {
    if (fs.existsSync(ack)) {
      fs.unlinkSync(ack);
      return;
    }
    await delay(100);
  }
  throw new Error('screenshot ack timeout');
}

async function run() {
  const vscode = require('vscode');
  const dir = process.env.BATCH_REPLACE_VISUAL_DIR;
  if (!dir) throw new Error('BATCH_REPLACE_VISUAL_DIR not set');
  const write = state => fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
  const step = async state => {
    write(state);
    await delay(1500);
    await waitAck(dir);
  };

  await step({ phase: 'start' });

  // 显式激活并捕获异常（此前 activate() 报错只留在被截断的日志里）
  const ext = vscode.extensions.getExtension('ghemail.replace-json-yaml-edit');
  let error = null;
  try {
    await ext.activate();
  } catch (e) {
    error = String((e && e.stack) || e);
  }
  console.error('[side-suite] activate error:', error || '(none)');
  // 自检：加载的 dist 是不是当前构建（含侧栏下拉与 provider-first 标记）
  const fsMod = require('node:fs');
  const distPath = require('node:path').join(ext.extensionPath, 'dist', 'extension.js');
  const distCode = fsMod.existsSync(distPath) ? fsMod.readFileSync(distPath, 'utf8') : '(missing)';
  const cmds = (await vscode.commands.getCommands()).filter((c) => c.startsWith('structedit.'));
  await step({
    phase: 'activated',
    error,
    isActive: ext.isActive,
    manifestVersion: ext.packageJSON.version,
    distBytes: distCode.length,
    hasRegister: distCode.includes('registerWebviewViewProvider'),
    hasDdItems: distCode.includes('buildDdItems'),
    commands: cmds,
  });

  // 打开侧栏 TreeView（激活 structeditFiles 视图，联动右侧面板）
  await vscode.commands.executeCommand('structeditFiles.focus');
  await delay(3000);
  await step({ phase: 'sidebar' });

  // 保持 3 秒让外部驱动在 webview 里点开根目录下拉后截第二张
  await step({ phase: 'dropdown' });

  // 外部驱动在侧栏过滤框输入 bbb → 树只留 aaa/bbbb；随后清空
  await step({ phase: 'filter' });

  // 外部驱动双击 aaa/bbbb/xs1.yml → 结果预览区显示原始内容；再截图
  await step({ phase: 'preview-plain' });

  // 外部驱动在 EditView 添加字面量指令 old:v1 → new:v2 → 结果区切到修改前后对比
  await step({ phase: 'preview-diff' });

  await step({ phase: 'done' });
}

module.exports = { run };
