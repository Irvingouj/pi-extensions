import assert from "node:assert/strict";

import {
	DEFAULT_LS_LIMIT,
	MAX_LS_LIMIT,
	normalizeLsParams,
} from "./ls-policy.js";

{
	const base = normalizeLsParams({});
	assert.equal(base.reject, undefined);
	assert.equal(base.params.limit, DEFAULT_LS_LIMIT);
	assert.equal(base.params.path, undefined);
}

{
	const withPath = normalizeLsParams({ path: "src" });
	assert.equal(withPath.params.path, "src");
	assert.equal(withPath.params.limit, DEFAULT_LS_LIMIT);
}

{
	const capped = normalizeLsParams({ path: ".", limit: 5000 });
	assert.equal(capped.params.limit, MAX_LS_LIMIT);
}

{
	const ok = normalizeLsParams({ path: "src/tools", limit: 50 });
	assert.equal(ok.params.limit, 50);
	assert.equal(ok.params.path, "src/tools");
}

{
	const bad = normalizeLsParams({ limit: -1 });
	assert.equal(bad.params.limit, DEFAULT_LS_LIMIT);
}

{
	const trimmed = normalizeLsParams({ path: "  docs  " });
	assert.equal(trimmed.params.path, "docs");
}

console.log("ls-policy.test.ts ok");
