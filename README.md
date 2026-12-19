# Batch Replace for JSON & YAML

不用写 yq/jq/sed 命令，在界面里按路径或正则批量改多个 JSON/YAML/任意文本文件，逐条预览 diff，一次 Ctrl+Z 全部撤销。

安装插件即可使用全部功能，**不需要**在机器上额外安装 Node.js、npm、jq、yq、sed、Git Bash、Python 或任何外部命令行工具。JSON/JSONC 由 `jsonc-parser`、YAML 由 `yaml` 在插件内解析，sed 风格替换由进程内 JS 正则执行；所有依赖随 `.vsix` 一起分发。

> 当前版本 0.2.16：三步向导式交互（① 选择文件 → ② 编辑值 → ③ 预览并应用）、双击文件弹框预览源文件、树勾选对勾修复、界面视觉重构；修复 0.1.2 反馈的 5 个缺陷（选择目录弹窗、`.yml` 识别、列表显示、路径 glob 筛选、改值后生效）；**点「应用」直接保存，不再弹逐条确认**（文件再多也能一键完成，误改可「一键回退」整体还原）。
> **懒加载 + 自动载入**：打开面板不扫描任何文件；设定目录 / 过滤条件后自动扫描一次（无需点按钮），勾选与筛选变化只做轻量重算（不重复 `findFiles`、不重复读盘）；扫描期间不再逐文件广播进度。
> **默认 `Ctrl+Alt+B`，备用 `Ctrl+Alt+Shift+B`** 启动编辑器 Tab 面板；已移除 Activity Bar 侧边栏图标与视图。
> `npm run test:integration` 在真实 VS Code（Linux headless / xvfb-run）跑通全部用例；单测 108/108（含「选文件 → 改值 → 预览 → 应用」端到端流程）。
> 仍需人工：四主题目视走查、键盘焦点环、300px 窄宽度、三步向导完整交互冒烟；如实记录见 `UI-DELIVERY.md`。

## 它能做什么

- **结构化引擎**：按路径对 JSON/JSONC、YAML/YML 批量 `set` / `delete` / `insert`，最小补丁写回，注释、键序、缩进、引号风格、行尾逐字节保留。
- **文本引擎**：`s/…/…/flags` 替换、`/pat/d` 删除行，适用于所有文本类型。
- **新增 key 保持原格式**：JSON/YAML 新增键自动沿用文件原有缩进（2/4空格/tab/CRLF/单行内联），只写插入片段、不全量格式化、不动任何已有字符；无需用户选模式，天然最小修改。
- **第③步 Diff 交互**：结果区按原型只保留文件 Diff 预览（计数 pill + 带行号双色高亮），变更文件清单由左侧栏文件树行尾「N 处」徽标承载，点侧栏文件行即可切换右侧 Diff；删除命令以 `−` 行清晰体现；Diff 预览填满右侧区域。
- **格式切换样式一致**：切 JSON/YAML/Sed 时，可选文件一律按可选样式渲染，不再残留置灰。
- **首开异步加载**：打开面板即后台异步扫描当前项目根目录并刷新树，不阻塞页面渲染。
- **结构化模式隐藏无关文件**：JSON 只显示 `.json/.jsonc`、YAML 只显示 `.yaml/.yml`（不再灰显），不含可见文件的空目录也不显示；「显示全部」高级开关可临时查看其它后缀。
- **双视图同步开合**：活动栏图标 / `Ctrl+Alt+B` 是双视图总开关——左侧栏（选择项目 + 过滤条件）与右侧编辑面板（修改设置 + 预览 + 应用）要么一起打开、要么一起关闭，批量修改在两个界面同步完成；关闭任一侧会联动关闭另一侧。
- **第①步单一文件选择器**：选目录（默认工作区）→ 输入过滤条件 → 树里批量勾选 → 确认范围，一条动线完成。**打开/搜索时默认全部不选中**，点「全选匹配」把当前结果加入修改列表，再点变「取消全选」；「清空全部」可一键回到全不选。换筛选条件**不清空已选**，可多次全选逐步追加；只有勾选的文件才进入修改列表并应用。目标格式固定可修改后缀（YAML `.yaml/.yml`、JSON `.json/.jsonc`，其它后缀标注「不可选」）。高级选项收进默认折叠的「更多」。
- **扫描根可切换**：默认以 VS Code 打开的工作区根目录扫描；点侧栏顶部根目录条展开下拉——工作区（当前根 / 工作区根）、最近使用（最近切换过的目录，带相对时间）、操作（选择其他文件夹… / 新建文件夹…），可搜索、↑↓ 选择、↵ 设为根目录、esc 取消；也可直接输入路径扫描。
- **筛选支持路径 glob**：`aaa/bbbb/xs*.yml`、`xs*.yml`、`ext:yaml,yml`、`!legacy` 均可；筛选只决定显示/批量范围，勾选始终以复选框为准。
- **三步式底栏**：第①/②步底栏只给「上一步 / 下一步」引导；「预览全部 Diff / 应用 / 一键回退」只在第③步出现。每条命中一个 diff，勾选后一次 `workspace.applyEdit` 应用，**点应用即全部保存（不弹确认）**，误改可点「一键回退」或按 Ctrl+Alt+Z 整体还原；应用前做内容 hash 二次校验。
- **表达式集**：`.structedit.json`（v3）导入导出、团队共享，读取旧版自动升级。

