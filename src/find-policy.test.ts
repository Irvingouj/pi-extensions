import assert from "node:assert/strict";

import {
	DEFAULT_FIND_LIMIT,
	MAX_FIND_LIMIT,
	normalizeFindParams,
} from "./find-policy.js";

{
	const missing = normalizeFindParams({});
	assert.ok(missing.reject?.includes("pattern"));
}

{
	const empty = normalizeFindParams({ pattern: "   " });
	assert.ok(empty.reject?.includes("pattern"));
}

{
	const wide = normalizeFindParams({ pattern: "**" });
	assert.ok(wide.reject?.includes("Wide find"), "bare ** should be rejected");
}

{
	const star = normalizeFindParams({ pattern: "*", path: "." });
	assert.ok(star.reject?.includes("Wide find"));
}

{
	const okWidePattern = normalizeFindParams({ pattern: "**/*", path: "src" });
	assert.equal(okWidePattern.reject, undefined);
	assert.equal(okWidePattern.params.limit, DEFAULT_FIND_LIMIT);
	assert.equal(okWidePattern.params.path, "src");
}

{
	const ok = normalizeFindParams({ pattern: "*.ts" });
	assert.equal(ok.reject, undefined);
	assert.equal(ok.params.pattern, "*.ts");
	assert.equal(ok.params.limit, DEFAULT_FIND_LIMIT);
	assert.equal(ok.params.path, undefined);
}

{
	const capped = normalizeFindParams({ pattern: "**/*.ts", path: "src", limit: 9999 });
	assert.equal(capped.reject, undefined);
	assert.equal(capped.params.limit, MAX_FIND_LIMIT);
	assert.equal(capped.params.path, "src");
}

{
	const badLimit = normalizeFindParams({ pattern: "*.md", limit: 0 });
	assert.equal(badLimit.params.limit, DEFAULT_FIND_LIMIT);
}

{
	const trimmed = normalizeFindParams({ pattern: "  **/*.json  ", path: "  packages  " });
	assert.equal(trimmed.params.pattern, "**/*.json");
	assert.equal(trimmed.params.path, "packages");
}

console.log("find-policy.test.ts ok");
