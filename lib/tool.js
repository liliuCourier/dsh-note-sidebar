/**
 * dsh-note-sidebar/tool —— 供「笔记整理」agent 预设挂载的工具插件。
 *
 * 只在预设的 standing 组合里挂载（agent 平面），因此这些工具只对加入该预设的
 * agent 可见：整理 agent 有 读/更新/标记 笔记的完整能力，但没有任何 shell、
 * 文件、上网等其它工具。
 */
import { defineTool } from "@deepseek-ai/dsh-tools";

export const name = "dsh-note-sidebar/tool";
export const inject = ["tools", "notes"];

function noteListSchema(properties) {
	return {
		type: "object",
		additionalProperties: false,
		properties: {
			notes: {
				type: "array",
				required: true,
				description: "笔记列表（新的在前）。",
				items: {
					type: "object",
					additionalProperties: false,
					properties: {
						id: { type: "string", required: true, description: "笔记 id。" },
						text: { type: "string", required: true, description: "笔记全文。" },
						organized: { type: "boolean", required: true, description: "是否已整理。" },
						createdAt: { type: "number", required: true, description: "创建时间戳（ms）。" },
						updatedAt: { type: "number", required: true, description: "更新时间戳（ms）。" },
						summary: {
							description: "子代理提炼的核心内容摘要；短文本或提炼失败时为 null。",
							oneOf: [{ type: "string" }, { type: "null" }]
						},
						summarizeError: {
							description: "子代理提炼失败的原因；成功或提炼中为 null。",
							oneOf: [{ type: "string" }, { type: "null" }]
						},
						source: {
							description: "笔记来源：消息保存时为 { sessionId, messageId, kind }，手动添加为 null。",
							oneOf: [
								{ type: "object", additionalProperties: true, description: "来源信息。" },
								{ type: "null" }
							]
						}
					}
				}
			},
			...properties
		}
	};
}

export function apply(ctx, config = {}) {
	const tools = config.tools ?? ["read", "update", "markOrganized"];

	if (tools.includes("read")) {
		ctx.tools.register(defineTool({
			name: "notes_read",
			description: "读取侧边栏中的全部笔记（新的在前）。整理工作从这里开始：先读全量笔记，再归类、去重、提炼，把结果写回。",
			parameters: {},
			output: {
				schema: noteListSchema({}),
				render: (_args, value) => [{
					type: "text",
					text: `共 ${value.notes.length} 条笔记（未整理 ${value.notes.filter((n) => !n.organized).length} 条）。`
				}]
			},
			async execute() {
				// 工具输出只暴露笔记列表（organizerSessionId 是面板内部状态，不给 agent）
				const all = ctx.notes.list();
				return { notes: all.notes };
			}
		}));
	}

	if (tools.includes("update")) {
		ctx.tools.register(defineTool({
			name: "notes_update",
			description: "用新文本替换一条笔记（例如在前面加上分类标签，或把多条相关笔记合并）。返回更新后的全量列表。",
			parameters: {
				id: { type: "string", required: true, description: "要更新的笔记 id。" },
				text: { type: "string", required: true, description: "新的完整笔记文本。" }
			},
			output: {
				schema: noteListSchema({}),
				render: (_args, value) => [{
					type: "text",
					text: `已更新笔记。当前共 ${value.notes.length} 条。`
				}]
			},
			async execute(args) {
				return ctx.notes.update({ id: args.id, text: args.text });
			}
		}));
	}

	if (tools.includes("markOrganized")) {
		ctx.tools.register(defineTool({
			name: "notes_mark_organized",
			description: "把一条笔记标记为已整理 / 未整理。整理完成后用它标记，方便用户区分。",
			parameters: {
				id: { type: "string", required: true, description: "要标记的笔记 id。" },
				organized: { type: "boolean", required: true, description: "true 标记已整理，false 取消。" }
			},
			output: {
				schema: noteListSchema({}),
				render: (_args, value) => [{
					type: "text",
					text: `标记完成。当前共 ${value.notes.length} 条。`
				}]
			},
			async execute(args) {
				return ctx.notes.markOrganized({ id: args.id, organized: args.organized });
			}
		}));
	}
}
