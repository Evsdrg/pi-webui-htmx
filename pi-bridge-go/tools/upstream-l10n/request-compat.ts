// 原生中文提示词由版本补丁提供；这里只保留可见思考语言与 Responses 兼容。

const REASONING_BLOCK_OPEN = "<reasoning-language>";
const REASONING_BLOCK_ZH = `${REASONING_BLOCK_OPEN}
可见思考与推理全程使用简体中文，从第一个字开始保持中文。代码、标识符、文件路径、命令和技术术语保持原文。本规则约束可见思考；最终回复语言以用户的明确要求为准。
</reasoning-language>`;

function reasoningMode(): "off" | "auto" | "zh" {
	const raw = (process.env.PI_ZH_REASONING ?? "auto").trim().toLowerCase();
	if (raw === "off" || raw === "0" || raw === "false" || raw === "no") return "off";
	if (raw === "zh" || raw === "cn" || raw === "chinese" || raw === "中文" || raw === "1" || raw === "true") return "zh";
	return "auto";
}

/** 去掉 MC/pi 注入的块，留下用户真正写的那段文本（用于 auto 判定） */
function userAuthoredText(raw: string): string {
	let s = raw;
	s = s.replace(/<!--[\s\S]*?-->/g, "");
	s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "");
	s = s.replace(/<ctx-search-hint>[\s\S]*?<\/ctx-search-hint>/gi, "");
	s = s.replace(/<ctx-search-auto>[\s\S]*?<\/ctx-search-auto>/gi, "");
	s = s.replace(/<instruction[^>]*>[\s\S]*?<\/instruction>/gi, "");
	s = s.replace(/<user-profile>[\s\S]*?<\/user-profile>/gi, "");
	s = s.replace(/<session-history[^>]*>[\s\S]*?<\/session-history[^>]*>/gi, "");
	s = s.replace(/<project-memory>[\s\S]*?<\/project-memory>/gi, "");
	s = s.replace(/<\/?[A-Za-z][^<>]*>/g, "");
	s = s.replace(/§\d+§/g, "");
	return s.trim();
}

/** 中文提问中常见的引导词；用于“汉字很少但确实是中文”的短句 */
const ZH_CUES = [
	"你好", "请", "帮我", "帮忙", "看看", "看下", "解释", "说明", "总结", "分析",
	"修复", "实现", "优化", "排查", "处理", "继续", "为什么", "怎么", "是否", "能否",
	"支持", "设置", "中文", "思考", "问题", "报错", "代码", "文件", "这个", "那个",
];

function looksChinese(text: string): boolean {
	if (!text) return false;
	let han = 0;
	let cjkPunct = 0;
	for (const ch of text) {
		const cp = ch.codePointAt(0) ?? 0;
		if ((cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf)) han += 1;
		else if ((cp >= 0x3000 && cp <= 0x303f) || (cp >= 0xff00 && cp <= 0xffef)) cjkPunct += 1;
	}
	if (han >= 4) return true;
	if (han >= 2 && cjkPunct > 0) return true;
	if (han >= 2 && ZH_CUES.some((cue) => text.includes(cue))) return true;
	return false;
}

/** 思考被显式关掉时不必注入（Anthropic 是 thinking.type=disabled，Responses 是 reasoning.effort=none/disabled） */
function thinkingExplicitlyOff(payload: Record<string, unknown>): boolean {
	const thinking = payload.thinking;
	if (thinking && typeof thinking === "object") {
		const type = (thinking as { type?: unknown }).type;
		if (type === "disabled") return true;
	}
	const reasoning = payload.reasoning;
	if (reasoning && typeof reasoning === "object") {
		const effort = (reasoning as { effort?: unknown }).effort;
		if (effort === "none" || effort === "disabled") return true;
	}
	return false;
}

