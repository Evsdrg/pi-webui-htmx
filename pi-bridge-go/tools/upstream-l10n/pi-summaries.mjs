// 保留上游规定的摘要标题和结构标记，仅翻译操作说明及占位说明。
export const piSummaryTranslations = {
  SUMMARIZATION_SYSTEM_PROMPT: ["你是上下文摘要助手。阅读用户与 AI 助手的对话，严格按指定格式生成结构化摘要。\n\n不要继续对话，不要回答其中的问题，只输出结构化摘要。"],
  SUMMARIZATION_PROMPT: ["上面的消息是待总结的对话。请生成结构化的上下文检查点摘要，供另一个语言模型继续工作。\n\n严格使用以下格式（保留标题）：\n\n## Goal\n[用户想完成什么？会话涉及多个任务时可列多项。]\n\n## Constraints & Preferences\n- [用户提出的约束、偏好或要求]\n- [未提及时写 \"(none)\"]\n\n## Progress\n### Done\n- [x] [已完成的任务或改动]\n\n### In Progress\n- [ ] [当前工作]\n\n### Blocked\n- [阻碍进展的问题，如有]\n\n## Key Decisions\n- **[决策]**：[简要理由]\n\n## Next Steps\n1. [下一步工作的有序列表]\n\n## Critical Context\n- [继续工作所需的数据、示例或参考]\n- [不适用时写 \"(none)\"]\n\n各节保持简洁。文件路径、函数名和错误消息保留原文。"],
  UPDATE_SUMMARIZATION_INSTRUCTIONS: ["用新信息更新已有结构化摘要。规则：\n- 保留之前摘要的全部已有信息\n- 添加新消息中的进展、决策和上下文\n- 更新 Progress：完成的项从 \"In Progress\" 移到 \"Done\"\n- 根据已完成工作更新 \"Next Steps\"\n- 文件路径、函数名和错误消息保留原文\n- 已不相关的内容可以去掉\n\n严格使用以下格式（保留标题）：\n\n## Goal\n[保留已有目标；任务扩展时添加新目标]\n\n## Constraints & Preferences\n- [保留已有内容，添加新发现]\n\n## Progress\n### Done\n- [x] [同时包含之前和新近完成的项]\n\n### In Progress\n- [ ] [按进展更新当前工作]\n\n### Blocked\n- [当前阻塞；解决后去掉]\n\n## Key Decisions\n- **[决策]**：[简要理由]（保留之前的决策，添加新决策）\n\n## Next Steps\n1. [按当前状态更新]\n\n## Critical Context\n- [保留重要上下文，按需补充]\n\n各节保持简洁。文件路径、函数名和错误消息保留原文。"],
  UPDATE_SUMMARIZATION_PROMPT: ["上面是新增的对话消息，请合入 <previous-summary> 标签中的已有摘要。\n\n", ""],
  BRANCH_SUMMARY_PREAMBLE: ["用户在返回这里之前探索了另一个对话分支。\n以下是那次探索的摘要：\n\n"],
  BRANCH_SUMMARY_PROMPT: ["为这个对话分支生成结构化摘要，供以后返回时使用。\n\n严格使用以下格式（保留标题）：\n\n## Goal\n[用户在这个分支中想完成什么？]\n\n## Constraints & Preferences\n- [提及的约束、偏好或要求]\n- [未提及时写 \"(none)\"]\n\n## Progress\n### Done\n- [x] [已完成的任务或改动]\n\n### In Progress\n- [ ] [已经开始但尚未完成的工作]\n\n### Blocked\n- [阻碍进展的问题，如有]\n\n## Key Decisions\n- **[决策]**：[简要理由]\n\n## Next Steps\n1. [继续这项工作所需的下一步]\n\n各节保持简洁。文件路径、函数名和错误消息保留原文。"]
};
