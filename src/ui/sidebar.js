/**
 * 批量修改 — 侧栏 WebviewView 脚本（独立文件，经 asWebviewUri + nonce 加载）。
 * 纯 UI：数据由宿主 render 消息下发，交互以消息回传宿主，不含业务逻辑。
 * 图标统一使用 codicon（class="codicon codicon-{id}"），不使用自绘 SVG / emoji。
 */
(function () {
  var vscode = acquireVsCodeApi();
  var $ = function (id) { return document.getElementById(id); };
  var treeEl = $('side-tree');
  var scopeEl = $('side-scope');
  var rootEl = $('root-name');
  var verEl = $('side-ver');
  var filterEl = $('filter-input');
  var selAllEl = $('filter-select-all');
  var ctx = $('ctx');
  var dd = $('root-dd'), qEl = $('root-q'), listEl = $('root-list');
  var nodes = [], byPath = {}, collapsed = {}, currentPath = null, ctxPath = null, filterTimer = null;
  var roots = { current: null, workspace: null, recents: [] }, ddItems = [], ddIndex = 0;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  /* 0.2.18：侧栏自适应语言（宿主 render 消息下发 lang），静态文案同样走 data-i18n 属性扫描。 */
  var L = 'zh';
  var EN = {
    '选择根目录': 'Select root folder',
    '更换根目录': 'Change root folder',
    '输入文件夹名称或路径…': 'Type a folder name or path…',
    '搜索根目录': 'Search root folders',
    '↑↓ 选择': '↑↓ Navigate',
    '↵ 设为根目录': '↵ Set as root',
    'esc 取消': 'esc Cancel',
    '路径 / 扩展名 / 关键词，! 排除': 'Path / extension / keyword, ! excludes',
    '过滤文件': 'Filter files',
    '全选过滤命中的文件': 'Select all filtered files',
    '清除过滤': 'Clear filter',
    '文件范围': 'File scope',
    '文件夹勾选包含子目录 · 筛选不会移除已选文件。行尾「N 处」为预览命中数': 'Checking a folder includes subfolders · filtering never removes selected files. The "N" badge is the preview hit count',
    '设为根目录': 'Set as root folder',
    '仅选中此文件夹': 'Select only this folder',
    '取消选择此文件夹': 'Deselect this folder',
    '复制相对路径': 'Copy relative path',
    '刷新文件树': 'Refresh file tree',
    '清空全部勾选': 'Clear all checks',
    '更多操作': 'More actions',
    '失败': 'Failed',
    ' 处': ' hits',
    '工作区根目录': 'Workspace root',
    '刚刚': 'Just now',
    ' 分钟前': ' min ago',
    ' 小时前': ' h ago',
    '昨天': 'Yesterday',
    ' 天前': ' d ago',
    '工作区': 'Workspace',
    '最近使用': 'Recent',
    '操作': 'Actions',
    '选择其他文件夹…': 'Choose another folder…',
    '打开系统文件夹选择器': 'Open the system folder picker',
    '新建文件夹…': 'New folder…',
    '在根目录下新建': 'Create under the root folder',
    '按输入的路径扫描': 'Scan the typed path',
    '无匹配目录': 'No matching folders'
  };
  function tr(s) { if (L !== 'en') return s; var v = EN[s]; return v === undefined ? s : v; }
  function translateStatic() {
    document.querySelectorAll('[data-i18n]').forEach(function (n) { n.textContent = tr(n.getAttribute('data-i18n')); });
    document.querySelectorAll('[data-i18n-aria]').forEach(function (n) { n.setAttribute('aria-label', tr(n.getAttribute('data-i18n-aria'))); });
    document.querySelectorAll('[data-i18n-title]').forEach(function (n) { n.setAttribute('title', tr(n.getAttribute('data-i18n-title'))); });
    document.querySelectorAll('[data-i18n-placeholder]').forEach(function (n) { n.setAttribute('placeholder', tr(n.getAttribute('data-i18n-placeholder'))); });
  }
  translateStatic();
  function ico(id, cls) {
    return '<span class="codicon codicon-' + id + (cls ? ' ' + cls : '') + '" aria-hidden="true"></span>';
  }
  function cb(state) {
    if (state === 'on') return '<span class="cb on" role="checkbox" aria-checked="true">' + ico('check') + '</span>';
    if (state === 'mixed') return '<span class="cb part" role="checkbox" aria-checked="mixed">' + ico('dash') + '</span>';
    return '<span class="cb" role="checkbox" aria-checked="false">' + ico('check') + '</span>';
  }
  function fileIcon(ext) {
    var e = String(ext || '').toLowerCase();
    if (e === 'json' || e === 'jsonc') return ico('json', 'ico');
    if (e === 'yml' || e === 'yaml') return ico('file-code', 'ico');
    return ico('file', 'ico');
  }
  function collect(n) {
    if (n.kind === 'file') return [n];
    var o = [];
    (n.children || []).forEach(function (c) { o = o.concat(collect(c)); });
    return o;
  }
  function selectedCount(n) {
    return collect(n).filter(function (x) { return x.checked === true; }).length;
  }
  function folderState(n) {
    var f = collect(n), on = selectedCount(n);
    return on === 0 ? 'off' : (on === f.length ? 'on' : 'mixed');
  }
  function post(t, p) { var m = p || {}; m.type = t; vscode.postMessage(m); }

  function rowHtml(n, depth) {
    var p = esc(n.path);
    var d = depth > 31 ? 'd31' : 'd' + depth;
    if (n.kind === 'dir') {
      var f = collect(n), on = selectedCount(n);
      var badge = f.length ? '<span class="badge">' + on + '/' + f.length + '</span>' : '';
      var chev = collapsed[n.path] ? 'chevron-right' : 'chevron-down';
      return '<div class="tree-row ' + d + '" data-path="' + p + '" data-kind="dir" role="treeitem" aria-expanded="' + (!collapsed[n.path]) + '">' +
        '<span class="twisty">' + ico(chev) + '</span>' + cb(folderState(n)) + ico('folder-opened', 'ico') +
        '<span class="nm">' + esc(n.name) + '</span>' + badge +
        '<button type="button" class="row-menu" title="' + tr('更多操作') + '" aria-label="' + tr('更多操作') + '">' + ico('ellipsis') + '</button></div>';
    }
    var chg = (n.reason && n.applicable)
      ? '<span class="chg err">' + tr('失败') + '</span>'
      : (n.changeCount > 0 ? '<span class="chg">' + n.changeCount + tr(' 处') + '</span>' : '');
    var cur = currentPath === n.path ? ' cur' : '';
    var dis = n.applicable ? '' : ' disabled';
    return '<div class="tree-row is-file' + cur + dis + ' ' + d + '" data-path="' + p + '" data-kind="file" role="treeitem" aria-selected="' + (currentPath === n.path) + '">' +
      '<span class="twisty empty"></span>' + cb(n.checked === true ? 'on' : 'off') + fileIcon(n.ext) +
      '<span class="nm">' + esc(n.name) + '</span>' + chg + '</div>';
  }
  function renderTree() {
    var html = '';
    (function walk(list, depth) {
      list.forEach(function (n) {
        html += rowHtml(n, depth);
        if (n.kind === 'dir' && !collapsed[n.path]) walk(n.children || [], depth + 1);
      });
    })(nodes, 0);
    treeEl.innerHTML = html;
  }
  function scopeHtml(text) {
    var zh = /^(.*?)·\s*已选\s*(\d+)\/(\d+)\s*个文件$/.exec(text || '');
    if (zh) return esc(zh[1].trim()) + ' · ' + tr('已选') + ' <b>' + zh[2] + '</b>/<b>' + zh[3] + '</b>' + tr(' 个文件');
    var en = /^(.*?)·\s*Selected\s*(\d+)\/(\d+)\s*files$/.exec(text || '');
    if (en) return esc(en[1].trim()) + ' · Selected <b>' + en[2] + '</b>/<b>' + en[3] + '</b> files';
    var enHost = /^(.*?)·\s*(\d+)\/(\d+)\s*files selected$/.exec(text || '');
    if (enHost) return esc(enHost[1].trim()) + ' · <b>' + enHost[2] + '</b>/<b>' + enHost[3] + '</b> files selected';
    return esc(text || '');
  }

  window.addEventListener('message', function (e) {
    var d = e.data;
    if (!d || d.type !== 'render') return;
    if (d.lang === 'en' || d.lang === 'zh') { var changed = d.lang !== L; L = d.lang; if (changed) translateStatic(); }
    nodes = d.nodes || [];
    byPath = {};
    (function idx(list) { list.forEach(function (n) { byPath[n.path] = n; if (n.children) idx(n.children); }); })(nodes);
    roots = d.roots || { current: null, workspace: null, recents: [] };
    rootEl.textContent = d.rootName || tr('工作区根目录');
    if (verEl) verEl.textContent = d.version ? ('v' + d.version) : '';
    scopeEl.innerHTML = scopeHtml(d.scopeText);
    if (document.activeElement !== filterEl && typeof d.filterText === 'string') filterEl.value = d.filterText;
    renderTree();
    if (dd.classList.contains('on')) renderDd();
  });

  /* ── 根目录下拉：工作区 / 最近使用 / 操作，可搜索、键盘上下选择 ── */
  function relTime(ts) {
    if (!ts) return '';
    var m = Math.floor((Date.now() - ts) / 60000);
    if (m < 1) return tr('刚刚');
    if (m < 60) return m + tr(' 分钟前');
    var h = Math.floor(m / 60);
    if (h < 24) return h + tr(' 小时前');
    var day = Math.floor(h / 24);
    if (day === 1) return tr('昨天');
    if (day < 30) return day + tr(' 天前');
    return new Date(ts).toLocaleDateString();
  }
  function buildDdItems() {
    var raw = (qEl.value || '').trim(), q = raw.toLowerCase(), items = [];
    function push(group, it) {
      var hay = (it.k + ' ' + it.d + ' ' + (it.path || '')).toLowerCase();
      if (q && hay.indexOf(q) < 0) return;
      it.group = group; items.push(it);
    }
    if (roots.current) push(tr('工作区'), { kind: 'root', path: roots.current.path, k: roots.current.label, d: roots.current.desc, kb: '↵' });
    if (roots.workspace) push(tr('工作区'), { kind: 'root', path: roots.workspace.path, k: roots.workspace.label, d: roots.workspace.desc });
    (roots.recents || []).forEach(function (r) { push(tr('最近使用'), { kind: 'root', path: r.path, k: r.label, d: relTime(r.ts) }); });
    push(tr('操作'), { kind: 'pick', k: tr('选择其他文件夹…'), d: tr('打开系统文件夹选择器') });
    push(tr('操作'), { kind: 'new', k: tr('新建文件夹…'), d: tr('在根目录下新建') });
    if (raw && !items.length) items.push({ group: tr('操作'), kind: 'root', path: raw, k: raw, d: tr('按输入的路径扫描') });
    return items;
  }
  function renderDd() {
    ddItems = buildDdItems();
    if (ddIndex >= ddItems.length) ddIndex = 0;
    var html = '', last = null;
    ddItems.forEach(function (it, i) {
      if (it.group !== last) { last = it.group; html += '<div class="q-group">' + esc(it.group) + '</div>'; }
      html += '<div class="q-item' + (i === ddIndex ? ' on' : '') + '" data-i="' + i + '" role="option"' + (it.path ? ' title="' + esc(it.path) + '"' : '') + '>' +
        ico(it.kind === 'new' ? 'add' : (it.kind === 'pick' ? 'folder-opened' : 'folder')) +
        '<span class="k">' + esc(it.k) + '</span>' +
        '<span class="d">' + esc(it.d) + '</span>' + (it.kb ? '<span class="kb">' + esc(it.kb) + '</span>' : '') + '</div>';
    });
    if (!ddItems.length) html = '<div class="q-empty">' + tr('无匹配目录') + '</div>';
    listEl.innerHTML = html;
    var on = listEl.querySelector('.q-item.on');
    if (on && on.scrollIntoView) on.scrollIntoView({ block: 'nearest' });
    $('btn-root').setAttribute('aria-expanded', 'true');
  }
  function openDd() { dd.classList.add('on'); qEl.value = ''; ddIndex = 0; renderDd(); qEl.focus(); }
  function closeDd() { dd.classList.remove('on'); $('btn-root').setAttribute('aria-expanded', 'false'); }
  function activateItem(it) {
    if (!it) return;
    closeDd();
    if (it.kind === 'root') post('setRoot', { path: it.path });
    else if (it.kind === 'pick') post('chooseRoot');
    else if (it.kind === 'new') post('newFolder');
  }
  function moveDd(step) {
    if (!ddItems.length) return;
    ddIndex = (ddIndex + step + ddItems.length) % ddItems.length; renderDd();
  }
  qEl.addEventListener('input', function () { ddIndex = 0; renderDd(); });
  qEl.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowDown') { e.preventDefault(); moveDd(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); moveDd(-1); }
    else if (e.key === 'Enter') { e.preventDefault(); activateItem(ddItems[ddIndex]); }
    else if (e.key === 'Escape') { e.preventDefault(); closeDd(); }
  });
  listEl.addEventListener('click', function (e) {
    var it = e.target.closest ? e.target.closest('.q-item') : null;
    if (it) activateItem(ddItems[Number(it.getAttribute('data-i'))]);
  });
  function toggleDd(e) { e.stopPropagation(); if (dd.classList.contains('on')) closeDd(); else openDd(); }
  $('btn-root').addEventListener('click', toggleDd);
  $('btn-root-alt').addEventListener('click', toggleDd);
  document.addEventListener('click', function (e) {
    if (dd.classList.contains('on') && !(e.target.closest && e.target.closest('.root-wrap'))) closeDd();
  });

  treeEl.addEventListener('click', function (e) {
    var cbEl = e.target.closest ? e.target.closest('.cb') : null;
    if (cbEl) {
      var row = cbEl.closest('.tree-row'); if (!row) return;
      var n = byPath[row.getAttribute('data-path')]; if (!n) return;
      if (n.kind === 'dir') post('selectFolder', { path: n.path, checked: folderState(n) !== 'on' });
      else post('select', { path: n.path, checked: n.checked !== true });
      return;
    }
    var tw = e.target.closest ? e.target.closest('.twisty') : null;
    if (tw && !tw.classList.contains('empty')) {
      var row2 = tw.closest('.tree-row'); var path = row2.getAttribute('data-path');
      collapsed[path] = !collapsed[path]; renderTree(); return;
    }
    var menu = e.target.closest ? e.target.closest('.row-menu') : null;
    if (menu) {
      var r2 = menu.closest('.tree-row'); ctxPath = r2.getAttribute('data-path');
      var rect = menu.getBoundingClientRect();
      ctx.style.left = Math.max(4, Math.min(rect.left - 150, window.innerWidth - 200)) + 'px';
      ctx.style.top = Math.min(rect.bottom + 4, window.innerHeight - 200) + 'px';
      ctx.classList.add('on'); return;
    }
    var fr = e.target.closest ? e.target.closest('.tree-row') : null;
    if (fr && fr.getAttribute('data-kind') === 'file') {
      currentPath = fr.getAttribute('data-path'); renderTree(); post('focusFile', { path: currentPath });
    }
  });

  ctx.addEventListener('click', function (e) {
    var mi = e.target.closest ? e.target.closest('.mi') : null; if (!mi) return;
    var act = mi.getAttribute('data-act'), p = ctxPath; ctx.classList.remove('on');
    if (!p) return;
    if (act === 'setroot') post('setRoot', { path: p });
    else if (act === 'selectonly') post('selectFolderOnly', { path: p });
    else if (act === 'unselect') post('unselectFolder', { path: p });
    else if (act === 'copy') post('copyPath', { path: p });
    else if (act === 'refresh') post('refresh');
    else if (act === 'clearall') post('clearAll');
  });
  document.addEventListener('click', function (e) {
    if (!e.target.closest || (!e.target.closest('#ctx') && !e.target.closest('.row-menu'))) ctx.classList.remove('on');
  });

  filterEl.addEventListener('input', function () {
    var v = filterEl.value;
    if (selAllEl) selAllEl.disabled = !v.trim();
    clearTimeout(filterTimer);
    filterTimer = setTimeout(function () { post('filter', { raw: v }); }, 180);
  });
  if (selAllEl) {
    selAllEl.addEventListener('click', function () { post('selectAllFiltered'); });
  }
  $('filter-clear').addEventListener('click', function () {
    filterEl.value = '';
    if (selAllEl) selAllEl.disabled = true;
    post('clearFilter');
  });

  post('ready');
})();
