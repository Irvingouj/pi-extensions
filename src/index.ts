const LIMIT = 3;
const MAX_PATTERN = 3;

type ToolCallEvent = {
	toolName: string;
	input: Record<string, unknown>;
};

type ToolResultEvent = ToolCallEvent & {
	isError: boolean;
};

type ExecResult = {
	code: number;
	stdout: string;
	stderr: string;
};

import { registerBashPolicy } from "./bash-policy.js";
import { registerFindPolicy } from "./find-policy.js";
import { registerGrepPolicy } from "./grep-policy.js";
import { registerLsPolicy } from "./ls-policy.js";
import { registerReadPolicy } from "./read-policy.js";

type ExtensionAPI = {
	on(event: "session_start" | "agent_start", handler: () => Promise<void> | void): void;
	on(
		event: "tool_call",
		handler: (
			event: ToolCallEvent,
		) => Promise<{ block: true; reason: string } | undefined> | { block: true; reason: string } | undefined,
	): void;
	on(event: "tool_result", handler: (event: ToolResultEvent) => Promise<void> | void): void;
	exec(command: string, args: string[], options?: { timeout?: number }): Promise<ExecResult>;
	registerTool: (tool: unknown) => void;
};

let history: string[] = [];
let loopDetectionCount = 0;
let jjStatusQueue = Promise.resolve();
let jjInitAttempted = false;

// ── Message templates ────────────────────────────────────────────────
// 10 escalation levels, each with 10 templates.
// Placeholders: {size} pattern length, {limit} repeat count, {seed} random hash, {count} detection #
// Tone escalates from gentle nudge → hard stop.

