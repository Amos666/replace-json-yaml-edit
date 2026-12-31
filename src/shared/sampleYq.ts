/**
 * 「指令模板」内置默认示例的 yq v4 脚本：覆盖当前支持的全部语法形态（赋值 / 相对更新 |= /
 * 运算赋值 / 派生值 / 删除）。每行都必须能被 parseYqSubset 解析（无错误行，切回表单
 * 不触发丢失确认）；表达式内容可直接作为 yq CLI 参数执行；yqExpr 测试以此为护栏，
 * 改语法前先改这里。
 */
export const YQ_SAMPLE = [
  '# 修改表达式示例（yq v4 子集）——每行一条语句，整行 # 开头为注释；按需保留或删除',
  '# 路径：.a.b.c 等价 $.a.b.c；数组元素 .servers[0]；通配 .servers[*] 与 .servers[] 作用于每一项',
  '# 值：数字 / 布尔 / null 裸写（按字面量类型写入）；字符串加引号，含空格必须加引号',
  '# 行级注解：整行 # (停用) 语句 / # (严格) 语句 —— 切回表单时保留停用与严格变更标记',
  '',
  '# ── 设置值 ──',
  '.service.timeout = 45',
  '.service.name = "order-service"',
  ".service.motd = '请保持简洁'",
  '.service.debug = true',
  '.service.endpoints[0].url = "/healthz"',
  '.service.endpoints[*].weight = 10',
  '',
  '# ── 相对更新：. 表示目标自身原值（yq 的 |= 语义），支持 + - * / ──',
  '.service.retries |= . + 1',
  '.service.endpoints[*].weight |= . * 2',
  '',
  '# ── 派生值：直接读文档里的其他字段参与运算 ──',
  '.service.url = .service.host + ":" + .service.port',
  '',
  '# ── 删除 ──',
  'del(.service.legacyMode)',
  'del(.service.deprecated[*])',
  '',
  '# ── 本表达式可直接交给 yq 命令行执行（示例）──',
  '# 1) 安装 yq v4（https://github.com/mikefarah/yq），把语句用 | 串成一条命令：',
  "#    yq -i '.service.timeout = 45 | .service.retries |= . + 1 | del(.service.legacyMode)' 配置.yaml",
  '# 2) 先去掉 -i 预览输出，确认无误再加 -i 写回文件',
].join('\n');
