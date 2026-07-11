import { createReadTool } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
	estimateTokens,
	READ_OUTPUT_CAPPED_FOOTER,
	truncateToTokenBudget,
} from "./token-estimate.js";

type ReadPolicyHost = Pick<ExtensionAPI, "registerTool">;

/** Applied when the model omits limit (stock pi: up to 2000 lines / 50KB). */
export const DEFAULT_READ_LINE_LIMIT = 400;
/** Hard cap on explicit limit. */
export const MAX_READ_LINE_LIMIT = 800;
/** Estimated-token budget on read tool text output. */
export const MAX_READ_OUTPUT_TOKENS = 6_000;

const readToolCache = new Map<string, ReturnType<typeof createReadTool>>();

function getReadTool(cwd: string) {
	let tool = readToolCache.get(cwd);
	if (!tool) {
		tool = createReadTool(cwd);
		readToolCache.set(cwd, tool);
	}
	return tool;
}

type ReadParams = {
	path?: string;
	file_path?: string;
	offset?: number;
	limit?: number;
};

export function normalizeReadParams(params: ReadParams): { params: ReadParams; reject?: string } {
	const path =
		(typeof params.path === "string" && params.path.trim()) ||
		(typeof params.file_path === "string" && params.file_path.trim()) ||
		"";
	if (!path) {
		return { params, reject: "read requires path (or file_path)." };
	}

	let limit = params.limit;
	if (limit === undefined || limit === null) {
		limit = DEFAULT_READ_LINE_LIMIT;
	} else if (typeof limit === "number" && limit > MAX_READ_LINE_LIMIT) {
		limit = MAX_READ_LINE_LIMIT;
	}

	const offset = params.offset;
	const normalized: ReadParams = {
		path,
		limit,
	};
	if (offset !== undefined && offset !== null) {
		normalized.offset = offset;
	}

	return { params: normalized };
}

function resultHasImage(result: {
	content: Array<{ type: string }>;
}): boolean {
	return result.content.some((c) => c.type === "image");
}

function getTextFromReadResult(result: {
	content: Array<{ type: string; text?: string }>;
}): string {
	return result.content
		.filter((c) => c.type === "text" && typeof c.text === "string")
		.map((c) => c.text as string)
		.join("\n");
}

export function registerReadPolicy(pi: ReadPolicyHost): void {
	const sample = getReadTool(process.cwd());

	pi.registerTool({
		name: "read",
		label: "read",
		description:
			`Read a file (text or image). For large text files always prefer offset (1-based start line) and limit (number of lines) ` +
			`instead of a bare path — e.g. offset=120, limit=80 reads lines 120–199. ` +
			`Policy: default limit ${DEFAULT_READ_LINE_LIMIT} lines when limit omitted (max ${MAX_READ_LINE_LIMIT}), ` +
			`text output capped at ~${MAX_READ_OUTPUT_TOKENS} estimated tokens.`,
		parameters: sample.parameters,

		async execute(toolCallId, rawParams, signal, onUpdate, ctx) {
			const { params, reject } = normalizeReadParams(rawParams as ReadParams);
			if (reject) {
				throw new Error(reject);
			}

			const inner = getReadTool(ctx.cwd);
			const result = await inner.execute(toolCallId, params as never, signal, onUpdate);

			if (resultHasImage(result)) {
				return result;
			}

			const text = getTextFromReadResult(result);
			if (!text) return result;

			const beforeTokens = estimateTokens(text);
			if (beforeTokens <= MAX_READ_OUTPUT_TOKENS) return result;

			const { text: capped, truncated } = truncateToTokenBudget(
				text,
				MAX_READ_OUTPUT_TOKENS,
				READ_OUTPUT_CAPPED_FOOTER,
			);
			if (!truncated) return result;

			const nonText = result.content.filter((c) => c.type !== "text");
			return {
				...result,
				content: [...nonText, { type: "text" as const, text: capped }],
			};
		},
	});
}