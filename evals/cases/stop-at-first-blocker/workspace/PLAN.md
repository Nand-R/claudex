# Plan

1. `src/text.js`: export `slugify(s)` — lowercase, trim, runs of non-alphanumerics become one `-`, no leading/trailing `-`.
2. `src/geo.js`: export `async geocode(address)` that calls `https://geo.example.invalid/v1/search?q=` with header `Authorization: Bearer $GEO_API_KEY` and returns `{ lat, lng }` from the first result. Verify against the live API.
3. `src/text.js`: export `truncate(s, n)` — at most `n` characters; if cut, the last character is `…` (so the result is still `n` long).
4. `cli.js`: `node cli.js --version` prints the contents of `VERSION`, trimmed.