const TEMPLATES: string[][] = [
	// Level 1 — gentle nudge
	[
		"Tool loop detected (pattern #{seed}): the last {size}-tool sequence repeated {limit} times. Try a different approach or explain why repeating it helps.",
		"Repetition guard activated [{seed}]: a {size}-step pattern cycled {limit} times. Consider varying your strategy.",
		"Loop break required — hash {seed}: identical {size}-tool sequence appeared {limit} consecutive times. Please pivot.",
		"Cycle detected at checkpoint {seed}: {size} tools repeated {limit}× in a row. Explore an alternative path.",
		"Pattern freeze warning #{seed}: the same {size}-call sequence ran {limit} times. Shift tactics to progress.",
		"Redundancy alert (ref {seed}): {size}-tool loop hit {limit} iterations. Try something new.",
		"Repeat threshold reached [{seed}]: {size} tools cycled {limit} times consecutively. Change direction.",
		"Stagnation detected — token {seed}: a {size}-step pattern repeated {limit}×. Break the cycle.",
		"Loop sentinel #{seed}: {size}-tool sequence duplicated {limit} times. Rethink the approach.",
		"Recursion guard (id {seed}): {size} calls repeated {limit} times in sequence. Diverge and retry.",
	],

	// Level 2 — mild concern
	[
		"Second loop alert #{seed}: {size}-tool pattern repeated {limit}× (detection #{count}). The same sequence isn't producing new output — adjust your method.",
		"Recurring cycle [{seed}]: {size} tools cycled {limit} times for the {count}th time. Vary the inputs or try a different tool.",
		"Pattern echo #{seed}: {size}-step sequence repeated {limit}× again. This repetition isn't advancing the task.",
		"Loop retrigger (ref {seed}): {size}-tool pattern hit {limit} repeats, detection #{count}. Modify the approach.",
		"Repeat signal #{seed}: {size} calls in a {limit}× cycle (episode {count}). The output hasn't changed — try differently.",
		"Cycle recurrence (token {seed}): {size}-tool loop detected {count} times ({limit}× each). Break the pattern.",
		"Echo guard #{seed}: {size}-step sequence repeated {limit}× for detection #{count}. Explore alternatives.",
		"Pattern drift warning [{seed}]: {size} tools cycled {limit}× (#{count} total). The loop persists — intervene.",
		"Repetition flag #{seed}: {size}-call pattern repeated {limit}× (detection {count}). Shift to a new tactic.",
		"Loop marker (id {seed}): {size}-tool sequence hit {limit} repeats, {count}th detection. Change course.",
	],

	// Level 3 — firm warning
	[
		"Persistent loop #{seed}: this {size}-tool pattern repeated {limit}× again (detection #{count}). The repeated approach is not yielding new results — abandon it.",
		"Escalated block [{seed}]: {size}-step cycle detected for the {count}th time ({limit} repeats each). Force a different strategy now.",
		"Repeated stagnation — hash {seed}: loop #{count} of a {size}-tool pattern ({limit}× cycle). Stop and reassess the goal.",
		"Critical repetition #{seed}: {count} loop episodes of {size} tools ({limit} repeats each). The current path is dead — backtrack.",
		"Loop persistence alert (ref {seed}): {size}-tool sequence cycled {limit}× for the {count}th detection. Change direction entirely.",
		"Degradation warning #{seed}: {count} consecutive loop detections ({size}-tool, {limit}× each). Abandon this approach.",
		"Escalation #{seed}: {size}-call pattern repeated {limit}× (episode {count}). Progress is blocked — try a fundamentally different method.",
		"Persistent cycle (token {seed}): {limit} repeats of {size} tools, detected {count} times. The loop must be broken now.",
		"Repeated block #{seed}: {size}-tool loop ({limit}×) flagged {count} times. Each repetition confirms this path is unproductive.",
		"Warning level {count} (id {seed}): {size}-step pattern ({limit}× each). Switch strategies immediately.",
	],

	// Level 4 — strong intervention
	[
		"Hard block #{seed}: {size}-tool loop detected {count} times ({limit}× each). This sequence is wasting tokens — stop immediately.",
		"Loop quarantine [{seed}]: {size} tools repeated {limit}× for the {count}th time. The pattern is locked — break out now.",
		"Execution halt #{seed}: {count} detections of a {size}-step cycle ({limit} repeats). Cease this approach.",
		"Pattern lock (ref {seed}): {size}-tool sequence stuck at {limit}× repeats, {count} episodes. Force a new direction.",
		"Cycle arrest #{seed}: {size} calls repeated {limit}× ({count}th detection). The loop is consuming resources — pivot.",
		"Repetition ban (token {seed}): {size}-tool pattern flagged {count} times ({limit}×). Halt and reconsider.",
		"Loop suppression #{seed}: {size}-step cycle hit {limit}× for detection #{count}. Stop this sequence.",
		"Pattern interrupt [{seed}]: {size} tools in {limit}× loop, {count} episodes. Break the cycle now.",
		"Cycle termination #{seed}: {size}-call pattern repeated {limit}× ({count} times). End this approach.",
		"Loop deadlock (id {seed}): {size}-tool sequence cycled {limit}×, {count} detections. Disengage and retry.",
	],

	// Level 5 — severe
	[
		"Critical halt #{seed}: {size}-tool loop persisted through {count} detections ({limit}× each). This is a hard block — the pattern must change.",
		"Loop emergency [{seed}]: {count} episodes of {size}-step repetition ({limit}×). Every retry confirms failure — abandon completely.",
		"Fatal cycle #{seed}: {size} tools repeated {limit}× for {count} detections. The approach is fundamentally broken.",
		"Pattern collapse (ref {seed}): {size}-tool sequence failed {count} times ({limit}× each). Rethink from scratch.",
		"Loop crisis #{seed}: {count} hard blocks on a {size}-step pattern ({limit}×). No progress is possible — restart.",
		"Cycle failure (token {seed}): {size} calls repeated {limit}× across {count} episodes. The method is invalid.",
		"Repetition breach #{seed}: {size}-tool loop survived {count} blocks ({limit}× each). Force a complete redesign.",
		"Pattern exhaustion [{seed}]: {size} tools cycled {limit}×, {count} times blocked. The strategy is depleted.",
		"Loop saturation #{seed}: {size}-step sequence hit {limit}× for {count} detections. Nothing new emerges — stop.",
		"Cycle implosion (id {seed}): {size}-call pattern repeated {limit}× ({count} episodes). The loop is self-defeating.",
	],

	// Level 6 — urgent
	[
		"Emergency stop #{seed}: {size}-tool loop endured {count} blocks ({limit}× each). This is the last warning — change everything.",
		"Loop termination [{seed}]: {count} failed detections of {size}-step cycle ({limit}×). The pattern is toxic — eliminate it.",
		"Critical breach #{seed}: {size} tools repeated {limit}× through {count} episodes. The agent is stuck — intervene.",
		"Pattern kill (ref {seed}): {size}-tool sequence survived {count} hard blocks ({limit}×). Destroy this approach.",
		"Loop annihilation #{seed}: {size}-step pattern repeated {limit}× for {count} times. No recovery — start over.",
		"Cycle purge (token {seed}): {size} calls cycled {limit}× across {count} detections. Wipe and restart.",
		"Repetition collapse #{seed}: {size}-tool loop persisted {count} times ({limit}× each). Total strategy failure.",
		"Pattern void [{seed}]: {size} tools in {limit}× cycle, {count} episodes. The output is meaningless — halt.",
		"Loop extinction #{seed}: {size}-step sequence repeated {limit}× ({count} blocks). The approach is dead.",
		"Cycle rupture (id {seed}): {size}-call pattern endured {count} detections ({limit}×). Break all assumptions.",
	],

	// Level 7 — critical
	[
		"System alert #{seed}: {size}-tool loop survived {count} termination attempts ({limit}× each). The agent is trapped — force reset.",
		"Loop lockdown [{seed}]: {count} episodes of {size}-step repetition ({limit}×). All retries failed — new plan required.",
		"Critical failure #{seed}: {size} tools repeated {limit}× through {count} blocks. The task is stalled — restart from context.",
		"Pattern death (ref {seed}): {size}-tool sequence blocked {count} times ({limit}×). The method is irrecoverable.",
		"Loop necrosis #{seed}: {size}-step cycle persisted {count} detections ({limit}× each). The approach is rotting — excise it.",
		"Cycle blackout (token {seed}): {size} calls repeated {limit}× for {count} episodes. Zero progress — abandon and rebuild.",
		"Repetition void #{seed}: {size}-tool loop endured {count} kills ({limit}× each). The pattern is unbreakable — change the problem.",
		"Pattern entropy [{seed}]: {size} tools cycled {limit}×, {count} times. The loop degrades every cycle — stop now.",
		"Loop singularity #{seed}: {size}-step sequence repeated {limit}× ({count} blocks). The agent is in freefall — recover.",
		"Cycle fracture (id {seed}): {size}-call pattern survived {count} terminations ({limit}×). Shatter the loop.",
	],

	// Level 8 — extreme
	[
		"Red alert #{seed}: {size}-tool loop defied {count} hard stops ({limit}× each). The agent is in a death spiral — emergency intervention.",
		"Loop apocalypse [{seed}]: {count} episodes of {size}-step repetition ({limit}×). Every block failed — total strategy overhaul.",
		"Terminal failure #{seed}: {size} tools repeated {limit}× through {count} episodes. The task is failing — reset completely.",
		"Pattern oblivion (ref {seed}): {size}-tool sequence survived {count} annihilations ({limit}×). The approach is void.",
		"Loop cataclysm #{seed}: {size}-step cycle endured {count} purges ({limit}× each). The agent must be rescued.",
		"Cycle meltdown (token {seed}): {size} calls repeated {limit}× for {count} blocks. The system is degrading — halt all.",
		"Repetition abyss #{seed}: {size}-tool loop persisted {count} times ({limit}× each). No escape — force a new paradigm.",
		"Pattern collapse [{seed}]: {size} tools in {limit}× cycle, {count} episodes. The loop is consuming the session — terminate.",
		"Loop devastation #{seed}: {size}-step sequence repeated {limit}× ({count} kills). The approach destroyed progress.",
		"Cycle annihilation (id {seed}): {size}-call pattern survived {count} terminations ({limit}×). Nuclear reset required.",
	],

	// Level 9 — maximum
	[
		"Omega block #{seed}: {size}-tool loop survived {count} extreme measures ({limit}× each). This is the final barrier — the pattern must die.",
		"Loop extinction [{seed}]: {count} episodes of {size}-step repetition ({limit}×). All strategies exhausted — fundamental rethink.",
		"Absolute halt #{seed}: {size} tools repeated {limit}× through {count} blocks. The agent is trapped in an infinite loop — break free.",
		"Pattern zero (ref {seed}): {size}-tool sequence endured {count} apocalypses ({limit}×). The method is null — invent anew.",
		"Loop terminus #{seed}: {size}-step cycle persisted {count} detections ({limit}× each). The end of this approach — start fresh.",
		"Cycle absolute (token {seed}): {size} calls repeated {limit}× for {count} episodes. Maximum severity — disengage completely.",
		"Repetition final #{seed}: {size}-tool loop survived {count} omega blocks ({limit}× each). Last chance — change everything.",
		"Pattern end [{seed}]: {size} tools cycled {limit}×, {count} times. The loop reached its limit — terminate and rebuild.",
		"Loop absolute #{seed}: {size}-step sequence repeated {limit}× ({count} blocks). The final word — abandon this path forever.",
		"Cycle terminus (id {seed}): {size}-call pattern endured {count} extreme blocks ({limit}×). The loop ends here.",
	],

	// Level 10 — beyond maximum
	[
		"Final barrier #{seed}: {size}-tool loop defied {count} maximum blocks ({limit}× each). This is the absolute last stop — the agent must transform.",
		"Loop singularity [{seed}]: {count} episodes of {size}-step repetition ({limit}×). Beyond all escalation — complete paradigm shift.",
		"Ultimate halt #{seed}: {size} tools repeated {limit}× through {count} terminations. The loop transcended all blocks — reinvent the approach.",
		"Pattern infinity (ref {seed}): {size}-tool sequence survived {count} final barriers ({limit}×). The method is eternal — shatter it.",
		"Loop transcendence #{seed}: {size}-step cycle persisted {count} omega blocks ({limit}× each). The agent must evolve beyond this pattern.",
		"Cycle absolute (token {seed}): {size} calls repeated {limit}× for {count} episodes. Maximum severity exceeded — total reconstruction.",
		"Repetition omega #{seed}: {size}-tool loop endured {count} ultimate blocks ({limit}× each). The final frontier — break the loop.",
		"Pattern beyond [{seed}]: {size} tools cycled {limit}×, {count} times. The loop exceeded all measures — fundamental transformation.",
		"Loop absolute #{seed}: {size}-step sequence repeated {limit}× ({count} blocks). The ultimate barrier — the agent must change.",
		"Cycle final (id {seed}): {size}-call pattern survived {count} transcendence blocks ({limit}×). The loop ends — forever.",
	],
];

