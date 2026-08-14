/**
 * 笔记提炼逻辑（独立文件，便于热修改）：
 * lib/index.js 通过带时间戳的动态 import 每次调用都重新加载本文件，
 * 因此修改本文件后【无需重启 dsh web】，下次保存笔记即生效。
 */
/** 提炼超时（子代理整轮：思考 + 输出）。不设 token 上限，单一整理任务自然用不了多少。 */
export const SUMMARY_TIMEOUT_MS = 60000;
/** structured_output 的输出 schema（harness 强制校验子代理的输出格式）。 */
export const SUMMARY_OUTPUT_SCHEMA = {
	type: "object",
	additionalProperties: false,
	properties: {
		summary: { type: "string", description: "总结" }
	},
	required: ["summary"]
};

/**
 * 根据用户选择的整理方向生成子代理指令。
 * @param direction - "" / "generic"（通用总结）；"list"（清单提取）；其它字符串视为自定义指令。
 * @returns 注入 prompt 的指令文本。
 */
export function buildPrompt(direction) {
	const base = [
		"请提炼下面这段文本的核心内容，然后必须调用 structured_output 工具提交结果：",
		"- summary 字段输出总结；",
		"- 保留关键结论、数字、专有名词与行动点；",
		"- 不得调用任何其它工具。"
	];
	if (direction === "list") {
		base.push("", "本段文本若为清单/列举性质（功能、步骤、分类、要点等），请完整保留每一条目，按清单形式逐条输出，不要删减或合并条目。");
	} else if (typeof direction === "string" && direction.trim() !== "" && direction !== "generic") {
		base.push("", `用户要求的整理方向：${direction.trim()}`);
	}
	base.push("", "文本：");
	return base.join("\n");
}

/**
* 提炼核心内容：派一个 harness 原生 one-shot 子代理（ctx.subagents.start,
* provider "spawn"），用 harness 双向约束它【只做整理、不允许发散】：
*  - toolFilter: { allow: [] } —— 屏蔽全部全局工具，碰不到 shell/文件/上网；
*  - outputSchema —— 强制子代理通过 harness 的 structured_output 工具
*    提交结构化结果（{ summary }），输出格式受 schema 校验；
*    （structured_output 是子代理 scope-local 工具，不受 toolFilter 影响）
*  - persona 限定唯一任务；不设 token 上限（单一任务用不了多少；设上限反而截断）。
* @param ctx - 宿主 context（取 subagents / agents 服务）。
* @param text - 待提炼文本。
* @param sessionId - 保存操作所属的会话（用于定位 live 父代理）。
* @param direction - 整理方向（"" 通用；"list" 清单提取；其它字符串为自定义指令）。
* @returns {ok:true, summary} 成功；{ok:false, error} 失败（原因直接给前端展示）。
*/
export async function summarizeText(ctx, text, sessionId, direction) {
	const subagents = ctx.get("subagents");
	const agents = ctx.get("agents");
	if (subagents === void 0 || typeof subagents.start !== "function" || agents === void 0) {
		return { ok: false, summary: null, error: `子代理服务不可用（subagents=${typeof subagents} agents=${typeof agents}）` };
	}
	const parent = typeof sessionId === "string" && sessionId !== "" ? agents.get(sessionId) : void 0;
	if (parent === void 0) {
		return { ok: false, summary: null, error: "当前会话的 agent 不在线（无法作为父代理）" };
	}
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new Error("summarize timeout")), SUMMARY_TIMEOUT_MS);
	let run;
	try {
		run = await subagents.start("spawn", {
			label: "笔记提炼",
			prompt: [{ type: "text", text: buildPrompt(direction) + text }],
			parent,
			persona: "你是笔记提炼助手。你的唯一任务是提炼用户给定文本的核心内容，最后必须调用 structured_output 工具提交精简总结，不得执行任何其他任务。",
			// harness 约束 1：屏蔽全部全局工具 —— 子代理无法发散到 shell/文件/上网等
			toolFilter: { allow: [] },
			// harness 约束 2：结构化输出 —— 子代理必须经 structured_output 提交 { summary }
			outputSchema: SUMMARY_OUTPUT_SCHEMA,
			signal: controller.signal
		});
		const result = await run.result;
		// 结构化结果优先：只要 structured_output 提交了合法 summary 就算成功
		if (result.structured !== void 0 && typeof result.structured.summary === "string" && result.structured.summary.trim() !== "") {
			return { ok: true, summary: result.structured.summary.trim(), error: null };
		}
		return { ok: false, summary: null, error: `子代理未提交结构化总结（stopReason=${result.stopReason}）` };
	} catch (error) {
		return { ok: false, summary: null, error: String(error && error.message ? error.message : error) };
	} finally {
		clearTimeout(timer);
		// dispose 与返回解耦：即便 dispose 挂起，结果也已写入笔记（不再出现"无反馈"）
		if (run !== void 0) void run.dispose().catch(() => void 0);
	}
}
