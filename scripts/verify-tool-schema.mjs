/**
 * 模拟 dsh-tools 输出校验：用 ajv 校验 notes_read 的新输出 schema 是否接受
 * NotesService.list() 的真实返回（含 source 字段的笔记数组）。
 * 注意：DSL 的属性级 required:true 转写为 raw JSON Schema 的对象级 required 数组。
 */
import Ajv from "ajv";

const noteListSchema = {
	type: "object",
	additionalProperties: false,
	properties: {
		notes: {
			type: "array",
			items: {
				type: "object",
				additionalProperties: false,
				properties: {
					id: { type: "string" },
					text: { type: "string" },
					organized: { type: "boolean" },
					createdAt: { type: "number" },
					updatedAt: { type: "number" },
					summary: {
						oneOf: [{ type: "string" }, { type: "null" }]
					},
					summarizeError: {
						oneOf: [{ type: "string" }, { type: "null" }]
					},
					source: {
						oneOf: [
							{ type: "object", additionalProperties: true },
							{ type: "null" }
						]
					}
				},
				required: ["id", "text", "organized", "createdAt", "updatedAt"]
			}
		}
	},
	required: ["notes"]
};

const ajv = new Ajv({ strict: false });
const validate = ajv.compile(noteListSchema);

const cases = [
	{
		name: "消息来源笔记（source 对象 + summary）+ 手动笔记（source null / summary null）",
		value: {
			notes: [
				{ id: "a", text: "关键结论", summary: "提炼的核心内容", organized: false, createdAt: 1, updatedAt: 2, source: { sessionId: "s1", messageId: "m1", kind: "message" } },
				{ id: "b", text: "手动添加", summary: null, organized: true, createdAt: 3, updatedAt: 4, source: null }
			]
		}
	},
	{
		name: "无 source 字段（兼容旧数据）",
		value: { notes: [{ id: "c", text: "旧笔记", organized: false, createdAt: 5, updatedAt: 6 }] }
	},
	{
		name: "空列表",
		value: { notes: [] }
	}
];

let failed = 0;
for (const c of cases) {
	const ok = validate(c.value);
	console.log(`${ok ? "PASS" : "FAIL"}  ${c.name}`);
	if (!ok) {
		failed += 1;
		console.log("  errors:", JSON.stringify(validate.errors));
	}
}
if (failed > 0) process.exit(1);
