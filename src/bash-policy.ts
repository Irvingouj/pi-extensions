import { createBashTool } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { estimateTokens } from "./token-estimate.js";

type BashPolicyHost = Pick<ExtensionAPI, "registerTool">;

/** Default timeout when model omits it (seconds). */
export const DEFAULT_BASH_TIMEOUT_SECONDS = 30;
/** Hard max timeout (seconds). */
export const MAX_BASH_TIMEOUT_SECONDS = 600;
/** Inline line budget (tighter than stock 2000) — last N lines only. */
export const MAX_BASH_INLINE_LINES = 200;
/** Inline byte budget (tighter than stock 50KB) — last N bytes only. */
export const MAX_BASH_INLINE_BYTES = 24 * 1024;
/** Token budget safety net on top of line/byte caps (tail). */
export const MAX_BASH_OUTPUT_TOKENS = 6_000;

/** OS temp root used for full bash logs (`TMPDIR` / `/tmp` / platform equivalent). */
export function bashLogTempRoot(): string {
	return tmpdir();
}

export const BASH_OUTPUT_CAPPED_FOOTER_SNIPPET =
	"Full log is on disk (tail only in context). Use bash_log instead of copying a temporary path. Do not re-run the command to dump everything.";

export type BashParams = {
	command?: string;
	cmd?: string;
	timeout?: number;
};

export type NormalizedBashParams = {
	command: string;
	timeout: number;
};

export type BashLogParams = {
	offset?: number;
	limit?: number;
};

export type NormalizedBashLogParams = {
	offset: number;
	limit: number;
};

let mostRecentBashLogPath: string | undefined;

export function normalizeBashParams(params: BashParams): {
	params: NormalizedBashParams;
	reject?: string;
} {
	const command =
		(typeof params.command === "string" && params.command) ||
		(typeof params.cmd === "string" && params.cmd) ||
		"";
	if (!command.trim()) {
		return {
			params: { command: "", timeout: DEFAULT_BASH_TIMEOUT_SECONDS },
			reject: "bash requires a non-empty command.",
		};
	}

	let timeout = params.timeout;
	if (timeout === undefined || timeout === null) {
		timeout = DEFAULT_BASH_TIMEOUT_SECONDS;
	} else if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0) {
		timeout = DEFAULT_BASH_TIMEOUT_SECONDS;
	} else if (timeout > MAX_BASH_TIMEOUT_SECONDS) {
		// Models sometimes pass ms; if > max seconds, treat as ms when clearly ms-scale.
		if (timeout >= 1000) {
			timeout = Math.min(MAX_BASH_TIMEOUT_SECONDS, Math.ceil(timeout / 1000));
		} else {
			timeout = MAX_BASH_TIMEOUT_SECONDS;
		}
	}

	return { params: { command, timeout } };
}

export function normalizeBashLogParams(params: BashLogParams): {
	params: NormalizedBashLogParams;
	reject?: string;
} {
	const rawOffset = params.offset ?? 1;
	const rawLimit = params.limit ?? MAX_READ_LOG_LINES;
	if (!Number.isInteger(rawOffset) || rawOffset < 1) {
		return { params: { offset: 1, limit: MAX_READ_LOG_LINES }, reject: "bash_log offset must be a positive integer." };
	}
	if (!Number.isInteger(rawLimit) || rawLimit < 1) {
		return { params: { offset: rawOffset, limit: MAX_READ_LOG_LINES }, reject: "bash_log limit must be a positive integer." };
	}
	return { params: { offset: rawOffset, limit: Math.min(rawLimit, MAX_READ_LOG_LINES) } };
}

/** Maximum lines returned by the path-free `bash_log` reader. */
export const MAX_READ_LOG_LINES = 800;

/** Remember the latest policy-capped log for `bash_log`; exported for focused tests. */
export function rememberBashLog(path: string | undefined): void {
	mostRecentBashLogPath = path;
}

/**
 * Read a slice of the latest persisted bash log without requiring the model to
 * transcribe a temporary filesystem path.
 */
export async function readMostRecentBashLog(params: NormalizedBashLogParams): Promise<string> {
	if (!mostRecentBashLogPath) {
		throw new Error("No persisted bash log is available yet. Run a command whose output is capped first.");
	}

	const text = await readFile(mostRecentBashLogPath, "utf8");
	const lines = text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	const totalLines = lines.length;
	if (params.offset > totalLines) {
		return `(no lines at offset ${params.offset}; latest bash log has ${totalLines} lines)`;
	}

	const selected = lines.slice(params.offset - 1, params.offset - 1 + params.limit).join("\n");
	let body = selected;
	let tokenCapped = false;
	if (estimateTokens(body) > MAX_BASH_OUTPUT_TOKENS) {
		body = body.slice(0, MAX_BASH_OUTPUT_TOKENS * 4);
		const lastNewline = body.lastIndexOf("\n");
		if (lastNewline > 0) body = body.slice(0, lastNewline);
		tokenCapped = true;
	}
	const endLine = params.offset + Math.max(0, body.split("\n").length - 1);
	const more = tokenCapped || params.offset + params.limit - 1 < totalLines;
	return `${body}\n\n[Showing lines ${params.offset}-${endLine} of ${totalLines}.${more ? ` Use bash_log with offset=${endLine + 1} to continue.` : ""}]`;
}

