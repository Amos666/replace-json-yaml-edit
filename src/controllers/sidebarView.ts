/**
 * 0.2.11：原型侧栏 WebviewView —— 直接按 minimax 原型 sidebar 的 HTML/CSS 渲染，
 * 替换原生 TreeView（原生树承载不了自定义复选框 / 根目录下拉条 / 行内过滤框 / 注脚）。
 *
 * 仍是 UI 薄壳：数据全部来自 controller 的 sidebar API，勾选/根目录/过滤/打开文件
 * 全部委托既有 API（复用 onSelect / onSelectFolder / onSetFilter / onPickDirectory），
 * 不新增任何后端能力（符合 docs/minimax-融合分析.md §7 / §9）。
 */

import * as vscode from 'vscode';
import type { PanelController } from './controller.ts';
import type { TreeNode } from '../shared/protocol.ts';

interface RenderData {
  type: 'render';
  nodes: TreeNode[];
  scopeText: string;
  filterText: string;
  rootName: string;
}

type SidebarMsg =
  | { type: 'ready' }
  | { type: 'select'; path: string; checked: boolean }
  | { type: 'selectFolder'; path: string; checked: boolean }
  | { type: 'selectFolderOnly'; path: string }
  | { type: 'unselectFolder'; path: string }
  | { type: 'filter'; raw: string }
  | { type: 'clearFilter' }
  | { type: 'chooseRoot' }
  | { type: 'resetRoot' }
  | { type: 'refresh' }
  | { type: 'clearAll' }
  | { type: 'focusFile'; path: string }
  | { type: 'copyPath'; path: string };

