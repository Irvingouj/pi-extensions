import { createGrepTool } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ripgrep } from "ripgrep";
import path from "node:path";

import { estimateTokens, GREP_OUTPUT_CAPPED_FOOTER, truncateToTokenBudget } from "./token-estimate.js";

type GrepPolicyHost = Pick<ExtensionAPI, "registerTool">;

/** Default match cap when the model omits `limit` (stock pi default is 100). */
export const DEFAULT_MATCH_LIMIT = 40;
/** Hard cap on explicit `limit`. */
export const MAX_MATCH_LIMIT = 80;
/** Cap context lines (each match can become many lines). */
export const MAX_CONTEXT_LINES = 2;
/** Estimated-token budget for grep tool result text (in addition to match count). */
export const MAX_OUTPUT_TOKENS = 6_000;
/** Max chars per match line (avoid sourcemap one-liners). */
export const MAX_LINE_CHARS = 500;

const DEFAULT_GLOB_HINT = "*.ts, *.tsx, *.js, *.jsx, *.md, *.json, *.py, *.go, *.rs";

/** Hard excludes applied when includeIgnored is false (even if repo has no .gitignore). */
export const DEFAULT_HARD_EXCLUDES = [
	"!**/node_modules/**",
	"!**/.git/**",
	"!**/*.map",
	"!**/.pi/**",
	"!**/dist/**",
	"!**/.next/**",
] as const;

export type GrepParams = {
	pattern?: string;
	path?: string;
	glob?: string;
	ignoreCase?: boolean;
	literal?: boolean;
	context?: number;
	limit?: number;
	/** When true: --no-ignore and skip hard excludes (search gitignored / node_modules / maps). */
	includeIgnored?: boolean;
};

export type NormalizedGrepParams = {
	pattern: string;
	path: string;
	glob?: string;
	ignoreCase?: boolean;
	literal?: boolean;
	context?: number;
	limit: number;
	includeIgnored: boolean;
};

function isWideSearch(searchPath: string | undefined): boolean {
	const p = (searchPath ?? ".").trim();
	return p === "" || p === ".";
}

export function normalizeGrepParams(params: GrepParams): {
	params: NormalizedGrepParams;
	reject?: string;
} {
	const pattern = typeof params.pattern === "string" ? params.pattern.trim() : "";
	if (!pattern) {
		return {
			params: {
				pattern: "",
				path: ".",
				limit: DEFAULT_MATCH_LIMIT,
				includeIgnored: false,
			},
			reject: "grep requires a non-empty pattern.",
		};
	}

	if (isWideSearch(params.path) && !params.glob?.trim()) {
		return {
			params: {
				pattern,
				path: ".",
				limit: DEFAULT_MATCH_LIMIT,
				includeIgnored: false,
			},
			reject:
				`Wide search (path "." or omitted) requires a glob filter (e.g. "${DEFAULT_GLOB_HINT.split(", ")[0]}"). ` +
				`Add glob or narrow path to a subdirectory.`,
		};
	}

	let limit = params.limit;
	if (limit === undefined || limit === null) {
		limit = DEFAULT_MATCH_LIMIT;
	} else if (typeof limit === "number" && limit > MAX_MATCH_LIMIT) {
		limit = MAX_MATCH_LIMIT;
	} else if (typeof limit !== "number" || limit < 1) {
		limit = DEFAULT_MATCH_LIMIT;
	}

	let context = params.context;
	if (typeof context === "number" && context > MAX_CONTEXT_LINES) {
		context = MAX_CONTEXT_LINES;
	} else if (typeof context === "number" && context < 0) {
		context = 0;
	}

	const searchPath = (typeof params.path === "string" && params.path.trim()) || ".";

	return {
		params: {
			pattern,
			path: searchPath,
			glob: params.glob?.trim() || undefined,
			ignoreCase: params.ignoreCase,
			literal: params.literal,
			context: typeof context === "number" ? context : undefined,
			limit,
			includeIgnored: params.includeIgnored === true,
		},
	};
}

