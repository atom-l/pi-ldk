import { tuiOnly } from '../mode.ts';
import { parseArgs, type AgentToolResult, type ExtensionAPI, type ExtensionContext, type SessionStartEvent } from '@earendil-works/pi-coding-agent';
import { Text } from '@earendil-works/pi-tui';
import { Draft, FOLLOWUP_GUIDE, FORM_LABEL, formParams, parseForm, type Answer, type Form } from './model.ts';

// Pi omits its standard tools/rules sections when a custom system prompt is used.
// A small, TUI-only section keeps the decision rule visible without changing the loadout.
const FORM_POLICY = [
	'需要用户拍板时，默认调用 ask_form，而不是在正文列问题。哪怕只有一个问题，也不必等用户点名表单。',
	'例如：由用户选择实施范围、在互斥方案中取舍，或补充无法从上下文查到的必要信息。选一项用 single，可选多项用 multi，自由回答用 text。把本轮相关问题合成一次调用，单独调用后等待答复。',
	'只在某个答案下才有意义的追问，须在追问题上写 showIf，而不是仅标选填。不能用前面一道单选题的选项表达时，先问前题，等用户回答后再追问。',
	'请求已经明确、答案可自行查证或用户已授权你判断时，直接推进，不制造问题。用户明确要求手写或纯文字时按其要求，不弹表单。',
].join('\n');

type Dismissal = 'manual' | 'interrupted';
type Details = { status: 'submitted'; answers: Answer[] } | { status: Dismissal };
type Outcome = 'submitted' | 'manual' | 'interrupted';

function result(body: string, details: Details, terminate = false): AgentToolResult<Details> {
	return { content: [{ type: 'text', text: body }], details, ...(terminate ? { terminate: true } : {}) };
}

// No values from Draft (not even effective defaults) cross the tool boundary on dismissal.
function written(form: Form) {
	// Refer to the original numbering: the user has not submitted a branch.
	// Describe each rule instead of exposing draft values or choosing a path for them.
	const numbers = new Map(form.questions.map((q, i) => [q.id, i + 1]));
	const lines = form.questions.map((q, i) => {
		const when = q.showIf ? `仅当第 ${numbers.get(q.showIf.questionId)} 题适用且答案为「${q.showIf.equals}」时回答：` : '';
		return `${i + 1}. ${when}${q.prompt}${q.options ? `\n   选项：${q.options.join(' / ')}` : ''}`;
	});
	const notice = '已切换为手写。没有提交表单或接受默认答案；请在原输入框回复。';
	return result(`${notice}\n\n${lines.join('\n\n')}`, { status: 'manual' }, true);
}
const interrupted = () => result(`${FORM_LABEL}已中断；没有提交任何回答。`, { status: 'interrupted' }, true);

// Pi retains selected, not-yet-registered tools until they arrive. If this branch
// already knew the form (or this is a reload), let Pi's pending selection activate
// it. Default-activating it here would undo an explicit removal. Never replace the
// active set: other extensions may still be registering their own pending tools.
function formDefaultActive(pi: ExtensionAPI, ctx: ExtensionContext, event: SessionStartEvent): boolean {
	if (event.reason === 'reload' || ctx.sessionManager.getBranch().some(entry => {
		if (entry.type !== 'message' || entry.message.role !== 'system') return false;
		const { toolsAdded, toolsRemoved } = entry.message;
		return toolsAdded?.some(t => t.name === 'ask_form') || toolsRemoved?.some(t => t.name === 'ask_form');
	})) return false;

	// No recorded preference: default on, except for an explicit opt-out. The
	// extension API does not expose CLI tool modifiers. Use Pi's parser (including
	// its `--` delimiter), never infer TUI mode or change a host allow/exclude list.
	const formModifier = (entries?: readonly string[]) => entries?.findLast(t => t === '-ask_form' || t === '+ask_form');
	const preference = formModifier(parseArgs(process.argv.slice(2)).tools) ?? formModifier(pi.getSettings().defaultTools);
	return preference !== '-ask_form';
}

