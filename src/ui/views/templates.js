/* views/templates.js —— 指令模板弹框（0.2.24）。
 * 只渲染：清单由 core/templates.js 的状态函数给出；交互事件由 ui/events.js 委托处理。
 * 每个引擎显示自己的清单：内置「默认示例」在前（仅可载入），用户模板可载入/重命名/删除。
 */
import { S, curEngine } from '../core/state';

import { templatesFor, userTemplates } from '../core/templates';

import { el, esc, ic } from '../core/util';

import { t } from '../core/i18n';

export function showTemplates() {
  const body = el('tpl-body');
  if (!body) return;
  const eng = curEngine();
  const list = templatesFor(eng);
  let html = '<div class="tpl-list">';
  list.forEach(function (tp) {
    const editing = S.tplEditId === tp.id;
    html += '<div class="tpl-item' + (tp.builtin ? ' builtin' : '') + (editing ? ' editing' : '') + '">';
    if (editing) {
      html += '<input type="text" id="tpl-rename-input" value="' + esc(tp.name) + '" aria-label="' + t('模板名称') + '">' +
        '<span class="tpl-actions">' +
        '<button type="button" class="icon-btn" data-action="tpl-rename-ok" data-id="' + esc(tp.id) + '" aria-label="' + t('保存修改') + '" title="' + t('保存修改') + '">' + ic('check') + '</button>' +
        '</span>';
    } else {
      html += '<button type="button" class="tpl-name" data-action="tpl-load" data-id="' + esc(tp.id) + '" title="' + esc(tp.script) + '">' +
        ic(tp.builtin ? 'symbol-function' : 'file-code') +
        '<span class="tpl-label">' + esc(tp.name) + '</span>' +
        (tp.builtin ? '<span class="tpl-tag">' + t('默认示例') + '</span>' : '') +
        '</button>';
      if (!tp.builtin) {
        html += '<span class="tpl-actions">' +
          '<button type="button" class="icon-btn" data-action="tpl-overwrite" data-id="' + esc(tp.id) + '" aria-label="' + t('覆盖为当前指令') + '" title="' + t('覆盖为当前指令') + '">' + ic('save-as') + '</button>' +
          '<button type="button" class="icon-btn" data-action="tpl-rename" data-id="' + esc(tp.id) + '" aria-label="' + t('重命名') + '" title="' + t('重命名') + '">' + ic('pencil') + '</button>' +
          '<button type="button" class="icon-btn" data-action="tpl-delete" data-id="' + esc(tp.id) + '" aria-label="' + t('删除') + '" title="' + t('删除') + '">' + ic('trash') + '</button>' +
          '</span>';
      }
    }
    html += '</div>';
  });
  html += '</div>';
  if (!userTemplates().some(function (tp) { return tp.engine === eng; })) {
    html += '<div class="tpl-empty">' + t('暂无自定义模板：调好指令后在下方输入名称保存，即可一键载入。') + '</div>';
  }
  html += '<div class="tpl-save">' +
    '<input type="text" id="tpl-name-input" placeholder="' + t('输入模板名称') + '" aria-label="' + t('模板名称') + '">' +
    '<button type="button" class="btn btn-sm" data-action="tpl-save">' + ic('save') + ' ' + t('保存当前指令为模板') + '</button>' +
    '</div>';
  body.innerHTML = html;
  const m = el('tpl-modal');
  if (m) m.hidden = false;
}

export function hideTemplates() {
  const m = el('tpl-modal');
  if (m) m.hidden = true;
  S.tplEditId = '';
}
