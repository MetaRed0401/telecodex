import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

import type { CodexSessionInfo } from "./codex-session.js";

const COMPACT_TIMEOUT_MS = 20 * 60 * 1000;

type JsonMessage = {
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { message?: string };
};

export type NativeCompactResult = {
  threadId: string;
  compacted: boolean;
  turnId?: string;
  elapsedMs: number;
};

export interface NativeCompactOptions {
  signal?: AbortSignal;
}

export async function runNativeCompact(
  info: CodexSessionInfo,
  options: NativeCompactOptions = {},
): Promise<NativeCompactResult> {
  if (!info.threadId) {
    throw new Error("No active Codex thread to compact.");
  }
  if (options.signal?.aborted) {
    throw new Error("Native compact was aborted.");
  }

  const startedAt = Date.now();
  const client = new AppServerClient();
  const abort = (): void => {
    client.close();
  };
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    await client.start();
    await client.request("initialize", {
      clientInfo: {
        name: "telecodex",
        version: "0.0.0",
      },
      capabilities: {
        experimentalApi: true,
        requestAttestation: false,
      },
    });
    await client.request("thread/resume", {
      threadId: info.threadId,
      cwd: info.workspace,
      model: info.model ?? null,
      runtimeWorkspaceRoots: [info.workspace],
      approvalPolicy: info.approvalPolicy,
      sandbox: info.sandboxMode,
      excludeTurns: true,
      config: {
        approval_policy: info.approvalPolicy,
      },
    });
    const compactedPromise = client.waitForCompaction(info.threadId);
    await client.request("thread/compact/start", {
      threadId: info.threadId,
    });
    const compacted = await compactedPromise;
    await client.waitForThreadIdle(info.threadId);
    await client.request("thread/unsubscribe", { threadId: info.threadId }, 5000).catch(() => undefined);
    return {
      threadId: info.threadId,
      compacted: true,
      turnId: compacted.turnId,
      elapsedMs: Date.now() - startedAt,
    };
  } catch (error) {
    if (options.signal?.aborted) {
      throw new Error("Native compact was aborted.");
    }
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", abort);
    client.close();
  }
}

class AppServerClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private buffer = "";
  private stderr = "";
  private pending = new Map<
    string | number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
    }
  >();
  private notificationWaiters: Array<{
    accept: (message: JsonMessage) => unknown | undefined;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }> = [];

  async start(): Promise<void> {
    const command = resolveCodexCommand();
    this.child = spawn(command.command, [...command.args, "app-server", "--listen", "stdio://"], {
      cwd: process.cwd(),
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.stdout.on("data", (chunk: Buffer) => {
      this.handleStdout(chunk.toString("utf8"));
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
      if (this.stderr.length > 4000) {
        this.stderr = this.stderr.slice(-4000);
      }
    });
    this.child.on("error", (error) => {
      this.rejectAll(error);
    });
    this.child.on("close", (code, signal) => {
      const suffix = this.stderr.trim() ? `\n${this.stderr.trim()}` : "";
      this.rejectAll(new Error(`Codex app-server exited before compact completed (${code ?? signal}).${suffix}`));
    });
  }

  request(method: string, params: unknown, timeoutMs = COMPACT_TIMEOUT_MS): Promise<unknown> {
    if (!this.child) {
      throw new Error("Codex app-server is not started.");
    }

    const id = this.nextId++;
    const payload = { id, method, params };
    const promise = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    return withTimeout(promise, timeoutMs, `Timed out waiting for ${method}.`);
  }

  waitForCompaction(threadId: string): Promise<{ turnId?: string }> {
    const promise = new Promise<{ turnId?: string }>((resolve, reject) => {
      this.notificationWaiters.push({
        accept: (message) => {
          const params = asRecord(message.params);
          if (readString(params?.threadId) && readString(params?.threadId) !== threadId) {
            return undefined;
          }

          if (message.method === "thread/compacted") {
            return {
              turnId: readString(params?.turnId),
            };
          }

          if (message.method === "item/completed") {
            const item = asRecord(params?.item);
            if (readString(item?.type) !== "contextCompaction") {
              return undefined;
            }
            return {
              turnId: readString(params?.turnId),
            };
          }

          return undefined;
        },
        resolve: (value) => resolve(value as { turnId?: string }),
        reject,
      });
    });

    return withTimeout(promise, COMPACT_TIMEOUT_MS, "Timed out waiting for native context compaction completion.");
  }

  async waitForThreadIdle(threadId: string): Promise<void> {
    const thread = await this.request("thread/read", { threadId, includeTurns: false });
    if (isThreadIdle(thread)) {
      return;
    }

    const promise = new Promise<void>((resolve, reject) => {
      this.notificationWaiters.push({
        accept: (message) => {
          if (message.method !== "thread/status/changed") {
            return undefined;
          }
          const params = message.params as { threadId?: unknown; status?: { type?: unknown } } | undefined;
          if (params?.threadId === threadId && params.status?.type === "idle") {
            return true;
          }
          return undefined;
        },
        resolve: () => resolve(),
        reject,
      });
    });

    await withTimeout(promise, COMPACT_TIMEOUT_MS, "Timed out waiting for compacted thread to become idle.");
  }

  close(): void {
    const child = this.child;
    this.child = null;
    if (!child) {
      return;
    }
    child.stdin.end();
    const killTimer = setTimeout(() => {
      child.kill("SIGTERM");
    }, 1000);
    killTimer.unref();
    child.once("close", () => {
      clearTimeout(killTimer);
    });
  }

  private handleStdout(chunk: string): void {
    this.buffer += chunk;
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() ?? "";

    for (const line of lines) {
      if (!line.trim()) {
        continue;
      }
      let message: JsonMessage;
      try {
        message = JSON.parse(line) as JsonMessage;
      } catch {
        continue;
      }
      this.handleMessage(message);
    }
  }

  private handleMessage(message: JsonMessage): void {
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) {
        return;
      }
      this.pending.delete(message.id);
      if (message.error) {
        pending.reject(new Error(message.error.message ?? "Codex app-server request failed."));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (message.method === "error") {
      this.rejectAll(new Error(readErrorMessage(message.params) ?? "Codex app-server compact failed."));
      return;
    }

    for (const waiter of [...this.notificationWaiters]) {
      const accepted = waiter.accept(message);
      if (accepted === undefined) {
        continue;
      }
      this.notificationWaiters = this.notificationWaiters.filter((entry) => entry !== waiter);
      waiter.resolve(accepted);
    }
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();

    for (const waiter of this.notificationWaiters) {
      waiter.reject(error);
    }
    this.notificationWaiters = [];
  }
}

function isThreadIdle(result: unknown): boolean {
  const thread = (result as { thread?: { status?: { type?: unknown } } } | undefined)?.thread;
  return thread?.status?.type === "idle";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function readErrorMessage(value: unknown): string | undefined {
  const record = asRecord(value);
  return readString(record?.message) ?? readString(record?.error) ?? readString(record?.details);
}

function resolveCodexCommand(): { command: string; args: string[] } {
  const require = createRequire(import.meta.url);
  try {
    const codexJs = require.resolve("@openai/codex/bin/codex.js");
    return { command: process.execPath, args: [codexJs] };
  } catch {
    const localBin = path.join(process.cwd(), "node_modules", ".pnpm", "node_modules", ".bin", "codex");
    return { command: localBin, args: [] };
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
  });
}