export default tuiOnly(async (pi, ctx, event) => {
	const [{ createReplyUI }, { fileAutocompleteSource }] = await Promise.all([import('./ui.ts'), import('./autocomplete.ts')]);
	const autocomplete = fileAutocompleteSource();
	let active: AbortController | undefined;
	let awaitingWritten = false;
	const reset = () => {
		const previous = active;
		active = undefined;
		awaitingWritten = false;
		previous?.abort();
	};
	pi.on('session_shutdown', reset);
	pi.on('session_tree', reset);
	pi.on('before_agent_start', (event, ctx) => {
		if (event.messageType === 'user') awaitingWritten = false;
		const opts = event.systemPromptOptions;
		if (
			ctx.mode === 'tui' &&
			ctx.hasUI &&
			!awaitingWritten &&
			opts.forceSystemPrompt === undefined &&
			opts.selectedTools.includes('ask_form') &&
			!opts.hiddenTools.includes('ask_form')
		) {
			opts.sections.ldk_reply_form = FORM_POLICY;
		} else {
			delete opts.sections.ldk_reply_form;
		}
	});

	pi.registerTool({
		name: 'ask_form',
		label: FORM_LABEL,
		description:
			`Default interactive way to obtain a user-owned decision, preference, or missing requirement, even for a single question. Ask via single choice, multiple choice or Markdown text. ${FOLLOWUP_GUIDE} Hidden questions are omitted. A default is a suggestion, not consent. On confirmation a visible blank uses its default if present, otherwise it is skipped. Do not infer consent or a value for skipped questions. If the user chooses manual input, wait for their written reply.`,
		promptSnippet: 'Collect a needed user decision or clarification (one or more questions) in a reply form.',
		promptGuidelines: [
			'In the interactive terminal, use ask_form instead of asking for a decision in prose, even for one question. Batch related questions in one standalone call. Respect a request for plain text; when no user input is needed, proceed without asking.',
		],
		exposure: 'model-only',
		defaultActive: formDefaultActive(pi, ctx, event),
		executionMode: 'sequential',
		parameters: formParams,
		async execute(_id, args, signal, _update, ctx) {
			if (signal?.aborted || ctx.mode !== 'tui' || !ctx.hasUI) return interrupted();
			const form = parseForm(args);
			if (awaitingWritten) return written(form);
			if (active) throw new Error('Another reply form is already awaiting user input.');
			const draft = new Draft(form);
			const controller = new AbortController();
			active = controller;
			const abort = () => controller.abort();
			signal?.addEventListener('abort', abort, { once: true });
			let close: ((outcome: Outcome) => void) | undefined;
			const interrupt = () => close?.('interrupted');
			controller.signal.addEventListener('abort', interrupt, { once: true });
			try {
				const outcome = await ctx.ui.custom<Outcome>(
					(tui, theme, kb, done) => {
						close = done;
						if (controller.signal.aborted) {
							done('interrupted');
							return { render: () => [], invalidate() {} };
						}
						return createReplyUI(tui, theme, draft, done, kb, undefined, autocomplete.get());
					},
					{ blocked: { kind: 'question', message: `等待填写${FORM_LABEL}` } },
				);
				if (controller.signal.aborted || active !== controller) return interrupted();
				if (outcome === 'manual') {
					awaitingWritten = true;
					return written(form);
				}
				if (outcome !== 'submitted') return interrupted();
				return result(draft.preview(), { status: 'submitted', answers: draft.answers() });
			} finally {
				close = undefined;
				controller.signal.removeEventListener('abort', interrupt);
				signal?.removeEventListener('abort', abort);
				if (active === controller) active = undefined;
			}
		},
		// Tool-call deltas are incomplete and have not been validated: do not render raw args here.
		renderCall(_args, theme) {
			return new Text(theme.fg('toolTitle', theme.bold(FORM_LABEL)), 0, 0);
		},
	});
	return (ctx) => {
		reset();
		autocomplete.capture(ctx);
	};
});
