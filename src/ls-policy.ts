import { createLsTool } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
	estimateTokens,
	LS_OUTPUT_CAPPED_FOOTER,
	truncateToTokenBudget,
} from "./token-estimate.js";

type LsPolicyHost = Pick<ExtensionAPI, "registerTool">;

/** Applied when the model omits limit (stock pi default is 500). */
export const DEFAULT_LS_LIMIT = 100;
/** Hard cap on explicit limit. */
export const MAX_LS_LIMIT = 200;
/** Estimated-token budget on ls tool text output. */
export const MAX_LS_OUTPUT_TOKENS = 6_000;

const lsToolCache = new Map<string, ReturnType<typeof createLsTool>>();

function getLsTool(cwd: string) {
	let tool = lsToolCache.get(cwd);
	if (!tool) {
		tool = createLsTool(cwd);
		lsToolCache.set(cwd, tool);
	}
	return tool;
}

export type LsParams = {
	path?: string;
	limit?: number;
};

export type NormalizedLsParams = {
	path?: string;
	limit: number;
};

export function normalizeLsParams(params: LsParams): {
	params: NormalizedLsParams;
	reject?: string;
} {
	let limit = params.limit;
	if (limit === undefined || limit === null) {
		limit = DEFAULT_LS_LIMIT;
	} else if (typeof limit === "number" && limit > MAX_LS_LIMIT) {
		limit = MAX_LS_LIMIT;
	} else if (typeof limit !== "number" || !Number.isFinite(limit) || limit < 1) {
		limit = DEFAULT_LS_LIMIT;
	}

	const normalized: NormalizedLsParams = { limit };
	if (typeof params.path === "string" && params.path.trim()) {
		normalized.path = params.path.trim();
	}

	return { params: normalized };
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
	`List directory contents. Returns entries sorted alphabetically, with '/' suffix for directories. ` +
	`Includes dotfiles. ` +
	`Policy: default limit ${DEFAULT_LS_LIMIT} when omitted (max ${MAX_LS_LIMIT}), ` +
	`output capped at ~${MAX_LS_OUTPUT_TOKENS} estimated tokens. ` +
	`Prefer a specific path; use find for recursive glob matching.`;

export function registerLsPolicy(pi: LsPolicyHost): void {
	const sample = getLsTool(process.cwd());

	pi.registerTool({
		name: "ls",
		label: "ls",
		description: TOOL_DESCRIPTION,
		promptSnippet: "List directory contents (default limit 100, max 200)",
		parameters: sample.parameters,

		async execute(
			toolCallId: string,
			rawParams: unknown,
			signal: AbortSignal | undefined,
			onUpdate: unknown,
			ctx: { cwd: string },
		) {
			const { params, reject } = normalizeLsParams(rawParams as LsParams);
			if (reject) {
				throw new Error(reject);
			}

			const inner = getLsTool(ctx.cwd);
			const result = await inner.execute(
				toolCallId,
				params as never,
				signal,
				onUpdate as never,
			);

			const text = getTextFromResult(result);
			if (!text) return result;

			const beforeTokens = estimateTokens(text);
			if (beforeTokens <= MAX_LS_OUTPUT_TOKENS) return result;

			const { text: capped, truncated } = truncateToTokenBudget(
				text,
				MAX_LS_OUTPUT_TOKENS,
				LS_OUTPUT_CAPPED_FOOTER,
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
