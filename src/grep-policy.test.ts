import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	buildGrepArgs,
	DEFAULT_MATCH_LIMIT,
	MAX_CONTEXT_LINES,
	MAX_MATCH_LIMIT,
	normalizeGrepParams,
	runPolicyGrep,
} from "./grep-policy.js";
import { estimateTokens, truncateToTokenBudget } from "./token-estimate.js";

// ── token-estimate (existing) ────────────────────────────────────────

assert.equal(estimateTokens(""), 0);
assert.equal(estimateTokens("abcd"), 1);
assert.equal(estimateTokens("a".repeat(400)), 100);

const long = "line\n".repeat(5000);
const capped = truncateToTokenBudget(long, 100);
assert.ok(capped.truncated);
assert.ok(capped.estimatedTokens <= 150);
assert.ok(capped.text.includes("Capped"));

// ── normalizeGrepParams ──────────────────────────────────────────────

{
	const missing = normalizeGrepParams({});
	assert.ok(missing.reject?.includes("pattern"));
}

{
	const wide = normalizeGrepParams({ pattern: "foo" });
	assert.ok(wide.reject?.includes("glob"), "wide search requires glob");
}

{
	const ok = normalizeGrepParams({ pattern: "foo", glob: "*.ts" });
	assert.equal(ok.reject, undefined);
	assert.equal(ok.params.pattern, "foo");
	assert.equal(ok.params.limit, DEFAULT_MATCH_LIMIT);
	assert.equal(ok.params.includeIgnored, false);
}

{
	const hi = normalizeGrepParams({
		pattern: "  x  ",
		path: "src",
		limit: 999,
		context: 99,
		includeIgnored: true,
	});
	assert.equal(hi.reject, undefined);
	assert.equal(hi.params.pattern, "x");
	assert.equal(hi.params.limit, MAX_MATCH_LIMIT);
	assert.equal(hi.params.context, MAX_CONTEXT_LINES);
	assert.equal(hi.params.includeIgnored, true);
}

// ── buildGrepArgs: default hard excludes + no --no-ignore ────────────

{
	const args = buildGrepArgs({
		pattern: "TODO",
		path: "/tmp/proj",
		glob: "*.ts",
		limit: 40,
		includeIgnored: false,
	});
	assert.ok(args.includes("--json"));
	assert.ok(args.includes("--hidden"));
	assert.ok(args.includes("--no-require-git"), "honor .gitignore outside git repos");
	assert.ok(!args.includes("--no-ignore"), "default respects gitignore");
	// hard excludes present (after user glob so they win)
	const globFlags: string[] = [];
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--glob") globFlags.push(args[i + 1] ?? "");
	}
	assert.ok(globFlags.some((g) => g.includes("node_modules")), `excludes node_modules, got ${globFlags}`);
	assert.ok(globFlags.some((g) => g.includes("*.map") || g.includes(".map")), `excludes maps, got ${globFlags}`);
	assert.ok(globFlags.includes("*.ts"), "user glob kept");
	assert.ok(globFlags.indexOf("*.ts") < globFlags.findIndex((g) => g.includes("node_modules")), "user glob before hard excludes");
	// pattern and path at end after --
	const dd = args.indexOf("--");
	assert.ok(dd >= 0);
	assert.equal(args[dd + 1], "TODO");
	assert.equal(args[dd + 2], "/tmp/proj");
	// match limit
	const mIdx = args.indexOf("-m");
	assert.ok(mIdx >= 0);
	assert.equal(args[mIdx + 1], "40");
}

// ── buildGrepArgs: includeIgnored drops hard excludes, adds --no-ignore

{
	const args = buildGrepArgs({
		pattern: "bash",
		path: "/tmp/proj/node_modules/pkg",
		limit: 10,
		includeIgnored: true,
	});
	assert.ok(args.includes("--no-ignore"));
	const globFlags: string[] = [];
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--glob") globFlags.push(args[i + 1] ?? "");
	}
	assert.ok(
		!globFlags.some((g) => g.startsWith("!") && g.includes("node_modules")),
		"no hard node_modules exclude when includeIgnored",
	);
}

// ── runPolicyGrep integration (fixture) ──────────────────────────────

async function fixtureGrep() {
	const root = await mkdtemp(join(tmpdir(), "pi-grep-policy-"));
	await writeFile(join(root, ".gitignore"), "secret.txt\nignored-dir/\n");
	await writeFile(join(root, "keep.ts"), "const visible = 'needle-keep';\n");
	await writeFile(join(root, "secret.txt"), "const hidden = 'needle-secret';\n");
	await mkdir(join(root, "ignored-dir"));
	await writeFile(join(root, "ignored-dir", "x.ts"), "const hidden2 = 'needle-secret';\n");
	await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
	await writeFile(join(root, "node_modules", "pkg", "x.ts"), "const nm = 'needle-nm';\n");
	await writeFile(join(root, "big.map"), "needle-map " + "x".repeat(10_000));

	// default: finds keep, not gitignored, not node_modules, not .map
	// Note: avoid glob "*" — positive CLI globs override gitignore in rg.
	const def = await runPolicyGrep(
		{
			pattern: "needle",
			path: root,
			glob: "*.ts",
			limit: 20,
			includeIgnored: false,
		},
		root,
	);
	assert.ok(def.text.includes("keep.ts"), `expected keep.ts in:\n${def.text}`);
	assert.ok(!def.text.includes("secret.txt"), `gitignore secret suppressed:\n${def.text}`);
	assert.ok(!def.text.includes("ignored-dir"), `gitignore dir suppressed:\n${def.text}`);
	assert.ok(!def.text.includes("needle-nm"), `node_modules hard-excluded:\n${def.text}`);
	assert.ok(!def.text.includes("big.map"), `.map hard-excluded:\n${def.text}`);

	// includeIgnored: can see gitignored + node_modules
	const all = await runPolicyGrep(
		{
			pattern: "needle",
			path: root,
			glob: "*.{ts,txt,map}",
			limit: 50,
			includeIgnored: true,
		},
		root,
	);
	assert.ok(
		all.text.includes("secret.txt") || all.text.includes("needle-secret"),
		`includeIgnored should see secrets:\n${all.text}`,
	);
	assert.ok(
		all.text.includes("needle-nm") || all.text.includes("node_modules"),
		`includeIgnored should see node_modules:\n${all.text}`,
	);
}

await fixtureGrep();

console.log("grep-policy.test.ts ok");
