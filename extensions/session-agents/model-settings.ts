import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { onMode } from "../mode.ts";

export type Tier = "Pro" | "Flash";
export type Bindings = Partial<Record<Tier, string>>;

const filename = "ldk-agent-models.json";
const usage = "/agent-models [Pro|Flash] [provider/model-id|clear]";
const isTier = (key: string): key is Tier => key === "Pro" || key === "Flash";
const isKey = (key: string) => /^[^/\s\p{Cc}\p{Cf}]+\/[^\s\p{Cc}\p{Cf}]+$/u.test(key);
class SettingsError extends Error {}

function snapshot(path: string): string | undefined {
	try {
		const stat = lstatSync(path, { throwIfNoEntry: false });
		if (!stat) return undefined;
		if (stat.isFile()) return readFileSync(path, "utf8");
	} catch { /* Never expose filesystem paths or raw settings to agents. */ }
	throw new SettingsError(`无法读取 ${filename}，请检查文件与权限。`);
}

function parse(raw: string | undefined): Bindings {
	if (raw === undefined) return {};
	try {
		const value = JSON.parse(raw);
		if (value && typeof value === "object" && !Array.isArray(value)) {
			const entries = Object.entries(value);
			// JSON.parse silently discards duplicate keys. A valid flat map has two strings per entry.
			const strings = raw.match(/"(?:[^"\\]|\\.)*"/g) ?? [];
			if (strings.length === entries.length * 2 && entries.every(([tier, key]) =>
				isTier(tier) && typeof key === "string" && isKey(key))) return value;
		}
	} catch { /* SyntaxError may include excerpts from the file. */ }
	throw new SettingsError(`${filename} 格式错误，请修复为仅含 Pro、Flash 的 provider/model-id 映射。`);
}

export function readBindings(): Bindings {
	return parse(snapshot(join(getAgentDir(), filename)));
}

function save(path: string, before: string | undefined, bindings: Bindings): void {
	// An exclusive staging file serializes writers; compare again after any UI waits.
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const tmp = `${path}.tmp`;
	const fd = openSync(tmp, "wx", 0o600);
	try {
		try { writeFileSync(fd, JSON.stringify(bindings, null, 2) + "\n"); }
		finally { closeSync(fd); }
		if (snapshot(path) !== before) throw new SettingsError(`${filename} 已变更，请重新选择。`);
		renameSync(tmp, path);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
}

function available(ctx: ExtensionContext): string[] {
	const counts = new Map<string, number>();
	for (const { provider, id } of ctx.modelRegistry.getAvailable()) {
		const key = `${provider}/${id}`;
		if (isKey(key)) counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return [...counts.keys()].filter(key => counts.get(key) === 1).sort();
}

// Scope is a cycling preference, not an authorization boundary.
function pickerOptions(ctx: ExtensionContext): string[] {
	const keys = available(ctx);
	const scope = ctx.scopedModels;
	if (!scope?.length) return keys;
	const allowed = new Set(keys);
	return [...new Set(scope.map(({ model }) => `${model.provider}/${model.id}`))].filter(key => allowed.has(key));
}

export function registerModelSettings(pi: ExtensionAPI): void {
	onMode(pi, ({ mode }) => {
		if (mode !== "tui") return;
		pi.registerCommand("agent-models", {
			description: `绑定专家与快速模型: ${usage}`,
			async handler(args, ctx) {
				try {
					const path = join(getAgentDir(), filename);
					const before = snapshot(path);
					const bindings = parse(before);
					const [arg, model, extra] = args.trim().split(/\s+/);
					const fallback = bindings.Pro || bindings.Flash ? "未绑定" : "沿用会话模型";
					const tier = arg || await ctx.ui.select(
						`Pro 专家: ${bindings.Pro ?? fallback} · Flash 快速: ${bindings.Flash ?? fallback}`, ["Pro", "Flash"]);
					if (!tier) return;
					if (!isTier(tier) || extra) throw new SettingsError(usage);
					let key: string | undefined = model;
					if (!key) {
						const options = pickerOptions(ctx);
						if (bindings[tier]) options.push("clear");
						if (!options.length) throw new SettingsError("当前范围没有可用的模型，请检查 Pi 模型配置或直接输入完整的 provider/model-id。");
						key = await ctx.ui.select(`绑定 ${tier} 模型`, options);
					}
					if (!key) return;
					if (key === "clear") delete bindings[tier];
					else {
						if (!available(ctx).includes(key)) throw new SettingsError("模型不可用或键不唯一，请选择完整的 provider/model-id。");
						bindings[tier] = key;
					}
					save(path, before, bindings);
					ctx.ui.notify(`${tier}: ${bindings[tier] ?? "已清除"}`, "info");
				} catch (error) {
					ctx.ui.notify(error instanceof SettingsError ? error.message : `无法更新 ${filename}，请检查模型列表、文件权限或并发写入。`, "error");
				}
			},
		});
	});
}
