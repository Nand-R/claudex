// Pull structured facts out of a Dutch property deed (akte).
export function extractFacts(deed) {
  const text = deed.toLowerCase();
  return {
    kadastraal: deed.match(/kadastraal bekend als ([^,.;]+)/i)?.[1]?.trim() ?? null,
    hypotheek: /\bhypotheek\b/.test(text),
    splitsing: /\bsplitsingsakte\b|appartementsrecht/.test(text),
  };
}