/** 只认主会话系统提示词：MC 的 historian/dreamer 子代理用 --system-prompt，不含这些结构标记。
 * 注意 <cwd> 在 1.9.1 起对子代理会话也会追加（buildSystemPromptSections 无条件写入），
 * 单靠它不足以区分主/子会话；但子代理的自定义提示词没有 <rules>/<docs>/文档标题，
 * 命中数到不了阈值 2，故不会误判。改动这里前先确认子代理载荷的命中数仍低于阈值。 */
const HARNESS_PROMPT_MARKERS = ["智能体框架文档（", "<rules>", "<docs>", "<cwd>"];
const TEMPLATE_DETECT_MIN = 2;
function looksLikeHarness(payload: Record<string, unknown>): boolean {
	for (const slot of systemSlots(payload)) {
		const text = slot.get();
		if (HARNESS_PROMPT_MARKERS.filter((m) => text.includes(m)).length >= TEMPLATE_DETECT_MIN) return true;
	}
	return false;
}

/** 取「最后一个真正含文本的 user 项」的文本槽位（工具结果也是 role=user，但不是对话回合锚点） */
function lastUserTextSlot(payload: Record<string, unknown>): { get: () => string; set: (v: string) => void } | null {
	const list = Array.isArray(payload.messages)
		? (payload.messages as unknown[])
		: Array.isArray(payload.input)
			? (payload.input as unknown[])
			: null;
	if (!list) return null;
	for (let i = list.length - 1; i >= 0; i -= 1) {
		const item = list[i];
		if (!item || typeof item !== "object") continue;
		const record = item as { role?: unknown; content?: unknown };
		if (record.role !== "user") continue;
		const content = record.content;
		if (typeof content === "string") {
			return { get: () => content, set: (v) => { (item as { content: string }).content = v; } };
		}
		if (!Array.isArray(content)) continue;
		for (const part of content) {
			if (!part || typeof part !== "object") continue;
			const p = part as { type?: unknown; text?: unknown };
			if ((p.type === "text" || p.type === "input_text") && typeof p.text === "string") {
				const target = part as { text: string };
				return { get: () => target.text, set: (v) => { target.text = v; } };
			}
		}
	}
	return null;
}

function injectReasoningLanguage(payload: Record<string, unknown>): number {
	const mode = reasoningMode();
	if (mode === "off") return 0;
	if (!looksLikeHarness(payload)) return 0;
	if (thinkingExplicitlyOff(payload)) return 0;
	const slot = lastUserTextSlot(payload);
	if (!slot) return 0;
	const current = slot.get();
	if (current.includes(REASONING_BLOCK_OPEN)) return 0; // 幂等：已经在场就不重复插
	if (mode === "auto" && !looksChinese(userAuthoredText(current))) return 0;
	slot.set(`${REASONING_BLOCK_ZH}\n\n${current}`);
	return 1;
}

