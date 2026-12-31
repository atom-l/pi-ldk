import { clampThinkingLevel, getSupportedThinkingLevels, type Api, type Context, type Model, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { currentSessionModel, inlineLabel } from "../model-identity.ts";
import { readBindings, type Bindings, type Tier } from "./model-settings.ts";

export type Effort = ModelThinkingLevel | "default";
export interface Target {
	tier: Tier;
	model: Model<Api>;
	thinkingLevel: ModelThinkingLevel;
}

const tiers: readonly Tier[] = ["Flash", "Pro"];
const routingGuide = [
	"子会话只选 Flash 或 Pro，不传模型 ID。两档是用户绑定的模型，不限制专业角色数量。通常省略思考等级，确有需要才按所选档支持的值覆盖。",
	"Flash（高速、低成本）：处理目标明确、可独立验证的执行工作。大量文件、日志、测试先交给 Flash，主会话只收结论、定位、复现步骤与未决风险。只读扫描可并行，写入按依赖串行；不给探索者写工具。",
	"Pro（专家、高成本）：有架构取舍、重大风险、难以验证或证据冲突时直接主导。关键不确定性消除后把方案、边界和验收条件交回 Flash 实施，不让 Pro 重做常规工作。",
	"Flash 遇到反例、范围扩大或一次针对性修正后仍未通过，带上已试方法与失败证据交给 Pro。用 agent_update 换档或追加专家；网络、权限、配置错误先排障，不因基础设施故障升档。不要无限重试，缺少必要证据就报告阻塞。",
	"常规工作优先用确定性测试。高风险修改、证据冲突或要求独立验收时，subsession_create 设 verification=independent，只先指派生产者。work 完成后用 phase=verify、agents 指定另一只读角色查反例；FAIL 先修正再复核，BLOCKED 补证据。按证据验收，不投票，主会话核实关键证据。",
	"复核通过后默认用 Flash 整理，普通任务合成沿用 lead 档；仅需归纳时可指定 synthesisModel=Flash，仍需专家判定才选 Pro。单档足够就不重复调用；同一底层模型不算跨模型复核。仅用可用档，缺必要专家时说明限制。",
].join("\n");

export function modelKey(model: Model<Api>): string {
	return `${model.provider}/${model.id}`;
}

/** One snapshot per decision. Never choose a provider by name, price or registry order. */
export function modelRoutes(pi: ExtensionAPI, ctx: ExtensionContext) {
	let bindings: Bindings;
	let error: string | undefined;
	try {
		bindings = readBindings();
	} catch {
		bindings = {};
		error = "Invalid or unreadable ldk-agent-models.json. Check the Pro/Flash bindings.";
	}
	const temporary = !bindings.Flash && !bindings.Pro;
	const defaultTier: Tier = bindings.Pro && !bindings.Flash ? "Pro" : "Flash";
	const settings = pi.getSettings?.();
	const slots = new Map<Tier, Target>();
	if (!error) {
		const session = temporary ? currentSessionModel(ctx) : undefined;
		const available = temporary ? [] : ctx.modelRegistry.getAvailable();
		for (const tier of tiers) {
			const key = bindings[tier];
			const matches = key ? available.filter(m => modelKey(m) === key) : [];
			const model = session ?? (matches.length === 1 ? matches[0] : undefined);
			if (!model) continue;
			// Pi startup defaults, not the main session's live /thinking selection.
			const scoped = ctx.scopedModels?.find(s => modelKey(s.model) === modelKey(model));
			const start = scoped?.thinkingLevel ?? settings?.modelThinkingLevels?.[modelKey(model)] ?? settings?.defaultThinkingLevel ?? "medium";
			slots.set(tier, { tier, model, thinkingLevel: clampThinkingLevel(model, start) });
		}
	}

	function resolve(spec?: string, requested = "default", stored = false): Target | { error: string } {
		if (error) return { error };
		// v2 journals may store a full key. Never treat a fresh tool argument as one,
		// and never send a restored task to an unbound or arbitrarily chosen model.
		const tier = spec === undefined ? defaultTier : tiers.find(t => t === spec) ??
			(stored ? tiers.find(t => bindings[t] === spec) : undefined);
		if (!tier) return { error: stored ? "Legacy model is not bound. Choose Pro or Flash explicitly." : "Choose only Pro or Flash (see agent_list)." };
		const target = slots.get(tier);
		if (!target) return { error: `${tier} model not found or unavailable. Check /agent-models or ldk-agent-models.json.` };
		if (requested === "default") return target;
		const levels = getSupportedThinkingLevels(target.model);
		const level = levels.find(l => l === requested);
		if (!level) return { error: `Unsupported thinkingLevel "${requested}" for ${tier}. Supported: ${levels.join(", ") || "(none)"}; use "default" to clear.` };
		return { ...target, thinkingLevel: level };
	}

	function list(): string[] {
		if (error) return [error];
		return tiers.map(tier => {
			const slot = slots.get(tier);
			if (!slot) return `${tier} · unavailable (${bindings[tier] ? "model not found or unavailable" : "not configured"})`;
			const { model, thinkingLevel } = slot;
			const label = model.name && model.name !== model.id ? ` · ${inlineLabel(model.name)}` : "";
			return `${tier} · ${inlineLabel(modelKey(model))}${label} · thinking: ${getSupportedThinkingLevels(model).join("/")} · default: ${thinkingLevel}`;
		});
	}

	function describe(spec: string): string {
		const target = resolve(spec, "default", true);
		return "error" in target ? `${tiers.includes(spec as Tier) ? spec : "legacy"} (unavailable)`
			: `${inlineLabel(target.model.name || target.model.id)} (${target.tier})`;
	}

	function menu(): string {
		if (!slots.size) return ["两档均不可用，暂停派发并告知用户检查模型绑定，不要自行更改配置。", ...list()].join("\n");
		const state = temporary ? "尚未绑定，两档临时共用当前会话模型。" : `新角色默认 ${defaultTier}。`;
		return [routingGuide, state, ...list().map(item => `- ${item}`)].join("\n");
	}
	return { resolve, list, describe, menu };
}

/** Freeze the resolved model and effort across tool continuations within a turn. */
export function completeTarget(ctx: ExtensionContext, target: Target, context: Context, signal?: AbortSignal) {
	const { model, thinkingLevel } = target;
	if (!ctx.modelRegistry.streamSimple && thinkingLevel === "off" && !model.reasoning) {
		return ctx.modelRegistry.complete(model, context, { signal });
	}
	return ctx.modelRegistry.streamSimple(model, context, {
		signal, reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
	}).result();
}
