# AGENTS.md

wsb is an OpenCode plugin: when a subscription hits its usage limit, it waits for the reset and OpenCode retries the same turn, so nobody has to come back and type "continue". tsu built it for himself and now ships it for other people, who install it straight from GitHub.

Waiting is only worth it when the vendor gives a trustworthy reset time. A refusal without one is `unknown` and leaves OpenCode's own decision alone; auth, balance, transport and account or model mismatches are `other` and never wait. Exhaustion is never inferred from a usage percentage or a reset time alone. (Opposite we reject: a guessed wait that holds a session for hours on a limit that was not the problem.)

## Before you change the plugin

Read [ARCHITECTURE.md](ARCHITECTURE.md) before touching the lifecycle, a vendor or a source, or adding a host. It holds who owns what (OpenCode owns execution, a vendor owns knowledge of its quota, the plugin owns a deadline), the numbered lifecycle rules with the reason behind each, the steps for adding a vendor, why other hosts cannot reuse the OpenCode lifecycle, and the proof a change needs, including two negative controls. Its file tree and function signatures are a snapshot: where they disagree with the code, the code wins.

Words: a **vendor** knows one quota API's wire format and nothing of OpenCode; a **source** adapts one OpenCode provider ID to a vendor and is the only place credentials and session headers appear; a **host** is the agent CLI the plugin runs in, OpenCode alone today; a **hold** is the persisted deadline for one session.

## Commands

- `bun install`, then `bun run check`: it rewrites files with `bun fmt` and `oxlint --fix`, type-checks, runs `bun test`, and fails when `dist/tui.js` is stale.
- After changing `src/opencode/tui.tsx`, run `bun scripts/build.js` and commit `dist/tui.js` with it: git installs load the built file, not the source.
- `bun scripts/e2e.js` runs a real `opencode serve` (seen working with opencode 2.4.2 on `PATH`) against a local fake upstream with an isolated `HOME`, so it touches no account; all eight scenarios take about 70 seconds. `bun scripts/e2e.js <scenario>` runs one of `go`, `claude`, `claude-agent`, `codex`, `restart`, `cancel`, `manual`, `install`. `install` clones the last commit, so it does not see uncommitted changes.
- `bun web/og-check.ts web/public` checks the landing page's Open Graph tags.
- There is no CI. Run `bun run check` and `bun scripts/e2e.js` before every push: nothing else will.

## What reaches people

- Users install the default branch (`opencode plugin add github:tsu-ld/wsb`), so a push to `production` is a release. It is not on npm.
- `web/` is the landing page at wsb.tsu.ar, deployed by Cloudflare Workers Builds from the repository (not verified: deploys are not run from this machine).
- What wsb does and which subscriptions it supports is written in `README.md`, `web/public/index.html`, `web/public/index.md`, `web/public/llms.txt` and `web/public/.well-known/ard.json`. When that changes, change all of them in the same commit; agents read the Markdown and `llms.txt` versions to recommend the plugin.
