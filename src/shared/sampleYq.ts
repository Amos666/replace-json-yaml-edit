/**
 * 「载入示例」的 yq 子集示例脚本：覆盖当前支持的全部语法形态（设置值 / 数组与通配路径 /
 * 派生值表达式 / 追加 / 删除）。每行都必须能被 parseYqSubset 解析（无错误行，切回表单
 * 不触发丢失确认）；yqExpr 测试以此为护栏，改语法前先改这里。
 */
export const YQ_SAMPLE = [
  '# 修改表达式示例（yq v4 子集）——每行一条语句，整行 # 开头为注释；按需保留或删除',
  '# 路径：.a.b.c 等价 $.a.b.c；数组元素 .servers[0]；通配 .servers[*] 作用于每一项',
  '# 值：数字 / 布尔裸写（按目标键原类型写入）；字符串加引号，含空格必须加引号',
  '',
  '# ── 设置值 ──',
  '.service.timeout = 45',
  '.service.name = "order-service"',
  ".service.motd = '请保持简洁'",
  '.service.debug = true',
  '.service.endpoints[0].url = "/healthz"',
  '.service.endpoints[*].weight = 10',
  '',
  '# ── 派生值：${$...} 读取扫描时原值，支持 + - * / 与 concat(...) ──',
  '.service.retries = ${$.service.baseRetries} * 2',
  '.service.url = concat(${$.service.host}, ":", ${$.service.port})',
  '',
  '# ── 追加：目标原值 + 值 ──',
  '.service.retries += 1',
  '',
  '# ── 删除 ──',
  'del(.service.legacyMode)',
  'del(.service.deprecated[*])',
].join('\n');
