import assert from "node:assert/strict";
import { test } from "node:test";
import { ownerName, parcelId } from "./src/owner.js";

test("step 1 kept", () => assert.equal(parcelId(" a 12 "), "A-12"));
test("step 2 ownerName", () => {
  assert.equal(ownerName({ owners: [{ name: "A", share: 0.25 }, { name: "B", share: 0.75 }] }), "B");
  assert.equal(ownerName({ owners: [] }), null);
});