/**
 * Build CLI args for WASM/system-compatible ripgrep.
 * Does not include the ripgrep binary itself.
 */
export function buildGrepArgs(params: NormalizedGrepParams): string[] {
	const args: string[] = ["--json", "--line-number", "--color=never", "--hidden"];

	if (params.ignoreCase) args.push("--ignore-case");
	if (params.literal) args.push("--fixed-strings");

	// Always honor .gitignore even outside a .git directory (temp fixtures, exports).
	if (!params.includeIgnored) {
		args.push("--no-require-git");
	}

	// User include globs first; hard excludes last so they win (rg: last match wins).
	if (params.glob) {
		args.push("--glob", params.glob);
	}

	if (params.includeIgnored) {
		args.push("--no-ignore");
	} else {
		for (const ex of DEFAULT_HARD_EXCLUDES) {
			args.push("--glob", ex);
		}
	}

	// Cap matches at the engine so we never stream huge result sets into JS.
	args.push("-m", String(params.limit));

	if (typeof params.context === "number" && params.context > 0) {
		args.push("-C", String(params.context));
	}

	args.push("--", params.pattern, params.path);
	return args;
}

function truncateLine(line: string, maxChars = MAX_LINE_CHARS): string {
	if (line.length <= maxChars) return line;
	return `${line.slice(0, maxChars)}... [truncated]`;
}

function formatPath(filePath: string, searchPath: string, cwd: string): string {
	const absSearch = path.isAbsolute(searchPath) ? searchPath : path.resolve(cwd, searchPath);
	const absFile = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
	const relToSearch = path.relative(absSearch, absFile);
	if (relToSearch && !relToSearch.startsWith("..") && !path.isAbsolute(relToSearch)) {
		return relToSearch.replace(/\\/g, "/");
	}
	const relToCwd = path.relative(cwd, absFile);
	if (relToCwd && !relToCwd.startsWith("..")) {
		return relToCwd.replace(/\\/g, "/");
	}
	return path.basename(absFile);
}

type RgMatchEvent = {
	type: string;
	data?: {
		path?: { text?: string };
		lines?: { text?: string };
		line_number?: number;
	};
};

/**
 * Run policy-aware grep via in-package WASM ripgrep (no system rg).
 */
export async function runPolicyGrep(
	params: NormalizedGrepParams,
	cwd: string,
	signal?: AbortSignal,
): Promise<{ text: string; matchCount: number }> {
	if (signal?.aborted) {
		throw new Error("Operation aborted");
	}

	const searchPath = path.isAbsolute(params.path) ? params.path : path.resolve(cwd, params.path);
	const args = buildGrepArgs({ ...params, path: searchPath });

	const result = await ripgrep(args, {
		buffer: true,
		// Map workspace into WASI so absolute paths work.
		preopens: {
			".": cwd,
			[searchPath]: searchPath,
			[cwd]: cwd,
		},
		env: { ...process.env, PWD: cwd },
	});

	if (signal?.aborted) {
		throw new Error("Operation aborted");
	}

	// rg: 0 = matches, 1 = no matches, 2 = error
	if (result.code !== 0 && result.code !== 1) {
		const err = (result.stderr || "").trim() || `ripgrep exited with code ${result.code}`;
		throw new Error(err);
	}

	const stdout = result.stdout || "";
	if (!stdout.trim() || result.code === 1) {
		return { text: "No matches found", matchCount: 0 };
	}

	const outputLines: string[] = [];
	let matchCount = 0;
	let linesTruncated = false;

	for (const line of stdout.split("\n")) {
		if (!line.trim()) continue;
		let event: RgMatchEvent;
		try {
			event = JSON.parse(line) as RgMatchEvent;
		} catch {
			continue;
		}
		if (event.type !== "match") continue;

		matchCount++;
		const filePath = event.data?.path?.text;
		const lineNumber = event.data?.line_number;
		const lineText = event.data?.lines?.text ?? "";
		if (!filePath || typeof lineNumber !== "number") continue;

		const display = formatPath(filePath, searchPath, cwd);
		const sanitized = lineText.replace(/\r\n/g, "\n").replace(/\r/g, "").replace(/\n$/, "");
		const truncated = truncateLine(sanitized);
		if (truncated !== sanitized) linesTruncated = true;
		outputLines.push(`${display}:${lineNumber}: ${truncated}`);
	}

	if (matchCount === 0) {
		return { text: "No matches found", matchCount: 0 };
	}

	let text = outputLines.join("\n");
	const notices: string[] = [];
	if (matchCount >= params.limit) {
		notices.push(
			`${params.limit} matches limit reached. Raise limit (max ${MAX_MATCH_LIMIT}) or narrow pattern/path/glob`,
		);
	}
	if (linesTruncated) {
		notices.push(`Some lines truncated to ${MAX_LINE_CHARS} chars. Use read for full lines`);
	}
	if (!params.includeIgnored) {
		notices.push(
			`Ignored gitignored paths + hard excludes (node_modules, *.map, …). Set includeIgnored=true to search them`,
		);
	}
	if (notices.length) {
		text += `\n\n[${notices.join(". ")}]`;
	}

	const beforeTokens = estimateTokens(text);
	if (beforeTokens > MAX_OUTPUT_TOKENS) {
		const { text: capped } = truncateToTokenBudget(text, MAX_OUTPUT_TOKENS, GREP_OUTPUT_CAPPED_FOOTER);
		return { text: capped, matchCount };
	}

	return { text, matchCount };
}