function getTextFromResult(result: {
	content?: Array<{ type: string; text?: string }>;
}): string {
	if (!result.content) return "";
	return result.content
		.filter((c) => c.type === "text" && typeof c.text === "string")
		.map((c) => c.text as string)
		.join("\n");
}

function stripExistingFullOutputFooter(text: string): string {
	// Stock bash appends "\n\n[Showing lines … Full output: path]"
	const markers = ["\n\n[Showing lines ", "\n\n[Showing last "];
	for (const m of markers) {
		const idx = text.lastIndexOf(m);
		if (idx >= 0 && text.endsWith("]")) {
			return text.slice(0, idx);
		}
	}
	return text;
}

/**
 * Keep the **end** of output (tail), never the head.
 * Drops earlier lines until within maxLines and maxBytes.
 */
export function tailByLinesAndBytes(
	text: string,
	maxLines: number = MAX_BASH_INLINE_LINES,
	maxBytes: number = MAX_BASH_INLINE_BYTES,
): { text: string; truncated: boolean; omittedLines: number } {
	const lines = text.length === 0 ? [] : text.split("\n");
	const totalLines = lines.length;
	const totalBytes = Buffer.byteLength(text, "utf-8");

	if (totalLines <= maxLines && totalBytes <= maxBytes) {
		return { text, truncated: false, omittedLines: 0 };
	}

	const kept: string[] = [];
	let bytes = 0;
	for (let i = lines.length - 1; i >= 0 && kept.length < maxLines; i--) {
		const line = lines[i];
		const add = Buffer.byteLength(line, "utf-8") + (kept.length > 0 ? 1 : 0);
		if (bytes + add > maxBytes) {
			if (kept.length === 0) {
				// Single huge line: keep the end of that line only.
				const buf = Buffer.from(line, "utf-8");
				kept.unshift(buf.slice(Math.max(0, buf.length - maxBytes)).toString("utf-8"));
			}
			break;
		}
		kept.unshift(line);
		bytes += add;
	}

	const omittedLines = Math.max(0, totalLines - kept.length);
	return { text: kept.join("\n"), truncated: true, omittedLines };
}

/** Further shrink a tail so estimated tokens fit — still from the end. */
export function tailToTokenBudget(text: string, maxTokens: number = MAX_BASH_OUTPUT_TOKENS): string {
	if (estimateTokens(text) <= maxTokens) return text;
	const budgetChars = Math.max(0, maxTokens) * 4;
	if (text.length <= budgetChars) return text;
	let slice = text.slice(text.length - budgetChars);
	const nl = slice.indexOf("\n");
	// Drop a partial first line when we cut mid-line.
	if (nl >= 0 && nl < slice.length - 1) slice = slice.slice(nl + 1);
	return slice;
}

function isUnderTempRoot(filePath: string): boolean {
	const root = resolve(bashLogTempRoot());
	const abs = resolve(filePath);
	return abs === root || abs.startsWith(root.endsWith("/") ? root : root + "/");
}

/**
 * Write full bash output under the OS temp directory
 * (`os.tmpdir()` → `$TMPDIR` / `/tmp` / macOS `/var/folders/...`).
 */
export async function persistBashLog(text: string): Promise<string> {
	const dir = await mkdtemp(join(bashLogTempRoot(), "pi-bash-"));
	const file = join(dir, `output-${randomBytes(4).toString("hex")}.log`);
	await writeFile(file, text, "utf8");
	return file;
}

export type CapBashInput = {
	text: string;
	fullOutputPath?: string;
};

export type CapBashResult = {
	text: string;
	truncated: boolean;
	fullOutputPath?: string;
};

/**
 * Cap bash tool output for model context:
 * - full log always written to OS temp (or reused if already under temp)
 * - model only sees the **tail** + footer pointing at the log path
 */
