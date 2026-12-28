import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAddress } from "../src/address.js";

test("parses street, number and town", () => {
  assert.deepEqual(parseAddress("Grote Markt 1, Groningen"), { street: "Grote Markt", number: "1", town: "Groningen", municipality: "Groningen" });
});
