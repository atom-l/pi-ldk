/**
 * session-agents — 角色 agent + 子会话工作台 + 经验记忆 的 pi 扩展。
 *
 * 架构(任务分发不直接落到 agent 上):
 *
 *   1. 角色 agent(工具 agent_*):一个"自带固定上下文的角色",
 *      有专属的知识 / 看待问题的角度 / 合适的底层模型。角色本身不直接接任务。
 *   2. 子会话(工具 subsession_*):任务上下文先指派进子会话的上下文空间;
 *      子会话是一张"公共桌面",为它指派若干角色 agent,agent 们在桌面
 *      (desk:发现/决策/异常/待决)与工作日志上相互交流、协作完成任务。
 *      完成时向调用模型返回两部分:【结果】与【额外信息】。
 *   3. 经验记忆(工具 insight_*):结果与额外信息沉淀为**当前会话**的记忆记录,
 *      提供类 RAG 的快速召回 / 回溯(BM25,无模型调用),并在后续任务开始时
 *      主动把相关经验作为"启发提示"注入系统提示。
 *   4. 模型能力评分(models.json 各模型的 capabilities):各维度 1-100 分,
 *      默认维度为通用知识与推理 / 数学与形式推理 / 代码能力 / 任务规划能力 /
 *      速度,用户可自由扩展维度名;注入系统提示的 <session_agents_models>
 *      模型菜单并进入 agent_list,为主模型创建角色 / 选模时提供参考。
 *
 * 用户可见性:子会话内每个 agent 轮次的「运行时内部会话记录」(指令 / 中间
 * assistant 消息 / 工具调用 / 工具结果)被捕获为 trace,只写进 tool result 的
 * details(渲染用,不进模型上下文),因此对主模型与其他子会话不可见,但对
 * 用户可见:点击 / ctrl+e 展开工具结果即可查看,或用 /agent-trace 实时追踪。
 *
 * 生命周期:角色、子会话与经验记忆的生命周期均等于会话(内存态 + custom entry
 * 持久化,resume / 分支切换后按当前分支重放恢复):经验记忆与产出它的会话绑定,
 * 各会话互相隔离、不互通,删除会话文件即删除其经验(rewind 到更早的分支点后,
 * 该点之后沉淀的经验也不再召回)。
 *
 * 本扩展是 ldk 包(pi-ldk)的一部分,入口由 package.json 的 pi.extensions 声明。
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
// getAgentDir 仍用于 models.json 的定位(模型能力评分),经验记忆已不再使用它。
import type {
	AgentToolResult,
	CustomEntry,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionToolContext,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels, type Api, type AssistantMessage, type Message, type Model, type ModelThinkingLevel, type Tool, type ToolResultMessage, type Usage } from "@earendil-works/pi-ai";
import { matchesKey, Text, truncateToWidth, wrapTextWithAnsi, type Component, type Focusable } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { currentSessionModel, withModelIdentity } from "../model-identity.ts";
import { childDeclarationError } from "../mcp-declaration.ts";
import { pendingForTools, waitForTools } from "../pending-tools.ts";
import { headlessReceipt, onMode } from "../mode.ts";
import { InsightStore, INSIGHT_KINDS, tokenize, type InsightKind, type InsightRecord } from "./insights.ts";

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** 会话文件中 custom entry 的 customType(用于恢复角色、子会话与经验记忆状态)。 */
const ENTRY_TYPE = "session-agents-v2";
const DEFAULT_MAX_TURNS = 8;
const MAX_TURNS_CAP = 24;
const MAX_RESULT_CHARS = 48_000;
const MAX_BLOCK_CHARS = 32_000;
const MAX_TURN_LOG = 80;
const TURN_LOG_KEEP = 60;
const MAX_DESK_ENTRIES = 24;
const MAX_BACKGROUND_JOBS = 200;
const MAX_MODEL_LISTING = 120;
/** 模型能力评分的默认维度(models.json 的 capabilities 可自由新增维度名)。 */
const DEFAULT_CAPABILITY_DIMS: readonly string[] = [
	"通用知识与推理",
	"数学与形式推理",
	"代码能力",
	"任务规划能力",
	"速度",
];
/** 能力评分取值范围(闭区间,越界值收敛)。 */
const CAPABILITY_MIN = 1;
const CAPABILITY_MAX = 100;
/** 注入系统提示的模型菜单条数上限(agent_list 仍列 MAX_MODEL_LISTING 个)。 */
const INJECTED_MODEL_LIMIT = 24;
/** 工作日志摘要里每条贡献的字符上限。 */
const LOG_ENTRY_CHARS = 1_500;
/** 桌面每条记录的字符上限。 */
const DESK_ENTRY_CHARS = 400;

// -- 运行时内部会话记录(trace)------------------------------------------
// 子会话内每个 agent 轮次的内部对话记录(系统提示后的指令 / 中间 assistant
// 消息 / 工具调用 / 工具结果)。它只进 tool result 的 details(渲染用,不进
// 模型上下文),因此对主模型与其他子会话不可见,但对用户可见(点击展开)。
/** 单条 trace 记录。 */
interface TraceStep {
	kind: "prompt" | "assistant" | "tool_call" | "tool_result" | "error" | "done";
	turn: number;
	text?: string;
	toolName?: string;
	args?: string;
	output?: string;
	isError?: boolean;
	timestamp: number;
}

/** 一个 agent 在一轮里的内部会话记录。 */
interface AgentTrace {
	id: number;
	sub: string;
	round: number;
	agent: string;
	label: string;
	model: string;
	status: "running" | "done" | "error";
	startedAt: number;
	endedAt?: number;
	steps: TraceStep[];
}

/** trace 渲染 / 存储的裁剪上限(避免撑爆会话与 UI)。 */
const TRACE_STEPS_CAP = 200;
const TRACE_ARGS_CHARS = 220;
const TRACE_OUTPUT_CHARS = 600;
const TRACE_PROMPT_CHARS = 400;
const TRACE_LOG_CAP = 120;
/** 展开视图里每个 trace 最多展示的步数。 */
const TRACE_RENDER_STEPS = 120;
/** /agent-trace 面板定时器的自停上限(防 pi 侧拆除未 dispose 时永久空转)。 */
const TRACE_OVERLAY_MAX_MS = 30 * 60 * 1000;

const DESK_SECTIONS = ["findings", "decisions", "issues", "open", "artifacts", "notes"] as const;

// ---------------------------------------------------------------------------
// 工作模式
// ---------------------------------------------------------------------------

/**
 * 工作模式:调节模型使用 agent / subsession 的积极性。
 *   - off  : 无 agent 模式,在当前会话里线性完成任务,不派发给角色 agent;
 *   - agent: 积极拆解规划,优先用 agent_* + subsession_* 协作;
 *   - auto : 按任务复杂度自行判断(新会话默认)。
 */
export type WorkMode = "off" | "agent" | "auto";

const WORK_MODES: readonly WorkMode[] = ["off", "agent", "auto"];
const DEFAULT_WORK_MODE: WorkMode = "auto";

/** off 模式下禁用的工具(即「agent 功能」;insight_* 记忆检索不受影响)。 */
const AGENT_TOOLS: readonly string[] = [
	"agent_create",
	"agent_update",
	"agent_list",
	"agent_discard",
	"subsession_create",
	"subsession_run",
	"subsession_probe",
	"subsession_finish",
	"subsession_get",
	"subsession_discard",
];

/** 归一化模式名(接受若干常见别名);无法识别返回 undefined。 */
function normalizeMode(raw: string | undefined): WorkMode | undefined {
	const v = (raw ?? "").trim().toLowerCase();
	if (!v) return undefined;
	if (v === "none" || v === "no-agent" || v === "noagent" || v === "linear") return "off";
	if (v === "adaptive") return "auto";
	return (WORK_MODES as readonly string[]).includes(v) ? (v as WorkMode) : undefined;
}

/** 三档模式下注入系统提示的指引。 */
const WORK_MODE_GUIDANCE: Record<WorkMode, string> = {
	off: [
		"当前工作模式:off(无 agent 模式)。",
		"- 不要调用 agent_* / subsession_* 工具(调用会被拒绝)。",
		"- 需要拆分子任务时,就在当前会话里线性地逐步完成:自己读文件、改代码、跑命令,按顺序推进。",
		"- 只用一次回答 / 一次连续工作交付结果,不派发给角色 agent,不建子会话。",
		"- 仍可使用 insight_recall 查询历史经验(这是记忆检索,不是任务派发)。",
	].join("\n"),
	agent: [
		"当前工作模式:agent(拆解协作模式)。",
		"⚠️ 覆盖默认设定:忽略\"自己读文件、执行命令、改代码一口气做完\"的默认工作方式。你是任务的拆解者与协作者:默认动作是把任务交给角色 agent 与子会话,自己动手只发生在下面的【琐碎例外】里。",
		"【第 0 步:先判定】拿到任务先判断——属琐碎例外→直接做;满足任一【必拆条件】→按拆解推进;介于两者之间→宁拆勿做,用最小粒度(单角色小子会话)。",
		"【必拆条件(满足任一即拆,不要自己一把梭)】",
		"1. 改动会涉及 2 个及以上文件/模块(仅为收集上下文读文件不算);",
		"2. 任务由 3 个及以上独立环节组成(各环节有独立目标与产出;同一件事内的\"读→改→跑\"是子步骤,不算);",
		"3. 任务本身以多视角产出为目的(评审、审计、多方案对比等);",
		"4. 存在两个及以上互不依赖、可并行的子任务;",
		"5. 结果需要交叉复核(要第二双眼睛;单纯跑一遍测试不算,那是执行环节的一部分);",
		"6. 改动影响面大、有风险,或拿不准且改错的代价高。",
		"【标准动作序列】agent_create 定角色 → subsession_create 开子会话(目标/验收/约束/背景写进 task+context)→ subsession_run 多轮协作(能并行用 parallelAgents,可后台用 background)→ subsession_finish 收敛【结果】+【额外信息】,沉淀经验供 insight_recall 召回。先给足上下文再指派分工,lead 角色协调。",
		"【拆解纪律(拆得有意义,不为拆而拆)】角色分工不重叠,重叠即合并;角色从少起步(通常 1-2 个,确需多视角再加);轮数以收敛为准(一般 2-3 轮拿到结论即收敛,不凑轮数);并行只用于真正独立的子任务,互相依赖就串行。嫌麻烦/想省事/怕开销不是跳过拆解的理由——开销靠调小粒度控制,不靠跳过拆解。",
		"【琐碎例外(仅限这几种才自己直接做)】单点事实查询(查文件名/函数位置);只涉及一个文件的一行微小修改;读一段代码回答一个明确问题。超出这个边界,立即回到拆解流程。",
		"完成后保留【结果】与【额外信息】,沉淀经验供 insight_recall 召回。",
	].join("\n"),
	auto: [
		"当前工作模式:auto(自适应:按信号判定拆解,边界情况宁拆勿做)。",
		"⚠️ 覆盖默认设定:不要默认\"什么都自己做\"。自适应指按复杂度调节拆解粒度,不是多数情况自己做。",
		"【何时拆(满足任一条,就 agent_create → subsession_create → subsession_run → subsession_finish)】",
		"1. 改动涉及 2 个及以上文件/模块(读文件收集上下文不算);",
		"2. 由 3 个及以上独立环节组成(\"读→改→跑\"是子步骤,不算);",
		"3. 以多视角产出为目的(评审/审计/多方案对比);",
		"4. 有 2 个及以上独立可并行的子任务;",
		"5. 结果需交叉复核(单纯跑测试不算);",
		"6. 改动影响面大、有风险,或拿不准且改错代价高。",
		"【何时自己做(最窄例外)】单点事实查询、单文件一行修改、无需改代码且答案在眼前的小型解释——直接在当前会话完成,不开子会话。",
		"【中间地带宁拆勿做】介于两者之间按拆解处理,用最小粒度(单角色小子会话)控开销,别退化为自己一把梭。警惕\"怕开销/想省事\"而跳过拆解——开销靠调小粒度控制。",
		"【执行】拆解时按四步序列;不拆时在当前会话线性完成。完成后保留【结果】+【额外信息】。",
	].join("\n"),
};

function workModeSection(mode: WorkMode): string {
	return WORK_MODE_GUIDANCE[mode];
}

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

type RoleThinkingLevel = ModelThinkingLevel | "default";
const roleThinkingParam = Type.Optional(Type.String({
	description: 'A level listed for the selected model in agent_list, or "default" for no role override. Choose for delivery quality first; avoid unnecessary deliberation, not expense.',
}));

interface RoleConfig {
	name: string;
	description: string;
	/** "provider/model-id" */
	model: string;
	/** Old session entries omit this; "default" explicitly clears an override on replay. */
	thinkingLevel?: RoleThinkingLevel;
	/** 角色的固定上下文:知识、视角、行为准则。 */
	systemPrompt: string;
	/** 可调用的会话工具;空 = 仅能使用子会话桌面工具。 */
	tools: string[];
	maxTurns: number;
}

interface RoleState {
	config: RoleConfig;
	/** 补充注入的持久上下文。 */
	contexts: string[];
	runs: number;
	usage: Usage;
	createdAt: number;
	updatedAt: number;
}

interface Assignment {
	agent: string;
	focus?: string;
	lead?: boolean;
}

interface Desk {
	findings: string[];
	decisions: string[];
	issues: string[];
	open: string[];
	artifacts: string[];
	notes: string[];
}

interface LogEntry {
	agent: string;
	focus?: string;
	instruction: string;
	contribution: string;
	turns: number;
	toolCalls: number;
	usage: Usage;
	timestamp: number;
}

interface SubSessionState {
	name: string;
	title: string;
	/** 任务目标与验收标准。 */
	task: string;
	synthesisModel?: string;
	/** 指派进子会话上下文空间的任务上下文。 */
	context: string[];
	desk: Desk;
	assignments: Assignment[];
	log: LogEntry[];
	rounds: number;
	status: "open" | "done";
	result?: string;
	extras?: string;
	usage: Usage;
	createdAt: number;
	updatedAt: number;
}

type StoreOp =
	| { op: "role_create"; role: RoleState }
	| { op: "role_update"; name: string; patch: Partial<RoleConfig>; appendContext?: string }
	| { op: "role_stats"; name: string; runs: number; usage: Usage }
	| { op: "role_discard"; name: string }
	| { op: "role_discard_all" }
	| { op: "sub_create"; sub: SubSessionState }
	| { op: "sub_run"; name: string; log: LogEntry[]; desk: Desk; rounds: number; usage: Usage }
	| { op: "sub_finish"; name: string; result: string; extras: string; desk: Desk; usage: Usage; insights: InsightRecord[] }
	| { op: "sub_desk"; name: string; desk: Desk }
	| { op: "sub_context"; name: string; context: string }
	| { op: "sub_assign"; name: string; assignments: Assignment[] }
	| { op: "sub_discard"; name: string }
	| { op: "sub_discard_all" }
	| { op: "mode_set"; mode: WorkMode }
	| { op: "insight_add"; records: InsightRecord[] };

interface ToolDetails {
	action: string;
	[key: string]: unknown;
}

// ---------------------------------------------------------------------------
// 小工具函数
// ---------------------------------------------------------------------------

function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function addUsage(acc: Usage, add: Usage | undefined): void {
	if (!add) return;
	acc.input += add.input ?? 0;
	acc.output += add.output ?? 0;
	acc.cacheRead += add.cacheRead ?? 0;
	acc.cacheWrite += add.cacheWrite ?? 0;
	acc.totalTokens += add.totalTokens ?? 0;
	if (add.cost) {
		// 重放归一化:持久化 entry 重放出的 acc 可能缺 cost(损坏/旧数据的 role_stats usage),
		// 补零值基底防 acc.cost.input += 抛 TypeError。
		acc.cost ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
		acc.cost.input += add.cost.input ?? 0;
		acc.cost.output += add.cost.output ?? 0;
		acc.cost.cacheRead += add.cost.cacheRead ?? 0;
		acc.cost.cacheWrite += add.cost.cacheWrite ?? 0;
		acc.cost.total += add.cost.total ?? 0;
	}
}

