/* main.js —— Webview 入口（唯一装配点）。
 *
 * 分层：
 *   core/    纯逻辑与状态，无 DOM 结构知识
 *   views/   纯渲染，读状态产出 HTML
 *   ui/      交互与宿主消息
 *   main.js  只做装配与启动，不含业务逻辑
 */
import { post } from './core/api.js';
import {
  onInit, onTree, onState, onPreview, onReview, onReport, onUndoState, onError, onFocusDiff,
} from './ui/host.js';
import { onFileContent } from './views/shell.js';
import {
  onClick, onInput, onChange, onFocusIn, onKeyDown, onDblClick,
} from './ui/events.js';

// 宿主 → 前端：所有消息在此登记，ui/host.js 负责翻译成状态更新。
window.addEventListener('message', function (e) {
  const m = e.data; if (!m || !m.type) return;
  switch (m.type) {
    case 'init': onInit(m.payload); break;
    case 'tree': onTree(m.payload); break;
    case 'state': onState(m.payload); break;
    case 'preview': onPreview(m.payload); break;
    case 'review': onReview(m.payload); break;
    case 'report': onReport(m.payload); break;
    case 'error': onError(m.payload); break;
    case 'fileContent': onFileContent(m.payload); break;
    case 'undoState': onUndoState(m.payload); break;
    case 'focusDiff': onFocusDiff(m.payload); break;
  }
});

document.addEventListener('click', onClick);
document.addEventListener('dblclick', onDblClick);
document.addEventListener('input', onInput);
document.addEventListener('change', onChange);
document.addEventListener('focusin', onFocusIn);
window.addEventListener('keydown', onKeyDown);

// 0.2.7 P0：单页模式（侧栏 TreeView 为唯一文件选择器，Webview 三段同屏）。
// 测试可通过 body[data-step-mode='wizard'] 保留旧三步流程以验证历史行为。
if (document.body.getAttribute('data-step-mode') !== 'wizard') {
  document.body.classList.add('single-page');
}

// 首屏：通知宿主已就绪，等待 init 下发全部初始状态
post({ type: 'ready' });
