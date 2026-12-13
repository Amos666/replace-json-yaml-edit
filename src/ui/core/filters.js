/* core/filters.js —— 筛选与可见性判定（纯函数）。
 * 只做「显示用匹配」，不产生扫描结果；命中集优先用宿主下发的 hitRanges，
 * 缺省时才回退到本地匹配器。 */
import {
  S,
  rt,
} from './state';

import {
  ic,
} from './util';

/* ── 显示用筛选匹配（§6.3，非扫描结果） ────────────────── */

function globToRegex(g) {
  let out = '^';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') { if (g[i + 1] === '*') { out += '.*'; i++; } else { out += '[^/]*'; } }
    else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(out + '$', 'i');
}

function tokenMatches(path, tok) {
  const p = path.toLowerCase(), t = tok.toLowerCase();
  if (!t) return true;
  if (t.indexOf('ext:') === 0) {
    const alias = { yaml: ['yaml', 'yml'], yml: ['yaml', 'yml'], json: ['json', 'jsonc'], jsonc: ['json', 'jsonc'] };
    let exts = t.slice(4).split(',').map(function (s) { return s.replace(/^\*?\.?/, ''); }).filter(Boolean);
    exts = exts.reduce(function (acc, e) { return acc.concat(alias[e] || [e]); }, []);
    const base = p.split('/').pop();
    const ext = base.indexOf('.') >= 0 ? base.split('.').pop() : '';
    return exts.some(function (e) { return e === '*' || ext === e || ('*.' + ext) === e; });
  }
  if (t.indexOf('*') >= 0 || t.indexOf('?') >= 0 || t.indexOf('/') >= 0) {
    // 与宿主 matchTreeFilter 对齐：原样 / 同义扩展名 / `**/` 任意深度 / 仅文件名 都要认。
    const name = p.split('/').pop();
    const cands = [t, '**/' + t];
    if (t === '*.yaml' || t === '*.yml') cands.push('*.yaml', '*.yml', '**/*.yaml', '**/*.yml');
    else if (t === '*.json' || t === '*.jsonc') cands.push('*.json', '*.jsonc', '**/*.json', '**/*.jsonc');
    return cands.some(function (g) { return globToRegex(g).test(p) || globToRegex(g).test(name); });
  }
  return p.indexOf(t) >= 0;
}

function parseFilter(raw) {
  const inc = [], exc = [];
  (raw || '').trim().split(/\s+/).forEach(function (tok) {
    if (!tok) return;
    let neg = false, t = tok;
    if (t[0] === '!' || t[0] === '-') { neg = true; t = t.slice(1); }
    if (!t) return;
    (neg ? exc : inc).push(t);
  });
  return { inc: inc, exc: exc };
}

function matchFilter(path, raw) {
  const pf = parseFilter(raw);
  if (!(raw || '').trim()) return true;
  for (const t of pf.exc) if (tokenMatches(path, t)) return false;
  if (!pf.inc.length) return true;
  for (const t of pf.inc) if (!tokenMatches(path, t)) return false;
  return true;
}

/* ── 多级筛选：条件行 + 目录层级链 ─────────────────────────
 * 参考成熟树选择器的做法：筛选表达式结构化、逐条可删可计数；
 * 目录链逐级聚焦；可见性完全由前端求值，宿主 raw 只用于高亮回显。 */

function rowToken(row) {
  var v = (row.value || '').trim();
  if (!v) return '';
  if (row.dim === 'ext') return 'ext:' + v.replace(/^ext:/i, '').replace(/^\*?\.?/, '');
  return v;
}