function systemSlots(payload: Record<string, unknown>): Array<{ get: () => string; set: (v: string) => void }> {
	const slots: Array<{ get: () => string; set: (v: string) => void }> = [];
	const push = (holder: Record<string, unknown>, key: string) => {
		if (typeof holder?.[key] === "string") {
			slots.push({ get: () => holder[key] as string, set: (v) => void (holder[key] = v) });
		}
	};
	const pushContent = (holder: Record<string, unknown>) => {
		const content = holder?.content;
		if (typeof content === "string") {
			slots.push({ get: () => holder.content as string, set: (v) => void (holder.content = v) });
			return;
		}
		if (Array.isArray(content)) {
			content.forEach((part, i) => {
				if (part && typeof (part as Record<string, unknown>).text === "string") {
					slots.push({
						get: () => (content[i] as Record<string, unknown>).text as string,
						set: (v) => void ((content[i] as Record<string, unknown>).text = v),
					});
				}
			});
		}
	};
	const isSystemRole = (role: unknown) => role === "system" || role === "developer";

	push(payload, "instructions"); // openai-responses（可选顶层字段）
	push(payload, "system"); // anthropic-messages（字符串形态）
	// anthropic-messages 也允许 system 是 content-block 数组：[{type:"text",text:"..."}]，
	// 实测 CPA-Messages 就是这种形态。漏了它会让尾巴翻译在这条通道上静默地什么都不做。
	const systemArr = payload.system;
	if (Array.isArray(systemArr)) {
		systemArr.forEach((part, i) => {
			if (part && typeof (part as Record<string, unknown>).text === "string") {
				slots.push({
					get: () => (systemArr[i] as Record<string, unknown>).text as string,
					set: (v) => void ((systemArr[i] as Record<string, unknown>).text = v),
				});
			}
		});
	}
	const google = payload.systemInstruction as Record<string, unknown> | string | undefined; // google-generative-ai
	if (typeof google === "string") {
		slots.push({ get: () => payload.systemInstruction as string, set: (v) => void (payload.systemInstruction = v) });
	} else if (google && Array.isArray(google.parts)) {
		const parts = google.parts as Array<Record<string, unknown>>;
		parts.forEach((part, i) => {
			if (typeof part?.text === "string") {
				slots.push({ get: () => parts[i].text as string, set: (v) => void (parts[i].text = v) });
			}
		});
	}
	for (const listKey of ["input", "messages"]) {
		const list = payload[listKey];
		if (!Array.isArray(list)) continue;
		for (const msg of list) {
			if (msg && isSystemRole((msg as Record<string, unknown>).role)) pushContent(msg as Record<string, unknown>);
		}
	}
	return slots;
}

type ReasoningEntry = {
	id?: string;
	/** 仅在 verbatim 模式下保留原始签名 JSON */
	signature?: string;
	/** 仅在 content 模式，或签名损坏需回退明文时保留 */
	plaintext?: string;
	parsedOk: boolean;
};

type ReasoningGroup = {
	model?: unknown;
	texts: string[];
	callIds: string[];
	entries: ReasoningEntry[];
};

/** 每会话保留的快照分组上限（超出即丢最旧，防止长会话无限占内存） */
const REASONING_GROUP_LIMIT = 8192;

const reasoningSnapshots = new Map<string, ReasoningGroup[]>();

export const __testing = {
	snapshotCount: (sessionKey: string): number => reasoningSnapshots.get(sessionKey)?.length ?? 0,
	peekSnapshots: (sessionKey: string): ReasoningGroup[] => reasoningSnapshots.get(sessionKey) ?? [],
	clearSnapshots: (): void => reasoningSnapshots.clear(),
};

function reasoningPatchDisabled(): boolean {
	return process.env.PI_RESPONSES_REASONING_RESTORE === "0";
}

/** 本补丁只对「要求回传思考内容」的模型生效（子串匹配，默认 deepseek） */
function reasoningPatchApplies(modelId: unknown): boolean {
	if (typeof modelId !== "string" || modelId.length === 0) return false;
	const raw = process.env.PI_RESPONSES_REASONING_MODELS;
	const wanted = (raw === undefined ? "deepseek" : raw)
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter((s) => s.length > 0);
	const id = modelId.toLowerCase();
	return wanted.some((w) => id.includes(w));
}

function reasoningSessionKey(ctx: unknown): string {
	const sessionManager = (ctx as { sessionManager?: { getSessionId?: () => unknown } } | undefined)?.sessionManager;
	try {
		const id = sessionManager?.getSessionId?.();
		return typeof id === "string" ? id : "";
	} catch {
		return "";
	}
}

