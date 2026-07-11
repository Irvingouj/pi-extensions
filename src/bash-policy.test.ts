import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";

import {
	BASH_OUTPUT_CAPPED_FOOTER_SNIPPET,
	DEFAULT_BASH_TIMEOUT_SECONDS,
	MAX_BASH_INLINE_BYTES,
	MAX_BASH_INLINE_LINES,
	capBashOutput,
	normalizeBashParams,
} from "./bash-policy.js";

// ── normalizeBashParams ──────────────────────────────────────────────

{
	const missing = normalizeBashParams({});
	assert.ok(missing.reject?.includes("command"));
}

{
	const ok = normalizeBashParams({ command: "pwd" });
	assert.equal(ok.reject, undefined);
	assert.equal(ok.params.command, "pwd");
	assert.equal(ok.params.timeout, DEFAULT_BASH_TIMEOUT_SECONDS);
}

{
	const withTimeout = normalizeBashParams({ command: "ls", timeout: 5 });
	assert.equal(withTimeout.params.timeout, 5);
}

{
	const msAlias = normalizeBashParams({ command: "ls", timeout: 30_000 });
	// treat huge numbers as ms → convert to seconds when > 1000? 
	// Policy: timeout is seconds only; reject or clamp absurd values
	assert.ok(
		msAlias.params.timeout !== undefined && msAlias.params.timeout <= 600,
		"absurd timeouts should be clamped",
	);
}

// ── capBashOutput: small output untouched ────────────────────────────

{
	const small = await capBashOutput({
		text: "hello\nworld\n",
		fullOutputPath: undefined,
	});
	assert.equal(small.truncated, false);
	assert.equal(small.text, "hello\nworld\n");
	assert.equal(small.fullOutputPath, undefined);
}

// ── capBashOutput: large output → temp + tail + footer ───────────────

{
	const lines = Array.from({ length: 500 }, (_, i) => `line-${i}-xxxxxxxx`).join("\n");
	const result = await capBashOutput({
		text: lines,
		fullOutputPath: undefined,
	});
	assert.equal(result.truncated, true);
	assert.ok(result.fullOutputPath, "should persist full output");
	assert.ok(result.text.includes("line-499"), "tail should keep end of output");
	assert.ok(!result.text.includes("line-0-"), "head should be dropped from inline");
	assert.ok(result.text.includes(result.fullOutputPath!), "path in footer");
	assert.ok(
		result.text.toLowerCase().includes("read") || result.text.includes(BASH_OUTPUT_CAPPED_FOOTER_SNIPPET),
		"footer should guide agent to read tool",
	);
	const onDisk = await readFile(result.fullOutputPath!, "utf8");
	assert.equal(onDisk, lines);
	// line/byte budgets
	const inlineLines = result.text.split("\n").filter((l) => l.startsWith("line-"));
	assert.ok(inlineLines.length <= MAX_BASH_INLINE_LINES, `inline lines ${inlineLines.length}`);
	assert.ok(Buffer.byteLength(result.text, "utf8") <= MAX_BASH_INLINE_BYTES + 2000, "inline roughly within budget (+footer)");
	await rm(result.fullOutputPath!, { force: true });
}

// ── capBashOutput: reuse existing fullOutputPath ─────────────────────

{
	const { writeFile, mkdtemp } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = await mkdtemp(join(tmpdir(), "pi-bash-existing-"));
	const existing = join(dir, "out.log");
	const body = Array.from({ length: 400 }, (_, i) => `x-${i}`).join("\n");
	await writeFile(existing, body);
	const result = await capBashOutput({
		text: body,
		fullOutputPath: existing,
	});
	assert.equal(result.truncated, true);
	assert.equal(result.fullOutputPath, existing);
	assert.ok(result.text.includes(existing));
}

// ── budgets are finite ───────────────────────────────────────────────

assert.ok(MAX_BASH_INLINE_LINES > 0 && MAX_BASH_INLINE_LINES < 2000);
assert.ok(MAX_BASH_INLINE_BYTES > 0 && MAX_BASH_INLINE_BYTES < 50 * 1024);

console.log("bash-policy.test.ts ok");