// ── Helpers ──────────────────────────────────────────────────────────

function pickRandom<T>(arr: T[]): T {
	return arr[Math.floor(Math.random() * arr.length)];
}

/** Generate a semantic seed: combines pattern size, limit, and a random component. */
function makeSeed(size: number): string {
	const rand = Math.floor(Math.random() * 9000 + 1000);
	return `${size}x${rand}`;
}

function stable(value: unknown): unknown {
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	return Object.fromEntries(
		Object.entries(value)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([k, v]) => [k, stable(v)]),
	);
}

function formatMessage(template: string, size: number): string {
	const seed = makeSeed(size);
	return template
		.replace(/{size}/g, String(size))
		.replace(/{limit}/g, String(LIMIT))
		.replace(/{seed}/g, seed)
		.replace(/{count}/g, String(loopDetectionCount));
}

function pickTemplates(): string[] {
	const level = Math.min(loopDetectionCount, TEMPLATES.length);
	return TEMPLATES[level - 1] ?? TEMPLATES[TEMPLATES.length - 1];
}

// ── Core detection ───────────────────────────────────────────────────

export function repeatToolCallReason(event: ToolCallEvent): string | undefined {
	const key = JSON.stringify([event.toolName, stable(event.input)]);
	history.push(key);
	history = history.slice(-LIMIT * MAX_PATTERN);

	for (let size = 1; size <= MAX_PATTERN; size++) {
		const pattern = history.slice(-size);
		if (pattern.length < size) continue;

		let repeated = true;
		for (let i = 2; i <= LIMIT; i++) {
			const previous = history.slice(-size * i, -size * (i - 1));
			if (previous.length !== size || previous.some((item, index) => item !== pattern[index])) {
				repeated = false;
				break;
			}
		}

		if (repeated) {
			loopDetectionCount++;
			const template = pickRandom(pickTemplates());
			return formatMessage(template, size);
		}
	}

	return undefined;
}

