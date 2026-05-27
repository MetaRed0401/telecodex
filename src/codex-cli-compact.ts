import { spawn } from "node:child_process";

import type { CodexSessionInfo } from "./codex-session.js";

const COMPACT_READY_DELAY_MS = 1500;
const COMPACT_TIMEOUT_MS = 10 * 60 * 1000;
const COMPACT_IDLE_ASSUME_DONE_MS = 90 * 1000;
const COMPACT_EXIT_GRACE_MS = 1500;
const OUTPUT_PREVIEW_LIMIT = 4000;

export interface CliCompactResult {
  threadId: string;
  elapsedMs: number;
  outputPreview: string;
  completionDetected: boolean;
}

export interface CliCompactOptions {
  signal?: AbortSignal;
}

export async function runCliCompact(
  info: CodexSessionInfo,
  options: CliCompactOptions = {},
): Promise<CliCompactResult> {
  if (!info.threadId) {
    throw new Error("No active Codex thread to compact.");
  }

  const startedAt = Date.now();
  const command = buildCodexResumeCommand(info);

  return new Promise<CliCompactResult>((resolve, reject) => {
    const child = spawn("script", ["-qfec", command, "/dev/null"], {
      cwd: info.workspace,
      env: {
        ...process.env,
        TERM: process.env.TERM ?? "xterm-256color",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let settled = false;
    let compactCommandSent = false;
    let completionDetected = false;
    let outputPreview = "";
    let compactOutput = "";
    let idleTimer: NodeJS.Timeout | undefined;
    let exitGraceTimer: NodeJS.Timeout | undefined;

    const settle = (callback: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(readyTimer);
      clearTimeout(idleTimer);
      clearTimeout(exitGraceTimer);
      options.signal?.removeEventListener("abort", abort);
      callback();
    };

    const appendOutput = (chunk: Buffer): void => {
      const text = stripAnsi(chunk.toString("utf8"));
      outputPreview = trimPreview(outputPreview + text);
      if (!compactCommandSent) {
        return;
      }

      compactOutput = trimPreview(compactOutput + text);
      if (isCompactComplete(compactOutput)) {
        completionDetected = true;
        requestExit();
        return;
      }

      resetIdleTimer();
    };

    const requestExit = (): void => {
      if (!child.stdin.destroyed) {
        child.stdin.write("\x04");
      }
      exitGraceTimer = setTimeout(() => {
        if (!child.killed) {
          child.kill("SIGTERM");
        }
      }, COMPACT_EXIT_GRACE_MS);
    };

    const resetIdleTimer = (): void => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        completionDetected = false;
        requestExit();
      }, COMPACT_IDLE_ASSUME_DONE_MS);
    };

    const abort = (): void => {
      if (!child.killed) {
        child.kill("SIGTERM");
      }
      settle(() => reject(new Error("CLI compact was aborted.")));
    };

    const timeoutTimer = setTimeout(() => {
      if (!child.killed) {
        child.kill("SIGTERM");
      }
      settle(() => reject(new Error("Timed out waiting for Codex CLI compact.")));
    }, COMPACT_TIMEOUT_MS);

    const readyTimer = setTimeout(() => {
      compactCommandSent = true;
      child.stdin.write("/compact\r");
      resetIdleTimer();
    }, COMPACT_READY_DELAY_MS);

    child.stdout.on("data", appendOutput);
    child.stderr.on("data", appendOutput);
    child.on("error", (error) => {
      settle(() => reject(error));
    });
    child.on("exit", (code, signal) => {
      if (!compactCommandSent) {
        settle(() => reject(new Error(`Codex CLI exited before /compact was sent (${code ?? signal}).`)));
        return;
      }

      if (code !== 0 && !completionDetected) {
        settle(() => reject(new Error(`Codex CLI compact exited with ${code ?? signal}. ${outputPreview}`.trim())));
        return;
      }

      settle(() =>
        resolve({
          threadId: info.threadId!,
          elapsedMs: Date.now() - startedAt,
          outputPreview,
          completionDetected,
        }),
      );
    });

    if (options.signal?.aborted) {
      abort();
    } else {
      options.signal?.addEventListener("abort", abort, { once: true });
    }
  });
}

function buildCodexResumeCommand(info: CodexSessionInfo): string {
  const args = ["codex", "resume", "--no-alt-screen", "--include-non-interactive", "-C", info.workspace];

  if (info.model) {
    args.push("-m", info.model);
  }

  if (info.reasoningEffort) {
    args.push("-c", `model_reasoning_effort="${info.reasoningEffort}"`);
  }

  if (info.unsafeLaunch) {
    args.push("--dangerously-bypass-approvals-and-sandbox");
  } else {
    args.push("-s", info.sandboxMode, "-a", info.approvalPolicy);
  }

  args.push(info.threadId!);
  return args.map(shellQuote).join(" ");
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function stripAnsi(value: string): string {
  return value.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function trimPreview(value: string): string {
  return value.length > OUTPUT_PREVIEW_LIMIT ? value.slice(-OUTPUT_PREVIEW_LIMIT) : value;
}

function isCompactComplete(output: string): boolean {
  return /compacted|compaction complete|compact complete|context compacted/i.test(output);
}
