/* views/tags.js —— 可编辑标签（include/exclude）控件。
 * 纯视图：只产出 HTML 与读取标签数组；「改动后要通知谁」由调用方传入的 commit 决定。 */
import {
  esc,
  ic,
} from '../core/util';

export function tagEditor(key, list, placeholder) {
  return '<div class="tag-input">' +
    list.map(function (t, i) {
      return '<span class="tag">' + esc(t) +
        '<button type="button" class="tag-x" data-action="tag-del" data-key="' + esc(key) + '" data-index="' + i + '" aria-label="移除 ' + esc(t) + '">' + ic('close') + '</button></span>';
    }).join('') +
    '<input class="tag-new" type="text" data-tagkey="' + esc(key) + '" placeholder="' + esc(placeholder) + '" aria-label="' + esc(placeholder) + '，按回车确认">' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="tag-add" data-key="' + esc(key) + '" aria-label="添加">' + ic('add') + ' 添加</button>' +
    '</div>';
}

export function findTagInput(key) {
  const all = document.querySelectorAll('input[data-tagkey]');
  for (const i of all) if (i.getAttribute('data-tagkey') === key) return i;
  return null;
}
