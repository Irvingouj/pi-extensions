import assert from "node:assert/strict";
import { normalizeReadParams } from "./read-policy.js";

const base = normalizeReadParams({ path: "a.ts" });
assert.equal(base.params.limit, 400);
assert.equal(base.params.offset, undefined);

const withOffset = normalizeReadParams({ path: "a.ts", offset: 50 });
assert.equal(withOffset.params.limit, 400);
assert.equal(withOffset.params.offset, 50);

const capped = normalizeReadParams({ path: "a.ts", limit: 5000 });
assert.equal(capped.params.limit, 800);

const range = normalizeReadParams({ path: "a.ts", offset: 10, limit: 20 });
assert.equal(range.params.limit, 20);
assert.equal(range.params.offset, 10);

console.log("read-policy.test.ts ok");