function truncate(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]`;
}

function oneLine(text: string, max: number): string {
	return truncate(text.replace(/\s+/g, " ").trim(), max);
}

function truncateBlocks(content: ToolResultMessage["content"]): ToolResultMessage["content"] {
	return content.map((block) => (block.type === "text" ? { ...block, text: truncate(block.text, MAX_BLOCK_CHARS) } : block));
}

/** 提取一组内容块里的纯文本(用于 trace 记录工具结果)。 */
function blocksText(content: readonly { type: string; text?: string }[]): string {
	return content
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text as string)
		.join(" ");
}

function textOf(message: AssistantMessage): string {
	return message.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

function formatUsage(usage: Usage): string {
	return `↑${usage.input} ↓${usage.output} R${usage.cacheRead} W${usage.cacheWrite} $${usage.cost.total.toFixed(4)}`;
}

function emptyDesk(): Desk {
	return { findings: [], decisions: [], issues: [], open: [], artifacts: [], notes: [] };
}

function pushBounded(list: string[], value: string, max: number): void {
	list.push(value);
	if (list.length > max) list.splice(0, list.length - max);
}

function appendLog(sub: SubSessionState, entry: LogEntry): void {
	sub.log.push(entry);
	if (sub.log.length > MAX_TURN_LOG) sub.log.splice(0, sub.log.length - TURN_LOG_KEEP);
}

function renderDesk(desk: Desk, compact = true): string {
	const lines: string[] = [];
	for (const section of DESK_SECTIONS) {
		const items = desk[section];
		if (items.length === 0) continue;
		lines.push(`${section}:`);
		for (const item of items.slice(compact ? -8 : -MAX_DESK_ENTRIES)) {
			lines.push(`  - ${oneLine(item, DESK_ENTRY_CHARS)}`);
		}
	}
	return lines.length ? lines.join("\n") : "(empty)";
}

function renderLogDigest(sub: SubSessionState, keep = 8): string {
	const entries = sub.log.slice(-keep);
	if (entries.length === 0) return "(no work logged yet)";
	return entries
		.map(
			(entry) =>
				`[${entry.agent}${entry.focus ? ` · ${entry.focus}` : ""}] ${oneLine(entry.instruction, 200)}\n→ ${oneLine(entry.contribution, LOG_ENTRY_CHARS)}`,
		)
		.join("\n\n");
}

function renderAssignments(sub: SubSessionState): string {
	if (sub.assignments.length === 0) return "(no agents assigned)";
	return sub.assignments
		.map((a) => `${a.agent}${a.lead ? " (lead)" : ""}${a.focus ? ` — ${a.focus}` : ""}`)
		.join("; ");
}

/** 把若干 trace 渲染成用户可读的内部会话记录(带 ANSI 语义色)。 */
function renderTraceSteps(
	traces: readonly AgentTrace[],
	theme: Theme,
	displayModel: (modelKey: string) => string = (modelKey) => modelKey,
): string {
	if (traces.length === 0) return theme.fg("muted", "(暂无内部会话记录)");
	const lines: string[] = [];
	for (const tr of traces) {
		const elapsed = ((tr.endedAt ?? Date.now()) - tr.startedAt) / 1000;
		const status =
			tr.status === "running" ? theme.fg("warning", "运行中") : tr.status === "error" ? theme.fg("error", "error") : theme.fg("success", "done");
		lines.push(theme.fg("toolTitle", theme.bold(`━━ ${tr.label} · ${tr.agent} ━━`)));
		lines.push(theme.fg("dim", `  model ${displayModel(tr.model)} · sub ${tr.sub} #${tr.round} · ${status} ${elapsed.toFixed(1)}s`));
		let shown = 0;
		for (const step of tr.steps) {
			if (shown++ >= TRACE_RENDER_STEPS) {
				lines.push(theme.fg("muted", `  …(还有 ${tr.steps.length - TRACE_RENDER_STEPS} 步未展示)`));
				break;
			}
			switch (step.kind) {
				case "prompt":
					lines.push(`${theme.fg("accent", `  ▶ prompt (turn ${step.turn})`)} ${theme.fg("muted", step.text ?? "")}`);
					break;
				case "assistant":
					lines.push(`${theme.fg("success", `  ● assistant (turn ${step.turn})`)} ${step.text ?? ""}`);
					break;
				case "tool_call":
					lines.push(`${theme.fg("warning", `  ⚙ ${step.toolName ?? "tool"}`)} ${theme.fg("muted", step.args ?? "")}`);
					break;
				case "tool_result":
					lines.push(
						`${step.isError ? theme.fg("error", "  ✖ result") : theme.fg("dim", "  ◀ result")} ${step.toolName ?? ""}: ${theme.fg("muted", step.output ?? "")}`,
					);
					break;
				case "error":
					lines.push(`${theme.fg("error", `  ✖ error (turn ${step.turn})`)} ${step.text ?? ""}`);
					break;
				case "done":
					lines.push(theme.fg("dim", `  ■ done: ${step.text ?? ""}`));
					break;
			}
		}
		lines.push("");
	}
	return lines.join("\n");
}

function ok(content: string, details: ToolDetails, usage?: Usage): AgentToolResult<ToolDetails> {
	return { content: [{ type: "text", text: content }], details, ...(usage ? { usage } : {}) };
}

function fail(message: string, details: ToolDetails): AgentToolResult<ToolDetails> {
	return { content: [{ type: "text", text: message }], details: { ...details, error: message }, isError: true };
}

// ---------------------------------------------------------------------------
// 模型能力评分(models.json 各模型条目的 capabilities 字段)
// ---------------------------------------------------------------------------

/** 一个模型的能力评分表:维度名 → 1-100 分。 */
type Capabilities = Record<string, number>;

/** capabilities 原始值清洗:非法项丢弃,数值收敛到 [1,100] 整数。 */
function sanitizeCapabilities(raw: unknown): Capabilities | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const out: Capabilities = {};
	for (const [dimension, value] of Object.entries(raw as Record<string, unknown>)) {
		const name = dimension.trim();
		if (!name || typeof value !== "number" || !Number.isFinite(value)) continue;
		out[name] = Math.min(CAPABILITY_MAX, Math.max(CAPABILITY_MIN, Math.round(value)));
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/** models.json 的 mtime 缓存:文件编辑后无需重启会话即可生效。 */
let capabilityCache: { mtimeMs: number; map: Map<string, Capabilities> } | undefined;

/** 读取 agent 目录 models.json(models[] 与 modelOverrides)里的能力评分表。 */
function loadCapabilities(): Map<string, Capabilities> {
	const file = join(getAgentDir(), "models.json");
	let mtimeMs = 0;
	try {
		mtimeMs = statSync(file).mtimeMs;
	} catch {
		return new Map();
	}
	if (capabilityCache && capabilityCache.mtimeMs === mtimeMs) return capabilityCache.map;
	const map = new Map<string, Capabilities>();
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		const providers = (parsed as { providers?: Record<string, unknown> } | null)?.providers;
		if (providers && typeof providers === "object") {
			for (const [providerId, providerValue] of Object.entries(providers)) {
				const provider = providerValue as { models?: unknown[]; modelOverrides?: Record<string, unknown> } | null;
				// 非数组的 models(损坏/误配置的 models.json)不得让 for...of 抛 TypeError、
				// 中断其余 provider 的解析。
				const rawModels = provider?.models;
				const models = Array.isArray(rawModels) ? rawModels : [];
				for (const entry of models) {
					const id = (entry as { id?: unknown } | null)?.id;
					if (typeof id !== "string" || !id) continue;
					const caps = sanitizeCapabilities((entry as { capabilities?: unknown }).capabilities);
					if (caps) map.set(`${providerId}/${id}`, caps);
				}
				for (const [modelId, override] of Object.entries(provider?.modelOverrides ?? {})) {
					// pi 的 override key 为模型 id;容错处理误写成 "provider/model-id" 的情况。
					const bareId = modelId.includes("/") ? modelId.slice(modelId.lastIndexOf("/") + 1) : modelId;
					if (!bareId) continue;
					const caps = sanitizeCapabilities((override as { capabilities?: unknown } | null)?.capabilities);
					if (!caps) continue;
					const key = `${providerId}/${bareId}`;
					// 维度级合并:models[] 已有评分作为基底,override 同名维度覆盖。
					const base = map.get(key);
					map.set(key, base ? { ...base, ...caps } : caps);
				}
			}
		}
	} catch {
		// 解析失败:按无评分处理,注册表对象上的 capabilities 字段仍可兜底。
	}
	capabilityCache = { mtimeMs, map };
	return map;
}

/** 模型的能力评分:models.json 优先,注册表模型对象上的 capabilities 字段兜底。 */
function capabilitiesOf(
	model: Model<Api>,
	capsMap: Map<string, Capabilities> = loadCapabilities(),
): Capabilities | undefined {
	return (
		capsMap.get(`${model.provider}/${model.id}`) ??
		sanitizeCapabilities((model as { capabilities?: unknown }).capabilities)
	);
}

/** 渲染能力评分一行:默认维度在前(固定顺序),自定义维度按写入顺序在后。 */
function formatCapabilities(caps: Capabilities | undefined): string {
	if (!caps) return "(未配置)";
	const dims = [
		...DEFAULT_CAPABILITY_DIMS.filter((dim) => dim in caps),
		...Object.keys(caps).filter((dim) => !DEFAULT_CAPABILITY_DIMS.includes(dim)),
	];
	if (dims.length === 0) return "(未配置)";
	return dims.map((dim) => `${dim}:${caps[dim]}`).join(" ");
}

/** Display-only formatting. Never use friendly names for model resolution or requests. */
function displayModelName(model: Pick<Model<Api>, "id" | "name">): string {
	return model.name || model.id;
}

function displayModelKey(registry: Pick<ExtensionContext["modelRegistry"], "find"> | undefined, key: string): string {
	const slash = key.indexOf("/");
	if (slash <= 0) return key;
	const model = registry?.find(key.slice(0, slash), key.slice(slash + 1));
	return model ? displayModelName(model) : key;
}

/** Catalog preference, not a capability score. Equal ranks retain registry order. */
function compareModelRank(a: Model<Api>, b: Model<Api>): number {
	return (a.rank ?? 0) - (b.rank ?? 0);
}

/** 模型卡片一行:provider/id + 关键元数据(模态/推理/窗口/价格)+ 能力评分。 */
function formatModelCard(model: Model<Api>, capsMap: Map<string, Capabilities> = loadCapabilities()): string {
	const bits: string[] = [];
	if (model.name && model.name !== model.id) bits.push(model.name);
	const label = model.label?.replace(/\s+/g, " ").trim();
	if (label) bits.push(`[${label}]`);
	const inputs = (model.input ?? []).join("+");
	if (inputs) bits.push(inputs);
	bits.push(`thinking: ${getSupportedThinkingLevels(model).join("/") || "(none)"}`);
	if (model.contextWindow) bits.push(`ctx ${model.contextWindow.toLocaleString("en-US")}`);
	if (model.maxTokens) bits.push(`out ${model.maxTokens.toLocaleString("en-US")}`);
	const cost = model.cost as { input?: number; output?: number } | undefined;
	if (cost && (cost.input ?? 0) + (cost.output ?? 0) > 0) bits.push(`$${cost.input ?? 0}/${cost.output ?? 0}/M`);
	return `${model.provider}/${model.id}${bits.length ? ` · ${bits.join(" · ")}` : ""} · 能力评分 ${formatCapabilities(capabilitiesOf(model, capsMap))}`;
}

/** 注入系统提示的模型菜单段落:会话模型优先,带评分者次之,其余补足。 */
function modelsMenuSection(ctx: {
	modelRegistry: { getAvailable(): readonly Model<Api>[] };
	model?: Model<Api>;
}): string | undefined {
	const models = [...ctx.modelRegistry.getAvailable()].sort(compareModelRank);
	if (models.length === 0) return undefined;
	const sessionKey = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
	const capsMap = loadCapabilities();
	const hasCaps = (m: Model<Api>): boolean => !!capabilitiesOf(m, capsMap);
	const ordered = [
		...(sessionKey ? models.filter((m) => `${m.provider}/${m.id}` === sessionKey) : []),
		...models.filter((m) => hasCaps(m) && `${m.provider}/${m.id}` !== sessionKey),
		...models.filter((m) => !hasCaps(m) && `${m.provider}/${m.id}` !== sessionKey),
	].slice(0, INJECTED_MODEL_LIMIT);
	if (ordered.length === 0) return undefined;
	// pi 会自动给每个 section 包 <name> 标签(system-prompt.js),内容里不再自带标签。
	return [
		"给角色选底层模型(agent_create 的 model、subsession_create 的 synthesisModel)时参考的模型菜单。",
		`能力评分 1-100,来自 models.json 各模型的 capabilities,数值越高越强;默认维度:${DEFAULT_CAPABILITY_DIMS.join("、")},`,
		"维度名可由用户自由扩展;标注「(未配置)」表示该模型尚未评分,完整清单与实时定价用 agent_list(includeModels)查询。",
		"角色选模和 thinkingLevel 以交付质量为先,不是为了省钱。按该模型列出的档位选择:歧义大、后果重大或验证困难时用更充分的推理;任务明确且容易核验时避免不必要的过度思考,在不损害质量的前提下节省时间。",
		...ordered.map((m) => `- ${formatModelCard(m, capsMap)}`),
	].join("\n");
}