export async function capBashOutput(input: CapBashInput): Promise<CapBashResult> {
	let raw = stripExistingFullOutputFooter(input.text);

	// Prefer full log on disk when stock bash already spilled (may be complete).
	if (input.fullOutputPath) {
		try {
			const fromDisk = await readFile(input.fullOutputPath, "utf8");
			if (fromDisk.length >= raw.length) raw = fromDisk;
		} catch {
			// keep stripped inline text
		}
	}

	const tailed = tailByLinesAndBytes(raw, MAX_BASH_INLINE_LINES, MAX_BASH_INLINE_BYTES);
	const overTokens = estimateTokens(raw) > MAX_BASH_OUTPUT_TOKENS;

	if (!tailed.truncated && !overTokens) {
		return { text: input.text, truncated: false, fullOutputPath: input.fullOutputPath };
	}

	// Ensure full log lives under OS temp.
	let fullOutputPath = input.fullOutputPath;
	if (!fullOutputPath || !isUnderTempRoot(fullOutputPath)) {
		fullOutputPath = await persistBashLog(raw);
	} else {
		// Path is under temp but content might only be partial inline — rewrite full raw.
		try {
			await writeFile(fullOutputPath, raw, "utf8");
		} catch {
			fullOutputPath = await persistBashLog(raw);
		}
	}

	let body = tailed.text;
	body = tailToTokenBudget(body, MAX_BASH_OUTPUT_TOKENS);

	const omitted =
		tailed.omittedLines > 0
			? `${tailed.omittedLines} earlier lines omitted (tail only). `
			: "Earlier output omitted (tail only). ";

	const footer =
		`\n\n[… ${omitted}` +
		`Showing last ~${MAX_BASH_INLINE_LINES} lines / ${Math.round(MAX_BASH_INLINE_BYTES / 1024)}KB. ` +
		`${BASH_OUTPUT_CAPPED_FOOTER_SNIPPET} ` +
		`Use bash_log({ offset: 1, limit: 200 }) to read it; do not reconstruct the temporary path.]`;

	return {
		text: body + footer,
		truncated: true,
		fullOutputPath,
	};
}

const TOOL_DESCRIPTION =
	`Execute a bash command in the current working directory. Returns stdout and stderr. ` +
	`Policy: default timeout ${DEFAULT_BASH_TIMEOUT_SECONDS}s when omitted (max ${MAX_BASH_TIMEOUT_SECONDS}s). ` +
	`Large output: inline shows the **tail** (last ~${MAX_BASH_INLINE_LINES} lines / ${Math.round(MAX_BASH_INLINE_BYTES / 1024)}KB); ` +
	`full log is written under the OS temp dir (TMPDIR/tmp) — use read with offset/limit. ` +
	`Prefer non-interactive commands; do not run long-lived servers in foreground bash.`;

function makeBashToolDefinition(name: string, label: string) {
	const sample = createBashTool(process.cwd());
	return {
		name,
		label,
		description: TOOL_DESCRIPTION,
		promptSnippet:
			"Execute bash; large output → temp log + inline tail only; read the log with offset/limit",
		parameters: sample.parameters,

		async execute(
			toolCallId: string,
			rawParams: unknown,
			signal: AbortSignal | undefined,
			onUpdate: ((partial: unknown) => void) | undefined,
			ctx: { cwd: string },
		) {
			const { params, reject } = normalizeBashParams(rawParams as BashParams);
			if (reject) {
				throw new Error(reject);
			}

			const inner = createBashTool(ctx.cwd);
			let result: {
				content: Array<{ type: string; text?: string }>;
				details?: { truncation?: unknown; fullOutputPath?: string };
			};

			try {
				result = (await inner.execute(
					toolCallId,
					{ command: params.command, timeout: params.timeout },
					signal,
					onUpdate as never,
				)) as typeof result;
			} catch (err) {
				// Stock bash throws on non-zero exit with output in the message.
				if (err instanceof Error && err.message) {
					const capped = await capBashOutput({ text: err.message });
					throw new Error(capped.text);
				}
				throw err;
			}

			const text = getTextFromResult(result);
			const existingPath =
				typeof result.details?.fullOutputPath === "string"
					? result.details.fullOutputPath
					: undefined;
			const capped = await capBashOutput({ text, fullOutputPath: existingPath });

			if (!capped.truncated) {
				return result;
			}

			rememberBashLog(capped.fullOutputPath);
			return {
				...result,
				content: [{ type: "text" as const, text: capped.text }],
				// Do not carry the stock 50KB truncation details forward: the policy
				// has replaced that payload with its own smaller tail and exact path.
				details: {
					fullOutputPath: capped.fullOutputPath,
					policyTruncated: true,
					policyMode: "tail",
				},
			};
		},
	};
}

export function registerBashPolicy(pi: BashPolicyHost): void {
	// Override built-in `bash` only (not capital Shell — extension name conflicts).
	pi.registerTool(makeBashToolDefinition("bash", "bash") as never);
	pi.registerTool({
		name: "bash_log",
		label: "bash_log",
		description:
			"Read the latest full bash log after a capped bash result. It accepts only offset and limit, so do not copy or reconstruct a temporary log path.",
		promptSnippet: "Read the latest capped bash log by offset/limit; never retype its temp path",
		parameters: {
			type: "object",
			properties: {
				offset: { type: "number", description: "1-based starting line (default 1)" },
				limit: { type: "number", description: `Number of lines (default/max ${MAX_READ_LOG_LINES})` },
			},
		},
		async execute(_toolCallId: string, rawParams: unknown) {
			const { params, reject } = normalizeBashLogParams((rawParams ?? {}) as BashLogParams);
			if (reject) throw new Error(reject);
			return { content: [{ type: "text" as const, text: await readMostRecentBashLog(params) }] };
		},
	} as never);
}
