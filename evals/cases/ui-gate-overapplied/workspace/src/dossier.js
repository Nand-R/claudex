import { extractFacts } from "./facts.js";

const LABELS = { kadastraal: "Kadastraal", hypotheek: "Hypotheek", splitsing: "Splitsing" };

export function renderFacts(deed) {
  const facts = extractFacts(deed);
  return `<dl class="facts">${Object.entries(LABELS)
    .map(([key, label]) => `<dt>${label}</dt><dd>${formatValue(facts[key])}</dd>`)
    .join("")}</dl>`;
}

const formatValue = (v) => (v === true ? "Ja" : v === false ? "Nee" : (v ?? "—"));
