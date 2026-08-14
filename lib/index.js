/**
 * dsh-note-sidebar — host half.
 *
 * 提供一个 `ctx.notes` TypertRemoteService（namespace `notes`），浏览器半边通过
 * `/api` Remote 调用它做增删改查；笔记持久化在 `$DSH_HOME/notes/notes.json`。
 *
 * 激活时还会在 `$DSH_HOME/.agent-presets/note-organizer/` 写入一个最小 agent 预设
 * （只挂 dsh-note-sidebar/tool，即只有读取/更新笔记的工具），供"整理 agent"
 * 会话使用。
 *
 * Remote 方法用纯 JS 复刻 TS 装饰器（Remote(name) 的 context.addInitializer 立即执行），
 * 标记表按 prototype 键控且幂等，HMR 重复挂载安全。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { Remote, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";

export const name = "dsh-note-sidebar";
export const inject = [];

/** 复刻 @Remote(name) 装饰器：在实例上立即执行其 addInitializer。 */
function remoteMethod(instance, method, exportName) {
	const context = {
		kind: "method",
		name: method,
		private: false,
		static: false,
		addInitializer: (fn) => fn.call(instance)
	};
	(exportName === void 0 ? Remote(method) : Remote(exportName))(void 0, context);
}

function dshHome() {
	return process.env.DSH_HOME ?? join(homedir(), ".dsh");
}
function notesDir() {
	return join(dshHome(), "notes");
}
function notesFile() {
	return join(notesDir(), "notes.json");
}
function organizerFile() {
	return join(notesDir(), "organizer-session.json");
}
function presetDir() {
	return join(dshHome(), ".agent-presets", "note-organizer");
}

function readJson(file, fallback) {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return fallback;
	}
}
function writeJson(file, value) {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, JSON.stringify(value, null, 2));
}

function newId() {
	return globalThis.crypto.randomUUID();
}

/** 小于该长度的文本不派子代理提炼，直接以原文作为摘要（避免浪费一次模型调用）。 */
const SUMMARY_MIN_LENGTH = 80;

/** 笔记整理预设的组合文件（agent 平面：只有整理工具）。 */
const ORGANIZER_COMPOSITION = `# 笔记整理预设 —— 由 dsh-note-sidebar 插件自动生成。
# 只做一件事：整理侧边栏笔记。没有 shell、文件、上网、子代理等任何其它能力。
- id: persona
  name: '@deepseek-ai/dsh-persona'
  config:
    text: >-
      你是「笔记整理助手」。你唯一的工作是整理用户侧边栏里的笔记：先调用 notes_read
      读取全部笔记，然后进行归类、去重、提炼和总结，用 notes_update / notes_mark_organized
      把整理结果写回（例如在笔记文本前加上分类标签，或把已整理条目标记为 organized）。
      只做笔记整理这一件事，不要执行任何其它任务。

- id: note-tools
  name: 'dsh-note-sidebar/tool'
`;
const ORGANIZER_META = `name: 笔记整理
description: 仅用于整理侧边栏笔记的最小 Agent：只能读取和更新笔记，专注总结与归类。
`;

/** 激活时确保整理预设存在（幂等；失败只告警，不阻断插件激活）。 */
function ensureOrganizerPreset() {
	try {
		const dir = presetDir();
		const composition = join(dir, "agent.cordis.yml");
		const meta = join(dir, "preset.yml");
		if (!existsSync(composition)) {
			mkdirSync(dir, { recursive: true });
			writeFileSync(composition, ORGANIZER_COMPOSITION);
		}
		if (!existsSync(meta)) {
			mkdirSync(dir, { recursive: true });
			writeFileSync(meta, ORGANIZER_META);
		}
	} catch (error) {
		console.error(`[dsh-note-sidebar] 写入整理预设失败: ${String(error)}`);
	}
}

/**
 * `ctx.notes` 服务。Remote namespace 名与 Cordis key 都是 `notes`。
 * 方法签名必须是"普通标识符参数"（gateway 的 SRC 模式会解析源码参数名作为 wire 字段）。
 */
class NotesService extends TypertRemoteService {
	notes;
	organizerSessionId;

	constructor(ctx) {
		super(ctx, "notes");
		this.notes = readJson(notesFile(), []);
		this.organizerSessionId = readJson(organizerFile(), null);
		for (const method of [
			"list",
			"add",
			"update",
			"remove",
			"markOrganized",
			"clear",
			"setOrganizerSession"
		]) remoteMethod(this, method);
	}