/** context 钩子：仅为命中目标模型的会话按当前模式抓取最小必要快照 */
function snapshotReasoning(messages: unknown[], ctx: unknown): void {
	const model = (ctx as { model?: Record<string, unknown> } | undefined)?.model;
	const sessionKey = reasoningSessionKey(ctx);
	// 非目标模型不建快照，切换模型时同步清掉同会话旧快照避免常驻内存。
	if (!model || !reasoningPatchApplies(model.id)) {
		reasoningSnapshots.delete(sessionKey);
		return;
	}
	const mode = reasoningPlaintextMode();
	const groups: ReasoningGroup[] = [];
	for (const raw of messages) {
		const message = raw as Record<string, unknown> | undefined;
		if (!message || message.role !== "assistant" || !Array.isArray(message.content)) continue;
		// 跨模型时 pi 自己也会把 thinking 降级成 text，这里同步排除
		if (message.provider !== model.provider || message.api !== model.api || message.model !== model.id) {
			continue;
		}
		const group: ReasoningGroup = {
			model: message.model,
			texts: [],
			callIds: [],
			entries: [],
		};
		for (const rawPart of message.content) {
			const part = rawPart as Record<string, unknown> | undefined;
			if (!part || typeof part !== "object") continue;
			if (part.type === "thinking") {
				if (typeof part.thinkingSignature === "string" && part.thinkingSignature.length > 0) {
					let id: string | undefined;
					let parsedOk = false;
					try {
						const parsed = JSON.parse(part.thinkingSignature);
						if (parsed && typeof parsed === "object") {
							parsedOk = true;
							const rawId = (parsed as Record<string, unknown>).id;
							if (typeof rawId === "string" && rawId.length > 0) id = rawId;
						}
					} catch {
						/* 签名损坏：按需回退明文 */
					}
					const rawPlain = typeof part.thinking === "string" ? part.thinking : "";
					const entry: ReasoningEntry = { parsedOk };
					if (id !== undefined) entry.id = id;
					if (mode === "verbatim") entry.signature = part.thinkingSignature;
					else if (mode === "content" || !parsedOk) {
						if (rawPlain.length > 0) entry.plaintext = rawPlain;
					}
					group.entries.push(entry);
				}
			} else if (part.type === "text") {
				if (typeof part.text === "string" && part.text.length > 0) group.texts.push(part.text);
			} else if (part.type === "toolCall") {
				if (typeof part.id === "string" && part.id.length > 0) group.callIds.push(part.id.split("|")[0]);
			}
		}
		if (group.entries.length > 0) groups.push(group);
	}
	if (groups.length === 0) reasoningSnapshots.delete(sessionKey);
	else reasoningSnapshots.set(sessionKey, groups.slice(-REASONING_GROUP_LIMIT));
}

/**
 * 重建一个 reasoning item。
 * 保留 id/summary/encrypted_content（与 pi 平时发出的形态一致，未知字段会被
 * DeepSeek 忽略），并补上 DeepSeek 认的明文 content（reasoning_text）。
 * 没有任何内容可回传时返回 null —— 空的 reasoning item 满足不了要求，不如不补。
 */
/**
 * 补回的 item 用哪种形态，由 PI_RESPONSES_REASONING_MODE 决定：
 *
 *  minimal（默认）—— 回一个存在标记（type/id/status），不带任何内容。
 *     依据：pi 给 chat 端点做的 DeepSeek 后门就是注入**空** reasoning_content，
 *     说明服务端校验可能只看“在不在”。实测代价：sparklerV2 那个会话（888 条被清空）
 *     请求体只从 1.87 MB 涨到 1.94 MB（+4%）。
 *  content —— 只回传 DeepSeek 文档认可的明文 content: reasoning_text。
 *  verbatim —— thinkingSignature 里 pi 自己存的那个 item 原样交回。
 *     这是 MC 没插手时 pi 会发出的形态，但**很贵**：同一个会话实测 1.87 MB → 5.37 MB，
 *     长会话里足以把请求推回窗口上限，所以只在确实需要升级时用。
 *
 * 哪种形态才能真止住 400 尚无法从离线证据定下（而且已发现“旧 reasoning 缺失”反而不必然
 * 触发 400：同一水位的一次 pass 就成功过）。不会弄坏结构——万一服务端不认，得到的是
 * 与今天同类的 400，而不是新的报错。
 *
 * 没有任何东西可发时返回 null —— 空的 reasoning item 满足不了要求，不如不补。
 */
