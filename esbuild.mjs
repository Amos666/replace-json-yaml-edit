import * as esbuild from 'esbuild';
import { existsSync } from 'node:fs';
import { cp, mkdir, rm } from 'node:fs/promises';

const watch = process.argv.includes('--watch');

// Webview 静态资源（HTML/CSS/JS/Codicon 字体）随 .vsix 分发，见 src/shared/protocol.ts
// 注意：panel.js 由 esbuild 单独打包（见下方 webview 上下文），此处只拷贝静态资源。
async function copyUiAssets() {
  if (!existsSync('src/ui')) return;
  await mkdir('dist/ui', { recursive: true });
  await cp('src/ui', 'dist/ui', { recursive: true });
  // panel.js 由 webview 打包上下文产出，删除拷贝来的源码版本避免覆盖
  await rm('dist/ui/panel.js', { force: true });
  // 源码模块目录（core/views/ui）与入口 main.js 会被 esbuild 打进 panel.js，无需随包分发
  await rm('dist/ui/core', { recursive: true, force: true });
  await rm('dist/ui/views', { recursive: true, force: true });
  await rm('dist/ui/ui', { recursive: true, force: true });
  await rm('dist/ui/main.js', { force: true });
}

/**
 * Webview 入口单独打包：src/ui 下按职责拆成多个 ES 模块，
 * 由 src/ui/main.js 统一装配，产出单个 dist/ui/panel.js（IIFE）。
 * 这样 UI 层内部也能有真正的文件级分层与显式 import 依赖方向。
 */
const webviewCtx = await esbuild.context({
  entryPoints: ['src/ui/main.js'],
  outfile: 'dist/ui/panel.js',
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2020',
  legalComments: 'none',
  logLevel: 'info',
});

const ctx = await esbuild.context({
  entryPoints: ['src/extension.ts'],
  outfile: 'dist/extension.js',
  bundle: true,
  external: ['vscode'],
  format: 'cjs',
  platform: 'node',
  // jsonc-parser 的 UMD 入口含无法静态打包的 require('./impl/format')，优先用 ESM 入口
  mainFields: ['module', 'main'],
  target: 'node18',
  sourcemap: true,
  // 提取第三方许可注释到 dist/extension.js.LEGAL.txt（§3.1 License 合规）
  legalComments: 'linked',
  logLevel: 'info',
});

if (watch) {
  await copyUiAssets();
  await ctx.watch();
  await webviewCtx.watch();
  console.log('esbuild: watching for changes...');
} else {
  await ctx.rebuild();
  await copyUiAssets();
  await webviewCtx.rebuild();
  await ctx.dispose();
  await webviewCtx.dispose();
}
