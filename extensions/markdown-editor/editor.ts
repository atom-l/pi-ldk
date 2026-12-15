import { CustomEditor, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { matchesKey, visibleWidth, wrapTextWithAnsi, type Editor, type MarkdownTheme } from "@earendil-works/pi-tui";

/** CSI/OSC/APC sequences, including Pi's APC cursor markers, are never source text. */
const ANSI_SEQUENCE_SOURCE = String.raw`\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[_P^][^\x07\x1b]*(?:\x07|\x1b\\))`;
const INLINE_MARKDOWN_TOKEN =
	/(`+[^`\r\n]*`+|!\[[^\]\r\n]*\]\([^)\r\n]+\)|\[[^\]\r\n]*\]\([^)\r\n]+\)|https?:\/\/[^\s<]+|\*\*[^*\r\n]+\*\*|__[^_\r\n]+__|~~[^~\r\n]+~~|\*[^*\s][^*\r\n]*\*|_[^_\s][^_\r\n]*_)/g;

function ansiSequence(): RegExp {
	return new RegExp(ANSI_SEQUENCE_SOURCE, "g");
}

/**
 * Style the complete plain line, then put native cursor/control sequences back at
 * their original text offsets. Styling segments independently would break code
 * tokens whenever the hardware cursor crosses a keyword or string.
 */
function transformPreservingControls(line: string, transform: (plain: string) => string): string {
	const controls: Array<{ offset: number; value: string }> = [];
	let plain = "";
	let sourceOffset = 0;
	const sourceAnsi = ansiSequence();
	let sourceMatch: RegExpExecArray | null;
	while ((sourceMatch = sourceAnsi.exec(line)) !== null) {
		plain += line.slice(sourceOffset, sourceMatch.index);
		controls.push({ offset: plain.length, value: sourceMatch[0] });
		sourceOffset = sourceMatch.index + sourceMatch[0].length;
	}
	plain += line.slice(sourceOffset);

	const styled = transform(plain);
	// A renderer that changes the source text cannot be mapped back safely.
	if (styled.replace(ansiSequence(), "") !== plain) return line;
	return insertControls(styled, controls);
}

/** Offsets, like Pi's visual line map, are UTF-16 positions in the unstyled text. */
function insertControls(styled: string, controls: { offset: number; value: string }[]): string {
	if (controls.length === 0) return styled;
	let result = "";
	let plainOffset = 0;
	let styledOffset = 0;
	let controlIndex = 0;
	const appendPlain = (text: string): void => {
		let cursor = 0;
		while (controlIndex < controls.length) {
			const control = controls[controlIndex];
			const relative = control.offset - plainOffset;
			if (relative > text.length) break;
			result += text.slice(cursor, relative) + control.value;
			cursor = relative;
			controlIndex++;
		}
		result += text.slice(cursor);
		plainOffset += text.length;
	};

	const styledAnsi = ansiSequence();
	let styledMatch: RegExpExecArray | null;
	while ((styledMatch = styledAnsi.exec(styled)) !== null) {
		appendPlain(styled.slice(styledOffset, styledMatch.index));
		result += styledMatch[0];
		styledOffset = styledMatch.index + styledMatch[0].length;
	}
	appendPlain(styled.slice(styledOffset));
	while (controlIndex < controls.length) result += controls[controlIndex++].value;
	return result;
}

function styleInlineToken(token: string, theme: MarkdownTheme): string {
	if (token.startsWith("`")) return theme.code(token);
	if (token.startsWith("**") || token.startsWith("__")) return theme.bold(token);
	if (token.startsWith("~~")) return theme.strikethrough(token);
	if (token.startsWith("*") || token.startsWith("_")) return theme.italic(token);
	if (/^https?:/.test(token)) return theme.link(theme.underline(token));
	const link = /^(!?)\[([^\]\r\n]*)\]\(([^)\r\n]+)\)$/.exec(token);
	if (link) {
		const [, image, label, url] = link;
		return `${image}[${theme.link(theme.underline(label))}](${theme.linkUrl(url)})`;
	}
	return token;
}

