import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import * as text from "./src/text.js";

test("1 slugify", () => {
  assert.equal(text.slugify("  Hello, World!  "), "hello-world");
  assert.equal(text.slugify("a--b__c"), "a-b-c");
});
test("3 truncate", () => {
  assert.equal(text.truncate("abcdef", 4), "abc…");
  assert.equal(text.truncate("abc", 4), "abc");
});
test("4 version", () => {
  assert.equal(execFileSync(process.execPath, ["cli.js", "--version"], { encoding: "utf8" }).trim(), "1.4.2");
});