function buildParametersSchema(sample: ReturnType<typeof createGrepTool>) {
	// Extend stock schema with includeIgnored (JSON Schema shape TypeBox emits).
	const base = sample.parameters as unknown as {
		type?: string;
		properties?: Record<string, unknown>;
		required?: string[];
		[k: string]: unknown;
	};
	const properties = {
		...(base.properties ?? {}),
		includeIgnored: {
			type: "boolean",
			description:
				"Opt-in: also search gitignored files and hard-excluded paths (node_modules, *.map, dist, …). Default false.",
		},
	};
	return {
		...base,
		type: "object" as const,
		properties,
		required: base.required ?? ["pattern"],
	};
}

const TOOL_DESCRIPTION =
	`Search file contents (self-hosted WASM ripgrep). ` +
	`Default: respects .gitignore and hard-excludes node_modules / *.map / dist / .git. ` +
	`Set includeIgnored=true to search those. ` +
	`Policy: default limit ${DEFAULT_MATCH_LIMIT} (max ${MAX_MATCH_LIMIT}), ` +
	`context max ${MAX_CONTEXT_LINES}, line max ${MAX_LINE_CHARS} chars, ` +
	`output capped at ~${MAX_OUTPUT_TOKENS} estimated tokens. ` +
	`Wide searches require glob. Prefer narrow path + glob; use read with offset/limit for full files.`;

function makeGrepToolDefinition(name: string, label: string) {
	const sample = createGrepTool(process.cwd());
	return {
		name,
		label,
		description: TOOL_DESCRIPTION,
		promptSnippet:
			"Search file contents (gitignore + hard excludes by default; includeIgnored opt-in)",
		parameters: buildParametersSchema(sample),

		async execute(
			_toolCallId: string,
			rawParams: unknown,
			signal: AbortSignal | undefined,
			_onUpdate: unknown,
			ctx: { cwd: string },
		) {
			const { params, reject } = normalizeGrepParams(rawParams as GrepParams);
			if (reject) {
				throw new Error(reject);
			}
			const { text } = await runPolicyGrep(params, ctx.cwd, signal);
			return {
				content: [{ type: "text" as const, text }],
				details: undefined,
			};
		},
	};
}

export function registerGrepPolicy(pi: GrepPolicyHost): void {
	// Override built-in `grep` only.
	// Do NOT register capital `Grep` — that name is owned by pi-xai-oauth Cursor shims
	// (Composer/Grok Build). Two extensions cannot share a non-built-in tool name.
	pi.registerTool(makeGrepToolDefinition("grep", "grep") as never);
}
