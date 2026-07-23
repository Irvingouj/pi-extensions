import { createFindTool } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
	estimateTokens,
	FIND_OUTPUT_CAPPED_FOOTER,
	truncateToTokenBudget,
} from "./token-estimate.js";

type FindPolicyHost = Pick<ExtensionAPI, "registerTool">;

/** Applied when the model omits limit (stock pi default is 1000). */
export const DEFAULT_FIND_LIMIT = 100;
/** Hard cap on explicit limit. */
export const MAX_FIND_LIMIT = 200;
/** Estimated-token budget on find tool text output. */
export const MAX_FIND_OUTPUT_TOKENS = 6_000;

const findToolCache = new Map<string, ReturnType<typeof createFindTool>>();

function getFindTool(cwd: string) {
	let tool = findToolCache.get(cwd);
	if (!tool) {
		tool = createFindTool(cwd);
		findToolCache.set(cwd, tool);
	}
	return tool;
}

export type FindParams = {
	pattern?: string;
	path?: string;
	limit?: number;
};

export type NormalizedFindParams = {
	pattern: string;
	path?: string;
	limit: number;
};

export function normalizeFindParams(params: FindParams): {
	params: NormalizedFindParams;
	reject?: string;
} {
	const pattern = typeof params.pattern === "string" ? params.pattern.trim() : "";
	if (!pattern) {
		return {
			params: { pattern: "", limit: DEFAULT_FIND_LIMIT },
			reject: "find requires a non-empty pattern (glob, e.g. '*.ts' or '**/*.json').",
		};
	}

	// Bare "**" / "*" over an entire tree is the find equivalent of wide grep without a glob.
	if ((pattern === "**" || pattern === "*" || pattern === "**/*") && isWidePath(params.path)) {
		return {
			params: { pattern, path: params.path, limit: DEFAULT_FIND_LIMIT },
			reject:
				'Wide find (pattern "**" / "*" / "**/*" with path "." or omitted) is too broad. ' +
				"Narrow the pattern (e.g. '*.ts', 'src/**/*.tsx') or set path to a subdirectory.",
		};
	}

	let limit = params.limit;
	if (limit === undefined || limit === null) {
		limit = DEFAULT_FIND_LIMIT;
	} else if (typeof limit === "number" && limit > MAX_FIND_LIMIT) {
		limit = MAX_FIND_LIMIT;
	} else if (typeof limit !== "number" || !Number.isFinite(limit) || limit < 1) {
		limit = DEFAULT_FIND_LIMIT;
	}

	const normalized: NormalizedFindParams = {
		pattern,
		limit,
	};
	if (typeof params.path === "string" && params.path.trim()) {
		normalized.path = params.path.trim();
	}

	return { params: normalized };
}

function isWidePath(searchPath: string | undefined): boolean {
	const p = (searchPath ?? ".").trim();
	return p === "" || p === ".";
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

const TOOL_DESCRIPTION =
	`Search for files by glob pattern. Returns matching file paths relative to the search directory. ` +
	`Respects .gitignore. ` +
	`Policy: default limit ${DEFAULT_FIND_LIMIT} when omitted (max ${MAX_FIND_LIMIT}), ` +
	`output capped at ~${MAX_FIND_OUTPUT_TOKENS} estimated tokens. ` +
	`Prefer narrow path + specific pattern; use read with offset/limit for file contents.`;

export function registerFindPolicy(pi: FindPolicyHost): void {
	const sample = getFindTool(process.cwd());

	pi.registerTool({
		name: "find",
		label: "find",
		description: TOOL_DESCRIPTION,
		promptSnippet:
			"Find files by glob pattern (default limit 100, max 200; respects .gitignore)",
		parameters: sample.parameters,

		async execute(
			toolCallId: string,
			rawParams: unknown,
			signal: AbortSignal | undefined,
			onUpdate: unknown,
			ctx: { cwd: string },
		) {
			const { params, reject } = normalizeFindParams(rawParams as FindParams);
			if (reject) {
				throw new Error(reject);
			}

			const inner = getFindTool(ctx.cwd);
			const result = await inner.execute(
				toolCallId,
				params as never,
				signal,
				onUpdate as never,
			);

			const text = getTextFromResult(result);
			if (!text) return result;

			const beforeTokens = estimateTokens(text);
			if (beforeTokens <= MAX_FIND_OUTPUT_TOKENS) return result;

			const { text: capped, truncated } = truncateToTokenBudget(
				text,
				MAX_FIND_OUTPUT_TOKENS,
				FIND_OUTPUT_CAPPED_FOOTER,
			);
			if (!truncated) return result;

			const nonText = (result.content ?? []).filter((c) => c.type !== "text");
			return {
				...result,
				content: [...nonText, { type: "text" as const, text: capped }],
			};
		},
	});
}