export function rowMatches(f, row) {
  var v = (row.value || '').trim();
  if (!v) return true;                    // 空条件不约束，方便边输入边看结果
  var hit;
  if (row.dim === 'ext') {
    hit = tokenMatches(f.path, 'ext:' + v.replace(/^ext:/i, '').replace(/^\*?\.?/, ''));
  } else if (row.dim === 'state') {
    if (v === 'selected') hit = f.checked === true;
    else if (v === 'hits') hit = (f.changeCount || 0) > 0;
    else if (v === 'applicable') hit = !!f.applicable;
    else hit = true;
  } else {
    hit = tokenMatches(f.path, v);
  }
  return row.op === 'exclude' ? !hit : hit;
}

/** 把结构化条件折成宿主可解析的表达式（state 维度/OR 仅前端生效）。 */

export function composeRaw() {
  var parts = [];
  var dirs = S.filter.dirs;
  if (dirs.length) parts.push(dirs[dirs.length - 1] + '/**');
  S.filter.rows.forEach(function (r) {
    if (r.dim === 'state' || !r.value.trim()) return;
    var tok = rowToken(r);
    if (tok) parts.push((r.op === 'exclude' ? '!' : '') + tok);
  });
  var quick = (S.filter.raw || '').trim();
  if (quick) parts.push(quick);
  return parts.join(' ');
}

function passFilter(f) {
  var fl = S.filter;
  // 0.2.1：结构化模式（JSON/YAML）下，非目标后缀文件直接从树中隐藏，
  // 不再灰显；「显示全部」高级开关可临时覆盖。
  if (isLocked(f) && !S.showAll) return false;
  if (fl.onlySelected && (f.checked !== true || isLocked(f))) return false;
  if (S.onlyHits && !(f.changeCount > 0)) return false;
  if (!S.showAll && S.onlyApplicable && !f.applicable) return false;
  // 层级链：落在最窄一级目录内（上级天然被包含）
  if (fl.dirs.length) {
    var d = fl.dirs[fl.dirs.length - 1];
    if (f.path.indexOf(d + '/') !== 0) return false;
  }
  var inc = [], exc = [];
  fl.rows.forEach(function (r) { if (r.value.trim()) (r.op === 'exclude' ? exc : inc).push(r); });
  for (var i = 0; i < exc.length; i += 1) if (!rowMatches(f, exc[i])) return false;
  if (inc.length) {
    if (fl.mode === 'or') {
      var any = false;
      for (var j = 0; j < inc.length; j += 1) if (rowMatches(f, inc[j])) { any = true; break; }
      if (!any) return false;
    } else {
      for (var k = 0; k < inc.length; k += 1) if (!rowMatches(f, inc[k])) return false;
    }
  }
  var quick = (fl.raw || '').trim();
  if (quick && !matchFilter(f.path, quick)) return false;
  return true;
}

function filterStateKey() {
  return [rt.flatVersion, S.filter.raw, S.filter.mode, S.filter.onlySelected ? 1 : 0,
    S.filter.dirs.join('>'),
    S.filter.rows.map(function (r) { return [r.dim, r.op, r.value].join(':'); }).join('|'),
    S.onlyApplicable ? 1 : 0, S.onlyHits ? 1 : 0, S.showAll ? 1 : 0,
    S.targetFormat].join('|');
}

export function filterSummary() {
  var total = S.flat.length;
  var vis = visibleFlat();
  var visPaths = Object.create(null);
  vis.forEach(function (v) { visPaths[v.path] = true; });
  // 与向导徽标 / 底栏 / 应用按钮同源，避免多处「已选 N」口径不一致。
  var selected = selectedUris().length;
  var outside = S.flat.filter(function (f) {
    return f.checked === true && !isLocked(f) && !visPaths[f.path];
  }).length;
  return { total: total, vis: vis.length, selected: selected, outside: outside };
}

export function validateGlob(raw) {
  let curly = 0, square = 0;
  for (const ch of (raw || '')) {
    if (ch === '{') curly++; else if (ch === '}') curly--;
    else if (ch === '[') square++; else if (ch === ']') square--;
    if (curly < 0 || square < 0) return { ok: false, msg: '右括号多余' };
  }
  if (curly !== 0) return { ok: false, msg: '花括号不匹配' };
  if (square !== 0) return { ok: false, msg: '方括号不匹配' };
  return { ok: true, msg: '' };
}

