/** WebviewPanel / WebviewView 的 HTML 装配（§8.7 / protocol.ts 资源契约）。 */

import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { DISPLAY_NAME } from './types.ts';

/**
 * 面板选项：一次 Ctrl+Z 全撤依赖 applyEdit；retainContextWhenHidden 保住扫描中间态。
 * localResourceRoots 收窄到 dist/ui：Webview 只能加载该目录下经 asWebviewUri 转换的资源。
 */
export function createPanel(extensionUri?: vscode.Uri): vscode.WebviewPanel {
  return vscode.window.createWebviewPanel(
    'batchReplace.panel',
    DISPLAY_NAME,
    { viewColumn: vscode.ViewColumn.One, preserveFocus: false },
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      ...(extensionUri ? { localResourceRoots: webviewResourceRoots(extensionUri) } : {}),
    },
  );
}

/** Webview 可加载的本地资源根：仅 dist/ui（样式、脚本、codicon 字体都在这里）。 */
export function webviewResourceRoots(extensionUri: vscode.Uri): vscode.Uri[] {
  return [vscode.Uri.joinPath(extensionUri, 'dist/ui')];
}

/**
 * 读取 <extensionUri>/dist/ui/<name>.html 并填充占位符（panel.html / sidebar.html 共用）。
 * - {{TITLE}}       面板显示名
 * - {{NONCE}}       每次加载重新生成（crypto.randomBytes(16).toString('base64')）
 * - {{CSP_SOURCE}}  webview.cspSource
 * - {{CSS_URI}} / {{JS_URI}} / {{CODICON_CSS_URI}}  全部经 webview.asWebviewUri 转换
 * 内联 <style> / <script> 不走模板：样式与脚本必须是外部文件并用 nonce 加载（CSP）。
 */
export async function buildWebviewHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
  name: 'panel' | 'sidebar',
): Promise<string> {
  const fileUri = vscode.Uri.joinPath(extensionUri, 'dist/ui', `${name}.html`);
  const bytes = await vscode.workspace.fs.readFile(fileUri);
  const template = new TextDecoder('utf-8').decode(bytes);
  // 0.2.25 反馈：同版本重装后资源 URI 不变，webview service worker 会回放缓存的旧 JS/CSS
  // （「只显示规则加了没反应」的根因——旧脚本里没有新面板的事件监听）。
  // 资源地址追加 ?v=<mtime>：重装 / 重建后文件 mtime 变化 → URI 变化 → 强制重新拉取。
  const ver = await assetVersion(extensionUri, [`${name}.js`, `${name}.css`, 'codicon.css']);
  return fillWebviewTemplate(webview, extensionUri, template, name, ver);
}

/** 资源指纹：各文件 mtime 拼接（个别读不到时回退 size，再不行 0）。 */
async function assetVersion(extensionUri: vscode.Uri, files: string[]): Promise<string> {
  const parts: string[] = [];
  for (const f of files) {
    try {
      const st = await vscode.workspace.fs.stat(vscode.Uri.joinPath(extensionUri, 'dist/ui', f));
      parts.push(String(st.mtime ?? st.size ?? 0));
    } catch {
      parts.push('0');
    }
  }
  return parts.join('-');
}

/** 主面板 HTML（既有调用入口）。 */
export function buildHtml(webview: vscode.Webview, extensionUri: vscode.Uri): Promise<string> {
  return buildWebviewHtml(webview, extensionUri, 'panel');
}

/** 纯函数：把模板占位符替换为本次加载的资源地址与 nonce（侧栏冒烟测试直接调用）。 */
export function fillWebviewTemplate(
  webview: Pick<vscode.Webview, 'asWebviewUri' | 'cspSource'>,
  extensionUri: vscode.Uri,
  template: string,
  name: 'panel' | 'sidebar',
  ver = '',
): string {
  const nonce = randomBytes(16).toString('base64');
  const uri = (file: string): string => {
    const u = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist/ui', file)).toString();
    return ver ? `${u}${u.includes('?') ? '&' : '?'}v=${ver}` : u;
  };
  return template
    .replace(/\{\{TITLE\}\}/g, DISPLAY_NAME)
    .replace(/\{\{NONCE\}\}/g, nonce)
    .replace(/\{\{CSP_SOURCE\}\}/g, webview.cspSource)
    .replace(/\{\{CSS_URI\}\}/g, uri(`${name}.css`))
    .replace(/\{\{JS_URI\}\}/g, uri(`${name}.js`))
    .replace(/\{\{CODICON_CSS_URI\}\}/g, uri('codicon.css'));
}