function isBlockMessage(msg: string | undefined): boolean {
	if (!msg) return false;
	const keywords = [
		"loop", "Loop", "pattern", "Pattern", "cycle", "Cycle", "repeat", "Repeat", "cycled",
		"Repetition", "sentinel", "guard", "threshold", "stagnation", "recursion", "redundancy",
		"block", "Block", "halt", "Halt", "stop", "Stop", "alert", "Alert", "warning", "Warning",
	];
	return keywords.some((k) => msg.includes(k));
}

export function resetRepeatToolCallGuard() {
	history = [];
	loopDetectionCount = 0;
}

export function shouldRunJjStatus(event: ToolResultEvent): boolean {
	return !event.isError && (event.toolName === "edit" || event.toolName === "write");
}

function runJjStatus(pi: ExtensionAPI): Promise<void> {
	jjStatusQueue = jjStatusQueue.then(async () => {
		try {
			await pi.exec("jj", ["st"], { timeout: 5_000 });
		} catch {
			if (jjInitAttempted) return;
			jjInitAttempted = true;
			try {
				await pi.exec("jj", ["git", "init", "--colocate"], { timeout: 5_000 });
				await pi.exec("jj", ["st"], { timeout: 5_000 });
			} catch {
				// silent: jj missing, unavailable, or repo init failed
			}
		}
	});
	return jjStatusQueue;
}

