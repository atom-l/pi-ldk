import type { ExtensionAPI, ExtensionContext, SessionStartEvent } from '@earendil-works/pi-coding-agent';

type SessionStart = (ctx: ExtensionContext) => void;
type Installed = SessionStart | void;

/** The extension factory has no mode. Register against the bound CLI session, not
 * process.argv/isTTY (RPC has UI, and either end of a print pipeline may be a TTY).
 * Pi creates fresh extension instances on reload. Rebinding the same instance
 * must not install duplicate tools/handlers, but it may need a fresh session ctx. */
export function onMode(pi: ExtensionAPI, install: (ctx: ExtensionContext, event: SessionStartEvent) => Installed | Promise<Installed>): void {
	let installed: Promise<Installed> | undefined;
	pi.on('session_start', async (event, ctx) => {
		installed ??= Promise.resolve(install(ctx, event));
		const start = await installed;
		if (start) start(ctx);
	});
}

/** In print/JSON/RPC only the mode probe runs: no commands, tools or UI lifecycle.
 * An installer with startup work returns it instead of subscribing to the event
 * already being dispatched. */
export function tuiOnly(install: (pi: ExtensionAPI, ctx: ExtensionContext, event: SessionStartEvent) => Installed | Promise<Installed>): (pi: ExtensionAPI) => void {
	return (pi) => onMode(pi, (ctx, event) => ctx.mode === 'tui' ? install(pi, ctx, event) : undefined);
}

/** Slash commands do not return assistant text. Keep print stdout clean and send
 * machine clients an entry_appended record without triggering a model turn. */
export function headlessReceipt(pi: ExtensionAPI, ctx: ExtensionContext, type: string, data: Record<string, unknown>): void {
	if (ctx.mode === 'print') console.error(data.message ?? data.error ?? JSON.stringify(data));
	else pi.appendEntry(type, data);
}

/** Bound genuine permission dialogs in RPC; no answer is never approval. */
export const RPC_DIALOG_TIMEOUT_MS = 30_000;