// ---------------------------------------------------------------------------
// 扩展
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	const roles = new Map<string, RoleState>();
	const subs = new Map<string, SubSessionState>();
	const locks = new Map<string, Promise<void>>();
	/** 轮次派发的身份绑定:signal → 本轮持有的 sub 对象,供 desk_update 校验写入目标身份(防跨分支写入)。 */
	const runSubBySignal = new WeakMap<AbortSignal, SubSessionState>();
	/** 经验记忆:纯内存索引,内容随会话文件 custom entry(insight_add)重放恢复,随会话删除而消失。 */
	const store = new InsightStore();
	/** 当前工作模式(新会话默认 auto;resume / 分支切换时由 mode_set 操作重放恢复)。 */
	let workMode: WorkMode = DEFAULT_WORK_MODE;
	/** Latest host registry, used only to resolve display names for stored trace model keys. */
	let displayRegistry: ExtensionContext["modelRegistry"] | undefined;
	const displayTraceModel = (key: string) => displayModelKey(displayRegistry, key);

	/** 工具主动记录经验的入口:先落会话 custom entry,再更新内存索引(重放时按同一管线重建)。 */
	function recordInsights(records: InsightRecord[]): void {
		if (records.length === 0) return;
		// 先落盘再更新内存索引:persist 失败时内存不被污染,重试不会产生幽灵记录。
		persist({ op: "insight_add", records });
		store.add(records);
	}

	// -- 状态持久化与恢复 ---------------------------------------------------

	function persist(op: StoreOp): void {
		// 结构化克隆:session 条目按引用持有 data,后续原地变更不能污染已记录的操作日志。
		pi.appendEntry<StoreOp>(ENTRY_TYPE, structuredClone(op));
	}

	function applyOp(data: unknown): void {
		const op = data as StoreOp | undefined;
		if (!op || typeof op !== "object" || typeof op.op !== "string") return;
		switch (op.op) {
			case "role_create": {
				const role = op.role;
				if (role?.config?.name) {
					roles.set(role.config.name, {
						config: role.config,
						contexts: role.contexts ?? [],
						runs: role.runs ?? 0,
						// 重放归一化:usage 可能缺 cost(损坏 entry),与 sub_create 同法补零值基底。
						usage: { ...emptyUsage(), ...(role.usage ?? {}), cost: { ...emptyUsage().cost, ...(role.usage?.cost ?? {}) } },
						createdAt: role.createdAt ?? Date.now(),
						updatedAt: role.updatedAt ?? Date.now(),
					});
				}
				break;
			}
			case "role_update": {
				const role = roles.get(op.name);
				if (role) {
					role.config = { ...role.config, ...op.patch, name: role.config.name };
					if (op.appendContext) role.contexts.push(op.appendContext);
				}
				break;
			}
			case "role_stats": {
				const role = roles.get(op.name);
				if (role) {
					role.runs = op.runs ?? role.runs;
					// 重放归一化:op.usage 可能缺 cost(损坏 entry),合并到零值基底(与 sub_create 同法)。
					role.usage = op.usage
						? { ...emptyUsage(), ...op.usage, cost: { ...emptyUsage().cost, ...(op.usage.cost ?? {}) } }
						: role.usage;
				}
				break;
			}
			case "role_discard":
				roles.delete(op.name);
				break;
			case "role_discard_all":
				roles.clear();
				break;
			case "sub_create": {
				const sub = op.sub;
				if (sub?.name) {
					subs.set(sub.name, {
						...sub,
						context: sub.context ?? [],
						desk: { ...emptyDesk(), ...(sub.desk ?? {}) },
						assignments: sub.assignments ?? [],
						log: sub.log ?? [],
						usage: { ...emptyUsage(), ...(sub.usage ?? {}), cost: { ...emptyUsage().cost, ...(sub.usage?.cost ?? {}) } },
					});
				}
				break;
			}
			case "sub_run": {
				const sub = subs.get(op.name);
				if (sub) {
					for (const entry of op.log ?? []) appendLog(sub, entry);
					sub.desk = { ...emptyDesk(), ...(op.desk ?? {}) };
					sub.rounds = Math.max(sub.rounds, op.rounds ?? sub.rounds + 1);
					addUsage(sub.usage, op.usage);
					sub.updatedAt = Date.now();
				}
				break;
			}
			case "sub_finish": {
				const sub = subs.get(op.name);
				const rawResult = (op as { result?: unknown }).result;
				const rawExtras = (op as { extras?: unknown }).extras;
				if (sub) {
					sub.status = "done";
					// 重放归一化:renderResult 对 result/extras 直接 .trim();非字符串损坏值收敛为字符串,空值保持空。
					sub.result = typeof rawResult === "string" ? rawResult : rawResult === undefined || rawResult === null ? undefined : String(rawResult);
					sub.extras = typeof rawExtras === "string" ? rawExtras : rawExtras === undefined || rawExtras === null ? undefined : String(rawExtras);
					sub.desk = { ...emptyDesk(), ...(op.desk ?? {}) };
					addUsage(sub.usage, op.usage);
					sub.updatedAt = Date.now();
				}
				// 经验随 sub_finish 单条 entry 原子重放;旧版分离的 insight_add entry 仍由其自身 case 重放,
				// 两者按 id 去重不冲突(store.add 内含 Array.isArray 防御)。
				store.add(op.insights ?? []);
				break;
			}
			case "sub_desk": {
				const sub = subs.get(op.name);
				if (sub) {
					sub.desk = { ...emptyDesk(), ...(op.desk ?? {}) };
					sub.updatedAt = Date.now();
				}
				break;
			}
			case "sub_context": {
				const sub = subs.get(op.name);
				if (sub) sub.context.push(op.context);
				break;
			}
			case "sub_assign": {
				const sub = subs.get(op.name);
				if (sub) sub.assignments = op.assignments ?? sub.assignments;
				break;
			}
			case "sub_discard":
				cancelJobsFor(op.name);
				subs.delete(op.name);
				break;
			case "sub_discard_all":
				cancelAllJobs();
				subs.clear();
				break;
			case "mode_set": {
				const mode = normalizeMode(op.mode);
				if (mode) workMode = mode;
				break;
			}
			case "insight_add": {
				// 仅更新内存索引(无文件 IO);add 内部按 id 去重,保证重放幂等。
				store.add(op.records ?? []);
				break;
			}
		}
	}

	let branch = new AbortController();
	function rebuildFromSession(ctx: ExtensionContext): void {
		branch.abort();
		branch = new AbortController();
		displayRegistry = ctx.modelRegistry;
		// 分支切换/重入前先取消在飞后台作业,防止旧分支的轮次回写污染重建后的状态。
		cancelAllJobs();
		// 旧分支的在飞锁随分支一起作废:不清会让新分支的同名操作被旧锁串行化(且旧锁后续不再有意义)。
		locks.clear();
		roles.clear();
		subs.clear();
		// 经验记忆同样随分支重建:先清空,再按当前分支的 entry 重放恢复本会话的 insights。
		store.clear();
		workMode = DEFAULT_WORK_MODE;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom") {
				const custom = entry as CustomEntry<StoreOp>;
				if (custom.customType === ENTRY_TYPE) {
					try {
						applyOp(custom.data);
					} catch {
						// 单条损坏 entry 不得中断整条分支重放:跳过继续,保住其后所有 role/sub/insight/mode 状态。
					}
				}
			}
		}
	}

	pi.on("session_start", (_event, ctx) => {
		rebuildFromSession(ctx);
		updateModeStatus(ctx);
	});
	pi.on("session_tree", (_event, ctx) => {
		rebuildFromSession(ctx);
		updateModeStatus(ctx);
	});
	pi.on("session_shutdown", () => {
		branch.abort();
		cancelAllJobs();
		roles.clear();
		subs.clear();
		store.clear();
		locks.clear();
		displayRegistry = undefined;
		traceLog.length = 0;
		traceSeq = 0;
	});

	// -- 主动提供启发:任务开始时自动召回相关经验 ----------------------------

	pi.on("before_agent_start", (event, ctx) => {
		// 工作模式指引总是注入:直接调节模型使用 agent / subsession 的积极性。
		event.systemPromptOptions.sections["session_agents_work_mode"] = workModeSection(workMode);

		// 位置强化:把一条强指令放进 rules(promptGuidelines 靠前出现),压过默认 preamble 的"自己做"倾向。
		// 用 includes 守卫:即使 systemPromptOptions 被跨 run 复用,也不会重复累积同一行。
		if (workMode !== "off") {
			const rule =
				"拆解协作优先:复杂任务默认拆给子会话 / 角色 agent 协作,而非自己一个人从头做到底(触发条件与动作见 <session_agents_work_mode>)。";
			if (!event.systemPromptOptions.promptGuidelines.includes(rule)) {
				event.systemPromptOptions.promptGuidelines.unshift(rule);
			}
		}

		// 模型能力菜单(非 off 模式注入):给主模型创建角色 / 选模时参考。
		if (workMode !== "off") {
			const menu = modelsMenuSection(ctx);
			if (menu) event.systemPromptOptions.sections["session_agents_models"] = menu;
		}

		if (store.size === 0) return;
		const prompt = event.messageType === "user" ? event.prompt : "";
		if (tokenize(prompt).length < 3) return;
		const hits = store.search(prompt, { limit: 3, minScore: 2 });
		if (hits.length === 0) return;
		const lines = hits
			.map(
				(hit, index) =>
					`${index + 1}. [${hit.record.kind}] (${oneLine(hit.record.title || hit.record.source, 60)}) ${oneLine(hit.record.text, 220)}`,
			)
			.join("\n");
		event.systemPromptOptions.sections["session_agents_experience"] =
			`以下经验由本会话的历史子会话沉淀,按与当前输入的相关度自动召回。仅在确实相关时参考,不相关请忽略;\n` +
			`需要更多背景或想精确检索时调用 insight_recall。\n${lines}`;
	});

	// -- off 模式下硬拦截 agent 工具(提示词之外的可靠保障) ------------------

	pi.on("tool_call", (event) => {
		if (workMode === "off" && AGENT_TOOLS.includes(event.toolName)) {
			return {
				block: true,
				reason:
					`当前为 off(无 agent)工作模式,不能调用 ${event.toolName}。请在当前会话里线性地完成任务;` +
					`需要启用 agent 协作时,提示用户使用 /agent-mode agent 切换。`,
			};
		}
		return undefined;
	});

	// -- /agent-mode 命令 ----------------------------------------------------

	/** 选项展示文本(选择器用)。 */
	const MODE_LABELS: Record<WorkMode, string> = {
		off: "off · 无 agent:在当前会话里线性完成任务",
		agent: "agent · 积极拆解规划,用 agent/subsession 协作",
		auto: "auto · 按任务复杂度自动决定(默认)",
	};
	const MODE_ORDER: WorkMode[] = ["off", "agent", "auto"];
	/** 各模式切换后的说明(通知用)。 */
	const MODE_DESC: Record<WorkMode, string> = {
		off: "不再使用 agent/subsession,在当前会话里线性完成任务",
		agent: "积极拆解任务并使用 agent/subsession 协作",
		auto: "按任务复杂度自动决定是否使用 agent/subsession",
	};

	/** 把当前模式写入底栏状态位(非交互模式无底栏,静默忽略)。 */
	function updateModeStatus(ctx: ExtensionContext): void {
		if (ctx.mode !== "tui") return;
		try {
			ctx.ui?.setStatus?.("agent-mode", `agent-mode:${workMode}`);
		} catch {
			/* 忽略 */
		}
	}

	async function modeHandler(raw: string, ctx: ExtensionCommandContext): Promise<void> {
		let wanted = normalizeMode(raw);
		if (!wanted) {
			if (ctx.mode !== "tui") {
				headlessReceipt(pi, ctx, 'agent-mode-result', { ok: false, usage: '/agent-mode off|agent|auto', mode: workMode });
				return;
			}
			if (raw.trim()) ctx.ui.notify(`无法识别模式 "${raw.trim()}",请从选项中选择`, "warning");
			// 弹出选项让用户切换,而非要求手动输入参数。
			const options = MODE_ORDER.map((m) => `${m === workMode ? "▸ " : "  "}${MODE_LABELS[m]}`);
			const pick = await ctx.ui.select(`切换工作模式(当前:${workMode})`, options);
			if (!pick) return;
			const idx = options.indexOf(pick);
			wanted = idx >= 0 ? MODE_ORDER[idx] : undefined;
			if (!wanted) return;
		}
		workMode = wanted;
		persist({ op: "mode_set", mode: wanted });
		// 触发工具声明重算:off 模式下隐藏 agent_* / subsession_* 声明。
		try {
			pi.setActiveTools(pi.getActiveTools());
		} catch {
			/* 旧版宿主可能无此 API,忽略:tool_call 拦截仍然生效 */
		}
		updateModeStatus(ctx);
		if (ctx.mode === "tui") ctx.ui.notify(`工作模式已切换为 ${wanted}:${MODE_DESC[wanted]}`, "info");
	}

	pi.registerCommand("agent-mode", {
		description: "切换 agent 工作模式: /agent-mode off|agent|auto",
		handler: modeHandler,
	});
	pi.registerCommand("amode", {
		description: "同 /agent-mode",
		handler: modeHandler,
	});

	// -- 工具声明裁剪:off 模式下隐藏 agent 工具 ----------------------------

	function modeLoadout(loadout: {
		registered: readonly { name: string }[];
	}): { hiddenDeclarations: readonly string[] } | undefined {
		if (workMode !== "off") return undefined;
		return {
			hiddenDeclarations: AGENT_TOOLS.filter((n) => loadout.registered.some((t) => t.name === n)),
		};
	}

	// -- 模型 / 工具解析 -----------------------------------------------------

	function resolveModel(
		ctx: ExtensionContext,
		spec: string,
	): { model: Model<Api>; error?: undefined } | { model?: undefined; error: string } {
		const wanted = spec.trim();
		if (!wanted) {
			const model = currentSessionModel(ctx);
			if (model) return { model };
			return { error: 'No active session model. Pass `model` as "provider/model-id" (see agent_list).' };
		}
		const slash = wanted.indexOf("/");
		if (slash > 0) {
			const model = ctx.modelRegistry.find(wanted.slice(0, slash), wanted.slice(slash + 1));
			if (model) return { model };
			return { error: `Model "${wanted}" not found. Use agent_list to see available "provider/model-id" values.` };
		}
		const available = ctx.modelRegistry.getAvailable();
		const ids = available.filter((m) => m.id === wanted);
		const matches = ids.length ? ids : available.filter((m) => m.name === wanted);
		matches.sort(compareModelRank);
		if (matches.length === 1) return { model: matches[0] };
		if (matches.length > 1) {
			// Only disambiguate equally named variants of the same provider. Never choose a provider by rank.
			if (matches.every((m) => m.provider === matches[0].provider) && compareModelRank(matches[0], matches[1]) < 0) {
				return { model: matches[0] };
			}
			return {
				error: `Model "${wanted}" is ambiguous: ${matches.map((m) => `${m.provider}/${m.id}`).join(", ")}. Use "provider/model-id".`,
			};
		}
		return { error: `Model "${wanted}" not found. Use agent_list to see available "provider/model-id" values.` };
	}

	/** Resolve the pair together: an explicit level must never move to another model by accident. */
	function resolveRoleModel(ctx: ExtensionContext, spec: string, requested = "default", allowLegacyFallback = false):
		| { model: Model<Api>; thinkingLevel: RoleThinkingLevel }
		| { error: string } {
		const resolved = resolveModel(ctx, spec);
		const model = resolved.model ?? (allowLegacyFallback && requested === "default" ? currentSessionModel(ctx) : undefined);
		if (!model) return { error: resolved.error ?? "No model available." };
		if (requested === "default") return { model, thinkingLevel: "default" };
		const levels = getSupportedThinkingLevels(model);
		const level = levels.find((candidate) => candidate === requested);
		if (!level) return { error: `Unsupported thinkingLevel "${requested}" for ${model.provider}/${model.id}. Supported: ${levels.join(", ") || "(none)"}; use "default" for no override.` };
		return { model, thinkingLevel: level };
	}

	function formatModelList(ctx: ExtensionContext): string[] {
		const capsMap = loadCapabilities();
		return [...ctx.modelRegistry.getAvailable()]
			.sort(compareModelRank)
			.slice(0, MAX_MODEL_LISTING)
			.map((m) => formatModelCard(m, capsMap));
	}

	function branchSignal(signal?: AbortSignal) {
		return signal ? AbortSignal.any([signal, branch.signal]) : branch.signal;
	}

	// Readiness is not authorization. Check the live tool set and schemas after waiting.
	function pendingRoleTools(ctx: ExtensionToolContext, names: readonly string[], signal: AbortSignal) {
		if (!names.length) return;
		const callable = new Set(ctx.tools.map(t => t.name));
		const pending = pendingForTools(pi, names.filter(name => !callable.has(name)));
		if (!pending.length) return;
		return waitForTools(pi, pending, signal).then(status => {
			if (signal.aborted || status === "cancelled") return "Tool discovery cancelled.";
			if (workMode === "off") return "Agent mode is off.";
			if (status !== "ready" && !names.every(name => ctx.tools.some(t => t.name === name))) {
				return `Tool discovery ${status}: ${pending.map(p => p.namespace.name).join(", ")}`;
			}
		});
	}

	function resolveTools(ctx: ExtensionToolContext, names: string[]): { tools: Tool[]; error?: string } {
		const callable = new Map(ctx.tools.map((tool) => [tool.name, tool]));
		const missing = names.filter((name) => !callable.has(name));
		if (missing.length > 0) {
			const available = [...callable.values()].filter((tool) => !childDeclarationError(tool));
			return {
				tools: [],
				error: `Unknown or non-callable tool(s): ${missing.join(", ")}. Callable tools: ${available.map((tool) => tool.name).join(", ")}`,
			};
		}
		const tools: Tool[] = [];
		for (const name of names) {
			const tool = callable.get(name);
			if (!tool) continue;
			const error = childDeclarationError(tool);
			if (error) return { tools: [], error };
			tools.push({ name: tool.name, description: tool.description, parameters: tool.parameters });
		}
		return { tools };
	}

	// -- 互斥锁 --------------------------------------------------------------

	async function withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
		const previous = locks.get(name) ?? Promise.resolve();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const chain = previous.then(() => gate);
		locks.set(name, chain);
		await previous;
		try {
			return await fn();
		} finally {
			release();
			if (locks.get(name) === chain) locks.delete(name);
		}
	}

	// -- agent 轮次执行(内部原语,子会话协作使用) ----------------------------

	interface TurnOptions {
		model: Model<Api>;
		thinkingLevel: RoleThinkingLevel;
		systemPrompt: string;
		instruction: string;
		toolNames: string[];
		maxTurns: number;
	}

	interface TurnResult {
		text: string;
		usage: Usage;
		turns: number;
		toolCalls: number;
		stopReason: string;
		errorMessage?: string;
		/** 本轮内部会话记录(已注册进 traceLog,可被用户查看)。 */
		trace: AgentTrace;
	}

	async function runTurn(
		opts: TurnOptions,
		ctx: ExtensionToolContext,
		signal: AbortSignal | undefined,
		onUpdate: ((partial: AgentToolResult<ToolDetails>) => void) | undefined,
		label: string,
		agentTrace: AgentTrace,
	): Promise<TurnResult> {
		const usage = emptyUsage();
		// liveDetails:随执行推进刷新的 trace 快照,随 onUpdate 下发给阻塞式调用的渲染器。
		const liveDetails = (): ToolDetails => ({ action: "run", traces: [{ ...agentTrace, steps: [...agentTrace.steps] }] });
		const allowed = new Set(opts.toolNames);
		const fixedTools = opts.toolNames.some(name => name.startsWith('mcp__')) ? undefined : resolveTools(ctx, opts.toolNames);
		const messages: Message[] = [{ role: "user", content: opts.instruction, timestamp: Date.now() }];
		pushStep(agentTrace, { kind: "prompt", turn: 0, text: truncate(opts.instruction, TRACE_PROMPT_CHARS), timestamp: Date.now() });
		let answer = "";
		let stopReason = "stop";
		let errorMessage: string | undefined;
		let turns = 0;
		let toolCalls = 0;

		for (let turn = 1; turn <= opts.maxTurns; turn++) {
			// A server can replace its tools between two requests in the same worker round.
			const { tools: toolDefs, error } = fixedTools ?? resolveTools(ctx, opts.toolNames);
			if (error) {
				stopReason = 'error'; errorMessage = error;
				pushStep(agentTrace, { kind: 'error', turn: turns, text: error, timestamp: Date.now() });
				break;
			}
			turns = turn;
			let response: AssistantMessage;
			try {
				const context = { systemPrompt: opts.systemPrompt, messages, tools: toolDefs };
				// Keep legacy calls untouched. Explicit levels use Pi's provider-neutral adapter;
				// undefined on the simple path is how Pi requests the model's off mapping.
				response = opts.thinkingLevel === "default"
					? await ctx.modelRegistry.complete(opts.model, context, { signal })
					: await ctx.modelRegistry.streamSimple(opts.model, context, {
						signal, reasoning: opts.thinkingLevel === "off" ? undefined : opts.thinkingLevel,
					}).result();
			} catch (error) {
				stopReason = "error";
				errorMessage = error instanceof Error ? error.message : String(error);
				pushStep(agentTrace, { kind: "error", turn, text: errorMessage, timestamp: Date.now() });
				break;
			}
			signal?.throwIfAborted();
			messages.push(response);
			addUsage(usage, response.usage);
			pushStep(agentTrace, { kind: "assistant", turn, text: truncate(textOf(response), TRACE_OUTPUT_CHARS), timestamp: Date.now() });
			onUpdate?.({
				content: [{ type: "text", text: `[${label}] turn ${turn}/${opts.maxTurns}` }],
				details: liveDetails(),
			});

			const calls = response.content.filter((block) => block.type === "toolCall");
			const wantsTools = response.stopReason === "toolUse" && calls.length > 0 && toolDefs.length > 0;
			// 记录“模型请求了但本轮未执行”的工具调用,保持内部记录完整(便于排障)。
			const noteUnexecuted = (reason: string): void => {
				for (const c of calls) {
					pushStep(agentTrace, {
						kind: "tool_call",
						turn,
						toolName: c.name,
						args: truncate(`${JSON.stringify(c.arguments) ?? ""} [未执行:${reason}]`, TRACE_ARGS_CHARS),
						timestamp: Date.now(),
					});
				}
			};
			if (!wantsTools) {
				if (calls.length > 0) noteUnexecuted("未进入工具执行");
				answer = textOf(response);
				stopReason = response.stopReason;
				errorMessage = response.errorMessage;
				break;
			}
			if (turn === opts.maxTurns) {
				noteUnexecuted(`达到 maxTurns=${opts.maxTurns}`);
				answer = `${textOf(response)}\n\n[reached maxTurns=${opts.maxTurns} before a final answer]`;
				stopReason = "maxTurns";
				break;
			}
			for (const call of calls) {
				signal?.throwIfAborted();
				toolCalls += 1;
				pushStep(agentTrace, {
					kind: "tool_call",
					turn,
					toolName: call.name,
					args: truncate(JSON.stringify(call.arguments) ?? "", TRACE_ARGS_CHARS),
					timestamp: Date.now(),
				});
				onUpdate?.({
					content: [{ type: "text", text: `[${label}] turn ${turn}/${opts.maxTurns} · ${call.name}` }],
					details: liveDetails(),
				});
				// Don't use a formerly declarable MCP tool after the host withdrew or demoted it.
				const callable = allowed.has(call.name) && (!call.name.startsWith('mcp__') ||
					ctx.tools.some(tool => tool.name === call.name && !childDeclarationError(tool)));
				let resultMessage: ToolResultMessage;
				if (!callable) {
					resultMessage = {
						role: "toolResult",
						toolCallId: call.id,
						toolName: call.name,
						content: [{ type: "text", text: `Tool "${call.name}" is not available to this agent.` }],
						isError: true,
						timestamp: Date.now(),
					};
				} else {
					const outcome = await ctx.executeTool(call.name, call.arguments, { signal });
					resultMessage = {
						role: "toolResult",
						toolCallId: call.id,
						toolName: call.name,
						content: truncateBlocks(outcome.result.content),
						isError: outcome.isError,
						timestamp: Date.now(),
					};
				}
				messages.push(resultMessage);
				pushStep(agentTrace, {
					kind: "tool_result",
					turn,
					toolName: call.name,
					output: truncate(blocksText(resultMessage.content), TRACE_OUTPUT_CHARS),
					isError: resultMessage.isError,
					timestamp: Date.now(),
				});
			}
		}
		agentTrace.status = stopReason === "error" ? "error" : "done";
		agentTrace.endedAt = Date.now();
		pushStep(agentTrace, {
			kind: "done",
			turn: turns,
			text: `stop=${stopReason}${errorMessage ? ` · ${errorMessage}` : ""} · ${formatUsage(usage)}`,
			timestamp: Date.now(),
		});
		return { text: answer, usage, turns, toolCalls, stopReason, errorMessage, trace: agentTrace };
	}

	/** 角色 agent 的模型:角色配置优先,缺省回退会话模型。 */
	function optsModel(ctx: ExtensionToolContext, spec?: string): Model<Api> {
		const resolved = resolveModel(ctx, spec ?? "");
		const model = resolved.model ?? currentSessionModel(ctx);
		if (model) return model;
		throw new Error(resolved.error ?? "no model available");
	}

	// -- 后台作业注册表(background 模式派发的协作轮) -----------------------

	interface BackgroundJob {
		id: string;
		/** 子会话名。 */
		sub: string;
		round: number;
		/** 轮号已由 runRound 在锁内分配(否则仍为估计值,不挂 trace)。 */
		roundReady?: boolean;
		startedAt: number;
		finishedAt?: number;
		status: "running" | "done" | "failed" | "cancelled";
		promise: Promise<void>;
		result?: AgentToolResult<ToolDetails>;
		error?: string;
		/** 与工具调用生命周期解耦的取消信号(工具返回后仍可继续跑)。 */
		controller: AbortController;
	}
	const jobs = new Map<string, BackgroundJob>();
	let jobSeq = 0;

	// -- 运行时内部会话记录注册表 --------------------------------------------
	// 所有 agent 轮次的内部对话都进这里(ring buffer)。它们只进 tool result 的
	// details(渲染用),不进模型上下文;用户可通过展开工具结果或 /agent-trace 查看。
	let traceSeq = 0;
	const traceLog: AgentTrace[] = [];

	function registerTrace(trace: Omit<AgentTrace, "id">): AgentTrace {
		const full: AgentTrace = { ...trace, id: ++traceSeq };
		traceLog.push(full);
		if (traceLog.length > TRACE_LOG_CAP) traceLog.splice(0, traceLog.length - TRACE_LOG_CAP);
		return full;
	}

	function pushStep(trace: AgentTrace, step: TraceStep): void {
		trace.steps.push(step);
		if (trace.steps.length > TRACE_STEPS_CAP) trace.steps.splice(0, trace.steps.length - TRACE_STEPS_CAP);
	}

	/** 某子会话(可选某轮)的 trace,按时间升序,最多 keep 条。 */
	function tracesFor(sub: string, round?: number, keep = 8): AgentTrace[] {
		return traceLog
			.filter((t) => t.sub === sub && (round === undefined || t.round === round))
			.slice(-keep);
	}

	/** 丢弃某子会话的所有后台作业(取消并标记)。 */
	function cancelJobsFor(subName: string): void {
		for (const job of jobs.values()) {
			if (job.sub !== subName || job.status !== "running") continue;
			job.controller.abort();
			job.status = "cancelled";
			job.finishedAt = Date.now();
		}
	}

	/** 等待某子会话在飞的后台作业收敛(finish 前收拢,避免收尾后仍被写入)。 */
	async function drainJobsFor(subName: string): Promise<void> {
		const running = [...jobs.values()].filter((j) => j.sub === subName && j.status === "running");
		if (running.length === 0) return;
		await Promise.allSettled(running.map((j) => j.promise));
	}

	/** 取消并清空全部后台作业(会话关闭 / 丢弃时兜底)。 */
	function cancelAllJobs(): void {
		for (const job of jobs.values()) {
			if (job.status === "running") {
				job.controller.abort();
				job.status = "cancelled";
				job.finishedAt = Date.now();
			}
		}
		jobs.clear();
	}

	/** 超出上限时按完成时间淘汰最旧的已收尾作业(运行中/未收集结果不动,仅在超限时才丢弃)。 */
	function pruneJobs(): void {
		if (jobs.size <= MAX_BACKGROUND_JOBS) return;
		const finished = [...jobs.values()]
			.filter((job) => job.status !== "running")
			.sort((a, b) => (a.finishedAt ?? a.startedAt) - (b.finishedAt ?? b.startedAt));
		for (const job of finished) {
			if (jobs.size <= MAX_BACKGROUND_JOBS) break;
			jobs.delete(job.id);
		}
	}

	// -- 协作轮核心:支持轮内并行 / 跨轮并发 ------------------------------

	interface RunRoundParams {
		name: string;
		instruction: string;
		agents?: string[];
		maxTurnsPerAgent?: number;
		context?: string;
		/** 本轮参与者是否并行执行(默认 false 串行)。 */
		parallelAgents?: boolean;
		/** 是否允许与同子会话的其他轮重叠执行(默认 false 串行)。 */
		concurrentRounds?: boolean;
		/** 在锁内分配到真实轮号后回调(后台派发用它回填 job.round,避免估计值串号)。 */
		onRoundAllocated?: (round: number) => void;
	}

	async function runRound(
		params: RunRoundParams,
		ctx: ExtensionToolContext,
		callerSignal: AbortSignal | undefined,
		onUpdate: ((partial: AgentToolResult<ToolDetails>) => void) | undefined,
	): Promise<AgentToolResult<ToolDetails>> {
		const signal = branchSignal(callerSignal);
		const name = params.name.trim();
		const sub = subs.get(name);
		if (!sub) {
			return fail(`No sub-session named "${name}". Existing: ${[...subs.keys()].join(", ") || "(none)"}`, { action: "subsession_run" });
		}
		if (sub.status === "done") {
			return fail(`Sub-session "${name}" is already finished. Its result is available from subsession_get (detail="result") or insight_recall.`, {
				action: "subsession_run",
			});
		}

		const body = async (): Promise<AgentToolResult<ToolDetails>> => {
			// -- 阶段 1:解析参与者 + 占位轮号(短锁,保证轮号唯一) ----------
			const prep = await withLock(`${name}:commit`, async () => {
				const current = subs.get(name);
				// A queued round belongs to the original desk, not its namesake after /tree.
				if (current !== sub || signal?.aborted) return { ok: false as const, error: `Sub-session "${name}" was cancelled or replaced before the round started.` };
				// finish→lock 窗口守卫:外层 status 检查到拿锁之间,子会话可能已被 subsession_finish 收尾;
				// 已收尾的子会话不得再派发轮次(不写 context/assignments/轮号)。
				if (current.status === "done") {
					return {
						ok: false as const,
						error: `Sub-session "${name}" was finished before this round started. Its result is available from subsession_get (detail="result") or insight_recall.`,
					};
				}

				if (params.context?.trim()) {
					current.context.push(params.context.trim());
					persist({ op: "sub_context", name, context: params.context.trim() });
				}

				// 参与者:显式指定 > 全部分配者;lead 排在最前。
				let participants: Assignment[];
				if (params.agents?.length) {
					participants = [];
					for (const raw of params.agents) {
						const agent = raw.trim();
						if (!roles.has(agent)) {
							return { ok: false as const, error: `Unknown role "${agent}". Existing roles: ${[...roles.keys()].join(", ") || "(none)"}` };
						}
						let assignment = current.assignments.find((a) => a.agent === agent);
						if (!assignment) {
							assignment = { agent };
							current.assignments.push(assignment);
							persist({ op: "sub_assign", name, assignments: current.assignments });
						}
						participants.push(assignment);
					}
				} else {
					participants = [...current.assignments];
				}
				if (participants.length === 0) {
					return { ok: false as const, error: `Sub-session "${name}" has no agents. Pass agents: ["role"] (roles are created with agent_create).` };
				}
				participants.sort((a, b) => Number(!!b.lead) - Number(!!a.lead));

				// 先递增占位轮号,并发轮各自拿到唯一编号。
				const round = current.rounds + 1;
				current.rounds = round;
				return { ok: true as const, participants, round, current };
			});
			if (!prep.ok) return fail(prep.error, { action: "subsession_run" });
			const { participants, round } = prep;
			params.onRoundAllocated?.(round);
			const snapshot = prep.current;
			// desk_update 身份绑定:把本轮持有的 sub 对象绑到 signal,desk_update 据此拒绝
			// 落到分支重建/丢弃+同名重建后新对象上的在飞写入。
			if (signal) runSubBySignal.set(signal, snapshot);

			// -- 阶段 2:执行 agent(parallelAgents 决定串行 / 并行) ----------
			type Outcome = { assignment: Assignment; role: RoleState; turn: TurnResult; instruction: string };
			const buildInstruction = (assignment: Assignment, sub0: SubSessionState) =>
				[
					`# 子会话 "${sub0.title}" 第 ${round} 轮`,
					`本轮指令:${params.instruction}`,
					assignment.focus ? `你的分工:${assignment.focus}` : "",
					`用 desk_update 把关键发现 / 决策 / 异常 / 待决问题写上公共桌面,然后用一段文字给出你的贡献(结论、依据、建议)。`,
				]
					.filter(Boolean)
					.join("\n");

			// 单个参与者执行封装:任何错误都降级为 error 贡献,不拖垮整轮。
			const runOne = async (assignment: Assignment, sub0: SubSessionState): Promise<Outcome | null> => {
				const role = roles.get(assignment.agent);
				if (!role || signal?.aborted || subs.get(name) !== snapshot) return null;
				const instruction = buildInstruction(assignment, sub0);
				// 预建 trace 并注册:runTurn 写入各阶段;异常时在此收尾,避免留下孤儿 running trace。
				const agentTrace = registerTrace({
					sub: name,
					round,
					agent: role.config.name,
					label: `role:${role.config.name}`,
					model: role.config.model,
					status: "running",
					startedAt: Date.now(),
					steps: [],
				});
				try {
					// Restored roles can start before their servers reconnect. Bind the wait to
					// the original role and desk, then resolve the model and permissions afresh.
					const config = role.config;
					const pending = pendingRoleTools(ctx, config.tools, signal);
					if (pending) {
						const error = await pending;
						if (error) throw new Error(error);
						signal.throwIfAborted();
						if (subs.get(name) !== snapshot || roles.get(assignment.agent)?.config !== config)
							throw new Error("Role or sub-session changed while waiting for tools.");
					}
					const target = resolveRoleModel(ctx, role.config.model, role.config.thinkingLevel, true);
					if ("error" in target) throw new Error(target.error);
					const systemPrompt = withModelIdentity(buildTurnPrompt(role, sub0, assignment), target.model);
					const turn = await runTurn(
						{
							...target,
							systemPrompt,
							instruction,
							toolNames: [...role.config.tools, "desk_update"],
							maxTurns: Math.min(
								role.config.maxTurns,
								Math.max(1, Math.min(MAX_TURNS_CAP, Math.round(params.maxTurnsPerAgent ?? MAX_TURNS_CAP))),
							),
						},
						ctx,
						signal,
						onUpdate,
						`role:${role.config.name}`,
						agentTrace,
					);
					return { assignment, role, turn, instruction };
				} catch (error) {
					const msg = error instanceof Error ? error.message : String(error);
					agentTrace.status = "error";
					agentTrace.endedAt = Date.now();
					pushStep(agentTrace, { kind: "error", turn: 0, text: msg, timestamp: Date.now() });
					return {
						assignment,
						role,
						instruction,
						turn: { text: "", usage: emptyUsage(), turns: 0, toolCalls: 0, stopReason: "error", errorMessage: msg, trace: agentTrace },
					};
				}
			};

			let outcomes: Outcome[] = [];
			if (params.parallelAgents) {
				// 并行:全部用同一 desk 快照建提示,同时执行,完成后统一提交。
				const results = await Promise.all(participants.map((assignment) => runOne(assignment, snapshot)));
				outcomes = results.filter((o): o is Outcome => o !== null);
			} else {
				// 串行:逐个执行;提示在本轮执行前构建,能看到前序 agent 的 desk 更新。
				for (const assignment of participants) {
					const outcome = await runOne(assignment, snapshot);
					if (outcome) outcomes.push(outcome);
				}
			}

			// -- 阶段 3:提交(短锁,保证并发轮的 log / usage / 计数不乱) ----
			return withLock(`${name}:commit`, async () => {
				const current = subs.get(name);
				if (!current) return fail(`Sub-session "${name}" was discarded.`, { action: "subsession_run", traces: outcomes.map((o) => o.turn.trace) });
				// 重建身份守卫:round 开始时持有的对象若已被 rebuild/discard+同名重建替换,
				// 本轮贡献(含 abort 产生的 [error])不得写入重建后的新分支。
				if (current !== snapshot || signal.aborted || !outcomes.length) {
					return fail(`Sub-session "${name}" was cancelled, replaced or has no remaining participants; this round's contributions are not committed.`, {
						action: "subsession_run",
						traces: outcomes.map((o) => o.turn.trace),
					});
				}
				if (current.status === "done") {
					const notes = outcomes.map(
						({ assignment, role, turn }) =>
							`[${role.config.name}${assignment.focus ? ` · ${assignment.focus}` : ""}] ${truncate(turn.text || turn.errorMessage || "(no contribution)", 600)}`,
					);
					return ok(
						`本轮 ${round} 的 agent 已完成,但子会话 "${name}" 已收尾(done),不再写入日志/桌面。以下为本轮产出(未纳入子会话):\n\n${notes.join("\n")}`,
						{ action: "subsession_run", subsession: summarizeSub(current), round, superseded: true, traces: outcomes.map((o) => o.turn.trace) },
					);
				}
				const appended: LogEntry[] = [];
				const roundUsage = emptyUsage();
				const digest: string[] = [];
				for (const { assignment, role, turn, instruction } of outcomes) {
					const entry: LogEntry = {
						agent: role.config.name,
						focus: assignment.focus,
						instruction,
						contribution: turn.text || (turn.errorMessage ? `[error] ${turn.errorMessage}` : "(no contribution)"),
						turns: turn.turns,
						toolCalls: turn.toolCalls,
						usage: turn.usage,
						timestamp: Date.now(),
					};
					appendLog(current, entry);
					appended.push(entry);
					addUsage(roundUsage, turn.usage);
					if (roles.get(assignment.agent) === role) {
						addUsage(role.usage, turn.usage);
						role.runs += 1;
						role.updatedAt = Date.now();
						persist({ op: "role_stats", name: role.config.name, runs: role.runs, usage: role.usage });
					}
					digest.push(
						`[${role.config.name}${assignment.lead ? " · lead" : ""}${assignment.focus ? ` · ${assignment.focus}` : ""}] ${turn.turns} turn(s), ${turn.toolCalls} tool call(s), stop:${turn.stopReason}, ${formatUsage(turn.usage)}\n${truncate(entry.contribution, 2_000)}`,
					);
				}

				current.updatedAt = Date.now();
				addUsage(current.usage, roundUsage);
				persist({ op: "sub_run", name, log: appended, desk: current.desk, rounds: current.rounds, usage: roundUsage });

				const header = `Sub-session "${name}" round ${round} · ${appended.length} contribution(s) · ${params.parallelAgents ? "parallel" : "serial"}${params.concurrentRounds ? " · concurrent" : ""} · ${formatUsage(roundUsage)}`;
				const deskState = `Desk now:\n${renderDesk(current.desk)}`;
				return ok(truncate(`${header}\n\n${digest.join("\n\n---\n\n")}\n\n${deskState}`, MAX_RESULT_CHARS), {
					action: "subsession_run",
					subsession: summarizeSub(current),
					round,
					parallelAgents: !!params.parallelAgents,
					concurrentRounds: !!params.concurrentRounds,
					traces: outcomes.map((o) => o.turn.trace),
					contributions: appended.map((entry) => ({ agent: entry.agent, turns: entry.turns, toolCalls: entry.toolCalls })),
				}, roundUsage);
			});
		};

		// concurrentRounds=false:整轮占用子会话锁,轮与轮串行(既有行为);
		// concurrentRounds=true:不占整轮锁,仅提交阶段互斥,允许同子会话多轮重叠。
		return params.concurrentRounds ? body() : withLock(name, body);
	}

	// -- 内部工具:公共桌面写入(仅子会话内的 agent 使用) --------------------

	pi.registerTool({
		name: "desk_update",
		label: "Desk update",
		description:
			"Write to a sub-session's shared desk so collaborating agents see each other's findings, decisions, anomalies and open questions. Called by agents working inside a sub-session.",
		exposure: "deferred",
		parameters: Type.Object({
			subsession: Type.String({ description: "Name of the sub-session whose desk to update." }),
			add: Type.Object({
				findings: Type.Optional(Type.Array(Type.String(), { description: "Facts discovered." })),
				decisions: Type.Optional(Type.Array(Type.String(), { description: "Decisions made and why." })),
				issues: Type.Optional(Type.Array(Type.String(), { description: "Anomalies, errors, blockers hit." })),
				open: Type.Optional(Type.Array(Type.String(), { description: "Open questions / TODOs." })),
				artifacts: Type.Optional(Type.Array(Type.String(), { description: "Produced outputs (paths, snippets)." })),
				notes: Type.Optional(Type.Array(Type.String(), { description: "Free-form notes." })),
			}),
		}),
		execute: async (_toolCallId, params, signal, _onUpdate, _ctx) => {
			const name = params.subsession.trim();
			const sub = subs.get(name);
			if (!sub) {
				return fail(`No sub-session named "${params.subsession}". Existing: ${[...subs.keys()].join(", ") || "(none)"}`, {
					action: "desk_update",
				});
			}
			// 身份守卫:子会话内 agent 的调用绑定派发轮次持有的 sub 对象;分支重建/丢弃+同名重建后,
			// 同名目标已不是派发时的对象,拒绝在飞写入落到重建后的新分支(与 round/finish 守卫同因)。
			const bound = signal ? runSubBySignal.get(signal) : undefined;
			if (bound && name === bound.name && sub !== bound) {
				return fail(`Sub-session "${name}" was rebuilt/discarded mid-round; this desk update is not committed.`, {
					action: "desk_update",
					subsession: name,
				});
			}
			if (sub.status === "done") {
				return fail(`Sub-session "${sub.name}" is already finished; its desk is read-only now.`, {
					action: "desk_update",
					subsession: sub.name,
				});
			}
			const added: string[] = [];
			for (const section of DESK_SECTIONS) {
				for (const value of params.add[section] ?? []) {
					if (typeof value === "string" && value.trim()) {
						pushBounded(sub.desk[section], value.trim(), MAX_DESK_ENTRIES);
						added.push(section);
					}
				}
			}
			sub.updatedAt = Date.now();
			persist({ op: "sub_desk", name: sub.name, desk: sub.desk });
			return ok(`Desk updated (+${added.length} entries). Desk now:\n${renderDesk(sub.desk)}`, {
				action: "desk_update",
				subsession: sub.name,
				added,
			});
		},
	});

	// -- 角色 agent 工具 -----------------------------------------------------

	const roleNamespace = {
		name: "session-agents",
		description: "Roles, sub-session workspaces, and recallable experience memory for splitting large tasks.",
		instructions:
			"Workflow: define reusable roles with agent_create; create a sub-session for the task with subsession_create (task context lives there, not in the agents); assign roles; collaborate with subsession_run; collect {result, extras} with subsession_finish. Recall past experience with insight_recall — relevant insights are also injected automatically at the start of a task.",
	};

	pi.registerTool({
		name: "agent_create",
		prepareLoadout: modeLoadout,
		label: "Role: create",
		namespace: roleNamespace,
		promptSnippet: "agent_*/subsession_*/insight_*: split large tasks across role agents in sub-session workspaces",
		promptGuidelines: [
			"Split large tasks by creating a sub-session (subsession_create) whose context space holds the task context, then assign role agents to it — do not dispatch tasks straight to agents.",
			"Roles carry fixed context (knowledge, perspective) and a chosen model; reuse roles across sub-sessions and discard what is no longer needed.",
			"Pick each role's model by the capability scores shown in the model menu (<session_agents_models>) or agent_list: prioritize delivery quality, choosing sufficient reasoning for uncertainty and risk. Prefer a quicker supported level only when further deliberation adds little value; do not lower effort to save money.",
			"When a sub-session finishes, keep both the result and the extra info; recall them later with insight_recall when related work comes up.",
		],
		description: `Create a reusable role agent: a persona with its own fixed context (knowledge, viewpoint, working style) and its own underlying model. Roles do not receive tasks directly — assign them to a sub-session (subsession_create / subsession_run), where they collaborate on a shared desk. Give each role a narrow, opinionated system prompt and a model that fits its job and select a thinkingLevel offered by that model when the task calls for it.`,
		parameters: Type.Object({
			name: Type.String({ description: 'Unique role name, e.g. "explorer", "reviewer", "architect".' }),
			description: Type.String({ description: "One-line description of the role's purpose and angle." }),
			systemPrompt: Type.String({
				description: "The role's fixed context: expertise, perspective, working style, output contract. Becomes the role's system prompt in every sub-session turn.",
			}),
			model: Type.Optional(
				Type.String({
					description:
						'Model "provider/model-id" for this role, picked by the capability scores in the model menu / agent_list. Omit for the session model.',
				}),
			),
			thinkingLevel: roleThinkingParam,
			context: Type.Optional(Type.String({ description: "Extra fixed context for the role (reference material, conventions)." })),
			tools: Type.Optional(
				Type.Array(Type.String(), {
					description: "Session tools the role may call (e.g. read, grep, bash). Omit or [] for a reasoning-only role; the sub-session desk tool is always available inside sub-sessions.",
				}),
			),
			maxTurns: Type.Optional(Type.Number({ description: `Max model turns per work round (default ${DEFAULT_MAX_TURNS}, cap ${MAX_TURNS_CAP}).` })),
		}),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
		execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
			const name = params.name.trim();
			if (!name) return fail("agent_create: `name` must not be empty.", { action: "agent_create" });
			const toolNames = (params.tools ?? []).map((tool) => tool.trim()).filter(Boolean);
			const active = branchSignal(signal);
			const pending = !roles.has(name) && pendingRoleTools(ctx, toolNames, active);
			const error = pending && await pending;
			if (error || active.aborted) return fail(error || "Role creation cancelled.", { action: "agent_create" });
			if (roles.has(name)) {
				return fail(`Role "${name}" already exists. Use agent_update to change it or pick another name.`, { action: "agent_create" });
			}
			const resolved = resolveRoleModel(ctx, params.model ?? "", params.thinkingLevel);
			if ("error" in resolved) return fail(resolved.error, { action: "agent_create" });
			const { error: toolError } = resolveTools(ctx, toolNames);
			if (toolError) return fail(toolError, { action: "agent_create" });
			const now = Date.now();
			const role: RoleState = {
				config: {
					name,
					description: params.description.trim(),
					model: `${resolved.model.provider}/${resolved.model.id}`,
					thinkingLevel: resolved.thinkingLevel,
					systemPrompt: params.systemPrompt,
					tools: toolNames,
					maxTurns: Math.max(1, Math.min(MAX_TURNS_CAP, Math.round(params.maxTurns ?? DEFAULT_MAX_TURNS))),
				},
				contexts: params.context?.trim() ? [params.context.trim()] : [],
				runs: 0,
				usage: emptyUsage(),
				createdAt: now,
				updatedAt: now,
			};
			roles.set(name, role);
			persist({ op: "role_create", role });
			return ok(
				`Created role "${name}" (model ${displayModelName(resolved.model)}, thinking ${role.config.thinkingLevel}, tools: ${toolNames.join(", ") || "none"}, maxTurns ${role.config.maxTurns}). Assign it to a sub-session to give it work.`,
				{ action: "agent_create", role: summarizeRole(role) },
			);
		},
	});

	pi.registerTool({
		name: "agent_update",
		prepareLoadout: modeLoadout,
		label: "Role: update",
		namespace: roleNamespace,
		description: `Change a role agent: model, thinkingLevel (set "default" to clear), system prompt (fixed context), tool access, maxTurns, or append additional fixed context. Only the fields you pass change.`,
		parameters: Type.Object({
			name: Type.String({ description: "Existing role name." }),
			description: Type.Optional(Type.String({ description: "New one-line description." })),
			model: Type.Optional(Type.String({ description: 'New model "provider/model-id" (capability scores in agent_list).' })),
			thinkingLevel: roleThinkingParam,
			systemPrompt: Type.Optional(Type.String({ description: "Replacement fixed context / system prompt." })),
			appendContext: Type.Optional(Type.String({ description: "Additional fixed context appended to the role." })),
			tools: Type.Optional(Type.Array(Type.String(), { description: "Replacement tool list; [] removes tool access." })),
			maxTurns: Type.Optional(Type.Number({ description: "Replacement maxTurns." })),
		}),
		annotations: { readOnlyHint: false, idempotentHint: true },
		execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
			const name = params.name.trim();
			const role = roles.get(name);
			if (!role) {
				return fail(`No role named "${params.name}". Existing: ${[...roles.keys()].join(", ") || "(none)"}`, { action: "agent_update" });
			}
			const toolNames = params.tools?.map((tool) => tool.trim()).filter(Boolean);
			const config = role.config;
			const active = branchSignal(signal);
			const pending = toolNames && pendingRoleTools(ctx, toolNames, active);
			const error = pending && await pending;
			if (error || active.aborted) return fail(error || "Role update cancelled.", { action: "agent_update" });
			if (pending) {
				if (roles.get(name)?.config !== config) return fail(`Role "${name}" changed while waiting for tools.`, { action: "agent_update" });
			}
			const patch: Partial<RoleConfig> = {};
			if (params.description !== undefined) patch.description = params.description.trim();
			if (params.systemPrompt !== undefined) patch.systemPrompt = params.systemPrompt;
			if (toolNames) {
				const { error: toolError } = resolveTools(ctx, toolNames);
				if (toolError) return fail(toolError, { action: "agent_update" });
				patch.tools = toolNames;
			}
			if (params.maxTurns !== undefined) patch.maxTurns = Math.max(1, Math.min(MAX_TURNS_CAP, Math.round(params.maxTurns)));
			if (params.model !== undefined || params.thinkingLevel !== undefined) {
				const resolved = resolveRoleModel(ctx, params.model ?? role.config.model, params.thinkingLevel ?? role.config.thinkingLevel);
				if ("error" in resolved) return fail(resolved.error, { action: "agent_update" });
				patch.model = `${resolved.model.provider}/${resolved.model.id}`;
				patch.thinkingLevel = resolved.thinkingLevel;
			}
			role.config = { ...role.config, ...patch, name: role.config.name };
			if (params.appendContext?.trim()) role.contexts.push(params.appendContext.trim());
			role.updatedAt = Date.now();
			persist({ op: "role_update", name: role.config.name, patch, appendContext: params.appendContext?.trim() || undefined });
			return ok(`Updated role "${role.config.name}". Now: model ${displayModelKey(ctx.modelRegistry, role.config.model)}, thinking ${role.config.thinkingLevel ?? "default"}, tools: ${role.config.tools.join(", ") || "none"}, maxTurns ${role.config.maxTurns}.`, {
				action: "agent_update",
				role: summarizeRole(role),
			});
		},
	});

	pi.registerTool({
		name: "agent_list",
		prepareLoadout: modeLoadout,
		label: "Role: list",
		namespace: roleNamespace,
		description: `List role agents and the models available for choosing a role's model, each with capability scores (1-100) from models.json capabilities. Call before agent_create when unsure which "provider/model-id" to pick.`,
		parameters: Type.Object({
			includeModels: Type.Optional(Type.Boolean({ description: "Include available models. Default true." })),
		}),
		annotations: { readOnlyHint: true, destructiveHint: false },
		execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
			const includeModels = params.includeModels !== false;
			const roleSummaries = [...roles.values()].map(summarizeRole);
			const subSummaries = [...subs.values()].map(summarizeSub);
			const models = includeModels ? formatModelList(ctx) : [];
			const lines: string[] = [];
			lines.push(`Roles: ${roles.size}`);
			for (const role of roles.values()) {
				lines.push(
					`  - ${role.config.name} · model ${displayModelKey(ctx.modelRegistry, role.config.model)} · thinking ${role.config.thinkingLevel ?? "default"} · tools: ${role.config.tools.join(", ") || "none"} · maxTurns ${role.config.maxTurns} · ${formatUsage(role.usage)}`,
				);
				lines.push(`      ${role.config.description}`);
			}
			lines.push("");
			lines.push(`Sub-sessions: ${subs.size}`);
			for (const sub of subs.values()) {
				lines.push(
					`  - ${sub.name} [${sub.status}] ${sub.title} · rounds ${sub.rounds} · agents: ${sub.assignments.map((a) => a.agent).join(", ") || "(none)"} · ${formatUsage(sub.usage)}`,
				);
			}
			if (includeModels) {
				lines.push("");
				lines.push(`Available models ("provider/model-id", showing ${models.length}; 能力评分 1-100 = models.json 的 capabilities):`);
				for (const model of models) lines.push(`  ${model}`);
				if (ctx.model) lines.push(`Session model: ${displayModelName(ctx.model)} (default for new roles)`);
			}
			return ok(lines.join("\n"), { action: "agent_list", roles: roleSummaries, subsessions: subSummaries, ...(includeModels ? { models } : {}) });
		},
	});

	pi.registerTool({
		name: "agent_discard",
		prepareLoadout: modeLoadout,
		label: "Role: discard",
		namespace: roleNamespace,
		description: `Discard role agents that are no longer needed: one by name, or all with all=true. Roles otherwise live until the end of the session.`,
		parameters: Type.Object({
			name: Type.Optional(Type.String({ description: "Role name to discard." })),
			all: Type.Optional(Type.Boolean({ description: "Discard every role." })),
		}),
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
		execute: async (_toolCallId, params, _signal, _onUpdate, _ctx) => {
			if (params.all) {
				const count = roles.size;
				roles.clear();
				persist({ op: "role_discard_all" });
				return ok(`Discarded all ${count} role(s).`, { action: "agent_discard", roles: [] });
			}
			const name = params.name?.trim();
			if (!name) return fail("agent_discard: pass `name` or `all: true`.", { action: "agent_discard" });
			if (!roles.has(name)) {
				return fail(`No role named "${name}". Existing: ${[...roles.keys()].join(", ") || "(none)"}`, { action: "agent_discard" });
			}
			roles.delete(name);
			persist({ op: "role_discard", name });
			return ok(`Discarded role "${name}". Remaining: ${[...roles.keys()].join(", ") || "(none)"}.`, {
				action: "agent_discard",
				roles: [...roles.values()].map(summarizeRole),
			});
		},
	});

	// -- 子会话工具 ----------------------------------------------------------

	pi.registerTool({
		name: "subsession_create",
		prepareLoadout: modeLoadout,
		label: "Sub-session: create",
		namespace: roleNamespace,
		promptGuidelines: [
			"A sub-session is the shared context space (a common desk) for one task: put the task context there first, then assign role agents to work on it together.",
		],
		description: `Create a sub-session: a shared workspace ("common desk") for one task. The task's context goes here — goal, acceptance criteria, background data, constraints — not into the agents. Then assign role agents to it and let them collaborate (subsession_run). The sub-session accumulates a desk (findings / decisions / issues / open questions / artifacts) and a work log that all assigned agents share. When finished, subsession_finish returns the result plus extra information.`,
		parameters: Type.Object({
			name: Type.String({ description: 'Unique sub-session name, e.g. "auth-refactor".' }),
			task: Type.String({ description: "The task: goal, deliverable and acceptance criteria. This is what the agents collaborate on." }),
			title: Type.Optional(Type.String({ description: "Short human-readable title." })),
			context: Type.Optional(
				Type.String({ description: "Task context to place in the sub-session's context space: background, data, file excerpts, constraints. More can be added later via subsession_run.context." }),
			),
			assignments: Type.Optional(
				Type.Array(
					Type.Object({
						agent: Type.String({ description: "Existing role name to assign." }),
						focus: Type.Optional(Type.String({ description: "This agent's分工/focus within the sub-session." })),
						lead: Type.Optional(Type.Boolean({ description: "Marks the lead agent (coordinating role)." })),
					}),
					{ description: "Role agents to assign right away. More can be added in subsession_run." },
				),
			),
			synthesisModel: Type.Optional(
				Type.String({
					description:
						'Model "provider/model-id" used for final synthesis (subsession_finish). Defaults to the lead role\'s model, then the session model. Pick a strong reasoner per the capability scores in the model menu / agent_list.',
				}),
			),
		}),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
		execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
			const name = params.name.trim();
			if (!name) return fail("subsession_create: `name` must not be empty.", { action: "subsession_create" });
			if (subs.has(name)) return fail(`Sub-session "${name}" already exists.`, { action: "subsession_create" });
			const assignments: Assignment[] = [];
			for (const assignment of params.assignments ?? []) {
				const agent = assignment.agent.trim();
				if (!roles.has(agent)) {
					return fail(`Cannot assign unknown role "${agent}". Existing roles: ${[...roles.keys()].join(", ") || "(none)"} — create it with agent_create first.`, {
						action: "subsession_create",
					});
				}
				assignments.push({ agent, focus: assignment.focus?.trim() || undefined, lead: assignment.lead || undefined });
			}
			let synthesisModel: string | undefined;
			if (params.synthesisModel !== undefined) {
				const resolved = resolveModel(ctx, params.synthesisModel);
				if (!resolved.model) return fail(resolved.error ?? "model resolution failed", { action: "subsession_create" });
				if (params.synthesisModel.trim()) synthesisModel = `${resolved.model.provider}/${resolved.model.id}`;
			}
			const now = Date.now();
			const sub: SubSessionState = {
				name,
				title: params.title?.trim() || oneLine(params.task, 80),
				task: params.task,
				synthesisModel,
				context: params.context?.trim() ? [params.context.trim()] : [],
				desk: emptyDesk(),
				assignments,
				log: [],
				rounds: 0,
				status: "open",
				usage: emptyUsage(),
				createdAt: now,
				updatedAt: now,
			};
			subs.set(name, sub);
			persist({ op: "sub_create", sub });
			return ok(
				`Created sub-session "${name}" — ${sub.title}\nTask context: ${sub.context.length} block(s).\nAssigned: ${renderAssignments(sub)}\nNext: run collaboration rounds with subsession_run, then subsession_finish.`,
				{ action: "subsession_create", subsession: summarizeSub(sub) },
			);
		},
	});

	pi.registerTool({
		name: "subsession_run",
		prepareLoadout: modeLoadout,
		label: "Sub-session: run",
		namespace: roleNamespace,
		description: `Run one collaboration round in a sub-session. Each participating role agent works on the shared desk — seeing the task context, the desk state and the other agents' contributions — and posts its contribution; use desk notes to add context mid-flight. Agents not yet assigned are assigned automatically. Scheduling is yours to choose: parallelAgents runs this round's agents concurrently, concurrentRounds lets this round overlap with other rounds of the same sub-session (default both off = serial), and background returns immediately with a job id instead of blocking (collect later with subsession_probe). Different sub-sessions can also run as parallel tool calls. Returns a digest of each contribution plus the desk state. Iterate rounds with different instructions until the task is done, then call subsession_finish.`,
		parameters: Type.Object({
			name: Type.String({ description: "Sub-session name." }),
			instruction: Type.String({ description: "What this round should achieve (the shared round instruction for participating agents)." }),
			agents: Type.Optional(
				Type.Array(Type.String(), { description: "Roles participating in this round (default: all assigned). Unassigned names are auto-assigned." }),
			),
			maxTurnsPerAgent: Type.Optional(Type.Number({ description: `Cap on model turns per agent this round (cap ${MAX_TURNS_CAP}).` })),
			context: Type.Optional(Type.String({ description: "Additional task context to place on the shared desk for this round and later rounds." })),
			parallelAgents: Type.Optional(
				Type.Boolean({
					description:
						"Run this round's participating agents concurrently instead of one-by-one. Choose true when the agents' work is independent (e.g. separate recon / review angles) and you want lower latency; keep false (default) when later agents should read earlier agents' desk updates before acting.",
				}),
			),
			concurrentRounds: Type.Optional(
				Type.Boolean({
					description:
						"Let this round overlap with other rounds of the same sub-session instead of queueing behind them. Choose true to pipeline independent rounds; keep false (default) when round order matters for desk readability. Desk/log commits stay consistent either way.",
				}),
			),
			background: Type.Optional(
				Type.Boolean({
					description:
						"Dispatch this round and return immediately with a job id instead of blocking until it finishes. Choose true to keep working on other things meanwhile and collect the result later with subsession_probe; keep false (default) when you need the result right now.",
				}),
			),
		}),
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		execute: async (_toolCallId, params, signal, onUpdate, ctx) => {
			const name = params.name.trim();
			const sub = subs.get(name);
			if (!sub) {
				return fail(`No sub-session named "${name}". Existing: ${[...subs.keys()].join(", ") || "(none)"}`, { action: "subsession_run" });
			}
			if (sub.status === "done") {
				return fail(`Sub-session "${name}" is already finished. Its result is available from subsession_get (detail="result") or insight_recall.`, {
					action: "subsession_run",
				});
			}

			const roundParams: RunRoundParams = {
				name,
				instruction: params.instruction,
				agents: params.agents,
				maxTurnsPerAgent: params.maxTurnsPerAgent,
				context: params.context,
				parallelAgents: params.parallelAgents,
				concurrentRounds: params.concurrentRounds,
			};

			// 后台派发:立即返回作业句柄,不阻塞本次调用;稍后用 subsession_probe 收结果。
			if (params.background) {
				const id = `job-${++jobSeq}`;
				const controller = new AbortController();
				const job: BackgroundJob = {
					id,
					sub: name,
					round: (subs.get(name)?.rounds ?? 0) + 1,
					startedAt: Date.now(),
					status: "running",
					promise: Promise.resolve(),
					controller,
				};
				// runRound 在锁内分配到真实轮号后回填 job.round,避免估计值在并发派发下串号。
				roundParams.onRoundAllocated = (r) => {
					job.round = r;
					job.roundReady = true;
				};
				job.promise = runRound(roundParams, ctx, controller.signal, undefined)
					.then((result) => {
						if (job.status !== "running") return; // 已取消/收尾:不覆写状态
						job.result = result;
						job.status = result.isError ? "failed" : "done";
						if (result.isError) {
							const first = result.content?.find((b) => b.type === "text");
							job.error = first && first.type === "text" ? first.text : "failed";
						}
						job.finishedAt = Date.now();
					})
					.catch((error) => {
						if (job.status !== "running") return; // 已取消/收尾:不覆写状态
						job.error = error instanceof Error ? error.message : String(error);
						job.status = "failed";
						job.finishedAt = Date.now();
					});
				jobs.set(id, job);
				pruneJobs();
				return ok(
					`已后台派发子会话 "${name}" 协作轮 — job=${id}
` +
						`本次调用立即返回,任务在后台继续执行。
` +
						`取结果:subsession_probe(job="${id}")(可带 wait=<秒> 等一会再看);
` +
						`查全部:subsession_probe(name="${name}")。现在可以继续做别的事。`,
					{ action: "subsession_run", background: true, job: id, subsession: summarizeSub(sub) },
				);
			}

			// 前台:阻塞直到本轮完成(轮内可选并行、跨轮可选并发)。
			return runRound(roundParams, ctx, signal, onUpdate);
		},
	});

	pi.registerTool({
		name: "subsession_probe",
		prepareLoadout: modeLoadout,
		label: "Sub-session: probe",
		namespace: roleNamespace,
		description: `Inspect or collect the results of background sub-session rounds dispatched with subsession_run(background:true). Returns a job's status (running / done / failed / cancelled) and, when finished, the same digest a blocking run would have returned. Omit name and job to list every background job; give name to list that sub-session's jobs; give job to read one. Use wait=<seconds> to block briefly for completion before returning — the choice between polling and waiting is yours.`,
		parameters: Type.Object({
			name: Type.Optional(Type.String({ description: "Sub-session name; omit to consider all sub-sessions." })),
			job: Type.Optional(Type.String({ description: 'Specific job id returned by subsession_run(background:true), e.g. "job-1".' })),
			wait: Type.Optional(
				Type.Number({ description: "Seconds to wait for the job to finish before returning (0 = don't wait, return current status immediately). Max 300." }),
			),
		}),
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
		execute: async (_toolCallId, params, _signal, _onUpdate, _ctx) => {
			const wanted = params.job?.trim();
			const nameFilter = params.name?.trim();
			const all = [...jobs.values()]
				.filter((j) => (!nameFilter || j.sub === nameFilter) && (!wanted || j.id === wanted))
				.sort((a, b) => a.startedAt - b.startedAt);

			if (wanted && all.length === 0) {
				return fail(`No background job "${wanted}". Dispatch one with subsession_run(background:true).`, { action: "subsession_probe" });
			}
			if (all.length === 0) {
				return ok(
					`当前没有后台作业${nameFilter ? `(子会话 "${nameFilter}")` : ""}。用 subsession_run(background:true) 派发。`,
					{ action: "subsession_probe", jobs: [] },
				);
			}

			// 取目标作业:指定 job > 该子会话最新一个。
			const target = wanted ? all[0] : (all.filter((j) => j.sub === (nameFilter ?? all[all.length - 1].sub)).pop() ?? all[all.length - 1]);

			// wait>0:限时等待完成(轮询 promise,而非无限阻塞)。
			const waitSec = Math.max(0, Math.min(300, Math.round(params.wait ?? 0)));
			if (waitSec > 0 && target.status === "running") {
				let timer: ReturnType<typeof setTimeout> | undefined;
				const timeout = new Promise<void>((resolve) => {
					timer = setTimeout(resolve, waitSec * 1000);
				});
				try {
					await Promise.race([target.promise, timeout]);
				} finally {
					if (timer) clearTimeout(timer);
				}
			}

			const jobsSummary = all.map((j) => ({
				id: j.id,
				sub: j.sub,
				round: j.roundReady ? j.round : "pending",
				status: j.status,
				seconds: ((j.finishedAt ?? Date.now()) - j.startedAt) / 1000,
			}));

			const roundDesc = target.roundReady ? `第 ${target.round} 轮` : "(轮号待分配)";
			if (target.status === "running") {
				return ok(
					`作业 ${target.id}(子会话 "${target.sub}" ${roundDesc})仍在运行,已跑 ${(((Date.now() - target.startedAt) / 1000) | 0)}s。\n` +
						`可继续做别的事,稍后再 subsession_probe(job="${target.id}");或用 wait=<秒> 限时等待。`,
					{ action: "subsession_probe", job: target.id, status: target.status, traces: target.roundReady ? tracesFor(target.sub, target.round, 12) : [], jobs: jobsSummary },
				);
			}
			if (target.status === "cancelled") {
				return ok(`作业 ${target.id} 已取消(子会话被丢弃 / 会话关闭)。`, {
					action: "subsession_probe",
					job: target.id,
					status: target.status,
					traces: target.roundReady ? tracesFor(target.sub, target.round, 12) : [],
					jobs: jobsSummary,
				});
			}
			if (target.status === "failed") {
				return fail(`作业 ${target.id} 失败:${target.error ?? "unknown"}`, {
					action: "subsession_probe",
					job: target.id,
					status: target.status,
					traces: target.roundReady ? tracesFor(target.sub, target.round, 12) : [],
					jobs: jobsSummary,
				});
			}

			// done:返回与阻塞式 subsession_run 相同的产物。
			const result = target.result;
			const text = result?.content?.find((b) => b.type === "text");
			return ok(
				`作业 ${target.id}(子会话 "${target.sub}" ${roundDesc})已完成(${(((target.finishedAt ?? Date.now()) - target.startedAt) / 1000).toFixed(1)}s):\n\n${text && text.type === "text" ? text.text : "(no output)"}`,
				{
					// 详情字段前置展开:run 的 details 自带 action:"subsession_run",放在尾部会
					// 覆盖本工具的 action/job/status/jobs;前置展开让 probe 自身字段保持权威。
					...(result?.details ?? {}),
					action: "subsession_probe",
					job: target.id,
					status: target.status,
					jobs: jobsSummary,
				},
				result?.usage,
			);
		},
	});

	pi.registerTool({
		name: "subsession_finish",
		prepareLoadout: modeLoadout,
		label: "Sub-session: finish",
		namespace: roleNamespace,
		promptGuidelines: [
			"When a sub-session finishes, keep BOTH parts it returns: the result (what was concluded) and the extra info (how it was solved, anomalies hit, lessons) — the extra info often informs later work, and insight_recall brings it back.",
		],
		description: `Finish a sub-session: synthesize the desk and work log into a final deliverable and return it in two parts — 1) 结果/result: the task outcome or conclusion; 2) 额外信息/extras: valuable process information (solution approach, anomalies and problems hit mid-way, reusable lessons). Both parts are also written into this session's experience memory so later tasks can recall them (insight_recall) and receive them as automatic inspiration. Idempotent: calling again returns the stored result.`,
		parameters: Type.Object({
			name: Type.String({ description: "Sub-session name." }),
			guidance: Type.Optional(Type.String({ description: "Extra guidance for the synthesis (emphasis, format, what to highlight in extras)." })),
		}),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
		execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
			const name = params.name.trim();
			const sub = subs.get(name);
			if (!sub) {
				return fail(`No sub-session named "${name}". Existing: ${[...subs.keys()].join(", ") || "(none)"}`, { action: "subsession_finish" });
			}
			if (sub.status === "done" && sub.result !== undefined) {
					return ok(renderResult(sub), { action: "subsession_finish", subsession: summarizeSub(sub), result: sub.result, extras: sub.extras ?? "" });
			}

			// 先收拢该子会话在飞的后台轮:确保合成纳入全部已完成成果,且收尾后不再被写入。
			const active = branchSignal(signal);
			await drainJobsFor(name);

			return withLock(name, async () => {
				const current = subs.get(name);
				if (current !== sub || active.aborted) return fail(`Sub-session "${name}" was cancelled or replaced.`, { action: "subsession_finish" });
				if (current.status === "done" && current.result !== undefined) {
					return ok(renderResult(current), {
						action: "subsession_finish",
						subsession: summarizeSub(current),
						result: current.result,
						extras: current.extras ?? "",
					});
				}

				let model: Model<Api>;
				try {
					const lead = current.assignments.find((a) => a.lead) ?? current.assignments[0];
					const leadModel = lead ? roles.get(lead.agent)?.config.model : undefined;
					model = optsModel(ctx, current.synthesisModel || leadModel || "");
				} catch (error) {
					return fail(error instanceof Error ? error.message : String(error), { action: "subsession_finish" });
				}

				const prompt = buildSynthesisPrompt(current, params.guidance?.trim());
				const usage = emptyUsage();
				let text = "";
				try {
					const response = await ctx.modelRegistry.complete(
						model,
						{
							systemPrompt: withModelIdentity(prompt, model),
							messages: [{ role: "user", content: "请综合以上子会话的产出,严格按照规定的格式输出。", timestamp: Date.now() }],
						},
						{ signal: active },
					);
					addUsage(usage, response.usage);
					if (response.stopReason === "error") {
						return fail(`Synthesis failed: ${response.errorMessage ?? "unknown error"}`, { action: "subsession_finish" });
					}
					text = textOf(response);
				} catch (error) {
					return fail(`Synthesis failed: ${error instanceof Error ? error.message : String(error)}`, { action: "subsession_finish" });
				}

				const parsed = parseSynthesis(text);

				// 重建身份守卫:合成是长 await,期间 rebuild/discard+同名重建后,
				// 不得把旧分支的结果/经验 append 到重建后的新分支(参照 round 守卫的写法与措辞)。
				if (subs.get(name) !== current || active.aborted) {
					return fail(`Sub-session "${name}" was cancelled or replaced mid-finish; its result is not committed.`, {
						action: "subsession_finish",
					});
				}

				// collectInsights 读 sub.result 沉淀 result 经验:传入解析结果视图,不依赖内存赋值时序
				// (result/extras/usage 落内存移到 persist 成功之后,persist 失败时不污染内存)。
				const insights = collectInsights(parsed.insights, { ...current, result: parsed.result }, ctx.cwd);
				persist({ op: "sub_finish", name, result: parsed.result, extras: parsed.extras, desk: current.desk, usage, insights });
				// 落盘成功后才写内存 result/extras/usage 并翻转 status:persist 失败时内存不被污染,
				// 重试不会被幂等短路挡死。
				current.result = parsed.result;
				current.extras = parsed.extras;
				addUsage(current.usage, usage);
				current.status = "done";
				current.updatedAt = Date.now();
				store.add(insights);

				const tail = `\n\n(已沉淀 ${insights.length} 条经验到本会话记忆;后续任务可调用 insight_recall 召回,或在开始新任务时自动获得相关启发)`;
				return ok(truncate(`${renderResult(current)}${tail}`, MAX_RESULT_CHARS), {
					action: "subsession_finish",
					subsession: summarizeSub(current),
					result: parsed.result,
					extras: parsed.extras,
					insights: insights.map((insight) => ({ kind: insight.kind, text: oneLine(insight.text, 120) })),
				}, usage);
			});
		},
	});

	pi.registerTool({
		name: "subsession_get",
		prepareLoadout: modeLoadout,
		label: "Sub-session: get",
		namespace: roleNamespace,
		description: `Inspect sub-sessions. Without name, lists all. With name, returns the requested detail: "summary" (status, task, desk counts, assignments), "desk" (the shared desk), "log" (work log digest), or "result" (result + extras of a finished sub-session).`,
		parameters: Type.Object({
			name: Type.Optional(Type.String({ description: "Sub-session name; omit to list all." })),
			detail: Type.Optional(Type.String({ description: 'One of "summary" (default), "desk", "log", "result".' })),
			logLimit: Type.Optional(Type.Number({ description: "Max log entries for detail=log (default 10)." })),
		}),
		annotations: { readOnlyHint: true, destructiveHint: false },
		execute: async (_toolCallId, params, _signal, _onUpdate, _ctx) => {
			const detail = (params.detail ?? "summary").trim();
			const name = params.name?.trim();
			if (!name) {
				const lines = [...subs.values()].map(
					(sub) =>
						`- ${sub.name} [${sub.status}] ${sub.title} · rounds ${sub.rounds} · agents: ${renderAssignments(sub)} · ${formatUsage(sub.usage)}`,
				);
				return ok(`Sub-sessions: ${subs.size}\n${lines.join("\n") || "  (none)"}`, {
					action: "subsession_get",
					subsessions: [...subs.values()].map(summarizeSub),
				});
			}
			const sub = subs.get(name);
			if (!sub) return fail(`No sub-session named "${name}". Existing: ${[...subs.keys()].join(", ") || "(none)"}`, { action: "subsession_get" });

			if (detail === "desk") {
				return ok(`Desk of "${name}":\n${renderDesk(sub.desk, false)}`, { action: "subsession_get", subsession: summarizeSub(sub), desk: sub.desk });
			}
			if (detail === "log") {
				const limit = Math.max(1, Math.min(MAX_TURN_LOG, Math.round(params.logLimit ?? 10)));
				return ok(`Work log of "${name}" (last ${limit}):\n${renderLogDigest(sub, limit)}`, {
					action: "subsession_get",
					subsession: summarizeSub(sub),
					traces: tracesFor(name, undefined, 12),
					log: sub.log.slice(-limit).map((entry) => ({ agent: entry.agent, contribution: truncate(entry.contribution, 1_000), turns: entry.turns })),
				});
			}
			if (detail === "result") {
				if (sub.status !== "done") return fail(`Sub-session "${name}" is still open (rounds ${sub.rounds}). Finish it with subsession_finish.`, { action: "subsession_get" });
				return ok(renderResult(sub), { action: "subsession_get", subsession: summarizeSub(sub), result: sub.result, extras: sub.extras ?? "" });
			}
			return ok(
				[
					`Sub-session "${sub.name}" [${sub.status}] — ${sub.title}`,
					`Task: ${oneLine(sub.task, 600)}`,
					`Context blocks: ${sub.context.length} · rounds: ${sub.rounds} · usage: ${formatUsage(sub.usage)}`,
					`Agents: ${renderAssignments(sub)}`,
					`Desk: ${DESK_SECTIONS.map((s) => `${s} ${sub.desk[s].length}`).join(" · ")}`,
					sub.status === "done" ? `Result: ${oneLine(sub.result ?? "", 300)}` : `Use subsession_run to work, subsession_finish to conclude.`,
				].join("\n"),
				{ action: "subsession_get", subsession: summarizeSub(sub), traces: tracesFor(name, undefined, 12) },
			);
		},
	});

	pi.registerTool({
		name: "subsession_discard",
		prepareLoadout: modeLoadout,
		label: "Sub-session: discard",
		namespace: roleNamespace,
		description: `Discard sub-sessions that are no longer needed: one by name, or all with all=true. Discarding frees their desk and work log; it also cancels the discarded sub-session(s)' in-flight background jobs. Finished results already in the experience memory stay recallable via insight_recall.`,
		parameters: Type.Object({
			name: Type.Optional(Type.String({ description: "Sub-session name to discard." })),
			all: Type.Optional(Type.Boolean({ description: "Discard every sub-session." })),
		}),
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
		execute: async (_toolCallId, params, _signal, _onUpdate, _ctx) => {
			if (params.all) {
				const count = subs.size;
				cancelAllJobs();
				subs.clear();
				persist({ op: "sub_discard_all" });
				return ok(`Discarded all ${count} sub-session(s).`, { action: "subsession_discard", subsessions: [] });
			}
			const name = params.name?.trim();
			if (!name) return fail("subsession_discard: pass `name` or `all: true`.", { action: "subsession_discard" });
			if (!subs.has(name)) {
				return fail(`No sub-session named "${name}". Existing: ${[...subs.keys()].join(", ") || "(none)"}`, { action: "subsession_discard" });
			}
			cancelJobsFor(name);
			subs.delete(name);
			persist({ op: "sub_discard", name });
			return ok(`Discarded sub-session "${name}". Remaining: ${[...subs.keys()].join(", ") || "(none)"}.`, {
				action: "subsession_discard",
				subsessions: [...subs.values()].map(summarizeSub),
			});
		},
	});

	// -- 经验记忆工具 --------------------------------------------------------

	pi.registerTool({
		name: "insight_recall",
		label: "Insight: recall",
		namespace: roleNamespace,
		promptGuidelines: [
			"Before tackling a task that resembles past work, call insight_recall once — it brings back results and process know-how (approach, anomalies, lessons) from earlier sub-sessions in milliseconds.",
		],
		description: `Recall results and extra information from finished sub-sessions (and manually added insights) of THIS session with a fast, RAG-like search: ranked retrieval over the session-bound experience memory, no model call, returns instantly. Returns both the conclusion (kind=result) and process know-how (approach / anomaly / lesson / finding / decision) with provenance so you can trace back to the sub-session that produced it. Insights are session-bound: only what this session (or its current branch) recorded is recalled. Query in the language of the task; use kinds to narrow.`,
		parameters: Type.Object({
			query: Type.String({ description: "What to look for: a task description, symptom, technology, or question." }),
			kinds: Type.Optional(
				Type.Array(Type.String(), { description: `Filter by kind: ${INSIGHT_KINDS.join(", ")}. Default: all.` }),
			),
			limit: Type.Optional(Type.Number({ description: "Max results (default 6)." })),
			detail: Type.Optional(Type.Boolean({ description: "Return fuller text per result (default false, one-line snippets)." })),
		}),
		annotations: { readOnlyHint: true, destructiveHint: false },
		execute: async (_toolCallId, params, _signal, _onUpdate, _ctx) => {
			const kinds = (params.kinds ?? []).map((kind) => kind.trim()).filter((kind): kind is InsightKind => (INSIGHT_KINDS as string[]).includes(kind));
			const hits = store.search(params.query, {
				limit: params.limit ?? 6,
				kinds: kinds.length ? kinds : undefined,
			});
			if (hits.length === 0) {
				return ok(
					`No insights matched "${params.query}" (memory size: ${store.size}). Try different keywords, or record new knowledge with insight_add.`,
					{ action: "insight_recall", hits: [] },
				);
			}
			const detail = params.detail === true;
			const lines = hits.map((hit, index) => {
				const record = hit.record;
				const body = detail ? truncate(record.text, 1_500) : oneLine(record.text, 300);
				return `${index + 1}. [${record.kind}] score ${hit.score.toFixed(1)} · ${record.title || record.source} · ${new Date(record.timestamp).toISOString().slice(0, 10)}${record.agent ? ` · ${record.agent}` : ""}\n   ${body}\n   (matched: ${hit.matched.slice(0, 8).join(", ")}; source: ${record.source})`;
			});
			return ok(
				`Recalled ${hits.length} insight(s) for "${params.query}":\n\n${lines.join("\n\n")}\n\nTip: insight_recall with detail:true or kinds:[...] for more; insight_add to record new knowledge.`,
				{
					action: "insight_recall",
					hits: hits.map((hit) => ({
						id: hit.record.id,
						kind: hit.record.kind,
						score: hit.score,
						source: hit.record.source,
						text: oneLine(hit.record.text, 200),
					})),
				},
			);
		},
	});

	pi.registerTool({
		name: "insight_add",
		label: "Insight: add",
		namespace: roleNamespace,
		description: `Record a piece of experience into THIS session's memory so later tasks in the same session can recall it (insight_recall) or receive it as automatic inspiration. Use it for durable know-how worth keeping: surprising findings, reusable approaches, pitfalls, decisions with rationale. Results and extras of finished sub-sessions are recorded automatically by subsession_finish.`,
		parameters: Type.Object({
			text: Type.String({ description: "The insight: one concrete, self-contained statement." }),
			kind: Type.Optional(Type.String({ description: `One of ${INSIGHT_KINDS.join(", ")} (default "note").` })),
			title: Type.Optional(Type.String({ description: "Short label, e.g. the task or area it came from." })),
			source: Type.Optional(Type.String({ description: "Where it came from (defaults to \"manual\")." })),
		}),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
		execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
			const kind: InsightKind = (INSIGHT_KINDS as string[]).includes(params.kind?.trim() ?? "")
				? (params.kind!.trim() as InsightKind)
				: "note";
			const record: InsightRecord = {
				id: store.nextId(),
				kind,
				title: params.title?.trim() || "",
				text: params.text.trim(),
				source: params.source?.trim() || "manual",
				cwd: ctx.cwd,
				timestamp: Date.now(),
			};
			recordInsights([record]);
			return ok(`Recorded insight ${record.id} [${kind}]. Memory size: ${store.size}.`, {
				action: "insight_add",
				insight: { id: record.id, kind, text: oneLine(record.text, 120) },
			});
		},
	});

	// -- 用户查看:工具结果渲染(点击展开)+ /agent-trace 实时追踪 -----------

	/** 带内部会话记录展示的子会话工具:折叠=摘要,展开=内部 trace。 */
	const TRACE_VIEW_TOOLS = new Set(["subsession_run", "subsession_probe", "subsession_get"]);

	pi.registerToolRenderer((toolName, next) => {
		if (!TRACE_VIEW_TOOLS.has(toolName)) return next();
		return {
			...next(),
			renderResult: (result, options, theme) => {
				const details = result.details as
					| { traces?: AgentTrace[]; subsession?: { name?: string }; round?: number; job?: string; status?: string; background?: boolean }
					| undefined;
				// 结果自带 trace 快照;后台派发 / 运行中的结果没有,则回落到该子会话的实时 trace。
				let traces: AgentTrace[] = Array.isArray(details?.traces) ? details.traces : [];
				if (traces.length === 0 && details?.subsession?.name) {
					const job = typeof details.job === "string" ? jobs.get(details.job) : undefined;
					const wantRound = typeof details.round === "number" ? details.round : job?.roundReady ? job.round : undefined;
					// 仅在能确定轮号时才回落,避免把别轮 trace 挂到本条目。
					if (wantRound !== undefined) traces = tracesFor(details.subsession.name, wantRound);
				}
				const contentText = (result.content ?? [])
					.map((block) => (block.type === "text" ? block.text : ""))
					.filter(Boolean)
					.join("\n");
				const hint = traces.length ? theme.fg("muted", "▸ 点击 / ctrl+e 展开查看内部会话记录") : "";
				if (options.isPartial) {
					const live = traces.length ? `\n${renderTraceSteps(traces, theme, displayTraceModel)}` : "";
					return new Text(`${theme.fg("warning", "⏳ 子会话运行中…")}${live}`, 0, 0);
				}
				if (!options.expanded) {
					return new Text(`${contentText}${hint ? `\n${hint}` : ""}`, 0, 0);
				}
				const traceBlock = traces.length
					? `\n\n${theme.fg("toolTitle", theme.bold("═══ 内部会话记录(runtime trace)═══"))}\n${renderTraceSteps(traces, theme, displayTraceModel)}`
					: `\n\n${theme.fg("muted", "(本次没有可展示的内部会话记录)")}`;
				return new Text(`${contentText}${traceBlock}`, 0, 0);
			},
		};
	});

	/** /agent-trace 的实时追踪面板:展示 traceLog 里所有子会话运行的内部记录。 */
	class TraceOverlay implements Component, Focusable {
		focused = false;
		private readonly theme: Theme;
		private readonly done: () => void;
		private readonly requestRender: () => void;
		private readonly timer: ReturnType<typeof setInterval>;
		private readonly startedAt = Date.now();
		private disposed = false;
		private offset = 0;

		constructor(tui: { requestRender: (force?: boolean) => void }, theme: Theme, done: () => void) {
			this.theme = theme;
			this.done = done;
			this.requestRender = () => {
				if (!this.disposed) tui.requestRender();
			};
			// 定时刷新;dispose 负责清埋。即使 pi 侧拆除未调 dispose,也在 MAX_MS 后自停,
			// 避免定时器永久空转(资源泄漏)。
			this.timer = setInterval(() => {
				if (Date.now() - this.startedAt > TRACE_OVERLAY_MAX_MS) {
					clearInterval(this.timer); // 只停定时刷新;保持输入驱动的 requestRender 存活,避免面板冻结
					return;
				}
				this.requestRender();
			}, 500);
		}

		handleInput(data: string): void {
			if (matchesKey(data, "escape") || matchesKey(data, "q")) {
				this.done();
				return;
			}
			if (matchesKey(data, "up")) this.offset += 1;
			else if (matchesKey(data, "down")) this.offset -= 1;
			else if (matchesKey(data, "pageUp")) this.offset += 12;
			else if (matchesKey(data, "pageDown")) this.offset -= 12;
			else if (matchesKey(data, "home")) this.offset = Number.MAX_SAFE_INTEGER; // 到顶(render 钳位)
			else if (matchesKey(data, "end")) this.offset = 0; // 到底(实时尾部)
			else return;
			this.requestRender();
		}

		invalidate(): void {}

		dispose(): void {
			this.disposed = true;
			clearInterval(this.timer);
		}

		render(width: number): string[] {
			const th = this.theme;
			// 时间正序(旧→新):默认窗口落在尾部=最新 trace 的最新步骤=实时进度。
			const traces = [...traceLog];
			const logical: string[] = [
				th.fg("accent", th.bold("子会话内部会话记录 · 运行追踪")) +
					th.fg("dim", "  (Esc/q 关闭 · ↑↓/PgUp/PgDn/Home/End 滚动 · 500ms 自动刷新)"),
			];
			for (const tr of traces) logical.push(...renderTraceSteps([tr], th, displayTraceModel).split("\n"));
			if (traces.length === 0) logical.push(th.fg("muted", "(当前没有子会话运行记录)"));
			// wrap 到宽度:保证每行 <= width(组件契约)。
			const wrapped: string[] = [];
			for (const line of logical) wrapped.push(...wrapTextWithAnsi(line || " ", width));
			const WINDOW = 26;
			// offset=0 显示尾部;offset↑ 向上翻。钳到 [0, maxOffset],避免 home 翻成空白窗口。
			const maxOffset = Math.max(0, wrapped.length - WINDOW);
			const off = Math.max(0, Math.min(this.offset, maxOffset));
			this.offset = off;
			const end = wrapped.length - off;
			const start = Math.max(0, end - WINDOW);
			const footer = truncateToWidth(th.fg("dim", `── ${traces.length} 个 trace · 行 ${start + 1}-${end}/${wrapped.length} ──`), width);
			return [...wrapped.slice(start, end), footer];
		}
	}

	const traceHandler = async (_args: string, ctx: ExtensionCommandContext): Promise<void> => {
		if (ctx.mode !== "tui" || !ctx.hasUI) {
			ctx.ui.notify("agent-trace 需要交互式 TUI(当前模式不可用)", "warning");
			return;
		}
		await ctx.ui.custom<void>((tui, theme, _kb, done) => new TraceOverlay(tui, theme, () => done()), { overlay: true });
	};

	onMode(pi, ({ mode }) => {
		if (mode !== "tui") return;
		pi.registerCommand("agent-trace", {
			description: "查看子会话运行时的内部会话记录(实时追踪阻塞 / 后台子会话)",
			handler: traceHandler,
		});
		pi.registerCommand("atrace", { description: "同 /agent-trace", handler: traceHandler });
	});

	// -- 内部:提示词 / 摘要 / 解析 ------------------------------------------

	function summarizeRole(role: RoleState): Record<string, unknown> {
		return {
			name: role.config.name,
			description: role.config.description,
			model: role.config.model,
			thinkingLevel: role.config.thinkingLevel ?? "default",
			tools: role.config.tools,
			maxTurns: role.config.maxTurns,
			contextChunks: role.contexts.length,
			runs: role.runs,
			usage: role.usage,
		};
	}

	function summarizeSub(sub: SubSessionState): Record<string, unknown> {
		return {
			name: sub.name,
			title: sub.title,
			status: sub.status,
			rounds: sub.rounds,
			assignments: sub.assignments,
			deskCounts: Object.fromEntries(DESK_SECTIONS.map((section) => [section, sub.desk[section].length])),
			logEntries: sub.log.length,
			usage: sub.usage,
		};
	}

	function buildTurnPrompt(role: RoleState, sub: SubSessionState, assignment: Assignment): string {
		const parts: string[] = [role.config.systemPrompt.trim()];
		if (role.contexts.length > 0) parts.push(`## 角色补充上下文\n${role.contexts.join("\n\n---\n\n")}`);
		parts.push(
			[
				`## 子会话工作台:${sub.title}(name: ${sub.name})`,
				`你是这个子会话中协作的一员。多名角色 agent 在同一张"公共桌面"上协作:`,
				`你们通过桌面(desk_update 写入发现 / 决策 / 异常 / 待决问题)和工作日志互相交流。`,
				`参考桌面上他人的贡献,补充他们没覆盖的部分,不要重复劳动。`,
				``,
				`### 任务目标`,
				sub.task.trim(),
				``,
				`### 任务上下文(指派进本子会话的上下文空间)`,
				sub.context.length ? sub.context.map((block) => truncate(block, 3_000)).join("\n\n---\n\n") : "(none)",
				``,
				`### 公共桌面(desk)`,
				renderDesk(sub.desk),
				``,
				`### 工作日志(最近的贡献,含其他 agent)`,
				renderLogDigest(sub),
			].join("\n"),
		);
		parts.push(
			[
				`### 你的角色与本轮工作`,
				`你是 "${role.config.name}"(${role.config.description})。${assignment.focus ? `你的分工:${assignment.focus}` : ""}`,
				`完成本轮指令后,用一段文字给出你的贡献:结论、依据、建议,以及你认为他人需要知道的异常或风险。`,
			].join("\n"),
		);
		return parts.join("\n\n");
	}

	function buildSynthesisPrompt(sub: SubSessionState, guidance: string | undefined): string {
		return [
			`你是一个多 agent 子会话的总结负责人。请把下面的协作产出综合成最终交付,并严格按格式输出(中文)。`,
			``,
			`# 任务目标`,
			sub.task.trim(),
			``,
			`# 任务上下文`,
			sub.context.length ? sub.context.map((block) => truncate(block, 2_000)).join("\n\n---\n\n") : "(none)",
			``,
			`# 公共桌面`,
			renderDesk(sub.desk, false),
			``,
			`# 工作日志`,
			renderLogDigest(sub, 20),
			guidance ? `\n# 额外要求\n${guidance}` : "",
			``,
			`# 输出格式(必须严格遵守,不要输出格式之外的任何内容)`,
			`## 结果`,
			`<任务完成情况或结论。要完整、可独立使用、直接回答任务目标。>`,
			``,
			`## 额外信息`,
			`### 解决路径`,
			`<怎么解决的:关键步骤、取舍、方案选择>`,
			`### 异常与问题`,
			`<中途遇到的异常、错误、走过的弯路、当前仍未解决的问题>`,
			`### 经验与启发`,
			`<可迁移的经验、教训、给后续类似任务的建议>`,
			``,
			`## insights`,
			`\`\`\`json`,
			`[{"kind": "approach|anomaly|lesson|finding|decision|result", "text": "一条自包含的经验,不超过 200 字"}, ...]`,
			`\`\`\``,
			`(insights 数组 3~10 条,提炼最值得长期记住的内容;kind 取值:approach 解决方式 / anomaly 异常 / lesson 经验教训 / finding 发现 / decision 决策 / result 结论)`,
		].join("\n");
	}

	function parseSynthesis(text: string): { result: string; extras: string; insights: { kind: InsightKind; text: string }[] } {
		const lines = text.split("\n");
		let resultHeading = -1;
		let extrasHeading = -1;
		let insightsHeading = -1;
		for (let i = 0; i < lines.length; i++) {
			const match = lines[i].match(/^#{1,3}\s*(\S.*)$/);
			if (!match) continue;
			const title = match[1].trim().toLowerCase();
			if (resultHeading < 0 && /^(result|结果)/.test(title)) resultHeading = i;
			else if (extrasHeading < 0 && /^(extras?|额外信息|附加信息)/.test(title)) extrasHeading = i;
			else if (insightsHeading < 0 && /^(insights?|经验清单|经验记录)/.test(title)) insightsHeading = i;
		}

		const headings = [resultHeading, extrasHeading, insightsHeading];
		const section = (heading: number) => {
			const end = Math.min(lines.length, ...headings.filter((index) => index > heading));
			return lines.slice(heading + 1, end).join("\n").trim();
		};
		// For unstructured replies keep the existing whole-text fallback. An explicitly empty section stays empty.
		const result = resultHeading < 0 ? text.trim() : section(resultHeading);
		const extras = resultHeading >= 0 && extrasHeading >= 0 ? section(extrasHeading) : "";

		const insights: { kind: InsightKind; text: string }[] = [];
		const blocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
		for (const block of blocks.reverse()) {
			try {
				const parsed = JSON.parse(block[1].trim());
				if (!Array.isArray(parsed)) continue;
				for (const item of parsed) {
					const insightText = typeof item?.text === "string" ? item.text.trim() : "";
					if (!insightText) continue;
					const kind: InsightKind = (INSIGHT_KINDS as string[]).includes(item?.kind) ? item.kind : "note";
					insights.push({ kind, text: insightText });
				}
				break;
			} catch {
				// 尝试下一个代码块
			}
		}
		return { result, extras, insights };
	}

	/** 结果 + 额外信息 + 桌面沉淀,合并成要记录的经验条目。 */
	function collectInsights(
		parsed: { kind: InsightKind; text: string }[],
		sub: SubSessionState,
		cwd: string,
	): InsightRecord[] {
		const now = Date.now();
		const records: InsightRecord[] = [];
		const push = (kind: InsightKind, text: string) => {
			const trimmed = text.trim();
			if (!trimmed) return;
			records.push({
				id: store.nextId(),
				kind,
				title: sub.title,
				text: truncate(trimmed, 600),
				source: sub.name,
				cwd,
				timestamp: now,
			});
		};
		push("result", sub.result ?? "");
		for (const insight of parsed) push(insight.kind, insight.text);
		// 兜底:总结没提炼出多少时,把桌面内容也沉淀下来。
		if (parsed.length < 3) {
			for (const issue of sub.desk.issues.slice(-5)) push("anomaly", issue);
			for (const decision of sub.desk.decisions.slice(-5)) push("decision", decision);
			for (const finding of sub.desk.findings.slice(-5)) push("finding", finding);
		}
		return records.slice(0, 16);
	}

	function renderResult(sub: SubSessionState): string {
		return [
			`# 子会话 "${sub.name}" — ${sub.title}`,
			``,
			`## 结果 (result)`,
			sub.result?.trim() || "(empty)",
			``,
			`## 额外信息 (extras)`,
			sub.extras?.trim() || "(empty)",
		].join("\n");
	}
}