function styleInlineMarkdown(text: string, theme: MarkdownTheme): string {
	return text.replace(INLINE_MARKDOWN_TOKEN, (token) => styleInlineToken(token, theme));
}

function styleMarkdownPlainLine(plain: string, theme: MarkdownTheme): string {
	const heading = /^\s*(#{1,6})[ \t]+/.exec(plain);
	if (heading) {
		// Match Pi's transcript headings: H1 is bold + underlined, deeper
		// headings are bold, all use the current mdHeading theme color.
		return heading[1].length === 1
			? theme.heading(theme.bold(theme.underline(plain)))
			: theme.heading(theme.bold(plain));
	}
	if (/^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(plain)) {
		return theme.hr(plain);
	}
	const quote = /^(\s*)(>[ \t]?)(.*)$/.exec(plain);
	if (quote) return quote[1] + theme.quoteBorder(quote[2]) + theme.quote(quote[3]);
	const list = /^(\s*)([-+*]|\d{1,9}[.)])([ \t]+|$)(.*)$/.exec(plain);
	if (list) {
		return list[1] + theme.listBullet(list[2]) + list[3] + styleInlineMarkdown(list[4], theme);
	}
	return styleInlineMarkdown(plain, theme);
}

const FENCE = /^\s*(`{3,}|~{3,})([^\r\n]*)$/;

type VisualRow = { logicalLine: number; startCol: number; length: number };
type Fence = { marker: string; language?: string; open: number; close: number; code?: string[] };

/** Index logical lines, not screen rows. A soft wrap can neither open nor close a block. */
function indexFences(source: string[]): (Fence | undefined)[] {
	const blocks: (Fence | undefined)[] = [];
	let block: Fence | undefined;
	for (const [i, line] of source.entries()) {
		const match = FENCE.exec(line);
		if (!block && match) {
			if (match[1][0] === '`' && match[2].includes('`')) continue;
			block = { marker: match[1], language: match[2].trim().split(/\s+/, 1)[0] || undefined, open: i, close: source.length };
		} else if (block && match?.[1].startsWith(block.marker) && !match[2].trim()) {
			block.close = i;
		}
		if (block) blocks[i] = block;
		if (block?.close === i) block = undefined;
	}
	return blocks;
}

/** Highlight a standalone source line using Pi's own Markdown and code themes. */
export function highlightMarkdownLine(
	line: string,
	inFence = false,
	language?: string,
	theme: MarkdownTheme = getMarkdownTheme(),
): { text: string; inFence: boolean; language?: string } {
	const plain = line.replace(ansiSequence(), "");
	const fence = FENCE.exec(plain);
	if (fence) {
		const nextLanguage = inFence ? undefined : fence[2].trim().split(/\s+/, 1)[0] || undefined;
		return {
			text: transformPreservingControls(line, theme.codeBlockBorder),
			inFence: !inFence,
			language: nextLanguage,
		};
	}
	if (inFence) {
		return {
			text: transformPreservingControls(line, (code) => {
				const highlighted = theme.highlightCode?.(code, language);
				return highlighted?.length === 1 ? highlighted[0] : theme.codeBlock(code);
			}),
			inFence,
			language,
		};
	}
	return {
		text: transformPreservingControls(line, (text) => styleMarkdownPlainLine(text, theme)),
		inFence,
		language,
	};
}

type SourceLayout = {
	source: string[];
	blocks: (Fence | undefined)[];
	width: number;
	map: VisualRow[];
	wrapped: Map<number, string>;
};

// A draft can be repainted many times without editing, e.g. when moving the cursor.
// Cache source styles, never native cursor markers or screen coordinates of the viewport.
const layouts = new WeakMap<Editor, SourceLayout>();
export function invalidateMarkdownSource(editor: Editor): void {
	layouts.delete(editor);
}

function sourceLayout(editor: Editor): SourceLayout | undefined {
	const width = Reflect.get(editor, 'lastWidth');
	const build = Reflect.get(editor, 'buildVisualLineMap');
	if (!Number.isInteger(width) || width < 1 || typeof build !== 'function') return;
	// Use the same unexpanded paste markers and word/grapheme boundaries as Pi's mouse and cursor code.
	const source = editor.getLines();
	const cached = layouts.get(editor);
	const unchanged = cached && cached.source.length === source.length && source.every((line, i) => line === cached.source[i]);
	if (unchanged && cached.width === width) return cached;
	const map: VisualRow[] = build.call(editor, width);
	if (!Array.isArray(map)) return;
	const blocks = unchanged ? cached.blocks : indexFences(source);
	const layout = { source, map, width, blocks, wrapped: new Map<number, string>() };
	// Identical marker text may become literal after setText/undo and wrap differently.
	if (source.some(line => line.includes('[paste #'))) layouts.delete(editor);
	else layouts.set(editor, layout);
	return layout;
}

function styleSourceLine(layout: SourceLayout, i: number, theme: MarkdownTheme): string {
	const { source, blocks } = layout;
	const block = blocks[i];
	if (!block) return styleMarkdownPlainLine(source[i], theme);
	if (i === block.open || i === block.close) return theme.codeBlockBorder(source[i]);
	// Parse the entire enclosing block once so multiline comments and strings keep their state.
	if (!block.code && theme.highlightCode) {
		block.code = theme.highlightCode(source.slice(block.open + 1, block.close).join('\n'), block.language);
	}
	return block.code?.[i - block.open - 1] ?? theme.codeBlock(source[i]);
}

function styledChunk(layout: SourceLayout, row: number, theme: MarkdownTheme): string {
	const { map, source, wrapped } = layout;
	const cached = wrapped.get(row);
	if (cached !== undefined) return cached;
	const { logicalLine: i, length } = map[row];
	const styled = styleSourceLine(layout, i, theme);
	if (length === source[i].length) return styled;
	// Insert only Pi's actual breaks. Let pi-tui carry SGR state over these breaks
	// without reflowing the text, trimming spaces or splitting a wide grapheme.
	let start = row;
	while (map[start - 1]?.logicalLine === i) start--;
	const breaks: { offset: number; value: string }[] = [];
	for (let j = start + 1; map[j]?.logicalLine === i; j++) breaks.push({ offset: map[j].startCol, value: '\n' });
	const parts = wrapTextWithAnsi(insertControls(styled, breaks), Infinity);
	if (parts.length !== breaks.length + 1) throw new Error('Unexpected Markdown row count');
	for (const [j, part] of parts.entries()) {
		wrapped.set(start + j, j < parts.length - 1 && part.includes('\x1b') ? part + '\x1b[0m' : part);
	}
	return wrapped.get(row)!;
}

/** Only decorate source rows. Borders, scroll hints and completions belong to Pi. */
export function highlightMarkdownSourceLines(lines: string[], rows: number, layout?: SourceLayout, offset = 0, padding = 0): void {
	const theme = getMarkdownTheme();
	if (!layout) {
		// Standalone unwrapped source frame.
		const source = lines.slice(1, rows + 1).map(line => line.replace(ansiSequence(), ''));
		const map = source.map((line, logicalLine) => ({ logicalLine, startCol: 0, length: line.length }));
		layout = { source, map, width: 0, blocks: indexFences(source), wrapped: new Map() };
	}
	for (let r = 0; r < rows; r++) {
		const row = offset + r;
		const { logicalLine, startCol, length } = layout.map[row];
		const source = layout.source[logicalLine];
		if (!Number.isInteger(logicalLine) || !Number.isInteger(startCol) || !Number.isInteger(length) ||
			startCol < 0 || length < 0 || startCol + length > source.length) throw new Error('Invalid editor row map');
		const chunk = source.slice(startCol, startCol + length);
		const styled = styledChunk(layout, row, theme);
		lines[r + 1] = transformPreservingControls(lines[r + 1], plain => {
			const left = plain.slice(0, padding), right = plain.slice(padding + length);
			if (left.trim() || right.trim() || plain.slice(padding, padding + length) !== chunk) return plain;
			// Whole-line styles include Pi's fill, but it must never enter the Markdown parser.
			if (right && styled.endsWith('\x1b[39m')) return left + insertControls(styled, [{ offset: length, value: right }]);
			return left + styled + right;
		});
	}
}

/** Decorate a native Editor frame without changing its layout, input handling or buffer. */
export function markdownSourceFrame(editor: Editor, nativeLines: string[]): string[] {
	try {
		const rows: unknown = Reflect.get(editor, 'renderedVisibleLineCount');
		// Don't guess from total height: borders, overflow notices and suggestions are native UI.
		if (typeof rows !== 'number' || !Number.isInteger(rows) || rows <= 0 || rows > nativeLines.length - 2) {
			return nativeLines;
		}
		const offset = Reflect.get(editor, 'scrollOffset');
		if (!Number.isInteger(offset) || offset < 0) return nativeLines;
		const layout = sourceLayout(editor);
		if (!layout || offset + rows > layout.map.length) return nativeLines;
		const padding = Math.min(editor.getPaddingX(), Math.max(0, Math.floor((visibleWidth(nativeLines[0]) - 1) / 2)));
		const styled = [...nativeLines];
		highlightMarkdownSourceLines(styled, rows, layout, offset, padding);
		return styled;
	} catch {
		// A theme can be unavailable (even its style callbacks read host state lazily).
		// Discard partial highlighting, never block editing or expose the source in a diagnostic.
		return nativeLines;
	}
}

export class MarkdownEditor extends CustomEditor {
	onRequestSubmit: (() => void) | undefined;
	/** Return true only when the current input is a command Pi can execute. */
	shouldSubmitCommand: ((text: string) => boolean) | undefined;

	protected override renderTopBorder(width: number, hiddenLineCount: number): string {
		const border = super.renderTopBorder(width, hiddenLineCount);
		// Replace only free border cells: keep Pi's colors, scroll count and editor geometry.
		for (const label of ['── Markdown ', ' MD ']) {
			const fill = '─'.repeat(label.length);
			if (border.includes(fill)) return border.replace(fill, label);
		}
		// When the native scroll hint fills the border, abbreviate both instead of losing the count.
		const compact = hiddenLineCount > 0 ? `MD ↑${hiddenLineCount}` : 'MD';
		return this.borderColor(compact.slice(0, width).padEnd(width, '─'));
	}

	override handleInput(data: string): void {
		if (matchesKey(data, "shift+enter")) {
			this.onRequestSubmit?.();
			return;
		}
		if (matchesKey(data, "enter")) {
			// An open autocomplete menu owns Enter first. This includes both
			// command-name and argument/path completion; delegating preserves
			// Pi's native selection and (where applicable) submit behavior.
			if (this.capturesViewportInput || this.shouldSubmitCommand?.(this.getExpandedText())) {
				super.handleInput(data);
				return;
			}
			// Use the public editing operation so undo, paste and onChange retain
			// their native behavior, while plain Enter never submits Markdown.
			this.insertTextAtCursor("\n");
			return;
		}
		super.handleInput(data);
	}

	/** False means Pi changed its submission contract. Do not emulate it with Enter/onSubmit. */
	confirmedSubmit(): boolean {
		// This is the native submit operation (private in the current typings,
		// but present at runtime). Unlike handleInput("\r"), it also submits
		// text ending in a backslash instead of turning that into a newline.
		const submit = Reflect.get(this, 'submitValue');
		if (typeof submit !== 'function') return false;
		submit.call(this);
		return true;
	}

	override invalidate(): void {
		super.invalidate();
		invalidateMarkdownSource(this);
	}

	override render(width: number): string[] {
		return markdownSourceFrame(this, super.render(width));
	}
}
