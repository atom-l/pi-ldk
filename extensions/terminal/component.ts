/**
 * terminal/component.ts — 终端交互界面(overlay 组件)。
 *
 * 布局(自上而下):
 *   输出缓冲窗口(滚动回看) + 输入行(带光标) + 状态/帮助栏
 *
 * 按键:
 *   Enter          执行当前输入行(命令会回显进输出缓冲,便于对照结果)
 *   Tab            命令 / 路径补全;有多个候选时先扩展公共前缀,再按一次列出候选
 *   ← / →          按码点移动光标(不拆散 emoji / 代理对)
 *   ↑ / ↓          历史命令
 *   PgUp / PgDn    滚动回看输出
 *   Ctrl+C         中断前台进程组 (SIGINT) - 注意:终端会话自身也在该进程组内,shell 可能随之退出(已知限制,不做进程组隔离)
 *   Ctrl+L         清空可见输出缓冲
 *   Esc            折叠(进程继续运行,返回 pi 会话)
 *   Ctrl+X         销毁(需再按一次确认,终止进程组并清理会话)
 *   其余可打印字符 / 粘贴文本 → 进入输入行;含换行的粘贴逐行执行
 *   未识别的控制 / 转义序列(如 Ctrl+← = \x1b[1;5D)整体忽略,不污染输入行
 */

import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, isAbsolute, parse, resolve } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import * as Tui from "@earendil-works/pi-tui";
import {
	CURSOR_MARKER,
	type Component,
	type Focusable,
	type TUI,
	type TuiMouseEvent,
	Key,
	isKeyRelease,
	matchesKey,
	renderFakeCursor,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { ShellSession } from "./shell.ts";

/** 折叠 / 销毁 两种结束交互的方式。 */
export type TerminalAction = "fold" | "destroy";

/** 输出窗口行数(不含分隔线、输入行与帮助栏)。 */
const OUTPUT_ROWS = 18;

/** Pi 1.8 新增根导出；1.7 实载时保持原有的原始文本输入路径。 */
const { decodePrintableKey } = Tui as { decodePrintableKey?: (data: string) => string | undefined };

/** 含控制字符 / 转义序列的输入(非纯可打印文本)。 */
const CONTROL_OR_ESC = /[\x00-\x1f\x7f]/;

/** PATH 中没有对应文件的 shell 内建命令也参与首词补全。 */
const SHELL_BUILTINS = [
	"alias",
	"bg",
	"cd",
	"command",
	"echo",
	"eval",
	"exec",
	"exit",
	"export",
	"fg",
	"hash",
	"help",
	"history",
	"jobs",
	"kill",
	"local",
	"printf",
	"pwd",
	"read",
	"readonly",
	"return",
	"set",
	"shift",
	"source",
	"test",
	"times",
	"trap",
	"type",
	"ulimit",
	"umask",
	"unalias",
	"unset",
	"wait",
];

/** 连续第二次 Tab 时最多列出的候选数,避免 PATH / 大目录刷屏。 */
const MAX_LISTED_COMPLETIONS = 60;
/** 未加引号的补全文本中需要反斜杠转义的 shell 元字符。 */
const SHELL_ESCAPED_CHARS = new Set([..."\\'\"`$&;|<>()*?[]{}!#"]);

interface CompletionCandidate {
	/** 不带引号 / 转义的完整候选词(保留用户写的 ./、~/ 等前缀)。 */
	value: string;
	/** 候选列表里展示的短名称。 */
	label: string;
	directory: boolean;
	directorySeparator: string;
}

interface CompletionToken {
	start: number;
	end: number;
	value: string;
	command: boolean;
	expandHome: boolean;
}

interface CompletionState {
	cwd: string;
	input: string;
	cursor: number;
	candidates: CompletionCandidate[];
	listed: boolean;
}

/** 按码点求公共前缀,避免在两个候选共享代理对的一半时截断字符。 */
function commonPrefix(values: string[]): string {
	if (values.length === 0) return "";
	const first = Array.from(values[0]);
	let length = first.length;
	for (let i = 1; i < values.length && length > 0; i++) {
		const other = Array.from(values[i]);
		length = Math.min(length, other.length);
		let j = 0;
		while (j < length && first[j] === other[j]) j++;
		length = j;
	}
	return first.slice(0, length).join("");
}

/** 将当前词还原成文件系统使用的文本(去掉引号和 POSIX 反斜杠转义)。 */
function decodeShellWord(raw: string): string {
	let value = "";
	let quote: "'" | '"' | null = null;
	let escaped = false;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (escaped) {
			value += ch;
			escaped = false;
			continue;
		}
		if (process.platform !== "win32" && ch === "\\" && quote !== "'") {
			// POSIX 双引号内只有少数字符可被反斜杠转义,其他反斜杠应保留。
			const next = raw[i + 1];
			if (quote === '"' && next !== undefined && !'"\\$`\n'.includes(next)) {
				value += ch;
				continue;
			}
			escaped = true;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = null;
			else value += ch;
			continue;
		}
		if (ch === "'" || ch === '"') quote = ch;
		else value += ch;
	}
	// 末尾孤单的反斜杠是用户正在输入的转义,不把它吞掉。
	if (escaped) value += "\\";
	return value;
}

