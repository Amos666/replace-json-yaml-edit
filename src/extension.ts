/**
 * VS Code 扩展入口：注册附录 B 的命令，宿主逻辑全部委托 PanelController。
 * 0.2.7 U0：提供编辑器 Tab 面板 + 原生侧栏 TreeView（唯一文件选择器）。
 *
 * TreeView 是 UI 薄壳：数据来自 controller 的现有 state，勾选/菜单/根目录
 * 全走 controller 的公共 API（复用既有消息语义），不引入后端能力。
 */

import * as vscode from 'vscode';
import { PanelController } from './controllers/controller.ts';
import { FileTreeProvider, type FileTreeNode } from './controllers/treeView.ts';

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

  /* ── 0.2.7 U0：原生侧栏 TreeView ───────────────────────────── */
  const provider = new FileTreeProvider(controller);
  const treeView = vscode.window.createTreeView('structeditFiles', {
    treeDataProvider: provider,
    canSelectMany: true,
    showCollapseAll: true,
  });
  context.subscriptions.push(treeView);
  // 原型侧栏：side-scope 摘要写入 description，side-note 注脚写入 message
  controller.setTreeRefresh(() => {
    provider.refresh();
    treeView.description = provider.getScopeDescription();
    treeView.message = provider.getFooterNote();
  });

  // 勾选变化 → 复用 controller.sidebarSelect / sidebarSelectFolder（走既有 onSelect 语义）
  context.subscriptions.push(treeView.onDidChangeCheckboxState((e) => {
    for (const [node, state] of e.items) {
      const checked = state === vscode.TreeItemCheckboxState.Checked;
      if (node.kind === 'dir') controller.sidebarSelectFolder(node.path, checked);
      else controller.sidebarSelect(
        controller.getSidebarFlat().find((f) => f.path === node.path)?.uri ?? node.path,
        checked,
      );
    }
  }));

  // 单击文件行 → Webview 切换 Diff（focusDiff 仅 UI 导航）
  context.subscriptions.push(treeView.onDidChangeSelection((e) => {
    const node = e.selection[0] as FileTreeNode | undefined;
    if (node && node.kind === 'file') {
      const uri = controller.getSidebarFlat().find((f) => f.path === node.path)?.uri;
      if (uri) controller.sidebarFocusFile(uri);
    }
  }));

  // 文件夹菜单 / 文件菜单：命令参数由 view/item/context 传入节点
  context.subscriptions.push(vscode.commands.registerCommand('structedit.folderSelect',
    safe((node?: FileTreeNode) => { if (node?.kind === 'dir') controller.sidebarSelectFolder(node.path, true); })));
  context.subscriptions.push(vscode.commands.registerCommand('structedit.folderDeselect',
    safe((node?: FileTreeNode) => { if (node?.kind === 'dir') controller.sidebarSelectFolder(node.path, false); })));
  context.subscriptions.push(vscode.commands.registerCommand('structedit.treeOpenFile',
    safe((node?: FileTreeNode) => {
      if (!node) return;
      void vscode.commands.executeCommand('structedit.openPanel');
      const uri = controller.getSidebarFlat().find((f) => f.path === node.path)?.uri;
      if (uri) controller.sidebarFocusFile(uri);
    })));
  context.subscriptions.push(vscode.commands.registerCommand('structedit.treeCopyPath',
    safe((node?: FileTreeNode) => {
      if (node) void vscode.env.clipboard.writeText(node.path);
    })));
}

export function deactivate(): void {}
