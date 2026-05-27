# Terminal Parity Notes

TeleCodex runs Codex through Telegram, a Node.js process, systemd, and the Codex SDK. That is close to a terminal workflow, but it is not identical to an interactive Codex CLI session.

## Main Gaps

- systemd does not load the user's interactive shell startup files by default.
- `PATH` can differ from the terminal, so `node`, `pnpm`, `git`, `codex`, or language tools may be missing.
- Git credential helpers and `SSH_AUTH_SOCK` may be unavailable.
- Package manager commands can fail when the service user sees a different environment.
- The current Codex SDK does not expose approval request/response hooks for Telegram inline approval.

## Implemented Diagnostics

Use `/doctor` in Telegram to inspect the service runtime:

- current user, cwd, workspace, HOME, SHELL, and PATH preview
- `node`, `pnpm`, `corepack`, `git`, and `codex` availability
- project indicators such as `package.json`, `pnpm-lock.yaml`, and `node_modules`
- Git worktree status, credential helper summary, and SSH agent presence
- secret environment variable presence without printing secret values
- Codex SDK approval bridge feasibility

Use `/locks` in Telegram to inspect runtime locks:

- Git index lock resolved through `git rev-parse --git-path index.lock`
- TeleCodex service update lock under `.telecodex/service-update.lock`
- lock age and service update metadata when available

No lock is removed automatically. A future cleanup command should require explicit confirmation and process checks.

## Approval Bridge Feasibility

The installed `@openai/codex-sdk@0.133.0` exposes these stream events:

- `thread.started`
- `turn.started`
- `item.started`
- `item.updated`
- `item.completed`
- `turn.completed`
- `turn.failed`
- `error`

The SDK `TurnOptions` type exposes only `outputSchema` and `signal`. There is no approval request event, approval response callback, or resume hook in the public TypeScript surface.

Because of that, Telegram inline approval is currently unsupported. For unattended service operation, use non-interactive approval policy settings and explicit launch profiles instead of expecting Telegram to answer Codex approval prompts.

## Practical Recommendation

For terminal-like personal workstation operation:

- keep the normal default profile conservative
- expose stronger host profiles only intentionally
- use `/doctor` before debugging `pnpm`, `git`, or tool lookup failures
- use `/locks` before assuming Codex itself is stuck
- use `/compact` after long threads to trigger native Codex app-server context compaction
- document any required PATH or SSH agent setup in the service environment

## Native Context Compact

TeleCodex uses the installed Codex app-server protocol for native compaction. The TypeScript SDK does not expose `thread.compact()`, but the local Codex app-server protocol exposes `thread/compact/start`.

Telegram command behavior:

- `/compact` resumes the current Codex thread through app-server and sends `thread/compact/start`.
- `/compact status` shows the current thread, workspace, launch profile, model, and compact availability.
- `/compact preview` is not supported because the native protocol exposes a start endpoint, not a preview-only endpoint.

Native compact keeps the same thread id and compacts the underlying Codex context history in place.
