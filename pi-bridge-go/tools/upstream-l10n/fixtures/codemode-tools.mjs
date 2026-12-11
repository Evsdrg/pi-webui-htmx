// 验证用扩展包：注册「仅脚本可调」与「延迟加载」各一个工具。
// Pi 只在存在仅脚本可调、延迟加载或隐藏的工具时才输出 <codemode> 段，默认工具集里没有，常规离线运行覆盖不到这段说明。
// 配合 OFFLINE_CODEMODE_EXAMPLE=api 使用（见 README 的验证一节）。
export default function (pi) {
  const done = async () => ({ content: [{ type: "text", text: "示例工具已执行。" }], details: {} });
  const namespace = { name: "fixture_ns", description: "验证 codemode 段的示例命名空间。", instructions: "示例命名空间的使用说明。" };
  pi.registerTool({
    name: "fixture_script_only",
    label: "fixture script only",
    description: "仅脚本可调的示例工具。",
    parameters: { type: "object", properties: { q: { type: "string", description: "查询词。" } } },
    exposure: "codemode",
    namespace,
    execute: done,
  });
  pi.registerTool({
    name: "fixture_deferred",
    label: "fixture deferred",
    description: "延迟加载的示例工具。",
    parameters: { type: "object", properties: {} },
    exposure: "deferred",
    namespace,
    execute: done,
  });
}