export class SidebarViewProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;

  constructor(private readonly controller: PanelController) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = this.buildHtml();
    view.webview.onDidReceiveMessage((m) => this.onMessage(m as SidebarMsg));
    view.onDidChangeVisibility(() => { if (view.visible) this.render(); });
    // 用户点活动栏图标打开侧栏时，同时打开 edit 区 webview（保证两个 view 一起出现）。
    void this.controller.commandOpenPanel();
    this.render();
  }

  refresh(): void { this.render(); }

  private flatUri(path: string): string | undefined {
    return this.controller.getSidebarFlat().find((f) => f.path === path)?.uri;
  }

  private onMessage(m: SidebarMsg): void {
    switch (m.type) {
      case 'ready': this.render(); break;
      case 'select': {
        const uri = this.flatUri(m.path);
        if (uri) this.controller.sidebarSelect(uri, m.checked);
        break;
      }
      case 'selectFolder': this.controller.sidebarSelectFolder(m.path, m.checked); break;
      case 'selectFolderOnly':
        this.controller.sidebarClearAll();
        this.controller.sidebarSelectFolder(m.path, true);
        break;
      case 'unselectFolder': this.controller.sidebarSelectFolder(m.path, false); break;
      case 'filter': this.controller.sidebarSetFilter(m.raw); break;
      case 'clearFilter':
        this.controller.sidebarSetFilter('');
        void vscode.commands.executeCommand('setContext', 'structedit.hasFilter', false);
        break;
      case 'chooseRoot': void this.controller.sidebarChooseRoot(); break;
      case 'resetRoot': this.controller.sidebarResetRoot(); break;
      case 'refresh': void this.controller.sidebarRefresh(); break;
      case 'clearAll': this.controller.sidebarClearAll(); break;
      case 'focusFile': {
        const uri = this.flatUri(m.path);
        if (uri) this.controller.sidebarFocusFile(uri);
        break;
      }
      case 'copyPath': void vscode.env.clipboard.writeText(m.path); break;
    }
  }

  private render(): void {
    if (!this.view) return;
    const root = this.controller.getScopeRoot();
    const rootName = root
      ? (root.split(/[\\/]/).filter(Boolean).pop() || root)
      : '工作区根目录';
    const data: RenderData = {
      type: 'render',
      nodes: this.controller.getSidebarNodes(),
      scopeText: this.controller.getSidebarScopeText(),
      filterText: this.controller.getSidebarFilterText(),
      rootName,
    };
    void this.view.webview.postMessage(data);
  }

  private buildHtml(): string {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;" />
<style>
:root{
  --bg-sidebar:var(--vscode-sideBar-background,#181818);
  --bg-subtle:var(--vscode-sideBar-background,#181818);
  --bg-input:var(--vscode-input-background,#313131);
  --bg-hover:var(--vscode-list-hoverBackground,#2a2d2e);
  --bg-active:var(--vscode-list-activeSelectionBackground,#04395e);
  --line:var(--vscode-panel-border,var(--vscode-sideBar-border,#2b2b2b));
  --line-strong:var(--vscode-input-border,#3c3c3c);
  --fg:var(--vscode-foreground,#cccccc);
  --fg-strong:var(--vscode-foreground,#e7e7e7);
  --fg-muted:var(--vscode-descriptionForeground,#9d9d9d);
  --fg-dim:var(--vscode-descriptionForeground,#6e7681);
  --fg-inverse:var(--vscode-list-activeSelectionForeground,#ffffff);
  --accent:var(--vscode-focusBorder,#0078d4);
  --fs-xs:11px;--fs-sm:12px;--fs-md:13px;--r-sm:2px;--r-md:4px;
  --font-mono:"JetBrains Mono","SFMono-Regular",Menlo,Consolas,monospace;
}
*{box-sizing:border-box}
html,body{margin:0;padding:0;height:100%;overflow:hidden;background:var(--bg-sidebar);color:var(--fg);font-size:var(--fs-md);font-family:var(--vscode-font-family,system-ui)}
#wrap{height:100%;display:flex;flex-direction:column;overflow:hidden}
.root-bar{display:flex;align-items:center;gap:4px;padding:6px 8px 6px 10px;border-bottom:1px solid var(--line);background:var(--bg-subtle)}
.root-pick{flex:1;min-width:0;display:flex;align-items:center;gap:7px;height:26px;padding:0 8px;background:var(--bg-input);border:1px solid var(--line-strong);border-radius:var(--r-md);color:var(--fg-strong);font-family:var(--font-mono);font-size:var(--fs-sm);cursor:pointer;text-align:left}
.root-pick:hover{border-color:var(--accent)}
.root-pick .ico{color:#dcb67a;flex:none}
.root-pick .rp-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.root-pick .lg{color:var(--fg-dim);flex:none}
.root-alt{flex:none;width:24px;height:26px;display:grid;place-items:center;background:transparent;border:1px solid transparent;border-radius:var(--r-md);color:var(--fg-muted);cursor:pointer}
.root-alt:hover{background:var(--bg-hover);color:var(--fg-strong)}
.filter-bar{display:flex;align-items:center;gap:4px;padding:6px 10px;border-bottom:1px solid var(--line)}
.filter-input{flex:1;min-width:0;height:24px;padding:0 8px;background:var(--bg-input);border:1px solid var(--line-strong);border-radius:var(--r-md);color:var(--fg);font-family:var(--font-mono);font-size:var(--fs-sm);outline:none}
.filter-input:focus{border-color:var(--accent)}
.filter-clear{flex:none;width:20px;height:20px;display:grid;place-items:center;border:none;background:transparent;color:var(--fg-dim);cursor:pointer;border-radius:var(--r-sm)}
.filter-clear:hover{background:var(--bg-hover);color:var(--fg-strong)}
.side-scope{padding:6px 12px 9px;font-size:var(--fs-sm);color:var(--fg-muted);border-bottom:1px solid var(--line)}
.side-scope b{color:var(--fg-strong);font-weight:600}
.side-tree{flex:1;min-height:0;overflow:auto;padding:6px 0 12px}
.side-note{border-top:1px solid var(--line);padding:8px 12px;font-size:var(--fs-xs);color:var(--fg-dim);line-height:1.6}
.tree-row{display:flex;align-items:center;gap:6px;height:24px;padding-right:12px;cursor:default;white-space:nowrap;font-size:var(--fs-md)}
.tree-row:hover{background:var(--bg-hover)}
.tree-row.cur{background:var(--bg-active);box-shadow:inset 2px 0 0 var(--accent)}
.tree-row.cur .nm{color:#fff}
.tree-row.disabled{opacity:.45}
.tree-row .twisty{width:16px;flex:0 0 16px;display:grid;place-items:center;color:var(--fg-muted);cursor:pointer}
.tree-row .twisty.empty{visibility:hidden}
.tree-row .ico{flex:0 0 16px;color:var(--fg-muted)}
.tree-row .ico.json{color:#dcb67a}
.tree-row .ico.yaml{color:#7fb3d5}
.tree-row .nm{overflow:hidden;text-overflow:ellipsis;flex:0 1 auto}
.tree-row .badge{margin-left:auto;font-size:var(--fs-xs);color:var(--fg-dim);font-family:var(--font-mono)}
.tree-row .chg{margin-left:auto;font-size:var(--fs-xs);color:var(--fg-muted);font-family:var(--font-mono);padding-left:8px}
.tree-row .chg.err{color:#f48771}
.tree-row .badge+.chg{margin-left:8px}
.tree-row .row-menu{margin-left:auto;display:none;align-items:center;justify-content:center;width:18px;height:18px;padding:0;background:transparent;border:none;border-radius:4px;color:var(--fg-dim);cursor:pointer;flex:none}
.tree-row:hover .row-menu{display:flex}
.tree-row .row-menu:hover{background:rgba(255,255,255,.09);color:var(--fg-strong)}
.tree-row .badge+.row-menu,.tree-row .chg+.row-menu{margin-left:4px}
.cb{width:16px;height:16px;flex:0 0 16px;border:1px solid var(--line-strong);border-radius:3px;background:var(--bg-input);display:grid;place-items:center;color:transparent;cursor:pointer}
.cb:hover{border-color:var(--accent)}
.cb.on{background:var(--accent);border-color:var(--accent);color:#fff}
.cb.part{background:var(--bg-input);border-color:var(--accent);color:#fff}
.cb.on svg,.cb.part svg{visibility:visible}
.cb svg{visibility:hidden}
.ctx{position:fixed;z-index:99;display:none;flex-direction:column;min-width:190px;padding:4px 0;background:var(--vscode-menu-background,#252526);border:1px solid var(--line-strong);border-radius:var(--r-md);box-shadow:0 4px 16px rgba(0,0,0,.4)}
.ctx.on{display:flex}
.ctx .mi{display:flex;align-items:center;gap:8px;padding:5px 12px;font-size:var(--fs-sm);color:var(--fg);cursor:pointer}
.ctx .mi:hover{background:var(--accent);color:var(--fg-inverse)}
.ctx .sep{height:1px;background:var(--line);margin:4px 0}
</style>
</head>
<body>
<svg style="display:none" xmlns="http://www.w3.org/2000/svg">
  <symbol id="i-folder-open" viewBox="0 0 16 16"><path d="M1.5 12.5v-8h4l1.5 2h7.5v2H4.2l-2.7 4z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></symbol>
  <symbol id="i-file-json" viewBox="0 0 16 16"><path d="M3.5 2h5l4 4v8h-9z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M8.5 2v4h4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M6 8.5c-1 0-1 .5-1 1.2v.6c0 .6-.3 1-1 1 .7 0 1 .4 1 1v.6c0 .7 0 1.2 1 1.2M10 8.5c1 0 1 .5 1 1.2v.6c0 .6.3 1 1 1-.7 0-1 .4-1 1v.6c0 .7 0 1.2-1 1.2" fill="none" stroke="currentColor" stroke-width="1.05" stroke-linecap="round"/></symbol>
  <symbol id="i-file-yaml" viewBox="0 0 16 16"><path d="M3.5 2h5l4 4v8h-9z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M8.5 2v4h4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M5.5 9h5M5.5 11.5h3.5" stroke="currentColor" stroke-width="1.05" stroke-linecap="round"/></symbol>
  <symbol id="i-chev-down" viewBox="0 0 16 16"><path d="M3.5 6 8 10.5 12.5 6" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></symbol>
  <symbol id="i-chev-right" viewBox="0 0 16 16"><path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></symbol>
  <symbol id="i-check" viewBox="0 0 16 16"><path d="M3 8.3 6.4 11.7 13 4.8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></symbol>
  <symbol id="i-dash" viewBox="0 0 16 16"><path d="M3.5 8h9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></symbol>
  <symbol id="i-filter" viewBox="0 0 16 16"><path d="M1.8 3.4h12.4l-4.8 5.4v4.4l-2.8 1.2V8.8z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></symbol>
  <symbol id="i-collapse" viewBox="0 0 16 16"><path d="M3 6.5 8 3l5 3.5M3 9.5 8 13l5-3.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></symbol>
  <symbol id="i-folder" viewBox="0 0 16 16"><path d="M1.5 4.5h4l1.5 2h7.5v7a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></symbol>
  <symbol id="i-x" viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></symbol>
  <symbol id="i-refresh" viewBox="0 0 16 16"><path d="M13.2 8a5.2 5.2 0 1 1-1.6-3.8" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><path d="M13.5 1.8v3.1h-3.1" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></symbol>
  <symbol id="i-trash" viewBox="0 0 16 16"><path d="M3 4.5h10M6.4 4.5V3h3.2v1.5M4.6 4.5l.6 8.5h5.6l.6-8.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></symbol>
  <symbol id="i-copy" viewBox="0 0 16 16"><rect x="5.5" y="5.5" width="8" height="8" rx="1" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M10.5 3.5h-7a1 1 0 0 0-1 1v7" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></symbol>
</svg>
<div id="wrap">
  <div class="root-bar">
    <button class="root-pick" id="btn-root" title="选择根目录">
      <svg width="14" height="14" class="ico"><use href="#i-folder-open"/></svg>
      <span class="rp-name" id="root-name">工作区根目录</span>
      <svg width="12" height="12" class="lg"><use href="#i-chev-down"/></svg>
    </button>
    <button class="root-alt" id="btn-root-alt" title="更换根目录"><svg width="14" height="14"><use href="#i-folder"/></svg></button>
  </div>
  <div class="filter-bar">
    <input class="filter-input" id="filter-input" spellcheck="false" placeholder="路径 / 扩展名 / 关键词，! 排除" />
    <button class="filter-clear" id="filter-clear" title="清除过滤"><svg width="12" height="12"><use href="#i-x"/></svg></button>
  </div>
  <div class="side-scope" id="side-scope"></div>
  <div class="side-tree" id="side-tree"></div>
  <div class="side-note">文件夹勾选包含子目录<span class="dot"> · </span>筛选不会移除已选文件。<span class="dot"> · </span>行尾「N 处」为预览命中数。</div>
</div>
<div class="ctx" id="ctx">
  <div class="mi" data-act="setroot"><svg width="13" height="13"><use href="#i-folder"/></svg>设为根目录</div>
  <div class="mi" data-act="selectonly"><svg width="13" height="13"><use href="#i-check"/></svg>仅选中此文件夹</div>
  <div class="mi" data-act="unselect"><svg width="13" height="13"><use href="#i-dash"/></svg>取消选择此文件夹</div>
  <div class="sep"></div>
  <div class="mi" data-act="copy"><svg width="13" height="13"><use href="#i-copy"/></svg>复制相对路径</div>
  <div class="mi" data-act="refresh"><svg width="13" height="13"><use href="#i-refresh"/></svg>刷新文件树</div>
  <div class="mi" data-act="clearall"><svg width="13" height="13"><use href="#i-trash"/></svg>清空全部勾选</div>
</div>
<script>
(function(){
  var vscode=acquireVsCodeApi();
  var treeEl=document.getElementById('side-tree');
  var scopeEl=document.getElementById('side-scope');
  var rootEl=document.getElementById('root-name');
  var filterEl=document.getElementById('filter-input');
  var ctx=document.getElementById('ctx');
  var nodes=[], byPath={}, collapsed={}, currentPath=null, ctxPath=null, filterTimer=null;

  function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];});}
  function svg(id,size,cls){return '<svg width="'+size+'" height="'+size+'"'+(cls?' class="'+cls+'"':'')+'><use href="#'+id+'"/></svg>';}
  function cb(state){if(state==='on')return '<span class="cb on">'+svg('i-check',11)+'</span>';if(state==='mixed')return '<span class="cb part">'+svg('i-dash',11)+'</span>';return '<span class="cb">'+svg('i-check',11)+'</span>';}
  function collect(n){if(n.kind==='file')return [n];var o=[];(n.children||[]).forEach(function(c){o=o.concat(collect(c));});return o;}
  function folderState(n){var f=collect(n),on=f.filter(function(x){return x.checked===true;}).length;return on===0?'off':(on===f.length?'on':'mixed');}
  function post(t,p){var m=p||{};m.type=t;vscode.postMessage(m);}

  function rowHtml(n,depth){
    var pad=8+depth*14+(n.kind==='file'?14:0);
    var p=esc(n.path);
    if(n.kind==='dir'){
      var f=collect(n),on=f.filter(function(x){return x.checked===true;}).length;
      var badge=f.length?'<span class="badge">'+on+'/'+f.length+'</span>':'';
      var col=collapsed[n.path]?'right':'down';
      return '<div class="tree-row" style="padding-left:'+pad+'px" data-path="'+p+'" data-kind="dir" data-depth="'+depth+'">'+
        '<span class="twisty">'+svg('i-chev-'+col,14)+'</span>'+cb(folderState(n))+svg('i-folder-open',16,'ico')+
        '<span class="nm">'+esc(n.name)+'</span>'+badge+
        '<button class="row-menu" title="更多操作">'+svg('i-chev-right',13)+'</button></div>';
    }
    var chg=n.reason?'<span class="chg err">失败</span>':(n.changeCount>0?'<span class="chg">'+n.changeCount+' 处</span>':'');
    var cur=currentPath===n.path?' cur':'';
    var dis=n.applicable?'':' disabled';
    return '<div class="tree-row'+cur+dis+'" style="padding-left:'+pad+'px" data-path="'+p+'" data-kind="file" data-depth="'+depth+'">'+
      '<span class="twisty empty"></span>'+cb(n.checked===true?'on':'off')+
      svg(n.ext==='json'||n.ext==='jsonc'?'i-file-json':'i-file-yaml',16,'ico '+(n.ext==='json'||n.ext==='jsonc'?'json':'yaml'))+
      '<span class="nm">'+esc(n.name)+'</span>'+chg+'</div>';
  }
  function renderTree(){
    var html='';
    (function walk(list,depth){list.forEach(function(n){html+=rowHtml(n,depth);if(n.kind==='dir'&&!collapsed[n.path])walk(n.children||[],depth+1);});})(nodes,0);
    treeEl.innerHTML=html;
  }
  function scopeHtml(text){
    var m=/^(.*?)·\s*已选\s*(\d+)\/(\d+)\s*个文件$/.exec(text||'');
    if(m)return esc(m[1])+' · 已选 <b>'+m[2]+'</b>/<b>'+m[3]+'</b> 个文件';
    return esc(text||'');
  }
  window.addEventListener('message',function(e){
    var d=e.data;if(!d||d.type!=='render')return;
    nodes=d.nodes||[];byPath={};(function idx(list){list.forEach(function(n){byPath[n.path]=n;if(n.children)idx(n.children);});})(nodes);
    rootEl.textContent=d.rootName||'工作区根目录';
    scopeEl.innerHTML=scopeHtml(d.scopeText);
    if(document.activeElement!==filterEl&&typeof d.filterText==='string')filterEl.value=d.filterText;
    renderTree();
  });

  treeEl.addEventListener('click',function(e){
    var cbEl=e.target.closest?e.target.closest('.cb'):null;
    if(cbEl){
      var row=cbEl.closest('.tree-row');if(!row)return;
      var n=byPath[row.getAttribute('data-path')];if(!n)return;
      if(n.kind==='dir')post('selectFolder',{path:n.path,checked:folderState(n)!=='on'});
      else post('select',{path:n.path,checked:n.checked!==true});
      return;
    }
    var tw=e.target.closest?e.target.closest('.twisty'):null;
    if(tw&&!tw.classList.contains('empty')){
      var row2=tw.closest('.tree-row');var path=row2.getAttribute('data-path');
      collapsed[path]=!collapsed[path];renderTree();return;
    }
    var menu=e.target.closest?e.target.closest('.row-menu'):null;
    if(menu){
      var r2=menu.closest('.tree-row');ctxPath=r2.getAttribute('data-path');
      var rect=menu.getBoundingClientRect();
      ctx.style.left=Math.max(4,Math.min(rect.left-150,window.innerWidth-200))+'px';
      ctx.style.top=Math.min(rect.bottom+4,window.innerHeight-200)+'px';
      ctx.classList.add('on');return;
    }
    var fr=e.target.closest?e.target.closest('.tree-row'):null;
    if(fr&&fr.getAttribute('data-kind')==='file'){
      currentPath=fr.getAttribute('data-path');renderTree();post('focusFile',{path:currentPath});
    }
  });

  ctx.addEventListener('click',function(e){
    var mi=e.target.closest?e.target.closest('.mi'):null;if(!mi)return;
    var act=mi.getAttribute('data-act'),p=ctxPath;ctx.classList.remove('on');
    if(!p)return;
    if(act==='selectonly')post('selectFolderOnly',{path:p});
    else if(act==='unselect')post('unselectFolder',{path:p});
    else if(act==='copy')post('copyPath',{path:p});
    else if(act==='refresh')post('refresh');
    else if(act==='clearall')post('clearAll');
  });
  document.addEventListener('click',function(e){if(!e.target.closest||!e.target.closest('#ctx')&&!e.target.closest('.row-menu'))ctx.classList.remove('on');});

  filterEl.addEventListener('input',function(){var v=filterEl.value;clearTimeout(filterTimer);filterTimer=setTimeout(function(){post('filter',{raw:v});},180);});
  document.getElementById('filter-clear').addEventListener('click',function(){filterEl.value='';post('clearFilter');});
  document.getElementById('btn-root').addEventListener('click',function(){post('chooseRoot');});
  document.getElementById('btn-root-alt').addEventListener('click',function(){post('resetRoot');});

  post('ready');
})();
</script>
</body>
</html>`;
  }
}
