/**
 * 离线验证：模拟 host 网关的 SRC 模式服务发现（dsh-api-gateway 的
 * collectSrcClaims / resolveSrcDescriptor 逻辑），确认 NotesService 的
 * @Remote 方法（用假 decorator context 复刻）能被正确发现。
 * 用法：node scripts/verify-host.mjs（需要本机 profile 的 @deepseek-ai 依赖可解析，
 * 或在仓库同级有 node_modules 链接；详见 README「开发验证」。）
 */
import { Context } from "@deepseek-ai/cordis";
import { remoteMethods } from "@deepseek-ai/dsh-typert-protocol";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// 隔离测试目录：不碰真实 $DSH_HOME
process.env.DSH_HOME = join(dirname(fileURLToPath(import.meta.url)), "..", ".test-home");
const { NotesService } = await import(new URL("../lib/index.js", import.meta.url).href);

const results = [];
function check(name, ok, detail) {
	results.push({ name, ok, detail });
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const ctx = new Context();
const service = new NotesService(ctx);
service.notes = [];
service.organizerSessionId = null;

// 1. 服务按 "notes" key 注册
check("ctx 上注册为 notes 服务", ctx.reflect.props.notes?.type === "service", `type=${ctx.reflect.props.notes?.type}`);

// 2. typertRemote 绑定存在且 namespace 正确
const original = ctx.reflect.props.notes?.value ?? service;
const binding = Reflect.get(original, "typertRemote");
check(
	"typertRemote 绑定",
	binding !== void 0 && binding.namespace === "notes" && binding.serviceKey === "notes",
	JSON.stringify(binding ? { namespace: binding.namespace, serviceKey: binding.serviceKey } : null)
);

// 3. remoteMethods 发现全部 7 个方法（模拟 collectSrcClaims）
const methods = remoteMethods(original).map((c) => c.method ?? c.exportName);
const expected = ["list", "add", "update", "remove", "markOrganized", "clear", "setOrganizerSession"];
check("remoteMethods 发现全部方法", expected.every((m) => methods.includes(m)) && methods.length === expected.length, methods.join(","));

// 4. 模拟 SRC 参数名解析（gateway 用 Function.prototype.toString 解析参数名）
function methodParameterNames(service, method) {
	let prototype = Object.getPrototypeOf(service);
	let implementation;
	while (prototype !== null) {
		const descriptor = Object.getOwnPropertyDescriptor(prototype, method);
		if (descriptor !== void 0 && "value" in descriptor && typeof descriptor.value === "function") {
			implementation = descriptor.value;
			break;
		}
		prototype = Object.getPrototypeOf(prototype);
	}
	const source = Function.prototype.toString.call(implementation);
	const open = source.indexOf("(");
	const close = source.indexOf(")", open + 1);
	return source.slice(open + 1, close).trim() === "" ? [] : source.slice(open + 1, close).split(",").map((p) => p.trim());
}
check("list 无参数", JSON.stringify(methodParameterNames(service, "list")) === "[]");
check("add(input) 参数名=wire", JSON.stringify(methodParameterNames(service, "add")) === '["input"]');

// 5. 功能冒烟：add / list / markOrganized / update / remove / clear
// 短文本不派子代理：summary 直接等于原文
const addRes = await service.add({ text: "  测试笔记  ", source: { sessionId: "s1", messageId: "m1" } });
check("add 返回全量", Array.isArray(addRes.notes) && addRes.notes.length === 1 && addRes.notes[0].text === "测试笔记");
check("add 短文本 summary=原文", addRes.notes[0].summary === "测试笔记");
const id = addRes.notes[0].id;
const orgRes = service.markOrganized({ id, organized: true });
check("markOrganized", orgRes.notes[0].organized === true);
const updRes = service.update({ id, text: "新文本" });
check("update", updRes.notes[0].text === "新文本");
const remRes = service.remove({ id });
check("remove", remRes.notes.length === 0);
check("clear", service.clear().notes.length === 0);
const orgSession = service.setOrganizerSession({ sessionId: "session-abc" });
check("setOrganizerSession", orgSession.organizerSessionId === "session-abc");
check("list 返回 organizerSessionId", service.list().organizerSessionId === "session-abc");

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 项通过`);
if (failed.length > 0) process.exit(1);
