/* core/api.js —— 与 VS Code Webview API 的唯一接触点。
 * 只做「取 API + 发消息」；不含视图或业务逻辑。
 * 本文件是 Webview 侧唯一的全局副作用来源（acquireVsCodeApi 只允许调用一次）。 */
export const vscode = acquireVsCodeApi();

export function post(msg) { vscode.postMessage(msg); }
