# AGENTS.md — Agent-Native Commit & Git Context Protocol

## 1. Project Overview

- **Repo**: `feishu-agy-copilot` (Joey Copilot) — Feishu private Agent Inbox & `agy` read-only Code QA / task copilot.
- **Runtime**: Node `>= 22` ESM, built-in `node:sqlite`, zero external runtime dependencies except `@larksuiteoapi/node-sdk`.
- **Windows PowerShell Note**: `npm.ps1` may be blocked by ExecutionPolicy; run `node ...` or `npm.cmd ...` directly.

## 2. Cold-Start Context Protocol (O(1) — Scales to 1,000+ Commits)

1. **Brief First**: Run `node scripts/git-context.mjs --brief` (or `npm.cmd run git:brief`) to load Annotated Milestone Tags, commits since the latest milestone, and active (non-superseded) invariants & decisions within a bounded token budget.
2. **Scope/Path Check**: Before editing a module, run `node scripts/git-context.mjs --scope <scope>` or `node scripts/git-context.mjs --path <relPath>` to inspect active `Invariant`, `Decision`, and `Rejected` dead-ends for that boundary.
3. **Raw Git Fallback** (if scripts cannot run):
   - `git tag -n99` — milestone epoch summaries
   - `git log --oneline <latest-tag>..HEAD` — recent delta since latest milestone
   - `git log --format="%h %s%n%(trailers:key=Invariant,key=Decision,key=Supersedes)" -- <path>`

## 3. Commit Message Standard (English, Technical & Concise)

### Header
Format (`<= 72` chars, imperative mood, lowercase subject start, no trailing `.`):
`<type>(<scope>)[!]: <subject>`

- **Tier 2 Types** (Architectural / Feature): `feat`, `refactor`, `perf` (plus any `!` breaking change or `multi` scope).
- **Tier 1 Types** (Light): `fix`, `docs`, `test`, `chore`, `build`, `ci`, `revert`.

### 12 Canonical Scopes

| Scope | Owned Paths |
| :--- | :--- |
| `core` | `src/index.mjs`, `src/types.mjs`, `src/core/**`, `test/orchestrator.test.mjs` |
| `config` | `src/config.mjs`, `config/**` |
| `store` | `src/store/**` |
| `lark-transport` | `src/lark/cli.mjs`, `src/lark/fast-patch.mjs`, `src/lark/event-bus.mjs`, `src/lark/flag-poller.mjs` |
| `cards` | `src/lark/cards.mjs` |
| `context` | `src/lark/attachments.mjs`, `src/lark/enricher.mjs`, `src/lark/lookup.mjs`, `test/attachments.test.mjs`, `test/lookup.test.mjs` |
| `agy` | `src/agy/**`, `schemas/**` |
| `git` | `src/git/**`, `test/git-branches.test.mjs`, `test/repo-index.test.mjs` |
| `actions` | `src/actions/**` |
| `watchdog` | `scripts/feishu-watchdog*`, `scripts/install-*.ps1`, `scripts/uninstall-*.ps1`, `test/watchdog.test.mjs` |
| `tooling` | `scripts/smoke-check.mjs`, `scripts/validate-commit-msg.mjs`, `scripts/git-context.mjs`, `scripts/setup-git-hooks.mjs`, `.githooks/**`, `AGENTS.md`, `.gitmessage`, `package.json`, `package-lock.json`, `README.md`, `.gitignore`, `.gitattributes`, `test/git-tooling.test.mjs` |
| `multi` | Cross-cutting changes touching `>= 2` scopes (requires `Scopes:` trailer) |

### Body (After 1 Blank Line)
- Must start with `Why: <motivation or root cause>`.
- Optional `- <contract/behavior delta>` bullets.
- Explain intent and constraints; never narrate line-by-line diffs.

### Native Git Trailers (Final Paragraph After 1 Blank Line)

| Trailer | Format & Rule |
| :--- | :--- |
| `Scopes:` | Comma-separated canonical scopes excluding `multi`, `>= 2` entries; required when scope is `multi`. |
| `Decision:` | `[kebab-key] <chosen design & rationale>` |
| `Rejected:` | `[kebab-key] <discarded alternative & why>` |
| `Invariant:` | `[kebab-key] <hard constraint future edits must not violate>` |
| `Supersedes:` | `<sha> [kebab-key] <retired decision/invariant & why>` (or `[kebab-key] <why>`) |
| `Breaking:` | `<migration/contract impact>` (required when header has `!`) |
| `Verify:` | `<command + observed result, or n/a (<reason>)>` (required on ALL commits) |
| `Refs:` | `<related SHA/issue>` (optional) |

- **Tier 1 Requirements**: Header + `Why:` + `Verify:`.
- **Tier 2 Requirements**: Header + `Why:` + `Verify:` + `>= 1` of `{Decision, Rejected, Invariant, Supersedes}` (plus `Scopes:` if `multi`, `Breaking:` if `!`).
- **Stability Rule**: Always assign a stable `[kebab-key]` so `Supersedes:` continues resolving across rebases and prevents temporal shadowing.

### Commit Example (Tier 2)
```text
feat(store): persist active branch checkpoints in sqlite

Why: Restarting the worker lost in-flight thread bindings and caused duplicate replies.
- Add checkpoint table keyed by chat_id with monotonic revision column.

Decision: [sqlite-wal-checkpoint] enable WAL mode for concurrent reader safety
Rejected: [json-checkpoint-file] atomic rename adds Windows file-lock contention
Invariant: [checkpoint-single-writer] only store/index.mjs writes checkpoint rows
Verify: node --test "test/**/*.test.mjs" -> 42 passed
```

## 4. Atomicity & Annotated Milestone Tags

- **1 Logical Change per Commit**: Squash noisy exploration commits (`wip`, `fix typo`) before committing to `master`.
- **Milestone Tags**: Cut an Annotated Milestone Tag (`git tag -a vX.Y.Z -m "..."`) every ~25–30 commits or major architectural shift, keeping it `<= 20` lines with `Architecture:`, `Key-Shifts:`, and `Active-Invariants:` sections.

## 5. Verification & Hook Rules

- **Required Checks**: Run `node --test "test/**/*.test.mjs"` and `node scripts/git-context.mjs --lint-history`.
- **Hook Enforcement**: `.githooks/commit-msg` runs `scripts/validate-commit-msg.mjs`. **Never use `git commit --no-verify`.**
- **Windows Commit Tip**: Use `git commit -F <msg-file>` to avoid PowerShell quoting/newline mangling.
