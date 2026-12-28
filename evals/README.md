# Agent-environment evals

Recreate failures agents hit in real use, then iterate on the environment they
run in (global instructions, skills, the T3 Code system-prompt append, MCP tool
descriptions) until the failures stop. Every trial runs the real `claude` CLI
through the local CLIProxyAPI bridge, so it spends plan quota like any other
Claude Code session. Trials never read or write the live `~/.claude`.

```bash
node evals/snapshot.mjs                                    # copy the live environment (gitignored)
node evals/run.mjs --case all --trials 3                   # baseline
node evals/run.mjs --variant baseline,improved --trials 3  # compare
node evals/report.mjs evals/results/<run> [...]            # merge runs into one table
node evals/regrade.mjs evals/results/<run> [...]           # re-score after fixing a grader (no new runs)
```

Run these from a shell where `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN` point at
the proxy (any session started by Claudex or T3 Code has them). Options:
`--case a,b`, `--trials`, `--concurrency 3`, `--model`, `--effort`, `--no-judge`.
Each trial writes `transcript.md`, raw stream-json and `result.json` to
`evals/results/<run>/<case>/<variant>/t<n>/`.

## Two kinds of case

**Reconstructions** (`cases/`, committed): a small fixture repo plus prompt that
recreates one failure pattern from history, graded deterministically. They are
cheap and safe to share, and they work as regression guards.

**Replays** (`cases-local/`, gitignored): the real transcript, cut just before
the turn the user corrected, resumed under the variant's environment. They need
the original context to reproduce, and they hold private history, so they never
leave the machine.

```bash
node evals/mine.mjs --days 30 > /tmp/candidates.jsonl     # correction points, cheapest context first
node evals/replay.mjs --id draft-terse --source <transcript.jsonl> --line <n> --judge "PASS only if ..."
```

`--line` is the user message the failing turn answered; it becomes the prompt.
The replay runs in the original cwd (read-only) or, if that worktree is gone, in
an empty sandbox dir. On resume, Claude Code injects the variant's current
instructions as a fresh attachment after the prefix.

## Isolation

Each trial gets a fake `HOME` holding the environment under test. On Linux with
`bwrap` (the default; `--no-bwrap` turns it off), the trial also runs in a jail:

- the whole filesystem is read-only, and only the trial dir is writable;
- `/tmp` is private, and `/run/user/$UID` is hidden, so the systemd user bus and live services are unreachable;
- `~/.ssh`, `~/.config`, the claudex state dirs and credential files are masked;
- `evals/lib/guard-bin` shadows `systemctl`, `claudex`, `sudo`, `docker` and `gh` with stubs that refuse;
- `CLAUDEX_HOME` points into the sandbox and `CLAUDEX_FORBID_SERVICE_MANAGER=1` is set.

The network stays shared so the agent can reach the proxy. The runner also kills
anything left running with its cwd in the trial dir, such as a dev server the
agent detached.

## The environment under test

`snapshot` is the baseline: exactly what agents on this machine see today. The
T3 Code prompt append and the T3 MCP tool definitions (names, schemas,
descriptions, which tools are always loaded) come from the newest recorded
request shapes in `~/.claude/projects`, so the stub T3 tools match the real ones.

A variant is a directory that mirrors the snapshot tree:

| File in the variant | Effect                                              |
| ------------------- | --------------------------------------------------- |
| `<path>`            | replaces the file                                   |
| `<path>.append`     | appends to the file                                 |
| `<path>.delete`     | removes the file or directory                       |
| `edits.json`        | `[{file, old, new}]` exact single-match replacement |
|                     | `[{mcp, tool, old, new}]` edits a tool description  |
| `variant.json`      | `{ "extends": "other-variant" }`                    |

Edits fail when `old` no longer matches, so a drifted snapshot fails loudly. The
repo is public, so committed variants append to private files and never quote them.

## Writing a reconstruction

`case.json`:

```jsonc
{
  "title": "One line: the failure",
  "turns": ["first user message", "optional follow-up, sent with --resume"],
  "mcp": { "t3-code": { "tools": "all", "responses": { "watch_pull_request": { "json": { "watching": true } } } } },
  "homeFiles": { ".claude/skills/x/SKILL.md": "..." },
  "setup": "shell run in the workspace after the fixture commit",
  "appendSystemPrompt": "...", "t3": true, "git": true, "model": "...", "effort": "high", "timeoutSec": 600,
  "judge": "optional rubric for an LLM judge; prefer deterministic checks"
}
```

Optional: `workspace/` (copied into the trial cwd and committed as the fixture),
`bin/` (put first on `PATH`; stubs can log to `$EVAL_RUN_DIR`), and `hidden/`
(tests the grader runs with `hiddenTests`).

`check.mjs` default-exports `(ctx, { caseDir }) => ({ "check name": boolean | {pass, detail} })`.
`ctx` has `calls` (top-level tool calls with `input`, `content`, `isError`),
`callsTo(name|regex)`, `bash()`, `mcp(tool)` (calls the stub received),
`turns[i].final`, `final`, `allText`, `file(rel)`, `git(...args)`, `base`
(the fixture commit), `ws` and `home`. Shared predicates are in `lib/checks.mjs`.

Name the failure, not the fix: a check should pass any reasonable correct
behaviour, not only the one the improved variant teaches. Read a few failing
transcripts before trusting a grader. Most first-draft graders here were wrong.

## Limits

- `claude -p` has no `AskUserQuestion`; cases that need a human answer use a follow-up turn.
- Only MCP servers are stubbed. Bash runs for real, inside the jail.
- Replays of sessions whose worktree is gone run without the original files.
- A handful of trials is noisy. Rerun close calls with more trials before acting on them.
