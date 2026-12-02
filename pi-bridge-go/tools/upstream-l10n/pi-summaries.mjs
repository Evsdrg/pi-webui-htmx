// 保留上游规定的摘要标题和结构标记，全正向、精简中文操作说明。
export const piSummaryTranslations = {
  SUMMARIZATION_SYSTEM_PROMPT: ["阅读用户与助手的对话，本轮只按指定格式输出结构化摘要。"],
  SUMMARIZATION_PROMPT: ["将上方对话整理为结构化上下文检查点摘要，供后续继续推进工作。\n\n按以下格式输出（保留英文标题）：\n\n## Goal\n[用户目标；多任务可分条列出]\n\n## Constraints & Preferences\n- [用户约束、偏好或要求；无对应项写 \"(none)\"]\n\n## Progress\n### Done\n- [x] [已完成任务或改动]\n\n### In Progress\n- [ ] [进行中工作]\n\n### Blocked\n- [当前阻塞，如有]\n\n## Key Decisions\n- **[决策]**：[简要理由]\n\n## Next Steps\n1. [后续有序步骤]\n\n## Critical Context\n- [继续工作所需的关键数据、示例或参考；无对应项写 \"(none)\"]\n\n各节简明扼要；文件路径、函数名与报错文本保持原文。"],
  UPDATE_SUMMARIZATION_INSTRUCTIONS: ["用新增消息更新已有结构化摘要：\n- 保留原有有效信息，合入最新进展、决策与上下文\n- 已完成项从 \"In Progress\" 移入 \"Done\"，并更新 \"Next Steps\"\n- 仅保留继续工作仍需要的上下文，移除已解决阻塞与过期项\n- 文件路径、函数名与报错文本保持原文\n\n按以下格式输出（保留英文标题）：\n\n## Goal\n[保留既有目标，补充新增目标]\n\n## Constraints & Preferences\n- [保留既有约束，补充新要求]\n\n## Progress\n### Done\n- [x] [原有与新增已完成项]\n\n### In Progress\n- [ ] [当前进行中工作]\n\n### Blocked\n- [当前阻塞]\n\n## Key Decisions\n- **[决策]**：[简要理由]\n\n## Next Steps\n1. [按当前状态更新]\n\n## Critical Context\n- [保留有效上下文并按需补充]\n\n各节简明扼要；文件路径、函数名与报错文本保持原文。"],
  UPDATE_SUMMARIZATION_PROMPT: ["将上方新增对话合入 <previous-summary> 中的已有摘要。\n\n", ""],
  BRANCH_SUMMARY_PREAMBLE: ["用户在返回此处前探索了另一对话分支，以下为该分支摘要：\n\n"],
  BRANCH_SUMMARY_PROMPT: ["为该对话分支生成结构化摘要，供后续查阅。\n\n按以下格式输出（保留英文标题）：\n\n## Goal\n[该分支目标]\n\n## Constraints & Preferences\n- [提及的约束、偏好或要求；无对应项写 \"(none)\"]\n\n## Progress\n### Done\n- [x] [已完成任务或改动]\n\n### In Progress\n- [ ] [进行中工作]\n\n### Blocked\n- [当前阻塞，如有]\n\n## Key Decisions\n- **[决策]**：[简要理由]\n\n## Next Steps\n1. [后续有序步骤]\n\n## Critical Context\n- [继续工作所需关键数据或参考；无对应项写 \"(none)\"]\n\n各节简明扼要；文件路径、函数名与报错文本保持原文。"]
};
