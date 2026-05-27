# Next Context

- Project: TeleCodex, a TypeScript Telegram bridge for the OpenAI Codex CLI SDK.
- Added `project.type` for local project detection.
- Investigated `/model` flow: picker reads `~/.codex/models_cache.json` via `src/codex-state.ts`, selection updates `CodexSessionService.currentModel`, and the model applies to new threads.
- Fixed stale fallback model list in `src/codex-state.ts` to match current local Codex model cache era.
- Fixed model filtering so both `visibility: "hidden"` and `visibility: "hide"` are excluded from `/model`.
- Updated `test/codex-state.test.ts` for the `hide` visibility case.
- Verified with `npm test -- test/codex-state.test.ts` and `npm run build`.
- Added `TODO.md` items for prompt `steer`/`queue` commands. Current assumed direction: implement `/queue <prompt>` for context-local queued prompts first, and only implement true `/steer <text>` if the Codex SDK supports injecting input into an active run.
- Implemented prompt queue commands without restarting the service: `/queue`, `/queue clear`, `/queue pop <n>`, and `/steer <prompt>` as an idle-run/busy-queue fallback. Verified with `npm test -- test/bot-ui.test.ts` and `npm run build -- --pretty false`; `pnpm` commands failed in this sandbox with `unable to open database file`.
- Added long-running working status notifications in `src/bot.ts`: first Telegram status at 3 minutes, second at 10 minutes, then every 10 minutes while the Codex turn is still processing. Service restart was intentionally not performed.
- Changed Telegram service update handling to fire-and-forget: `/update` and `/service_update` launch `scripts/telecodex-service.sh update <current instance>` detached/unref'd and immediately reply with instance/PID. Verified with `npm test -- test/bot-ui.test.ts` and `npm run build -- --pretty false`; service restart was not manually triggered.
- Checked `@openai/codex-sdk@0.133.0` types: no pre-command approval hook exists (`TurnOptions` only has `outputSchema` and `signal`; command events arrive after start). Implemented soft `Restrict`/`Full` unsafe launch profiles with per-turn safety prompt injection in `src/codex-launch.ts` and `src/codex-session.ts`; legacy `full-access` resolves to `full` when no exact profile exists. Verified with `npm test -- test/codex-launch.test.ts test/config.test.ts test/codex-session.test.ts` and `npm run build -- --pretty false`.
- Updated ignored instance env files `.env.first`, `.env.second`, and `.env.third`: set `CODEX_DEFAULT_LAUNCH_PROFILE=restrict` and refreshed launch profile comments to mention `safetyPolicy` plus built-in `Restrict`/`Full`.
