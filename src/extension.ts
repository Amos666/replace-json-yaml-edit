/**
 * VS Code 扩展入口：注册附录 B 的命令，宿主逻辑全部委托 PanelController。
 * 0.2.7 U0：提供编辑器 Tab 面板 + 原生侧栏 TreeView（唯一文件选择器）。
 *
 * TreeView 是 UI 薄壳：数据来自 controller 的现有 state，勾选/菜单/根目录
 * 全走 controller 的公共 API（复用既有消息语义），不引入后端能力。
 */

import * as vscode from 'vscode';
import { PanelController } from './controllers/controller.ts';
import { SidebarViewProvider } from './controllers/sidebarView.ts';

export function activate(context: vscode.ExtensionContext): void {
  const controller = new PanelController(context);

  // 所有命令统一 try/catch：错误以 {type:'error'} 回发 Webview，不静默吞掉（§9）。
  const safe = (fn: () => void | Promise<void>): (() => Promise<void>) => async () => {
    try {
      await fn();
    } catch (e) {
      controller.postError(e);
    }
  };

  const commands: Array<[string, () => void | Promise<void>]> = [
    ['structedit.openPanel', () => controller.commandOpenPanelAndTree()],
    ['structedit.useCursorPath', () => controller.commandUseCursorPath()],
    ['structedit.useSelectionAsPattern', () => controller.commandUseSelectionAsPattern()],
    ['structedit.applyFile', () => controller.commandApplyFile()],
    ['structedit.showReport', () => controller.commandShowReport()],
    ['structedit.selectAllMatches', () => controller.commandSelectAllMatches()],
    ['structedit.sequentialReview', () => controller.commandSequentialReview()],
    ['structedit.undoLast', () => controller.commandUndoLast()],
    // 0.2.7 U0：侧栏 TreeView 命令
    ['structedit.setRoot', () => controller.sidebarChooseRoot()],
    ['structedit.resetRoot', () => controller.sidebarResetRoot()],
    ['structedit.refreshTree', () => controller.sidebarRefresh()],
    ['structedit.clearAll', () => controller.sidebarClearAll()],
    // 0.2.10：TreeView 过滤条件框（原型侧栏过滤入口）
    ['structedit.filterFiles', () => {
      // 打开过滤框时，保证 edit 区 webview 也一并打开
      void vscode.commands.executeCommand('structedit.openPanel');
      const cur = controller.getSidebarFilterText();
      return vscode.window.showInputBox({
        title: '批量修改 · 文件过滤条件',
        prompt: '路径 / 扩展名 / 关键词，空格分隔；! 排除。例：conf *.yaml !legacy',
        placeHolder: '如 conf *.yaml !legacy',
        value: cur,
      }).then((raw) => {
        if (raw !== undefined) {
          controller.sidebarSetFilter(raw);
          void vscode.commands.executeCommand('setContext', 'structedit.hasFilter', !!raw.trim());
        }
      });
    }],
    ['structedit.clearFilter', () => {
      controller.sidebarSetFilter('');
      void vscode.commands.executeCommand('setContext', 'structedit.hasFilter', false);
    }],
  ];

  for (const [id, handler] of commands) {
    context.subscriptions.push(vscode.commands.registerCommand(id, safe(handler)));
  }

  /* ── 0.2.11：原型侧栏 WebviewView（直接按 prototype/sidebar 的 HTML/CSS 渲染） ──
   * 原生 TreeView 承载不了原型里的根目录下拉条 / 行内过滤框 / 自定义复选框 / 注脚，
   * 旧版只改了 description / message（视觉上等于没改）。改为 WebviewView 后侧栏即原型 HTML。
   */
  const sidebar = new SidebarViewProvider(controller);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('structeditFiles', sidebar, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );
  controller.setTreeRefresh(() => sidebar.refresh());

  // 侧栏命令（菜单由 WebviewView 内部的 HTML 实现，这些命令仍兼容旧调用入口）
  context.subscriptions.push(vscode.commands.registerCommand('structedit.folderSelect',
    safe(() => { /* 由侧栏 HTML 内部处理 */ })));
  context.subscriptions.push(vscode.commands.registerCommand('structedit.folderDeselect',
    safe(() => { /* 由侧栏 HTML 内部处理 */ })));
  context.subscriptions.push(vscode.commands.registerCommand('structedit.treeOpenFile',
    safe(() => { void vscode.commands.executeCommand('structedit.openPanel'); })));
  context.subscriptions.push(vscode.commands.registerCommand('structedit.treeCopyPath',
    safe(() => { /* 由侧栏 HTML 内部处理 */ })));
}

export function deactivate(): void {}