## 命令

| 命令 | 说明 |
|---|---|
| `Batch Replace for JSON & YAML: Open Batch Edit Panel` | 打开/关闭双视图（侧栏 + 编辑面板一起开合；命令面板、`Ctrl+Alt+B` 或 `Ctrl+Alt+Shift+B`） |

### 快捷键与自定义

| 命令 | 默认按键 | 说明 |
| --- | --- | --- |
| `structedit.openPanel` | `Ctrl+Alt+B` | 打开/关闭双视图（总开关，主） |
| `structedit.openPanel` | `Ctrl+Alt+Shift+B` | 备用键：主键被占用时仍可用 |
| `structedit.undoLast` | `Ctrl+Alt+Z` | 一键回退上次批量修改 |

**当两个默认键都冲突时**，用 VS Code 自带的键盘快捷方式自定义（无需改扩展）：
`文件 → 首选项 → 键盘快捷方式`，搜索 `Batch Replace`，把 `structedit.openPanel` 绑定到任意组合；
或直接编辑 `keybindings.json`（命令面板：`Preferences: Open Keyboard Shortcuts (JSON)`）：

```json
[
  { "key": "ctrl+alt+b", "command": "-structedit.openPanel" },
  { "key": "ctrl+alt+shift+b", "command": "-structedit.openPanel" },
  { "key": "ctrl+shift+alt+r", "command": "structedit.openPanel" }
]
```

前面两行的 `-` 前缀用于移除默认绑定，第三行绑定你自己的组合。
也可用设置项 `batchReplace.enableAltShortcut`（默认 `true`）单独关闭备用键：

```json
{ "batchReplace.enableAltShortcut": false }
```
| `Batch Replace for JSON & YAML: Use Cursor Path` | 编辑器右键：光标路径填入面板（结构化） |
| `Batch Replace for JSON & YAML: Use Selection as Pattern` | 编辑器右键：选区转义为文本 pattern |
| `Batch Replace for JSON & YAML: Apply Expression Set File` | 直接应用某个 `.structedit.json` |
| `Batch Replace for JSON & YAML: Show Last Report` | 查看上次执行报告 |
| `Batch Replace for JSON & YAML: Select All Filter Matches` | 全选当前筛选命中的文件 |
| `Batch Replace for JSON & YAML: Review Matches One by One` | 进入依次选择 / 逐个审阅 |


## 开发

以下命令仅用于开发者本地构建与测试，与最终用户无关（最终产物是自包含的 `.vsix`）：

```bash
npm ci
npm run compile   # TypeScript 严格类型检查
npm test          # 单元测试（76 例：core/ 纯逻辑 + host/ 端到端修改流程）
npm run build     # esbuild 打包 + 复制 Webview 资源到 dist/ui/
npm run package   # 产出 .vsix
npm run test:integration   # xvfb-run 启动真实 VS Code 跑集成测试（Linux 自动 headless）
```

在 VS Code 中按 F5 启动 Extension Development Host。设计规格见 `structured-batch-edit-spec.md`，UI 交付物见 `UI-DELIVERY.md`。

## 发布前

- `publisher` 已设为 `ghemail`（与 `multi-project-tool` 的 Marketplace publisher 一致）；发布到 Marketplace 需使用同一账号。仅上传 GitHub 不需要该字段。
- `repository` 已指向 `https://github.com/Amos666/replace-json-yaml-edit.git`。
- `.vsix` 安装包与 `test/testdata/` 测试数据不进入 Git（见 `.gitignore`），安装包由 CI 构建并挂到 GitHub Release。
- `npm run package` 产出 `.vsix`；esbuild 以 `--legal-comments=linked` 提取第三方许可注释，`THIRD-PARTY-NOTICES.md` 随包分发。
- 超大工作区可调 `batchReplace.maxFiles`（默认 5000）；面板顶部筛选条件越具体，扫描越快。
- 在真实 VS Code 中按 §10.6 清单走查 Light / Dark / High Contrast / High Contrast Light 四主题，并手动走一遍 Webview 的「扫描 → 预览 → 应用 → Ctrl+Z」交互（自动化集成测试已覆盖 应用 → 撤销 部分）。

## 许可

MIT。第三方许可见 `THIRD-PARTY-NOTICES.md`；Codicon 图标由 Microsoft Corporation 提供，依 CC BY 4.0 使用（全文见 `licenses/codicons-LICENSE.txt`），其构建脚本依 MIT 许可。