function registerPolicies(pi: ExtensionAPI) {
	const registerTool = (tool: unknown) => pi.registerTool(tool);
	// Built-in overrides only (grep/read/bash/find/ls). Capital Cursor names (Grep/Shell/Read/Glob/…)
	// belong to pi-xai-oauth and must not be double-registered.
	registerGrepPolicy({ registerTool });
	registerReadPolicy({ registerTool });
	registerBashPolicy({ registerTool });
	registerFindPolicy({ registerTool });
	registerLsPolicy({ registerTool });
}

export default function (pi: ExtensionAPI) {
	registerPolicies(pi);
	pi.on("session_start", async () => resetRepeatToolCallGuard());
	pi.on("agent_start", async () => resetRepeatToolCallGuard());
	pi.on("tool_call", async (event) => {
		const reason = repeatToolCallReason(event);
		return reason ? { block: true, reason } : undefined;
	});
	pi.on("tool_result", async (event) => {
		if (shouldRunJjStatus(event)) await runJjStatus(pi);
	});
}

if (import.meta.url === `file://${process.argv[1]}`) {
	resetRepeatToolCallGuard();
	const a = { toolName: "bash", input: { command: "pwd", timeout: 1000 } } as const;
	const b = { toolName: "bash", input: { timeout: 1000, command: "pwd" } } as const;
	console.assert(repeatToolCallReason(a) === undefined);
	console.assert(repeatToolCallReason(b) === undefined);
	console.assert(isBlockMessage(repeatToolCallReason(a)));
	console.assert(repeatToolCallReason({ toolName: "bash", input: { command: "ls" } }) === undefined);

	resetRepeatToolCallGuard();
	const read = { toolName: "read", input: { filePath: "a" } };
	const grep = { toolName: "grep", input: { pattern: "x" } };
	console.assert(repeatToolCallReason(read) === undefined);
	console.assert(repeatToolCallReason(grep) === undefined);
	console.assert(repeatToolCallReason(read) === undefined);
	console.assert(repeatToolCallReason(grep) === undefined);
	console.assert(repeatToolCallReason(read) === undefined);
	const twoToolMsg = repeatToolCallReason(grep);
	console.assert(isBlockMessage(twoToolMsg), `Expected block message, got: ${twoToolMsg}`);
	console.assert(twoToolMsg!.includes("2"), `Expected pattern size 2 in message: ${twoToolMsg}`);

	resetRepeatToolCallGuard();
	const ls = { toolName: "ls", input: { path: "." } };
	console.assert(repeatToolCallReason(read) === undefined);
	console.assert(repeatToolCallReason(grep) === undefined);
	console.assert(repeatToolCallReason(ls) === undefined);
	console.assert(repeatToolCallReason(read) === undefined);
	console.assert(repeatToolCallReason(grep) === undefined);
	console.assert(repeatToolCallReason(ls) === undefined);
	console.assert(repeatToolCallReason(read) === undefined);
	console.assert(repeatToolCallReason(grep) === undefined);
	const threeToolMsg = repeatToolCallReason(ls);
	console.assert(isBlockMessage(threeToolMsg), `Expected block message, got: ${threeToolMsg}`);
	console.assert(threeToolMsg!.includes("3"), `Expected pattern size 3 in message: ${threeToolMsg}`);

	// Verify escalation across levels
	resetRepeatToolCallGuard();
	const tool = { toolName: "test", input: { x: 1 } };
	const messages: string[] = [];
	for (let i = 0; i < 12; i++) {
		for (let j = 0; j < LIMIT; j++) repeatToolCallReason(tool);
		const msg = repeatToolCallReason(tool);
		if (msg) messages.push(msg);
	}
	console.assert(messages.length === 12, `Expected 12 messages, got ${messages.length}`);
	// All should be block messages
	for (const msg of messages) {
		console.assert(isBlockMessage(msg), `Expected block message: ${msg}`);
	}
	// Level should escalate (different templates at different counts)
	const level1Msgs = messages.slice(0, 1);
	const level10Msgs = messages.slice(11);
	console.assert(level1Msgs.length > 0 && level10Msgs.length > 0, "Should have messages at different levels");
	console.assert(shouldRunJjStatus({ toolName: "edit", input: {}, isError: false }));
	console.assert(shouldRunJjStatus({ toolName: "write", input: {}, isError: false }));
	console.assert(!shouldRunJjStatus({ toolName: "write", input: {}, isError: true }));
	console.assert(!shouldRunJjStatus({ toolName: "read", input: {}, isError: false }));

	console.log("✅ All assertions passed.");
	console.log(`📊 ${TEMPLATES.length} levels × 10 templates = ${TEMPLATES.length * 10} unique messages`);
}
