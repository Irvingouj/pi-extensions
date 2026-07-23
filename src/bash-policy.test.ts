import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import {
	BASH_OUTPUT_CAPPED_FOOTER_SNIPPET,
	DEFAULT_BASH_TIMEOUT_SECONDS,
	MAX_BASH_INLINE_BYTES,
	MAX_BASH_INLINE_LINES,
	MAX_READ_LOG_LINES,
	bashLogTempRoot,
	capBashOutput,
	normalizeBashLogParams,
	normalizeBashParams,
	persistBashLog,
	readMostRecentBashLog,
	rememberBashLog,
	tailByLinesAndBytes,
	tailToTokenBudget,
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
	assert.ok(
		msAlias.params.timeout !== undefined && msAlias.params.timeout <= 600,
		"absurd timeouts should be clamped",
	);
}

// ── tailByLinesAndBytes: keeps end, drops head ───────────────────────

{
	const text = Array.from({ length: 20 }, (_, i) => `L${i}`).join("\n");
	const t = tailByLinesAndBytes(text, 5, 10_000);
	assert.equal(t.truncated, true);
	assert.equal(t.text, "L15\nL16\nL17\nL18\nL19");
	assert.equal(t.omittedLines, 15);
	assert.ok(!t.text.includes("L0"));
	assert.ok(t.text.includes("L19"));
}

{
	const small = tailByLinesAndBytes("a\nb\n", 10, 1000);
	assert.equal(small.truncated, false);
	assert.equal(small.text, "a\nb\n");
}

// ── tailToTokenBudget: end of string ─────────────────────────────────

{
	const long = "HEAD-" + "x".repeat(10_000) + "-TAIL";
	const t = tailToTokenBudget(long, 50);
	assert.ok(t.includes("TAIL") || t.endsWith("TAIL") || t.includes("x"), "keeps end");
	assert.ok(!t.startsWith("HEAD-"), "drops head");
}

// ── persistBashLog under OS temp ─────────────────────────────────────

{
	assert.equal(bashLogTempRoot(), tmpdir());
	const path = await persistBashLog("full-log-body\n");
	assert.ok(resolve(path).startsWith(resolve(tmpdir())), `log under tmpdir: ${path}`);
	assert.equal(await readFile(path, "utf8"), "full-log-body\n");
	await rm(path, { force: true });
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

// ── capBashOutput: large → temp log + tail only ──────────────────────

{
	const lines = Array.from({ length: 500 }, (_, i) => `line-${i}-xxxxxxxx`).join("\n");
	const result = await capBashOutput({
		text: lines,
		fullOutputPath: undefined,
	});
	assert.equal(result.truncated, true);
	assert.ok(result.fullOutputPath, "should persist full output");
	assert.ok(
		resolve(result.fullOutputPath!).startsWith(resolve(tmpdir())),
		`full log under OS temp: ${result.fullOutputPath}`,
	);
	assert.ok(result.text.includes("line-499"), "tail keeps end");
	assert.ok(!result.text.includes("line-0-"), "head dropped from inline");
	assert.ok(result.text.includes("tail") || result.text.includes("last"), "footer says tail/last");
	assert.ok(!result.text.includes(result.fullOutputPath!), "footer does not make the model transcribe a path");
	assert.ok(
		result.text.includes("bash_log({ offset: 1, limit: 200 })"),
		"footer gives a path-free log reader call",
	);
	assert.ok(
		result.text.toLowerCase().includes("read") || result.text.includes(BASH_OUTPUT_CAPPED_FOOTER_SNIPPET),
		"footer guides read tool",
	);
	const onDisk = await readFile(result.fullOutputPath!, "utf8");
	assert.equal(onDisk, lines, "disk has full log, not just tail");
	const inlineLines = result.text.split("\n").filter((l) => l.startsWith("line-"));
	assert.ok(inlineLines.length <= MAX_BASH_INLINE_LINES, `inline lines ${inlineLines.length}`);
	assert.ok(
		Buffer.byteLength(result.text, "utf8") <= MAX_BASH_INLINE_BYTES + 2500,
		"inline roughly within budget (+footer)",
	);
	await rm(result.fullOutputPath!, { force: true });
}

// ── capBashOutput: reuse existing path under temp ────────────────────

{
	const { writeFile, mkdtemp } = await import("node:fs/promises");
	const { join } = await import("node:path");
	const dir = await mkdtemp(join(tmpdir(), "pi-bash-existing-"));
	const existing = join(dir, "out.log");
	const body = Array.from({ length: 400 }, (_, i) => `x-${i}`).join("\n");
	await writeFile(existing, body);
	const result = await capBashOutput({
		text: body.split("\n").slice(-50).join("\n"), // inline only has partial tail
		fullOutputPath: existing,
	});
	assert.equal(result.truncated, true);
	assert.equal(result.fullOutputPath, existing);
	assert.ok(result.text.includes("x-399"), "tails from full file on disk");
	assert.ok(!result.text.includes("x-0\n") && !result.text.startsWith("x-0"), "not head");
	const disk = await readFile(existing, "utf8");
	assert.equal(disk, body);
}

// ── bash_log: latest persisted log, no path argument ─────────────────

{
	const path = await persistBashLog("one\ntwo\nthree\nfour\n");
	rememberBashLog(path);
	const page = await readMostRecentBashLog({ offset: 2, limit: 2 });
	assert.ok(page.startsWith("two\nthree"));
	assert.ok(page.includes("Showing lines 2-3 of 4"));
	assert.ok(page.includes("offset=4"));
	const normalized = normalizeBashLogParams({ offset: 4, limit: MAX_READ_LOG_LINES + 1 });
	assert.equal(normalized.reject, undefined);
	assert.equal(normalized.params.limit, MAX_READ_LOG_LINES);
	rememberBashLog(undefined);
	await rm(path, { force: true });
}

// ── budgets are finite ───────────────────────────────────────────────

assert.ok(MAX_BASH_INLINE_LINES > 0 && MAX_BASH_INLINE_LINES < 2000);
assert.ok(MAX_BASH_INLINE_BYTES > 0 && MAX_BASH_INLINE_BYTES < 50 * 1024);

console.log("bash-policy.test.ts ok");