function reasoningPlaintextMode(): "verbatim" | "content" | "minimal" {
	const mode = process.env.PI_RESPONSES_REASONING_MODE;
	return mode === "verbatim" || mode === "content" ? mode : "minimal";
}

function buildReasoningItem(
	entry: ReasoningEntry,
	mode: "verbatim" | "content" | "minimal",
): Record<string, unknown> | null {
	const text = entry.plaintext ?? "";
	if (mode === "verbatim" && entry.signature) {
		try {
			const raw = JSON.parse(entry.signature);
			if (raw && typeof raw === "object") {
				const item: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
				if (item.type !== "reasoning") item.type = "reasoning";
				if (item.status === undefined) item.status = "completed";
				return item;
			}
		} catch {
			/* 签名损坏：退化成最小形态 */
		}
	}
	const item: Record<string, unknown> = { type: "reasoning", status: "completed" };
	if (entry.id !== undefined) item.id = entry.id;
	if (mode === "content" && text.length > 0) item.content = [{ type: "reasoning_text", text }];
	// minimal：什么都不带；但如果连签名都读不出来，至少把明文带上（否则毫无信息量）
	if (mode === "minimal" && !entry.parsedOk && text.length > 0) {
		item.content = [{ type: "reasoning_text", text }];
	}
	if (mode === "content" && item.content === undefined) return null;
	return item;
}

/** 该 payload item 属于快照里的哪一组（从 from 起单调向前找，找不到返回 -1） */
function findGroupForItem(item: Record<string, unknown>, groups: ReasoningGroup[], from: number): number {
	if (item.type === "function_call" || item.type === "custom_tool_call") {
		const callId = typeof item.call_id === "string" ? item.call_id : undefined;
		if (callId === undefined) return -1;
		for (let i = from; i < groups.length; i++) if (groups[i].callIds.includes(callId)) return i;
		return -1;
	}
	if (item.type === "message" && item.role === "assistant") {
		const content = item.content;
		const first = Array.isArray(content) ? (content[0] as Record<string, unknown> | undefined) : undefined;
		const text = typeof first?.text === "string" ? first.text : undefined;
		if (text === undefined) return -1;
		for (let i = from; i < groups.length; i++) if (groups[i].texts.includes(text)) return i;
		return -1;
	}
	return -1;
}

/** 主逻辑：把 MC 丢掉的 reasoning 补回 payload.input（原地修改） */
function restoreReasoningInput(
	payload: Record<string, unknown>,
	sessionKey: string,
): { inserted: number; filled: number } {
	const input = payload.input;
	const snapshot = reasoningSnapshots.get(sessionKey) ?? [];
	if (!Array.isArray(input) || snapshot.length === 0) return { inserted: 0, filled: 0 };
	const payloadModel = typeof payload.model === "string" ? payload.model : undefined;
	// 只认同模型的分组：换模型后旧签名本就不该回传
	const groups = payloadModel === undefined ? snapshot : snapshot.filter((g) => g.model === payloadModel);
	if (groups.length === 0) return { inserted: 0, filled: 0 };
	const mode = reasoningPlaintextMode();

	// —— 1) content 模式：给已有 reasoning item 补明文 ——
	let filled = 0;
	if (mode === "content") {
		const plaintextById = new Map<string, string>();
		for (const group of groups) {
			for (const entry of group.entries) {
				if (entry.id && entry.plaintext) plaintextById.set(entry.id, entry.plaintext);
			}
		}
		for (const raw of input) {
			const item = raw as Record<string, unknown> | undefined;
			if (!item || item.type !== "reasoning") continue;
			const text = typeof item.id === "string" ? plaintextById.get(item.id) : undefined;
			if (text === undefined) continue;
			const content = item.content;
			const hasText =
				Array.isArray(content) &&
				content.some((p) => {
					const part = p as Record<string, unknown> | undefined;
					return typeof part?.text === "string" && part.text.length > 0;
				});
			if (hasText) continue;
			item.content = [{ type: "reasoning_text", text }];
			filled++;
		}
	}

	// —— 2) 定位每一组在 payload 里的最早出现位置 ——
	const firstIndex = new Map<number, number>();
	let cursor = 0;
	for (let i = 0; i < input.length; i++) {
		const item = input[i] as Record<string, unknown> | undefined;
		if (!item || typeof item !== "object") continue;
		const groupIndex = findGroupForItem(item, groups, cursor);
		if (groupIndex < 0) continue;
		cursor = groupIndex;
		if (!firstIndex.has(groupIndex)) firstIndex.set(groupIndex, i);
	}

	// —— 3) 从后往前插入，避免索引漂移 ——
	let inserted = 0;
	const targets = [...firstIndex.entries()].sort((a, b) => b[1] - a[1]);
	for (const [groupIndex, index] of targets) {
		const group = groups[groupIndex];
		const items: Record<string, unknown>[] = [];
		for (const entry of group.entries) {
			const item = buildReasoningItem(entry, mode);
			if (item) items.push(item);
		}
		if (items.length === 0) continue;
		// 幂等：紧邻前面已有同一批 reasoning（重试/重复触发）就不重复插
		const prev = index > 0 ? (input[index - 1] as Record<string, unknown> | undefined) : undefined;
		if (
			prev &&
			prev.type === "reasoning" &&
			typeof prev.id === "string" &&
			items.some((it) => it.id === prev.id)
		) {
			continue;
		}
		input.splice(index, 0, ...items);
		inserted += items.length;
	}
	return { inserted, filled };
}