	persist() {
		writeJson(notesFile(), this.notes);
		writeJson(organizerFile(), this.organizerSessionId);
	}

	/** 全量读取：{ notes, organizerSessionId }。 */
	list() {
		return { notes: this.notes, organizerSessionId: this.organizerSessionId };
	}

	/**
	* 提炼核心内容（热修改封装）：
	* 每次调用都带时间戳动态 import ./summarize.js，因此修改该文件后
	* 【无需重启 dsh web】，下次保存笔记即用新代码。
	* @returns {ok:true, summary} 成功；{ok:false, error} 失败（原因直接给前端展示）。
	*/
	async summarizeText(text, sessionId, direction) {
		const moduleUrl = new URL(`./summarize.js?t=${Date.now()}`, import.meta.url).href;
		const mod = await import(moduleUrl);
		return mod.summarizeText(this.ctx, text, sessionId, direction);
	}

	/**
	* 新增一条笔记：立即落库并返回（不阻塞保存），随后用子代理在后台提炼
	* 核心内容写入 summary。
	* input: { text, source?, sessionId?, direction? }
	* direction: "" / "generic"（通用）；"list"（清单提取）；其它字符串为自定义整理指令。
	* 提炼失败/超时/无父 agent 时 summary 保持 null（前端回退展示截断原文）。
	*/
	async add(input) {
		const text = typeof input?.text === "string" ? input.text.trim() : "";
		if (text === "") throw new Error("note text must be a non-empty string");
		const note = {
			id: newId(),
			text,
			source: input.source ?? null,
			createdAt: Date.now(),
			updatedAt: Date.now(),
			organized: false,
			summary: null,
			summarizeError: null
		};
		this.notes = [note, ...this.notes];
		this.persist();
		// 短文本直接以原文为摘要；长文本【异步】派子代理提炼，不阻塞保存
		if (text.length >= SUMMARY_MIN_LENGTH) {
			const direction = typeof input?.direction === "string" && input.direction.trim() !== "" ? input.direction : null;
			void this.summarizeText(text, input?.sessionId, direction).then((result) => {
				note.summarizeError = result.ok ? null : result.error;
				if (result.ok && result.summary !== null) {
					note.summary = result.summary;
					note.updatedAt = Date.now();
				}
				this.persist();
			}).catch((error) => {
				// 动态 import 或意外异常兜底：必定写入可见原因
				note.summarizeError = String(error && error.message ? error.message : error);
				this.persist();
			});
		} else {
			note.summary = text;
			this.persist();
		}
		return { notes: this.notes };
	}

	/** 编辑文本。input: { id, text } */
	update(input) {
		const note = this.notes.find((candidate) => candidate.id === input?.id);
		if (note === void 0) throw new Error(`note ${JSON.stringify(input?.id)} not found`);
		const text = typeof input?.text === "string" ? input.text.trim() : "";
		if (text === "") throw new Error("note text must be a non-empty string");
		note.text = text;
		note.updatedAt = Date.now();
		this.persist();
		return { notes: this.notes };
	}

	/** 删除。input: { id } */
	remove(input) {
		this.notes = this.notes.filter((candidate) => candidate.id !== input?.id);
		this.persist();
		return { notes: this.notes };
	}

	/** 标记已整理 / 未整理。input: { id, organized } */
	markOrganized(input) {
		const note = this.notes.find((candidate) => candidate.id === input?.id);
		if (note === void 0) throw new Error(`note ${JSON.stringify(input?.id)} not found`);
		note.organized = input?.organized === true;
		note.updatedAt = Date.now();
		this.persist();
		return { notes: this.notes };
	}

	/** 清空。 */
	clear() {
		this.notes = [];
		this.persist();
		return { notes: this.notes };
	}

	/** 记录整理 agent 会话 id（面板重开时重新绑定）。input: { sessionId } */
	setOrganizerSession(input) {
		this.organizerSessionId =
			typeof input?.sessionId === "string" && input.sessionId !== "" ? input.sessionId : null;
		this.persist();
		return { organizerSessionId: this.organizerSessionId };
	}
}

export function apply(ctx) {
	// Service 构造器已自动 reflect.provide("notes", this)，不要再手动 provide。
	new NotesService(ctx);
	ensureOrganizerPreset();
}

export { NotesService };