/** 用不加引号的 POSIX shell 写法插回候选,路径含空格 / 元字符时仍可按原义执行。 */
function encodeShellWord(value: string): string {
	if (process.platform === "win32") {
		// cmd.exe 不使用反斜杠转义;仅在确有需要时加双引号。
		return /[\s&|<>^"]/.test(value) ? `"${value.replaceAll('"', '\\"')}"` : value;
	}
	return Array.from(value, (ch) => (/\s/.test(ch) || SHELL_ESCAPED_CHARS.has(ch) ? `\\${ch}` : ch)).join("");
}

function isExecutable(path: string): boolean {
	try {
		if (!statSync(path).isFile()) return false;
		if (process.platform !== "win32") accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export class TerminalComponent implements Component, Focusable {
	focused = true;
	readonly capturesViewportInput = true; // 全屏模式下先把翻页键交给当前终端，而不是聊天记录。

	private input = "";
	/** 光标位置(UTF-16 码元下标)。 */
	private cursor = 0;
	private history: string[] = [];
	private historyPos: number | null = null;
	/** 滚动偏移:0 = 贴底,>0 = 往回看。 */
	private scroll = 0;
	/** 是否处于「再按 Ctrl+X 确认销毁」状态。 */
	private confirmDestroy = false;
	/** 上一次多候选补全的位置;仅连续 Tab 复用,任何编辑 / 移动都会清空。 */
	private completion: CompletionState | null = null;

	private readonly session: ShellSession;
	private readonly theme: Theme;
	private readonly tui: TUI;
	private readonly done: (action: TerminalAction) => void;

	constructor(session: ShellSession, theme: Theme, tui: TUI, done: (action: TerminalAction) => void) {
		this.session = session;
		this.theme = theme;
		this.tui = tui;
		this.done = done;
	}

	// -- 渲染 ---------------------------------------------------------------

	/** 边框线(用 borderAccent 配色,让终端面板从聊天流里凸显出来)。 */
	private border(text: string): string {
		return this.theme.style(text, { fg: "borderAccent" });
	}

	render(width: number): string[] {
		const lines: string[] = [];
		const inner = Math.max(8, width - 2);

		// 顶边框 + 标题行(名称 + 状态)
		lines.push(this.border(`╭${"─".repeat(inner)}╮`));
		lines.push(this.renderTitle(inner));
		lines.push(this.border(`├${"─".repeat(inner)}┤`));

		// 输出窗口(带左右边框)
		for (const raw of this.session.getView(this.scroll, OUTPUT_ROWS)) {
			lines.push(this.frameRow(raw, inner));
		}

		// 输入区
		lines.push(this.border(`├${"─".repeat(inner)}┤`));
		lines.push(this.renderPrompt(inner));
		lines.push(this.renderStatus(inner));

		// 底边框
		lines.push(this.border(`╰${"─".repeat(inner)}╯`));

		return lines;
	}

	/** 把一段内容包进左右边框,内部按可视宽度补齐到 inner 列。 */
	private frameRow(content: string, inner: number): string {
		const padded = truncateToWidth(content, inner, "…", true);
		return this.border("│") + padded + this.border("│");
	}

	private renderTitle(inner: number): string {
		const st =
			this.session.status === "running"
				? this.theme.style("● 运行中", { fg: "success" })
				: this.theme.style(`■ 已退出(${this.session.exitSignal ?? this.session.exitCode ?? "?"})`, { fg: "error" });
		const mark = this.theme.style("▸ TERMINAL", { fg: "borderAccent", bold: true });
		const name = this.theme.style(`· ${this.session.name}`, { fg: "text" });
		const scroll = this.scroll > 0 ? this.theme.style(` · 回看 ${this.scroll} 行`, { fg: "warning" }) : "";
		return this.frameRow(` ${mark} ${name} ${st}${scroll} `, inner);
	}

	private renderPrompt(inner: number): string {
		const prompt = `${truncateToWidth(this.shortCwd(), Math.max(1, inner - 9), "…")} $ `;
		const avail = Math.max(6, inner - visibleWidth(prompt) - 1);

		// 光标超出可视范围时,窗口右移到能容纳光标处。
		// 窗口边界按显示列宽切(CJK / emoji 每码点多列,按 UTF-16 码元切会把右框线顶出):
		// 先右移 start 保证「光标前缀」不超 avail 列,再从 start 起按列逐码点累加取 shown。
		let start = 0;
		if (this.cursor > avail) start = this.cursor - avail;
		const c0 = this.input.charCodeAt(start);
		if (start > 0 && c0 >= 0xdc00 && c0 <= 0xdfff) start -= 1; // 不切开代理对
		while (start < this.cursor && visibleWidth(this.input.slice(start, this.cursor)) > avail) {
			start += (this.input.codePointAt(start) ?? 0) > 0xffff ? 2 : 1;
		}
		let end = start;
		let cols = 0;
		while (end < this.input.length) {
			const step = (this.input.codePointAt(end) ?? 0) > 0xffff ? 2 : 1;
			const w = visibleWidth(this.input.slice(end, end + step));
			if (cols + w > avail) break;
			cols += w;
			end += step;
		}
		const shown = this.input.slice(start, end);
		const cursorIdx = this.cursor - start;

		const head = this.theme.style(prompt, { fg: "accent", bold: true });
		// 双标记，同 pi-tui Editor：CURSOR_MARKER 让 TUI 把硬件光标移到这里（IME 候选窗定位），
		// renderFakeCursor 画反显块；硬件光标隐藏时它就是可见插入点，显示时会被 TUI 去掉以免重影。
		const before = shown.slice(0, cursorIdx);
		const after = shown.slice(cursorIdx);
		const step = after.length ? ((after.codePointAt(0) ?? 0) > 0xffff ? 2 : 1) : 0;
		const cursorCell = after ? renderFakeCursor(after.slice(0, step)) : renderFakeCursor(" ");
		const body = before + CURSOR_MARKER + cursorCell + after.slice(step);
		// 手动补齐,避免 CURSOR_MARKER/假光标标记被截断逻辑触碰。
		// 光标落在末尾时补了一个高亮空格，列宽需 +1。
		const pad = Math.max(0, inner - visibleWidth(prompt) - visibleWidth(shown) - (after ? 0 : 1));
		return this.border("│") + head + body + " ".repeat(pad) + this.border("│");
	}

	private renderStatus(inner: number): string {
		if (this.confirmDestroy) {
			return this.frameRow(
				this.theme.style(" ⚠ 再按 Ctrl+X 确认销毁(终止进程) · 按 Esc 取消 ", { fg: "error", bold: true }),
				inner,
			);
		}
		const help = this.theme.style(
			"Enter=执行 Tab=补全 ←→=光标 ↑↓=历史 PgUp/PgDn=滚动 Ctrl+C=中断 Ctrl+L=清屏 Esc=折叠 Ctrl+X=销毁",
			{ fg: "muted" },
		);
		return this.frameRow(` ${help} `, inner);
	}

	private shortCwd(): string {
		const home = process.env.HOME || process.env.USERPROFILE;
		const cwd = this.session.cwd;
		if (cwd === home) return "~";
		return (basename(cwd) || parse(cwd).root).replace(/[\x00-\x1f\x7f-\x9f]/g, "�");
	}

	invalidate(): void {
		// 渲染不缓存,无需清理。
	}

	// -- 输入 ---------------------------------------------------------------

	private scrollBy(linesFromEnd: number): boolean {
		const previous = this.scroll;
		this.scroll = Math.max(0, Math.min(Math.max(0, this.session.lines.length - OUTPUT_ROWS), previous + linesFromEnd));
		return this.scroll !== previous;
	}

	handleMouse(event: TuiMouseEvent) {
		if (event.type !== "wheel") return undefined;
		// 宿主已命中面板，并按滚轮设置计算了逻辑行数。即使到达边界也不要滚动聊天记录。
		return { handled: true, render: this.scrollBy(-(event.wheelDelta ?? 0)) };
	}

	handleInput(data: string): void {
		// Kitty can report release events; never execute a shortcut or insert text twice.
		if (data.startsWith("\x1b[") && isKeyRelease(data)) return;
		const isTab = matchesKey(data, Key.tab);
		if (!isTab) this.completion = null;

		// 确认销毁状态下,只处理 Ctrl+X / Esc。
		if (this.confirmDestroy) {
			if (matchesKey(data, Key.ctrl("x"))) {
				this.done("destroy");
				return;
			}
			if (matchesKey(data, "escape")) {
				this.confirmDestroy = false;
				this.tui.requestRender();
				return;
			}
			return;
		}

		// 结束 / 控制键
		if (matchesKey(data, "escape")) {
			this.done("fold");
			return;
		}
		if (matchesKey(data, Key.ctrl("x"))) {
			this.confirmDestroy = true;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, Key.ctrl("c"))) {
			this.session.interrupt();
			this.input = "";
			this.cursor = 0;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, Key.ctrl("l"))) {
			this.session.clear();
			this.scroll = 0;
			this.tui.requestRender();
			return;
		}

		// 补全必须在 CONTROL_OR_ESC 过滤之前处理(Tab 本身是控制字符)。
		if (isTab) {
			this.complete();
			this.tui.requestRender();
			return;
		}

		// 编辑键
		if (matchesKey(data, "enter")) {
			this.submit();
			return;
		}
		if (matchesKey(data, "backspace")) {
			this.backspace();
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "delete")) {
			this.deleteForward();
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "left")) {
			this.cursor = this.prevCursor(this.cursor);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "right")) {
			this.cursor = this.nextCursor(this.cursor);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "home")) {
			this.cursor = 0;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "end")) {
			this.cursor = this.input.length;
			this.tui.requestRender();
			return;
		}

		// 历史
		if (matchesKey(data, "up")) {
			this.historyPrev();
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "down")) {
			this.historyNext();
			this.tui.requestRender();
			return;
		}

		// 滚动
		if (matchesKey(data, "pageUp")) {
			this.scrollBy(OUTPUT_ROWS);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "pageDown")) {
			this.scrollBy(-OUTPUT_ROWS);
			this.tui.requestRender();
			return;
		}

		// 含换行的粘贴:逐行执行,最后一段留在输入行。
		if (/[\r\n]/.test(data)) {
			const parts = data.split(/\r?\n/);
			for (let i = 0; i < parts.length; i++) {
				if (parts[i]) this.insert(parts[i]);
				if (i < parts.length - 1) this.submit();
			}
			this.tui.requestRender();
			return;
		}

		// Pi 1.8 native Input decodes both Kitty CSI-u and xterm modifyOtherKeys.
		// Custom components receive raw events too, so decode before rejecting ESC.
		const printable = decodePrintableKey?.(data);
		if (printable !== undefined) {
			this.insert(printable);
			this.tui.requestRender();
			return;
		}

		// 未识别的控制 / 转义序列(Ctrl+← = \x1b[1;5D 等):整体忽略。
		// 否则 insert 会剥掉 ESC 后把序列残片(如 "1;5D")插进输入行。
		if (CONTROL_OR_ESC.test(data)) return;

		// 可打印文本
		this.insert(data);
		this.tui.requestRender();
	}

	// -- Tab 补全 -----------------------------------------------------------

	/** 当前光标前的 shell 词,以及它是否处于命令位置。 */
	private completionToken(): CompletionToken {
		let start = 0;
		let expectCommand = true;
		let redirectTarget = false;
		let quote: "'" | '"' | null = null;
		let escaped = false;
		for (let i = 0; i < this.cursor; i++) {
			const ch = this.input[i];
			if (escaped) {
				escaped = false;
				continue;
			}
			if (process.platform !== "win32" && ch === "\\" && quote !== "'") {
				escaped = true;
				continue;
			}
			if (quote) {
				if (ch === quote) quote = null;
				continue;
			}
			if (ch === "'" || ch === '"') {
				quote = ch;
				continue;
			}
			// 空白和命令分隔符都开启新词;引号 / 转义内的相同字符属于路径本身。
			if (/\s/.test(ch) || ";|&()<>".includes(ch)) {
				const word = this.input.slice(start, i);
				if (word) {
					if (redirectTarget) redirectTarget = false;
					else if (!(/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || ("<>".includes(ch) && /^\d+$/.test(word)))) expectCommand = false;
				}
				if ("<>".includes(ch)) redirectTarget = true;
				else if (";|&()".includes(ch)) { expectCommand = true; redirectTarget = false; }
				start = i + 1;
			}
		}

		// 同时找到当前词终点。补全词中间时用完整候选替换整个词,不能保留并重复后缀。
		let end = this.cursor;
		while (end < this.input.length) {
			const ch = this.input[end];
			if (escaped) {
				escaped = false;
			} else if (process.platform !== "win32" && ch === "\\" && quote !== "'") {
				escaped = true;
			} else if (quote) {
				if (ch === quote) quote = null;
			} else if (ch === "'" || ch === '"') {
				quote = ch;
			} else if (/\s/.test(ch) || ";|&()<>".includes(ch)) {
				break;
			}
			end++;
		}

		return {
			start,
			end,
			expandHome: /^~(?:\/|$)/.test(this.input.slice(start, this.cursor)),
			value: decodeShellWord(this.input.slice(start, this.cursor)),
			command: expectCommand && !redirectTarget,
		};
	}

	private complete(): void {
		// 多候选时第一次 Tab 已尽量扩展公共前缀;位置未变的第二次 Tab 列出候选。
		const cwd = this.session.cwd;
		if (this.completion && this.completion.cwd === cwd && this.completion.input === this.input && this.completion.cursor === this.cursor) {
			if (!this.completion.listed) {
				this.listCompletions(this.completion.candidates);
				this.completion.listed = true;
			}
			return;
		}
		this.completion = null;

		const token = this.completionToken();
		const pathLike = !token.command || token.value === "~" || this.hasPathSeparator(token.value);
		const candidates = pathLike ? this.pathCompletions(token.value, token.command, token.expandHome, cwd) : this.commandCompletions(token.value, cwd);
		if (candidates.length === 0) return;

		if (candidates.length === 1) {
			const candidate = candidates[0];
			this.replaceCompletion(token, candidate.value, candidate);
			return;
		}

		const prefix = commonPrefix(candidates.map((candidate) => candidate.value));
		if (prefix.length > token.value.length) this.replaceCompletion(token, prefix);
		this.completion = {
			cwd,
			input: this.input,
			cursor: this.cursor,
			candidates,
			listed: false,
		};
	}

	/** 首词且不含路径分隔符时,从 shell 内建命令与 PATH 中找可执行文件。 */
	private commandCompletions(prefix: string, cwd: string): CompletionCandidate[] {
		const candidates = new Map<string, CompletionCandidate>();
		const add = (name: string) => {
			if (!name.startsWith(prefix) || candidates.has(name) || /[\x00-\x1f\x7f-\x9f]/.test(name)) return;
			if (!prefix.startsWith(".") && name.startsWith(".")) return;
			candidates.set(name, { value: name, label: name, directory: false, directorySeparator: "/" });
		};
		for (const name of SHELL_BUILTINS) add(name);

		for (const pathEntry of (process.env.PATH ?? "").split(delimiter)) {
			// 空 PATH 项表示当前目录;相对 PATH 项也按 shell 的当前 cwd 解析。
			const dir = resolve(cwd, pathEntry || ".");
			let names: string[];
			try {
				names = readdirSync(dir);
			} catch {
				continue;
			}
			for (const name of names) {
				if (!name.startsWith(prefix) || candidates.has(name)) continue;
				if (isExecutable(resolve(dir, name))) add(name);
			}
		}
		return [...candidates.values()].sort((a, b) => a.value.localeCompare(b.value));
	}

	/** 参数一律按路径补全;命令位置含 / 时只补可执行文件,但保留目录以便继续下钻。 */
	private pathCompletions(value: string, executablesOnly: boolean, expandHome: boolean, cwd: string): CompletionCandidate[] {
		if (expandHome && value === "~") {
			try {
				return statSync(homedir()).isDirectory()
					? [{ value, label: "~/", directory: true, directorySeparator: "/" }]
					: [];
			} catch {
				return [];
			}
		}

		const backslash = process.platform === "win32" ? value.lastIndexOf("\\") : -1;
		const slash = Math.max(value.lastIndexOf("/"), backslash);
		const directoryPart = slash >= 0 ? value.slice(0, slash + 1) : "";
		const prefix = slash >= 0 ? value.slice(slash + 1) : value;
		const directorySeparator = slash >= 0 ? value[slash] : process.platform === "win32" ? "\\" : "/";
		let fsDirectoryPart = directoryPart || ".";
		if (fsDirectoryPart === "~") fsDirectoryPart = homedir();
		else if (expandHome && /^~[\\/]/.test(fsDirectoryPart)) fsDirectoryPart = resolve(homedir(), fsDirectoryPart.slice(2));
		const dir = isAbsolute(fsDirectoryPart) ? fsDirectoryPart : resolve(cwd, fsDirectoryPart);

		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return [];
		}
		const candidates: CompletionCandidate[] = [];
		for (const entry of entries) {
			if (!entry.name.startsWith(prefix)) continue;
			if (!prefix.startsWith(".") && entry.name.startsWith(".")) continue;
			// 控制序列不可安全插入输入行或候选列表。
			if (/[\x00-\x1f\x7f-\x9f]/.test(entry.name)) continue;
			const fullPath = resolve(dir, entry.name);
			let directory = entry.isDirectory();
			if (entry.isSymbolicLink()) {
				try {
					directory = statSync(fullPath).isDirectory();
				} catch {
					continue;
				}
			}
			if (executablesOnly && !directory && !isExecutable(fullPath)) continue;
			const candidateValue = `${directoryPart}${entry.name}`;
			candidates.push({
				value: candidateValue,
				label: `${entry.name}${directory ? directorySeparator : ""}`,
				directory,
				directorySeparator,
			});
		}
		return candidates.sort((a, b) => a.value.localeCompare(b.value));
	}

	private hasPathSeparator(value: string): boolean {
		return value.includes("/") || (process.platform === "win32" && value.includes("\\"));
	}

	/** 替换整个当前词,保留其后的输入;目录留分隔符,其余唯一候选留一个空格。 */
	private replaceCompletion({ start, end, expandHome }: CompletionToken, value: string, candidate?: CompletionCandidate): void {
		let suffix = candidate ? (candidate.directory ? candidate.directorySeparator : " ") : "";
		// 后续已有空白时无需再补一个空格;目录仍补 / 以便连续 Tab 下钻。
		if (candidate && !candidate.directory && end < this.input.length && /\s/.test(this.input[end])) suffix = "";
		const literalTilde = process.platform !== "win32" && !expandHome && value.startsWith("~");
		const replacement = `${literalTilde ? "\\" : ""}${encodeShellWord(value)}${suffix}`;
		this.input = this.input.slice(0, start) + replacement + this.input.slice(end);
		this.cursor = start + replacement.length;
		this.historyPos = null;
	}

	private listCompletions(candidates: CompletionCandidate[]): void {
		this.session.flush();
		const shown = candidates.slice(0, MAX_LISTED_COMPLETIONS).map((candidate) => candidate.label);
		const remaining = candidates.length - shown.length;
		// 输出窗口按行裁剪；每项独占一行，窄屏也能用 PgUp/PgDn 查看候选。
		this.session.appendLine(`[Tab 补全 ${candidates.length} 项]`);
		for (const label of shown) this.session.appendLine(`  ${label}`);
		if (remaining > 0) this.session.appendLine(`… 另有 ${remaining} 项`);
		this.scroll = 0;
	}

	private insert(text: string): void {
		const clean = Array.from(text)
			.filter((ch) => {
				const c = ch.codePointAt(0) ?? 0;
				return c >= 0x20 && c !== 0x7f;
			})
			.join("");
		if (!clean) return;
		this.input = this.input.slice(0, this.cursor) + clean + this.input.slice(this.cursor);
		this.cursor += clean.length;
		this.historyPos = null;
	}

	/** 上一个码点起点(不拆散代理对)。 */
	private prevCursor(pos: number): number {
		if (pos <= 0) return 0;
		const before = this.input.slice(0, pos);
		const chars = Array.from(before);
		const last = chars.pop();
		return pos - (last ? last.length : 1);
	}

	/** 下一个码点终点。 */
	private nextCursor(pos: number): number {
		if (pos >= this.input.length) return this.input.length;
		const cp = Array.from(this.input.slice(pos))[0];
		return pos + (cp ? cp.length : 1);
	}

	private backspace(): void {
		if (this.cursor <= 0) return;
		const target = this.prevCursor(this.cursor);
		this.input = this.input.slice(0, target) + this.input.slice(this.cursor);
		this.cursor = target;
	}

	private deleteForward(): void {
		if (this.cursor >= this.input.length) return;
		const target = this.nextCursor(this.cursor);
		this.input = this.input.slice(0, this.cursor) + this.input.slice(target);
	}

	private submit(): void {
		const cmd = this.input;
		this.input = "";
		this.cursor = 0;
		this.historyPos = null;
		this.scroll = 0;
		if (!cmd.trim()) {
			this.tui.requestRender();
			return;
		}
		if (this.history[this.history.length - 1] !== cmd) this.history.push(cmd);
		if (this.history.length > 500) this.history.shift();

		// 先落盘上一条命令的无换行残留输出,再回显本条命令,
		// 保证「残留片段 → 命令回显 → 本条输出」的顺序正确。
		this.session.flush();
		this.session.appendLine(`${this.shortCwd()} $ ${cmd}`);
		if (!this.session.send(cmd)) {
			// 进程已退出 / stdin 不可写:给出反馈而非静默丢弃。
			this.session.appendLine(`[无法执行] 终端进程已退出,请销毁后重新打开`);
		}
		this.tui.requestRender();
	}

	private historyPrev(): void {
		if (this.history.length === 0) return;
		if (this.historyPos === null) this.historyPos = this.history.length - 1;
		else this.historyPos = Math.max(0, this.historyPos - 1);
		this.input = this.history[this.historyPos] ?? "";
		this.cursor = this.input.length;
	}

	private historyNext(): void {
		if (this.historyPos === null) return;
		this.historyPos += 1;
		if (this.historyPos >= this.history.length) {
			this.historyPos = null;
			this.input = "";
		} else {
			this.input = this.history[this.historyPos] ?? "";
		}
		this.cursor = this.input.length;
	}
}
