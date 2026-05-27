import type { CodexSessionInfo } from "./codex-session.js";
import { CodexAppServerClient, type AppServerNotification } from "./codex-app-server-client.js";

export interface CodexAppServerProbeResult {
  available: boolean;
  initialized: boolean;
  threadReadable: boolean;
  threadStatus?: string;
  tokenUsage?: NormalizedThreadTokenUsage;
  approvalBridge: "protocol-supported" | "unavailable";
  notifications: string[];
  error?: string;
  stderrPreview?: string;
}

export interface NormalizedThreadTokenUsage {
  totalTokens?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  modelContextWindow?: number;
}

export async function probeCodexAppServerStatus(info: CodexSessionInfo): Promise<CodexAppServerProbeResult> {
  const client = new CodexAppServerClient({ cwd: info.workspace });
  const result: CodexAppServerProbeResult = {
    available: false,
    initialized: false,
    threadReadable: false,
    approvalBridge: "unavailable",
    notifications: [],
  };

  try {
    await client.initialize();
    result.available = true;
    result.initialized = true;
    result.approvalBridge = "protocol-supported";

    if (info.threadId) {
      try {
        const readResult = await client.request("thread/read", {
          threadId: info.threadId,
          includeTurns: false,
        });
        result.threadReadable = true;
        result.threadStatus = readThreadStatus(readResult);
      } catch (error) {
        result.error = friendlyProbeError(error);
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 500));
    const notifications = client.getNotifications();
    result.notifications = notifications.map((notification) => notification.method).slice(-8);
    result.tokenUsage = readLatestTokenUsage(notifications);
    result.stderrPreview = client.getStderrPreview();
    return result;
  } catch (error) {
    result.error = friendlyProbeError(error);
    result.stderrPreview = client.getStderrPreview();
    result.notifications = client.getNotifications().map((notification) => notification.method).slice(-8);
    return result;
  } finally {
    client.close();
  }
}

function readThreadStatus(value: unknown): string | undefined {
  const thread = readRecord(value)?.thread;
  const status = readRecord(thread)?.status;
  const statusType = readRecord(status)?.type;
  return typeof statusType === "string" ? statusType : undefined;
}

function readLatestTokenUsage(notifications: AppServerNotification[]): NormalizedThreadTokenUsage | undefined {
  for (const notification of [...notifications].reverse()) {
    if (notification.method !== "thread/tokenUsage/updated") {
      continue;
    }
    const params = readRecord(notification.params);
    const tokenUsage = readRecord(params?.tokenUsage);
    const total = readRecord(tokenUsage?.total);
    const modelContextWindow = tokenUsage?.modelContextWindow;
    return {
      totalTokens: readNumber(total?.totalTokens),
      inputTokens: readNumber(total?.inputTokens),
      cachedInputTokens: readNumber(total?.cachedInputTokens),
      outputTokens: readNumber(total?.outputTokens),
      reasoningOutputTokens: readNumber(total?.reasoningOutputTokens),
      modelContextWindow: readNumber(modelContextWindow),
    };
  }
  return undefined;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function friendlyProbeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 400 ? `${message.slice(0, 400)}...` : message;
}