/**
 * 补回动作在 stderr 报几行（每进程上限 5 行），便于事后核对。
 * 这是“真动手改请求体”的路径，静默执行不好排查：下一出现 400 时能一眼看到
 * 到底是没执行、还是执行了但没补对。
 */
const REASONING_RESTORE_REPORT_LIMIT = 5;
let reasoningRestoreReports = 0;
function warnReasoningRestore(model: unknown, inserted: number, filled: number, error?: unknown): void {
	const shown = reasoningRestoreReports++ < REASONING_RESTORE_REPORT_LIMIT;
	if (!shown) return;
	if (error !== undefined) {
		process.stderr.write(
			`[responses-reasoning] 补回失败，本请求按原样发出：${error instanceof Error ? error.message : String(error)}\n`,
		);
		return;
	}
	process.stderr.write(
		`[responses-reasoning] model=${String(model)} 模式=${reasoningPlaintextMode()} 补回 reasoning item ${inserted} 个、给 ${filled} 个已有 item 补上明文 reasoning_text\n`,
	);
}


export default function (pi: any) {
  pi.on("context", (event: { messages?: unknown[] }, ctx: unknown) => {
    if (reasoningPatchDisabled()) return;
    try { if (Array.isArray(event.messages)) snapshotReasoning(event.messages, ctx); } catch {}
  });
  // 回合结束、关闭时立即释放，避免空闲期常驻。Pi 切换、新建或 fork 会话时先向旧会话的扩展
  // 发出 session_shutdown（agent-session-runtime 的 teardownCurrent），由同一个处理器覆盖。
  pi.on("agent_end", (_event: unknown, ctx: unknown) => reasoningSnapshots.delete(reasoningSessionKey(ctx)));
  pi.on("session_shutdown", () => reasoningSnapshots.clear());
  pi.on("before_provider_request", (event: { payload?: Record<string, unknown> }, ctx: unknown) => {
    const payload = event.payload;
    if (!payload || typeof payload !== "object") return;
    let changed = injectReasoningLanguage(payload) > 0;
    if (!reasoningPatchDisabled() && reasoningPatchApplies(payload.model)) {
      try {
        const { inserted, filled } = restoreReasoningInput(payload, reasoningSessionKey(ctx));
        if (inserted || filled) { changed = true; warnReasoningRestore(payload.model, inserted, filled); }
      } catch (error) { warnReasoningRestore(payload.model, -1, -1, error); }
    }
    if (changed) return payload;
  });
}
