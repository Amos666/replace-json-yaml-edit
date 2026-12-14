/**
 * 0.2.7 U0：原生侧栏 TreeView 的 TreeDataProvider —— UI 薄壳，无后端能力。
 *
 * 数据源完全来自 PanelController 暴露的现有 state.tree / state.flat：
 *   - checkbox 勾选态读 TreeNode.checked（'mixed' → Indeterminate）
 *   - 行尾命中数用 TreeNode.changeCount 写进 description
 *   - 侧栏交互（勾选/文件夹菜单/根目录/刷新）全部委托 controller 的公共 API，
 *     这些 API 内部复用既有 onSelect / onSelectFolder / onPickDirectory / doScan，
 *     不新增任何后端消息（符合 docs/minimax-融合分析.md §7）。
 */

import * as vscode from 'vscode';
import type { TreeNode } from '../shared/protocol.ts';
import type { PanelController } from './controller.ts';

/** TreeView 元素 = 现有 TreeNode（原样携带 path/name/kind/checked/...）。 */
export type FileTreeNode = TreeNode;

function themeIconFor(node: TreeNode): vscode.ThemeIcon {
  if (node.kind === 'dir') return new vscode.ThemeIcon('folder');
  const ext = (node.ext || '').toLowerCase();
  if (ext === 'json' || ext === 'jsonc') return new vscode.ThemeIcon('bracket-dot');
  if (ext === 'yaml' || ext === 'yml') return new vscode.ThemeIcon('symbol-string');
  return new vscode.ThemeIcon('file');
}

// VS Code 1.85 的 TreeItemCheckboxState 只有 Checked/Unchecked（Indeterminate 是 1.86+）。
// 半选态降级为 Unchecked，靠 description 的 `已选/总数` 与 tooltip 说明，数据语义不丢。
function checkboxOf(checked: boolean | 'mixed'): vscode.TreeItemCheckboxState {
  return checked === true
    ? vscode.TreeItemCheckboxState.Checked
    : vscode.TreeItemCheckboxState.Unchecked;
}

export class FileTreeProvider implements vscode.TreeDataProvider<FileTreeNode> {
  private readonly emitter = new vscode.EventEmitter<FileTreeNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private readonly controller: PanelController) {}

  refresh(): void {
    this.emitter.fire(undefined);
  }

  /** 0.2.10：原型 side-scope 摘要 + side-note 注脚，由 extension 写入 TreeView。 */
  getScopeDescription(): string {
    return this.controller.getSidebarScopeText();
  }
  getFooterNote(): string {
    return '文件夹勾选含子目录 · 筛选不移除已选 · 行尾「N 处」为预览命中数';
  }

  getTreeItem(node: FileTreeNode): vscode.TreeItem {
    const item = new vscode.TreeItem(node.name,
      node.kind === 'dir'
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.None);
    item.contextValue = node.kind; // 'folder' | 'file'（供 menus.view/item/context 的 when）
    item.iconPath = themeIconFor(node);
    item.checkboxState = checkboxOf(node.checked);
    item.tooltip = node.path + (node.reason ? ` — ${node.reason}` : '');
    if (node.kind === 'file') {
      item.description = node.changeCount > 0
        ? `${node.changeCount} 处`
        : (node.reason ? '失败' : '');
    } else {
      const descendants = this.controller.getSidebarFlat()
        .filter((f) => f.path.indexOf(node.path + '/') === 0);
      const total = descendants.length;
      const sel = descendants.filter((f) => f.checked).length;
      item.description = total ? `${sel}/${total}` : '';
    }
    if (!node.applicable) {
      item.iconPath = new vscode.ThemeIcon('file', new vscode.ThemeColor('disabledForeground'));
    }
    return item;
  }

  getChildren(node?: FileTreeNode): FileTreeNode[] {
    if (!node) return this.controller.getSidebarNodes();
    return node.children ?? [];
  }
}
