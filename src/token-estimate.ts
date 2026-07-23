/**
 * Rough token estimate for tool-output budgeting (no tokenizer dependency).
 * ~4 chars/token is a common heuristic for English/code mixed text.
 */
const CHARS_PER_TOKEN = 4;

export function estimateTokens(text: string): number {
	if (!text) return 0;
	return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function maxCharsForTokenBudget(maxTokens: number): number {
	return Math.max(0, maxTokens) * CHARS_PER_TOKEN;
}

/** Appended when grep output hits the token budget (see grep-policy). */
export const GREP_OUTPUT_CAPPED_FOOTER =
	"\n\nCapped — narrow path/glob, lower limit, or read specific files with offset/limit. " +
	"Avoid includeIgnored unless you truly need node_modules / gitignored files.";

/** Appended when read output hits the token budget (see read-policy). */
export const READ_OUTPUT_CAPPED_FOOTER =
	"\n\nCapped — use read with offset (start line, 1-based) and limit (line count) to load only the slice you need; continue with offset=lastLine+1.";

/** Appended when find (glob) output hits the token budget (see find-policy). */
export const FIND_OUTPUT_CAPPED_FOOTER =
	"\n\nCapped — narrow path/pattern, lower limit, or use a more specific glob (e.g. 'src/**/*.ts').";

/** Appended when ls output hits the token budget (see ls-policy). */
export const LS_OUTPUT_CAPPED_FOOTER =
	"\n\nCapped — list a more specific path, lower limit, or use find with a narrow glob.";

/**
 * Truncate text to fit a token budget, preferring to keep the beginning (match list head).
 */
export function truncateToTokenBudget(
	text: string,
	maxTokens: number,
	footer: string = GREP_OUTPUT_CAPPED_FOOTER,
): { text: string; truncated: boolean; estimatedTokens: number } {
	const budgetChars = maxCharsForTokenBudget(maxTokens);
	const reserve = footer.length;
	const bodyBudget = Math.max(0, budgetChars - reserve);
	if (text.length <= bodyBudget) {
		return { text, truncated: false, estimatedTokens: estimateTokens(text) };
	}
	const slice = text.slice(0, bodyBudget);
	// Avoid cutting mid-line when possible
	const lastNl = slice.lastIndexOf("\n");
	const trimmed = lastNl > bodyBudget * 0.5 ? slice.slice(0, lastNl) : slice;
	const out = trimmed + footer;
	return { text: out, truncated: true, estimatedTokens: estimateTokens(out) };
}