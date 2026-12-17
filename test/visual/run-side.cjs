/** 侧栏视觉核验启动器：同 run-visual.cjs，外加 CDP 远程调试端口供外部截图。 */

const path = require('node:path');
const { runTests } = require('@vscode/test-electron');

const ROOT = path.resolve(__dirname, '../..');

runTests({
  version: '1.146.0',
  cachePath: path.join(ROOT, '.vscode-test'),
  extensionDevelopmentPath: ROOT,
  extensionTestsPath: path.join(__dirname, 'side-suite.cjs'),
  launchArgs: [
    process.env.BATCH_REPLACE_VISUAL_WS,
    '--disable-gpu',
    '--no-sandbox',
    '--remote-debugging-port=9222',
  ],
  extensionTestsEnv: {
    BATCH_REPLACE_VISUAL_DIR: process.env.BATCH_REPLACE_VISUAL_DIR,
  },
})
  .then(code => process.exit(code))
  .catch(e => {
    console.error(e);
    process.exit(1);
  });
