const readOnlyTools = new Set(["read", "grep", "find", "ls", "desk_update"]);

export function needsWriter(tools: readonly string[]): boolean {
	return !tools.every(tool => readOnlyTools.has(tool));
}

type Release = () => void;

export class AgentScheduler {
	private active = 0;
	private pros = 0;
	private writing = false;
	private readonly waiting = new Set<() => void>();

	acquire(tier: "Flash" | "Pro", writer: boolean, signal: AbortSignal): Promise<Release> {
		const pro = tier === "Pro";
		return new Promise((resolve, reject) => {
			if (signal.aborted) return reject(signal.reason);
			const cancel = () => {
				this.waiting.delete(tryStart);
				reject(signal.reason);
			};
			const tryStart = () => {
				if (signal.aborted || this.active >= 4 || (pro && this.pros >= 2) || (writer && this.writing)) return false;
				if (this.waiting.delete(tryStart)) signal.removeEventListener("abort", cancel);
				resolve(this.reserve(pro, writer));
				return true;
			};
			if (!tryStart()) {
				this.waiting.add(tryStart);
				signal.addEventListener("abort", cancel, { once: true });
			}
		});
	}

	private reserve(pro: boolean, writer: boolean): Release {
		this.active++;
		if (pro) this.pros++;
		if (writer) this.writing = true;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.active--;
			if (pro) this.pros--;
			if (writer) this.writing = false;
			// Oldest eligible first: a blocked writer or Pro must not stall readers.
			for (const start of this.waiting) {
				if (this.active >= 4) break;
				start();
			}
		};
	}
}
