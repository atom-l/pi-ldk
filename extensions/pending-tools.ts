import type { ExtensionAPI, PendingNamespace } from '@earendil-works/pi-coding-agent';

/** A namespace name can itself contain `__`. Match Pi's longest prefix, not all ancestors. */
export function pendingForTools(pi: ExtensionAPI, names: readonly string[]) {
	if (!names.length) return [];
	const pending = pi.getPendingNamespaces?.() ?? [];
	const selected = new Set<PendingNamespace>();
	for (const name of names) {
		let match: PendingNamespace | undefined;
		for (const entry of pending) {
			const prefix = entry.namespace.name;
			if (name.startsWith(`${prefix}__`) && (!match || prefix.length > match.namespace.name.length)) match = entry;
		}
		if (match) selected.add(match);
	}
	return [...selected];
}

/** Pi owns discovery. A reconnect may replace a declaration without settling the old
 * promise. Observe each generation once, under one deadline. Never forward raw server
 * errors. Settlement is NOT permission: the caller must check the live tools again. */
export function waitForTools(pi: ExtensionAPI, entries: readonly PendingNamespace[], signal: AbortSignal | undefined, timeoutMs = 60_000) {
	return new Promise<'ready' | 'failed' | 'timeout' | 'cancelled'>(resolve => {
		const waiting = new Map(entries.map(e => [e.namespace.name, e.ready]));
		const cancel = () => finish('cancelled');
		const deadline = setTimeout(() => finish('timeout'), Math.min(timeoutMs, 2_147_483_647));
		// There is no namespace replacement event. Only check for replacements while waiting.
		const refresh = setInterval(() => check(), 250);
		function finish(status: 'ready' | 'failed' | 'timeout' | 'cancelled') {
			waiting.clear();
			clearInterval(refresh);
			clearTimeout(deadline);
			signal?.removeEventListener('abort', cancel);
			resolve(status);
		}
		function observe(name: string, ready: Promise<void>) {
			waiting.set(name, ready);
			ready.then(() => check(name, ready), () => check(name, ready, true));
		}
		function check(settled?: string, promise?: Promise<void>, failed = false) {
			if (!waiting.size || (settled !== undefined && waiting.get(settled) !== promise)) return;
			let current: PendingNamespace[];
			try { current = pi.getPendingNamespaces(); } catch { return cancel(); } // retired host
			for (const [name, ready] of waiting) {
				const next = current.find(e => e.namespace.name === name);
				if (next && next.ready !== ready) observe(name, next.ready);
				else if (name === settled && failed) return finish('failed');
				else if (!next || name === settled) waiting.delete(name);
			}
			if (!waiting.size) finish('ready');
		}
		if (signal?.aborted) return cancel();
		signal?.addEventListener('abort', cancel, { once: true });
		for (const [name, ready] of waiting) observe(name, ready);
	});
}