function hitPathSet() {
  const raw = (S.filter.raw || '').trim();
  const key = rt.flatVersion + '|' + raw;
  if (rt.hitCache.key === key) return rt.hitCache.value;
  const set = new Set();
  S.flat.forEach(function (f) {
    if (!raw) { set.add(f.path); return; }
    if (Array.isArray(f.hitRanges) && f.hitRanges.length) set.add(f.path);
    else if (matchFilter(f.path, raw)) set.add(f.path);
  });
  rt.hitCache = { key: key, value: set };
  return set;
}

export function visibleFlat() {
  const key = filterStateKey();
  if (rt.visCache.key === key) return rt.visCache.value;
  const out = S.flat.filter(passFilter)
    .sort(function (a, b) { return a.path.localeCompare(b.path); });
  rt.visCache = { key: key, value: out };
  return out;
}

/* ── 结构化后缀白名单（0.1.7 反馈）─────────────────────────
 * YAML 只认 .yaml/.yml，JSON 只认 .json/.jsonc；其它后缀在树里
 * 灰显标注「不可选」，且不进入命中集 / 已选集 / 应用集合。
 * 文本 sed 模式不限制（由扩展名策略面板另行管理）。 */

function structuredWhitelist() {
  // 「由目标格式固定」从只读面板搬到树上（0.1.7 反馈）：
  // 结构化模式下 YAML 只认 .yaml/.yml，JSON 只认 .json/.jsonc；
  // Sed / 文本模式不限制（可改任意类型）。
  // 用 targetFormat 而非 candidateExtensions：后者在启用指令后会让
  // findFiles 收窄到只剩白名单文件，规则反而永远看不到；而用户看到的
  // 「其它后缀都能勾」正是发生在第 ① 步还没写指令的时候。
  if (S.targetFormat === 'yaml') return ['yaml', 'yml'];
  if (S.targetFormat === 'json') return ['json', 'jsonc'];
  return null;
}

export function whitelistText() {
  var wl = structuredWhitelist();
  return wl ? ('.' + wl.join(' / .')) : '';
}

export function isLocked(f) {
  const wl = structuredWhitelist();
  if (!wl || !f) return false;
  const ext = String(f.ext || '').toLowerCase().replace(/^\./, '');
  return wl.indexOf(ext) < 0;
}

/** 当前筛选视图内可选文件的勾选情况（用于全选/取消全选切换） */

export function viewSelectState() {
  const vis = visibleFlat();
  // visibleFlat 已在结构化模式过滤掉非目标后缀，这里再兜底一次防御
  const selectable = vis.filter(function (f) { return !isLocked(f) || S.showAll; });
  const selected = selectable.filter(function (f) { return f.checked === true; }).length;
  return {
    total: selectable.length,
    selected: selected,
    allSelected: selectable.length > 0 && selected === selectable.length,
  };
}

export function lockedByPath(path) {
  return isLocked(rt.flatByPath[path]);
}

export function lockBadgeHtml() {
  return '<span class="lock-badge" role="note" title="目标格式不支持此后缀，不可勾选">' +
    ic('lock') + ' 不可选</span>';
}

export function hitUris() {
  return visibleFlat().filter(function (f) { return !isLocked(f); })
    .map(function (f) { return f.uri; }).filter(Boolean);
}

export function selectedUris() {
  const key = rt.flatVersion + '|' + S.targetFormat;
  if (rt.selCache.key === key) return rt.selCache.value;
  const out = S.flat.filter(function (f) { return f.checked === true && !isLocked(f); })
    .map(function (f) { return f.uri; }).filter(Boolean);
  rt.selCache = { key: key, version: rt.flatVersion, value: out };
  return out;
}
