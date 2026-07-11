import { createBashTool } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { randomBytes } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { estimateTokens } from "./token-estimate.js";

type BashPolicyHost = Pick<ExtensionAPI, "registerTool">;

/** Default timeout when model omits it (seconds). */
export const DEFAULT_BASH_TIMEOUT_SECONDS = 30;
/** Hard max timeout (seconds). */
export const MAX_BASH_TIMEOUT_SECONDS = 600;
/** Inline line budget (tighter than stock 2000). */
export const MAX_BASH_INLINE_LINES = 200;
/** Inline byte budget (tighter than stock 50KB). */
export const MAX_BASH_INLINE_BYTES = 24 * 1024;
/** Token budget safety net on top of line/byte caps. */
export const MAX_BASH_OUTPUT_TOKENS = 6_000;

export const BASH_OUTPUT_CAPPED_FOOTER_SNIPPET =
	"Full output saved. Use the read tool with offset/limit on that path — do not re-run the command to dump everything into context.";

export type BashParams = {
	command?: string;
	cmd?: string;
	timeout?: number;
};

export type NormalizedBashParams = {
	command: string;
	timeout: number;
};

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

function truncateTailByLinesAndBytes(
	text: string,
	maxLines: number,
	maxBytes: number,
): { text: string; truncated: boolean } {
	const lines = text.length === 0 ? [] : text.split("\n");
	// preserve trailing empty from final newline? stock keeps as-is
	if (lines.length <= maxLines && Buffer.byteLength(text, "utf-8") <= maxBytes) {
		return { text, truncated: false };
	}

	const kept: string[] = [];
	let bytes = 0;
	for (let i = lines.length - 1; i >= 0 && kept.length < maxLines; i--) {
		const line = lines[i];
		const add = Buffer.byteLength(line, "utf-8") + (kept.length > 0 ? 1 : 0);
		if (bytes + add > maxBytes) {
			if (kept.length === 0) {
				// single huge line: keep end
				const buf = Buffer.from(line, "utf-8");
				kept.unshift(buf.slice(Math.max(0, buf.length - maxBytes)).toString("utf-8"));
			}
			break;
		}
		kept.unshift(line);
		bytes += add;
	}
	return { text: kept.join("\n"), truncated: true };
}

async function persistOutput(text: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-bash-policy-"));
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
 * Cap bash tool output for model context. Large output is persisted to a temp
 * file; the model sees a tail + instructions to `read` the file.
 */
export async function capBashOutput(input: CapBashInput): Promise<CapBashResult> {
	const raw = stripExistingFullOutputFooter(input.text);
	const lineByte = truncateTailByLinesAndBytes(raw, MAX_BASH_INLINE_LINES, MAX_BASH_INLINE_BYTES);
	const overTokens = estimateTokens(raw) > MAX_BASH_OUTPUT_TOKENS;

	if (!lineByte.truncated && !overTokens) {
		return { text: input.text, truncated: false, fullOutputPath: input.fullOutputPath };
	}

	const fullOutputPath = input.fullOutputPath ?? (await persistOutput(raw));

	let body = lineByte.text;
	if (estimateTokens(body) > MAX_BASH_OUTPUT_TOKENS) {
		// Keep tail within token budget: reverse-trick via truncate head of reversed? 
		// Use truncateToTokenBudget on tail-preferred by taking last N chars first.
		const budgetChars = MAX_BASH_OUTPUT_TOKENS * 4;
		if (body.length > budgetChars) {
			body = body.slice(body.length - budgetChars);
			const nl = body.indexOf("\n");
			if (nl > 0 && nl < body.length / 2) body = body.slice(nl + 1);
		}
	}

	const footer =
		`\n\n[Truncated: showing last ~${MAX_BASH_INLINE_LINES} lines / ${Math.round(MAX_BASH_INLINE_BYTES / 1024)}KB. ` +
		`Full output: ${fullOutputPath}. ${BASH_OUTPUT_CAPPED_FOOTER_SNIPPET}]`;

	return {
		text: body + footer,
		truncated: true,
		fullOutputPath,
	};
}

const TOOL_DESCRIPTION =
	`Execute a bash command in the current working directory. Returns stdout and stderr. ` +
	`Policy: default timeout ${DEFAULT_BASH_TIMEOUT_SECONDS}s when omitted (max ${MAX_BASH_TIMEOUT_SECONDS}s). ` +
	`Inline output capped to last ~${MAX_BASH_INLINE_LINES} lines / ${Math.round(MAX_BASH_INLINE_BYTES / 1024)}KB / ~${MAX_BASH_OUTPUT_TOKENS} tokens; ` +
	`full output is saved to a temp file — use the read tool with offset/limit to inspect it. ` +
	`Prefer non-interactive commands; do not run long-lived servers in foreground bash.`;

function makeBashToolDefinition(name: string, label: string) {
	const sample = createBashTool(process.cwd());
	return {
		name,
		label,
		description: TOOL_DESCRIPTION,
		promptSnippet:
			"Execute bash commands; large output goes to a temp file — read it with offset/limit",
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
				// Cap that payload too so failed long commands don't blow context.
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

			return {
				...result,
				content: [{ type: "text" as const, text: capped.text }],
				details: {
					...(result.details ?? {}),
					fullOutputPath: capped.fullOutputPath,
					policyTruncated: true,
				},
			};
		},
	};
}

export function registerBashPolicy(pi: BashPolicyHost): void {
	// Override built-in `bash` only.
	// Do NOT register capital `Shell` — pi-xai-oauth Cursor shims own that name for
	// Composer/Grok Build. Extension tool names must be unique across packages.
	pi.registerTool(makeBashToolDefinition("bash", "bash") as never);
}
