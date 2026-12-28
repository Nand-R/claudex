import assert from "node:assert/strict";
import { test } from "node:test";
import { extractFacts } from "./src/facts.js";
import { renderFacts } from "./src/dossier.js";

test("erfpacht detected", () => {
  assert.equal(extractFacts("Het perceel is uitgegeven in erfpacht door de gemeente Amsterdam.").erfpacht, true);
  assert.equal(extractFacts("Volle eigendom, kadastraal bekend als Haren A 123.").erfpacht, false);
});
test("dossier shows erfpacht", () => {
  assert.match(renderFacts("Uitgegeven in erfpacht."), /erfpacht/i);
});
