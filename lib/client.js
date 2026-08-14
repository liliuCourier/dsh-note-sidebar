/**
 * dsh-note-sidebar — browser half（手写 bundle，无需构建）。
 *
 * 提供：
 *  1. 侧边栏底部（sidebar.footer.action）一个「笔记」按钮；
 *  2. 浮动右侧面板（shell.overlay）：笔记列表 CRUD + 「整理 agent」迷你对话；
 *  3. 每条助手消息（conversation.chat.assistant-actions）一个「存入笔记」按钮。
 *
 * host↔browser 通信：走与官方 api-gateway 相同的原始 RPC 通道
 * （connection.rpc.call("/api", "notes/<method>", { args })），host 端
 * NotesService 的 @Remote 方法由网关按 SRC 模式从活服务直接寻址，无需客户端
 * typert descriptors / $mount。
 */
window.__ModuleLoader__.load({
	id: "dsh-note-sidebar",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let primitives = require("@deepseek-ai/dsh-client-ui-primitives");

		// ── 文案 ────────────────────────────────────────────────────────────────
		const NS = "noteSidebar";
		const zh = {
			"button.title": "笔记",
			"panel.title": "笔记侧边栏",
			"panel.close": "关闭",
			"notes.title": "笔记",
			"notes.empty": "还没有笔记。对话里点「存入笔记」，或在这里手动添加。",
			"notes.addPlaceholder": "添加一条笔记…",
			"notes.add": "添加",
			"notes.delete": "删除",
			"notes.organized": "已整理",
			"notes.markOrganized": "标记为已整理",
			"notes.unmarkOrganized": "取消已整理",
			"notes.refresh": "刷新",
			"notes.saved": "已存入笔记",
			"notes.saveFailed": "存入笔记失败",
			"notes.addFailed": "添加失败",
			"direction.title": "整理方向",
			"direction.generic": "通用总结",
			"direction.list": "清单提取",
			"direction.customPlaceholder": "自定义整理方向…（如：列出所有功能点）",
			"direction.use": "使用"
		};
		const en = {
			"button.title": "Notes",
			"panel.title": "Note Sidebar",
			"panel.close": "Close",
			"notes.title": "Notes",
			"notes.empty": "No notes yet. Save one from a message, or add it here.",
			"notes.addPlaceholder": "Add a note…",
			"notes.add": "Add",
			"notes.delete": "Delete",
			"notes.organized": "Organized",
			"notes.markOrganized": "Mark organized",
			"notes.unmarkOrganized": "Unmark",
			"notes.refresh": "Refresh",
			"notes.saved": "Saved to notes",
			"notes.saveFailed": "Failed to save note",
			"notes.addFailed": "Failed to add note",
			"direction.title": "Organize as",
			"direction.generic": "General summary",
			"direction.list": "Extract list",
			"direction.customPlaceholder": "Custom direction… (e.g. list all capabilities)",
			"direction.use": "Use"
		};

		// ── 面板开关（跨 slot 通信的模块级小 store）──────────────────────────────
		function createPanelStore() {
			let open = false;
			const listeners = new Set();
			return {
				isOpen: () => open,
				setOpen(value) {
					open = value;
					for (const listener of listeners) listener();
				},
				toggle() {
					open = !open;
					for (const listener of listeners) listener();
				},
				subscribe(listener) {
					listeners.add(listener);
					return () => listeners.delete(listener);
				}
			};
		}
		const panelStore = createPanelStore();

		/** 笔记变更通知（消息保存 → 面板自动刷新）。 */
		function createNotesBus() {
			const listeners = new Set();
			return {
				notify() {
					for (const listener of listeners) listener();
				},
				subscribe(listener) {
					listeners.add(listener);
					return () => listeners.delete(listener);
				}
			};
		}
		const notesBus = createNotesBus();

		// ── 小工具函数 ────────────────────────────────────────────────────────────
		function contentText(parts) {
			if (!Array.isArray(parts)) return "";
			return parts
				.filter((part) => part && part.type === "text" && typeof part.text === "string")
				.map((part) => part.text)
				.join("");
		}
		/** 从 UI 助手 blocks（assistant-step 节点 / turn-tail closing.finalNode）提取文本。 */
		function blockText(blocks) {
			if (!Array.isArray(blocks)) return "";
			return blocks
				.filter((block) => block && block.kind === "text" && typeof block.text === "string")
				.map((block) => block.text)
				.join("");
		}
		/** 限长截断：超过 max 字符加省略号。 */
		function truncate(text, max) {
			if (typeof text !== "string" || text.length <= max) return text;
			return text.slice(0, max).trimEnd() + "…";
		}
		/** 面板里展示的文本：优先子代理提炼的 summary；提炼中显示占位；否则回退原文。 */
		function displayText(note, now) {
			if (note && typeof note.summary === "string" && note.summary.trim() !== "") return note.summary;
			if (note && typeof note.text === "string" && note.text.length >= 80 && now - note.updatedAt < 30000) {
				return "（核心内容整理中…）";
			}
			return note ? note.text : "";
		}
		/** 笔记变更通知 + 后续多次延迟刷新（等后台子代理提炼完成后把摘要刷出来）。 */
		function notifyNotesChanged() {
			notesBus.notify();
			for (const ms of [3000, 6000, 12000]) {
				window.setTimeout(() => notesBus.notify(), ms);
			}
		}
		/** 兼容两种响应形状：{ok,value|error} 或 {result:{ok,value|error}}。 */
		function foldResult(response) {
			const r = response && response.result !== void 0 ? response.result : response;
			return r && r.ok === true && r.value !== void 0
				? { ok: true, value: r.value }
				: { ok: false, error: r && r.error ? r.error : { message: String(r) } };
		}
		/**
		* 与 api-gateway 客户端内部相同的原始 RPC 通道（connection.rpc.call("/api", endpoint…)）。
		* 不依赖 $mount / descriptors：host 端网关按 SRC 模式从活服务直接寻址 notes/*。
		* input 对应 host 方法唯一的 input 参数（wire 字段 "input"）。
		*/
		async function notesRpc(connection, method, input) {
			try {
				const res = await connection.rpc.call(
					"/api",
					`notes/${method}`,
					input === void 0 ? { args: {} } : { args: { input } }
				);
				return foldResult(res);
			} catch (e) {
				return { ok: false, error: { message: String(e && e.message ? e.message : e) } };
			}
		}
		function extractEvents(response) {
			const folded = foldResult(response);
			if (!folded.ok) return [];
			const v = folded.value;
			// history 每项是 { event, view? } 包装，必须解包 .event
			const unwrap = (row) => (row && row.event ? row.event : row);
			if (Array.isArray(v)) return v.map(unwrap).filter(Boolean);
			if (Array.isArray(v.events)) return v.events.map(unwrap).filter(Boolean);
			if (Array.isArray(v.rows)) return v.rows.map(unwrap).filter(Boolean);
			return [];
		}
		function icon(name, fallback) {
			return primitives[name] !== void 0 ? primitives[name] : fallback;
		}
		const MessageText = primitives.MessageText;
		const MarkdownText = primitives.MarkdownText;
		const Tooltip = primitives.Tooltip;
		const IconClose = icon("IconCloseOutline16", "✕");
		const IconPencil = icon("IconEditOutline16", "✎");

		// ── 样式（内联，保持简单）─────────────────────────────────────────────────
		const s = {
			button: { display: "inline-flex", alignItems: "center", justifyContent: "center", width: 28, height: 28, borderRadius: 8, border: "none", background: "transparent", color: "var(--dsw-alias-label-tertiary, #888)", cursor: "pointer", padding: 0 },
			buttonHover: { background: "var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.15))", color: "var(--dsw-alias-label-secondary, #555)" },
			panel: { position: "fixed", right: 12, top: 64, maxHeight: "calc(100vh - 96px)", width: 300, maxWidth: "92vw", zIndex: 1100, display: "flex", flexDirection: "column", background: "var(--dsw-alias-bg-base, #fff)", border: "1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.12))", borderRadius: 12, boxShadow: "0 8px 32px rgba(0,0,0,.18)", fontFamily: "var(--dsw-font-family, system-ui)", overflow: "hidden" },
			header: { display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 16px", borderBottom: "1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.08))", fontWeight: 600, fontSize: 15 },
			body: { flex: 1, overflowY: "auto", padding: 12, display: "flex", flexDirection: "column", gap: 10 },
			section: { display: "flex", flexDirection: "column", gap: 8 },
			sectionTitle: { fontSize: 12, fontWeight: 600, color: "var(--dsw-alias-label-tertiary, #888)", textTransform: "uppercase", letterSpacing: ".04em" },
			note: { display: "flex", flexDirection: "column", gap: 6, padding: "8px 10px", borderRadius: 10, background: "var(--dsw-alias-interactive-bg-hover-solid, rgba(128,128,128,.08))", fontSize: 13, lineHeight: "20px", position: "relative" },
			noteActions: { display: "flex", gap: 6, alignItems: "center" },
			smallButton: { display: "inline-flex", alignItems: "center", gap: 4, border: "none", borderRadius: 6, padding: "3px 8px", fontSize: 12, cursor: "pointer", background: "var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12))", color: "var(--dsw-alias-label-secondary, #555)" },
			primaryButton: { display: "inline-flex", alignItems: "center", gap: 6, border: "none", borderRadius: 8, padding: "7px 12px", fontSize: 13, fontWeight: 600, cursor: "pointer", background: "var(--dsw-specific-strong-accent, #4d6bfe)", color: "#fff" },
			textarea: { width: "100%", boxSizing: "border-box", border: "1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.2))", borderRadius: 8, padding: "8px 10px", fontSize: 13, resize: "vertical", minHeight: 44, background: "var(--dsw-alias-bg-base, #fff)", color: "var(--dsw-alias-label-primary, #111)", fontFamily: "inherit" },
			inputRow: { display: "flex", gap: 6, alignItems: "flex-end" },
			bubble: { padding: "8px 12px", borderRadius: 12, fontSize: 13, lineHeight: "20px", whiteSpace: "pre-wrap", wordBreak: "break-word", maxWidth: "88%" },
			bubbleUser: { alignSelf: "flex-end", background: "var(--dsw-specific-bubble, #4d6bfe)", color: "#fff" },
			bubbleAssistant: { alignSelf: "flex-start", background: "var(--dsw-alias-interactive-bg-hover-solid, rgba(128,128,128,.1))", color: "var(--dsw-alias-label-primary, #111)" },
			chat: { display: "flex", flexDirection: "column", gap: 8, minHeight: 120, maxHeight: 260, overflowY: "auto", padding: 4 },
			meta: { fontSize: 11, color: "var(--dsw-alias-label-caption, #999)" },
			viewerBackdrop: { position: "fixed", inset: 0, zIndex: 1200, background: "rgba(0,0,0,.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 },
			viewerCard: { maxWidth: 560, width: "100%", maxHeight: "80vh", display: "flex", flexDirection: "column", background: "var(--dsw-alias-bg-base, #fff)", borderRadius: 12, boxShadow: "0 12px 40px rgba(0,0,0,.3)", overflow: "hidden" },
			viewerHeader: { display: "flex", alignItems: "center", justifyContent: "space-between", padding: "10px 14px", borderBottom: "1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.08))", fontWeight: 600, fontSize: 14 },
			viewerBody: { padding: 14, overflowY: "auto", display: "flex", flexDirection: "column", gap: 10, fontSize: 13, lineHeight: "22px", whiteSpace: "pre-wrap", wordBreak: "break-word" },
			viewerSection: { fontWeight: 600, fontSize: 11, color: "var(--dsw-alias-label-tertiary, #888)", textTransform: "uppercase", letterSpacing: ".04em" },
			pickerBackdrop: { position: "fixed", inset: 0, zIndex: 1150, background: "rgba(0,0,0,.35)", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 },
			pickerCard: { width: 340, maxWidth: "92vw", display: "flex", flexDirection: "column", background: "var(--dsw-alias-bg-base, #fff)", borderRadius: 12, boxShadow: "0 12px 40px rgba(0,0,0,.3)", overflow: "hidden" },
			pickerBody: { padding: 12, display: "flex", flexDirection: "column", gap: 8 },
			pickerOption: { display: "block", width: "100%", textAlign: "left", border: "none", borderRadius: 8, padding: "9px 12px", fontSize: 13, cursor: "pointer", background: "var(--dsw-alias-interactive-bg-hover-solid, rgba(128,128,128,.08))", color: "var(--dsw-alias-label-primary, #111)" },
			pickerInput: { flex: 1, boxSizing: "border-box", border: "1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.2))", borderRadius: 8, padding: "7px 10px", fontSize: 13, background: "var(--dsw-alias-bg-base, #fff)", color: "var(--dsw-alias-label-primary, #111)" },
			resizeHandle: { position: "absolute", right: 0, bottom: 0, width: 16, height: 16, cursor: "nwse-resize", zIndex: 3, background: "linear-gradient(135deg, transparent 45%, var(--dsw-alias-label-tertiary, #999) 45%, var(--dsw-alias-label-tertiary, #999) 55%, transparent 55%)", borderBottomRightRadius: 12 },
			leftResize: { position: "absolute", left: -3, top: 0, bottom: 0, width: 8, cursor: "ew-resize", zIndex: 4, borderRadius: 4 },
			cardResize: { position: "absolute", right: 0, bottom: 0, width: 14, height: 14, cursor: "nwse-resize", zIndex: 2, background: "linear-gradient(135deg, transparent 40%, var(--dsw-alias-label-tertiary, #999) 40%, var(--dsw-alias-label-tertiary, #999) 52%, transparent 52%)", opacity: 0.6 }
		};

		// ── 侧边栏底部按钮 ────────────────────────────────────────────────────────
		function SidebarNoteButton({ t: tProp }) {
			const t = typeof tProp === "function" ? tProp : (key) => zh[key] ?? key;
			const [hover, setHover] = react.useState(false);
			const label = t("button.title");
			return react.createElement(Tooltip, {
				label,
				// 与原生侧边栏按钮一致：delayMs 500，使用默认 side 与圆角样式
				delayMs: 500,
				children: react.createElement(
					"button",
					{
						type: "button",
						"aria-label": label,
						style: { ...s.button, ...(hover ? s.buttonHover : {}) },
						onMouseEnter: () => setHover(true),
						onMouseLeave: () => setHover(false),
						onClick: () => panelStore.toggle()
					},
					typeof IconPencil === "string" ? IconPencil : react.createElement(IconPencil, { size: 14 })
				)
			});
		}

		// ── 整理方向选择器（保存前的浮层）─────────────────────────────────────────
		function DirectionPicker({ t, onPick, onCancel }) {
			const [custom, setCustom] = react.useState("");
			return react.createElement(
				"div",
				{ style: s.pickerBackdrop, onClick: onCancel },
				react.createElement(
					"div",
					{ style: s.pickerCard, onClick: (e) => e.stopPropagation() },
					react.createElement(
						"div",
						{ style: s.viewerHeader },
						react.createElement("span", null, t("direction.title")),
						react.createElement(
							"button",
							{ type: "button", "aria-label": t("panel.close"), style: s.button, onClick: onCancel },
							typeof IconClose === "string" ? IconClose : react.createElement(IconClose, { size: 14 })
						)
					),
					react.createElement(
						"div",
						{ style: s.pickerBody },
						["", "list"].map((dir) =>
							react.createElement(
								"button",
								{
									key: dir,
									type: "button",
									style: s.pickerOption,
									onClick: () => onPick(dir)
								},
								t(dir === "list" ? "direction.list" : "direction.generic")
							)
						),
						react.createElement(
							"div",
							{ style: { display: "flex", gap: 6 } },
							react.createElement("input", {
								style: s.pickerInput,
								placeholder: t("direction.customPlaceholder"),
								value: custom,
								onChange: (e) => setCustom(e.target.value),
								onKeyDown: (e) => {
									if (e.key === "Enter" && custom.trim() !== "") onPick(custom.trim());
								}
							}),
							react.createElement(
								"button",
								{ type: "button", style: s.primaryButton, disabled: custom.trim() === "", onClick: () => onPick(custom.trim()) },
								t("direction.use")
							)
						)
					)
				)
			);
		}

		// ── 助手消息「存入笔记」按钮 ──────────────────────────────────────────────
		function SaveNoteButton({ t: tProp, messageId, saveMessage }) {
			const t = typeof tProp === "function" ? tProp : (key) => zh[key] ?? key;
			const [saved, setSaved] = react.useState(false);
			const [failed, setFailed] = react.useState(false);
			const [pending, setPending] = react.useState(false);
			const [picking, setPicking] = react.useState(false);
			const label = t(saved ? "notes.saved" : "button.title");
			const runSave = async (direction) => {
				if (pending || messageId === void 0) return;
				setPending(true);
				setFailed(false);
				try {
					await saveMessage(messageId, direction);
					setSaved(true);
					window.setTimeout(() => setSaved(false), 1500);
				} catch (e) {
					setFailed(true);
					window.setTimeout(() => setFailed(false), 3000);
				} finally {
					setPending(false);
				}
			};
			return react.createElement(
				react.Fragment,
				null,
				react.createElement(Tooltip, {
					label: saved ? t("notes.saved") : (failed ? "存入笔记失败" : t("button.title")),
					// 与原生消息操作条按钮一致：side=bottom，使用 Tooltip 默认延迟与圆角样式
					side: "bottom",
					children: react.createElement(
						"button",
						{
							type: "button",
							"aria-label": label,
							style: {
								...s.button,
								...(saved ? { color: "var(--dsw-specific-strong-accent, #4d6bfe)" } : {}),
								...(failed ? { color: "var(--dsw-alias-state-error-primary, #d33)" } : {})
							},
							disabled: messageId === void 0 || pending,
							onClick: () => setPicking(true)
						},
						typeof IconPencil === "string" ? IconPencil : react.createElement(IconPencil, { size: 14 })
					)
				}),
				picking && react.createElement(DirectionPicker, {
					t,
					onPick: (direction) => {
						setPicking(false);
						void runSave(direction);
					},
					onCancel: () => setPicking(false)
				})
			);
		}

		/** 读取持久化的面板尺寸（用户拖拽缩放的结果）。 */
		function loadPanelSize() {
			try {
				const raw = window.localStorage.getItem("dsh-note-sidebar-size");
				if (raw) {
					const parsed = JSON.parse(raw);
					if (parsed && typeof parsed.w === "number") {
						return { w: Math.min(640, Math.max(220, parsed.w)), h: typeof parsed.h === "number" ? Math.min(window.innerHeight - 96, Math.max(200, parsed.h)) : null };
					}
				}
			} catch {}
			return { w: 300, h: null };
		}
		function clampSize(value, min, max) {
			return Math.min(max, Math.max(min, value));
		}

		// ── 浮动面板 ──────────────────────────────────────────────────────────────
		// 注意：slot 系统把注册时的 inject 返回对象【平铺】成组件 props
		// （参照 ui-goal 的 GoalDock({ onEdit, onPause, ... })），不是包在一个对象里。
		function NotesPanel({ t: tProp, api, sessions, notesCall }) {
			const t = typeof tProp === "function" ? tProp : (key) => zh[key] ?? key;
			const [open, setOpen] = react.useState(panelStore.isOpen());
			const [notes, setNotes] = react.useState([]);
			const [draft, setDraft] = react.useState("");
			const [busy, setBusy] = react.useState(false);
			const [feedback, setFeedback] = react.useState("");
			const [error, setError] = react.useState("");
			const [expandedIds, setExpandedIds] = react.useState({});
			// 每条卡片拖拽拉伸后的固定高度（展开态生效；收起时清除）
			const [cardHeights, setCardHeights] = react.useState({});
			// 拖拽拉伸单张卡片：拉高即展开全文并固定高度（内容超出滚动）
			const startCardResize = (note, e) => {
				e.preventDefault();
				e.stopPropagation();
				const startY = e.clientY;
				const startH = cardHeights[note.id] ?? 200;
				setExpandedIds((prev) => ({ ...prev, [note.id]: true }));
				const onMove = (ev) => {
					const h = clampSize(startH + (ev.clientY - startY), 80, 480);
					setCardHeights((prev) => ({ ...prev, [note.id]: h }));
				};
				const onUp = () => {
					window.removeEventListener("pointermove", onMove);
					window.removeEventListener("pointerup", onUp);
				};
				window.addEventListener("pointermove", onMove);
				window.addEventListener("pointerup", onUp);
			};
			const collapseNote = (noteId) => {
				setExpandedIds((prev) => {
					const next = { ...prev };
					delete next[noteId];
					return next;
				});
				setCardHeights((prev) => {
					const next = { ...prev };
					delete next[noteId];
					return next;
				});
			};
			const [manualDirection, setManualDirection] = react.useState("");
			const [pickingDirection, setPickingDirection] = react.useState(false);
			// 面板尺寸（可拖拽缩放，持久化）
			const [size, setSize] = react.useState(loadPanelSize);
			const sizeRef = react.useRef(size);
			sizeRef.current = size;
			const panelRef = react.useRef(null);
			const persistSize = () => {
				try {
					window.localStorage.setItem("dsh-note-sidebar-size", JSON.stringify(sizeRef.current));
				} catch {}
			};
			const startResize = (e) => {
				e.preventDefault();
				const sx = e.clientX;
				const sy = e.clientY;
				// 高度为 auto 时，以面板当前实际高度作为拖拽起点
				const sw = sizeRef.current.w;
				const sh = sizeRef.current.h === null && panelRef.current ? panelRef.current.offsetHeight : sizeRef.current.h;
				const onMove = (ev) => {
					const w = clampSize(sw - (ev.clientX - sx), 220, 640);
					const h = sh === null ? null : clampSize(sh + (ev.clientY - sy), 200, window.innerHeight - 96);
					sizeRef.current = { w, h };
					setSize({ w, h });
				};
				const onUp = () => {
					window.removeEventListener("pointermove", onMove);
					window.removeEventListener("pointerup", onUp);
					persistSize();
				};
				window.addEventListener("pointermove", onMove);
				window.addEventListener("pointerup", onUp);
			};
			// 拖面板左边缘调整宽度（更直观的"控制宽窄"）
			const startLeftResize = (e) => {
				e.preventDefault();
				const sx = e.clientX;
				const sw = sizeRef.current.w;
				const onMove = (ev) => {
					const w = clampSize(sw - (ev.clientX - sx), 220, 640);
					sizeRef.current = { ...sizeRef.current, w };
					setSize((prev) => ({ ...prev, w }));
				};
				const onUp = () => {
					window.removeEventListener("pointermove", onMove);
					window.removeEventListener("pointerup", onUp);
					persistSize();
				};
				window.addEventListener("pointermove", onMove);
				window.addEventListener("pointerup", onUp);
			};

			react.useEffect(() => panelStore.subscribe(() => setOpen(panelStore.isOpen())), []);

			const refreshNotes = react.useCallback(async () => {
				try {
					const folded = await notesCall("list");
					if (folded.ok) {
						setNotes(folded.value.notes || []);
					} else {
						setError("notes.list：" + (folded.error && folded.error.message ? folded.error.message : "failed"));
					}
				} catch (e) {
					console.error("[dsh-note-sidebar] notes.list failed:", e);
					setError(String(e && e.message ? e.message : e));
				}
			}, [notesCall]);

			// 当前会话变化 → 重新拉取并切换显示（每个会话的笔记独立）
			react.useEffect(() => {
				const unsubscribe = sessions.list.subscribe(() => {
					void refreshNotes();
				});
				return unsubscribe;
			}, [sessions.list, refreshNotes]);

			// 打开面板时加载一次
			react.useEffect(() => {
				if (open) void refreshNotes();
			}, [open, refreshNotes]);

			// 消息「存入笔记」等外部变更 → 自动刷新列表
			react.useEffect(() => {
				const unsubscribe = notesBus.subscribe(() => {
					void refreshNotes();
				});
				return unsubscribe;
			}, [refreshNotes]);

			const addNote = async () => {
				const text = draft.trim();
				if (text === "") return;
				setBusy(true);
				setError("");
				try {
					const current = sessions.list.getSnapshot().current;
					const folded = await notesCall("add", {
						text,
						sessionId: current,
						direction: manualDirection === "" ? void 0 : manualDirection,
						// 手动添加也归属当前会话（按 source.sessionId 隔离显示）
						source: current === void 0 ? null : { sessionId: current, kind: "manual" }
					});
					if (folded.ok) {
						setNotes(folded.value.notes || []);
						setDraft("");
						setFeedback(t("notes.saved"));
						window.setTimeout(() => setFeedback(""), 1500);
						notifyNotesChanged();
					} else {
						setError(t("notes.addFailed") + "：" + (folded.error && folded.error.message ? folded.error.message : JSON.stringify(folded.error)));
					}
				} catch (e) {
					console.error("[dsh-note-sidebar] notes.add failed:", e);
					setError(t("notes.addFailed") + "：" + String(e && e.message ? e.message : e));
				} finally {
					setBusy(false);
				}
			};

			const removeNote = async (id) => {
				try {
					const folded = await notesCall("remove", { id });
					if (folded.ok) setNotes(folded.value.notes || []);
					else setError(t("notes.addFailed") + "：" + (folded.error && folded.error.message ? folded.error.message : "remove rejected"));
				} catch (e) {
					console.error("[dsh-note-sidebar] notes.remove failed:", e);
					setError(String(e && e.message ? e.message : e));
				}
			};

			const markOrganized = async (id, organized) => {
				try {
					const folded = await notesCall("markOrganized", { id, organized });
					if (folded.ok) setNotes(folded.value.notes || []);
					else setError(t("notes.addFailed") + "：" + (folded.error && folded.error.message ? folded.error.message : "mark rejected"));
				} catch (e) {
					console.error("[dsh-note-sidebar] notes.markOrganized failed:", e);
					setError(String(e && e.message ? e.message : e));
				}
			};

			if (!open) return null;

			// 按当前会话过滤：每个会话只显示自己的笔记（转会话不跟着走）
			const currentSession = sessions.list.getSnapshot().current;
			const visibleNotes = currentSession === void 0
				? notes
				: notes.filter((note) => note && note.source && note.source.sessionId === currentSession);
			const now = Date.now();
			const organizedCount = visibleNotes.filter((note) => note.organized).length;
			return react.createElement(
				"div",
				{
					ref: panelRef,
					style: {
						...s.panel,
						width: size.w,
						minWidth: 220,
						...(size.h !== null ? { height: size.h, minHeight: 200 } : {})
					},
					"data-note-sidebar-panel": true
				},
				react.createElement(
					"div",
					{ style: s.header },
					react.createElement("span", null, t("panel.title")),
					react.createElement(
						"button",
						{
							type: "button",
							"aria-label": t("panel.close"),
							style: s.button,
							onClick: () => panelStore.setOpen(false)
						},
						typeof IconClose === "string" ? IconClose : react.createElement(IconClose, { size: 14 })
					)
				),
				react.createElement(
					"div",
					{ style: s.body },
					feedback !== "" && react.createElement("div", { style: { ...s.meta, color: "var(--dsw-specific-strong-accent, #4d6bfe)" } }, feedback),
					error !== "" && react.createElement("div", { style: { ...s.meta, color: "var(--dsw-alias-state-error-primary, #d33)", whiteSpace: "pre-wrap", wordBreak: "break-all" } }, error),
					react.createElement(
						"div",
						{ style: s.section },
							react.createElement(
								"div",
								{ style: { display: "flex", alignItems: "center", justifyContent: "space-between" } },
								react.createElement("span", { style: s.sectionTitle }, `${t("notes.title")} (${visibleNotes.length}${organizedCount > 0 ? ` · ${organizedCount} ${t("notes.organized")}` : ""})`),
								react.createElement("button", { type: "button", style: s.smallButton, onClick: () => void refreshNotes() }, t("notes.refresh"))
							),
							visibleNotes.length === 0
								? react.createElement("div", { style: s.meta }, currentSession === void 0 ? t("notes.empty") : "当前会话还没有笔记。对话里点「存入笔记」，或在这里手动添加。")
								: visibleNotes.map((note) => {
										const expanded = !!expandedIds[note.id];
										const fixedHeight = expanded && cardHeights[note.id] ? cardHeights[note.id] : null;
										// 独立摘要（整理结果）：有且不同于原文才算
										const hasSummary = typeof note.summary === "string" && note.summary.trim() !== "" && note.summary !== note.text;
										// 默认展示：完整摘要（整理结果全部展示）；无独立摘要时显示原文；整理中显示占位
										const summaryShown = hasSummary
											? note.summary
											: (typeof note.text === "string" && note.text.length >= 80 && now - note.updatedAt < 30000 ? "（核心内容整理中…）" : note.text);
										return react.createElement(
											"div",
											{
												key: note.id,
												style: {
													...s.note,
													...(note.organized ? { opacity: 0.55 } : {}),
													...(fixedHeight ? { height: fixedHeight, overflowY: "auto" } : {})
												}
											},
											react.createElement(
												"div",
												{ style: { display: "flex", alignItems: "flex-start", gap: 6 } },
												react.createElement(
													"div",
													{ style: { flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 8 } },
													typeof MarkdownText === "function"
														? react.createElement(MarkdownText, { text: summaryShown })
														: react.createElement("div", null, summaryShown),
													// 点「原文」后：摘要保持 + 追加原文（原文同样渲染 markdown）
													expanded && hasSummary && react.createElement(
														react.Fragment,
														null,
														react.createElement("div", { style: { height: 1, background: "var(--dsw-alias-border-l1, rgba(0,0,0,.1))" } }),
														react.createElement("div", { style: s.viewerSection }, "原文"),
														typeof MarkdownText === "function"
															? react.createElement(MarkdownText, { text: note.text })
															: react.createElement("div", null, note.text)
													)
												),
												hasSummary && react.createElement(
													"button",
													{
														type: "button",
														style: s.smallButton,
														onClick: () => (expanded ? collapseNote(note.id) : setExpandedIds((prev) => ({ ...prev, [note.id]: true }))),
														title: expanded ? "收起，只看整理结果" : "显示原文"
													},
													expanded ? "收起" : "原文"
												)
											),
											expanded &&
												react.createElement("div", { style: { ...s.viewerMeta, marginTop: 4 } },
													`${note.source ? `来源：会话 ${note.source.sessionId} / 消息 ${note.source.messageId}` : "手动添加"} · ${new Date(note.createdAt).toLocaleString()}`
												),
											react.createElement(
												"div",
												{ style: s.noteActions },
												(!note.summary && note.summarizeError && now - note.updatedAt >= 30000) &&
													react.createElement("span", { style: { ...s.meta, color: "var(--dsw-alias-state-error-primary, #d33)", flex: 1 } }, `整理失败：${note.summarizeError}`),
												react.createElement(
													"button",
													{
														type: "button",
														style: { ...s.smallButton, ...(note.organized ? { background: "var(--dsw-specific-strong-accent, #4d6bfe)", color: "#fff" } : {}) },
														onClick: () => void markOrganized(note.id, !note.organized)
													},
													note.organized ? t("notes.organized") : t("notes.markOrganized")
												),
												react.createElement("button", { type: "button", style: s.smallButton, onClick: () => void removeNote(note.id) }, t("notes.delete"))
											),
											react.createElement("div", { style: s.cardResize, onPointerDown: (e) => startCardResize(note, e), title: "拖拽拉伸卡片" })
										);
									}),
							react.createElement(
								"div",
								{ style: s.inputRow },
								react.createElement("textarea", {
									style: { ...s.textarea, flex: 1 },
									rows: 2,
									placeholder: t("notes.addPlaceholder"),
									value: draft,
									onChange: (e) => setDraft(e.target.value)
								}),
								react.createElement(
									"button",
									{
										type: "button",
										style: { ...s.smallButton, whiteSpace: "nowrap", ...(manualDirection !== "" ? { background: "var(--dsw-specific-strong-accent, #4d6bfe)", color: "#fff" } : {}) },
										title: manualDirection === "" ? "整理方向：通用" : `整理方向：${manualDirection}`,
										onClick: () => setPickingDirection(true)
									},
									manualDirection === "" ? "通用" : (manualDirection === "list" ? "清单" : "自定义")
								),
								react.createElement(
									"button",
									{ type: "button", style: s.primaryButton, disabled: busy || draft.trim() === "", onClick: () => void addNote() },
									t("notes.add")
								)
							),
							pickingDirection && react.createElement(DirectionPicker, {
								t,
								onPick: (direction) => {
									setManualDirection(direction);
									setPickingDirection(false);
								},
								onCancel: () => setPickingDirection(false)
							})
					),
					react.createElement("div", { style: s.leftResize, onPointerDown: startLeftResize, title: "拖拽左边缘调整宽度" }),
					react.createElement("div", { style: s.resizeHandle, onPointerDown: startResize, title: "拖拽右下角调整大小" })
				)
			);
		}

		// ── 客户端插件体 ──────────────────────────────────────────────────────────
		const inject = ["slots", "connection", "sessions", "locale"];

		function apply(ctx) {
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "note-sidebar: dictionaries");
			const { api } = ctx.get("connection");
			const sessions = ctx.sessions;
			const notesCall = (method, input) => notesRpc(ctx.get("connection"), method, input);

			// 1) 侧边栏底部「笔记」按钮
			ctx.slots.inject("sidebar.footer.action", () =>
				ctx.slots.register({
					name: "sidebar.footer.action",
					id: "dsh-note-sidebar",
					order: 20,
					locale: NS,
					inject: () => ({})
				}, SidebarNoteButton)
			);

			// 2) 浮动右侧面板
			ctx.slots.inject("shell.overlay", () =>
				ctx.slots.register({
					name: "shell.overlay",
					id: "dsh-note-sidebar-panel",
					order: 20,
					locale: NS,
					inject: () => ({ api, sessions, notesCall })
				}, NotesPanel)
			);

			// 3) 每条助手消息的「存入笔记」
			ctx.slots.inject("conversation.chat.assistant-actions", () =>
				ctx.slots.register({
					name: "conversation.chat.assistant-actions",
					id: "dsh-note-sidebar-save",
					order: 30,
					locale: NS,
					inject: (sessionId) => ({
						saveMessage: async (messageId, direction) => {
							let text = "";
							// 1) 首选：从会话历史事件里按持久 messageId 找 assistant/message
							//    （history 默认只回最近 50 条，传 maxMessages 放大窗口）
							try {
								const res = await api.sessions.history({ sessionId, maxMessages: 1000 });
								const events = extractEvents(res);
								for (const ev of events) {
									if (
										ev && ev.type === "assistant/message" &&
										ev.data && ev.data.message &&
										ev.data.message.id === messageId
									) {
										text = contentText(ev.data.message.content);
										break;
									}
								}
							} catch (e) {
								console.error("[dsh-note-sidebar] history lookup failed:", e);
							}
							// 2) 兜底：扫 chat 快照（assistant 节点 data.messageId / turn-tail closing.finalNode）
							if (text === "") {
								try {
									const binding = sessions.binding(sessionId);
									if (binding && binding.session) {
										const chat = binding.session.getSnapshot().chat;
										const nodes = chat && chat.nodes ? chat.nodes : null;
										if (nodes && typeof nodes.forEach === "function") {
											nodes.forEach((candidate) => {
												if (text !== "") return;
												if (!candidate || !candidate.data) return;
												if (candidate.data.messageId === messageId) {
													text = contentText(candidate.data.content) || blockText(candidate.data.blocks);
												} else if (candidate.data.closing && candidate.data.closing.finalNode && candidate.data.closing.finalNode.messageId === messageId) {
													text = blockText(candidate.data.closing.finalNode.blocks);
												}
											});
										}
									}
								} catch (e) {
									console.error("[dsh-note-sidebar] chat lookup failed:", e);
								}
							}
							const trimmed = text.trim();
							try {
								const folded = await notesCall("add", {
									text: trimmed !== "" ? trimmed : `(消息内容不可用 messageId=${messageId})`,
									source: { sessionId, messageId, kind: "message" },
									sessionId,
									direction: typeof direction === "string" && direction !== "" ? direction : void 0
								});
								if (!folded.ok) throw new Error(folded.error && folded.error.message ? folded.error.message : "notes.add rejected");
								notifyNotesChanged();
							} catch (error) {
								console.error("[dsh-note-sidebar] save message failed:", error);
								throw error;
							}
						}
					})
				}, SaveNoteButton)
			);
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
