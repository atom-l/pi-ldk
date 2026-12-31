import { needsWriter } from "./scheduler.ts";

export type Phase = "work" | "verify";
export type Verification = {
	status: "needs_work" | "needs_review" | "failed" | "blocked" | "passed";
	producers: string[];
	reviewers: string[];
	evidence: string[];
};

export const verificationInstruction = [
	"本轮是独立复核，不改产品。先按任务的验收条件寻找反例，再看产物和可复查的测试证据；角色结论和桌面文字不是验收凭据。",
	"最终答复第一行必须是 PASS: 具体检查与证据、FAIL: 可复现反例 或 BLOCKED: 缺失的证据。无法验证时不要给 PASS。",
].join("\n");

export function newVerification(): Verification {
	return { status: "needs_work", producers: [], reviewers: [], evidence: [] };
}

export function phaseError(check: Verification | undefined, phase: Phase, agents: string[], tools: (agent: string) => readonly string[]): string | undefined {
	if (phase === "work") {
		if (check && agents.some(name => check.reviewers.includes(name))) return "Keep reviewers independent. Run work with producer agents only.";
		return;
	}
	if (!check) return 'Use verification="independent" at sub-session creation to enable verify rounds.';
	if (check.status === "needs_work" || check.status === "failed") return 'Run a successful work round before verification. Fix reported failures first.';
	for (const agent of agents) {
		if (check.producers.includes(agent)) return `Producer "${agent}" cannot verify its own work. Assign a different role.`;
		if (needsWriter(tools(agent))) return `Verifier "${agent}" must be read-only: use read, grep, find, ls or no tools.`;
	}
}

/** Persist before work starts: cancellation or a crash must never leave an old PASS valid. */
export function startPhase(check: Verification, phase: Phase, agents: string[]): Verification {
	return phase === "work"
		? { ...check, status: "needs_work", producers: [...new Set([...check.producers, ...agents])] }
		: { ...check, status: "blocked", reviewers: [...new Set([...check.reviewers, ...agents])] };
}

export function endPhase(check: Verification, phase: Phase, reports: { agent: string; complete: boolean; contribution: string }[]): Verification {
	if (phase === "work") return { ...check, status: reports.every(r => r.complete) ? "needs_review" : "needs_work" };
	const verdicts = reports.map(r => {
		const first = r.contribution.split(/[\r\n]/, 1)[0].trim();
		const match = r.complete && /^(PASS|FAIL|BLOCKED)[:：]\s*(\S.*)$/u.exec(first);
		return match ? { verdict: match[1], text: `${r.agent}: ${first.slice(0, 500)}` }
			: { verdict: "BLOCKED", text: `${r.agent}: BLOCKED: incomplete review or missing verdict/evidence` };
	});
	const status = verdicts.some(v => v.verdict === "FAIL") ? "failed"
		: verdicts.length && verdicts.every(v => v.verdict === "PASS") ? "passed" : "blocked";
	return { ...check, status, evidence: verdicts.map(v => v.text) };
}

export function reviewSummary(check: Verification): string {
	const next = {
		needs_work: "Complete a work round before review.",
		needs_review: 'Run phase="verify" with independent read-only agents.',
		blocked: "Supply missing evidence and retry verification; do not escalate infrastructure errors.",
		failed: "Fix the counterexample in a work round, then verify again.",
		passed: "Independent review passed. Recheck after any further work.",
	};
	return `Verification: ${check.status}. ${next[check.status]}${check.evidence.length ? `\nLatest review:\n${check.evidence.join("\n")}` : ""}`;
}
