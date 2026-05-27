import {
  Codex,
  type ApprovalMode,
  type Input,
  type ModelReasoningEffort,
  type SandboxMode,
  type Thread,
  type ThreadEvent,
  type UserInput,
} from "@openai/codex-sdk";

import type { TeleCodexConfig } from "./config.js";
import {
  getThread,
  listModels,
  listThreads,
  listWorkspaces,
  type CodexModelRecord,
  type CodexThreadRecord,
} from "./codex-state.js";
import {
  findLaunchProfile,
  formatLaunchProfileBehavior,
  type CodexLaunchProfile,
  type CodexSafetyPolicy,
} from "./codex-launch.js";
import {
  CodexAppServerClient,
  type AppServerNotification,
  type AppServerRequest,
} from "./codex-app-server-client.js";

export interface CodexApprovalRequest {
  method: string;
  params?: unknown;
}

export type CodexApprovalResponse = { decision: "accept" | "acceptForSession" | "decline" | "cancel" };

export interface CodexSessionCallbacks {
  onTextDelta: (delta: string, metadata?: { agentMessageId: string; startsNewMessage: boolean }) => void;
  onToolStart: (toolName: string, toolCallId: string) => void;
  onToolUpdate: (toolCallId: string, partialResult: string) => void;
  onToolEnd: (toolCallId: string, isError: boolean) => void;
  onAgentEnd: () => void;
  onTodoUpdate?: (items: Array<{ text: string; completed: boolean }>) => void;
  onApprovalRequest?: (request: CodexApprovalRequest) => Promise<CodexApprovalResponse>;
  onTurnComplete?: (usage: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
  }) => void;
}

export interface CodexSessionInfo {
  threadId: string | null;
  workspace: string;
  model?: string;
  reasoningEffort?: string;
  launchProfileId: string;
  launchProfileLabel: string;
  launchProfileBehavior: string;
  sandboxMode: string;
  approvalPolicy: string;
  unsafeLaunch: boolean;
  nextLaunchProfileId?: string;
  nextLaunchProfileLabel?: string;
  nextLaunchProfileBehavior?: string;
  nextUnsafeLaunch?: boolean;
  sessionTokens?: {
    input: number;
    cached: number;
    output: number;
  };
  lastTurnTokens?: {
    input: number;
    cached: number;
    output: number;
  };
  contextWindow?: {
    model: string;
    limit: number;
    effectiveLimit: number;
    used?: number;
    remaining?: number;
    percentUsed?: number;
  };
}

export interface CreateOptions {
  workspace?: string;
  model?: string;
  reasoningEffort?: string;
  launchProfileId?: string;
  deferThreadStart?: boolean;
  resumeThreadId?: string;
}

export type CodexPromptInput = string | { text?: string; imagePaths?: string[]; stagedFileInstructions?: string };

export class CodexSessionService {
  private codex: Codex | null = null;
  private thread: Thread | null = null;
  private currentWorkspace: string;
  private abortController: AbortController | null = null;
  private currentThreadId: string | null = null;
  private currentModel: string | undefined;
  private currentReasoningEffort: ModelReasoningEffort | undefined;
  private currentLaunchProfile: CodexLaunchProfile;
  private activeThreadLaunchProfile: CodexLaunchProfile | null = null;
  private sessionTokens = { input: 0, cached: 0, output: 0 };
  private lastTurnTokens: { input: number; cached: number; output: number } | undefined;
  private appServerClient: CodexAppServerClient | null = null;
  private appServerInitialized = false;
  private appServerCurrentTurnId: string | null = null;
  private appServerCallbacks: CodexSessionCallbacks | undefined;

  private constructor(private readonly config: TeleCodexConfig) {
    this.currentWorkspace = config.workspace;
    this.currentLaunchProfile = getLaunchProfile(config, config.defaultLaunchProfileId);
  }

  static async create(config: TeleCodexConfig, options?: CreateOptions): Promise<CodexSessionService> {
    const service = new CodexSessionService(config);
    service.currentWorkspace = options?.workspace ?? config.workspace;
    service.currentModel = options?.model ?? config.codexModel;
    service.currentReasoningEffort = options?.reasoningEffort as ModelReasoningEffort | undefined;
    service.currentLaunchProfile = getLaunchProfile(
      config,
      options?.launchProfileId ?? config.defaultLaunchProfileId,
    );
    service.resetCodexClient();

    if (options?.resumeThreadId) {
      await service.resumeThread(options.resumeThreadId);
      return service;
    }

    if (options?.deferThreadStart) {
      return service;
    }

    await service.newThread(service.currentWorkspace, service.currentModel);
    return service;
  }

  getInfo(): CodexSessionInfo {
    const effectiveLaunchProfile = this.activeThreadLaunchProfile ?? this.currentLaunchProfile;
    const info: CodexSessionInfo = {
      threadId: this.thread?.id ?? this.currentThreadId,
      workspace: this.currentWorkspace,
      model: this.currentModel ?? this.config.codexModel,
      launchProfileId: effectiveLaunchProfile.id,
      launchProfileLabel: effectiveLaunchProfile.label,
      launchProfileBehavior: formatLaunchProfileBehavior(effectiveLaunchProfile),
      sandboxMode: effectiveLaunchProfile.sandboxMode,
      approvalPolicy: effectiveLaunchProfile.approvalPolicy,
      unsafeLaunch: effectiveLaunchProfile.unsafe,
    };

    if (this.currentReasoningEffort) {
      info.reasoningEffort = this.currentReasoningEffort;
    }

    if (
      this.activeThreadLaunchProfile &&
      this.activeThreadLaunchProfile.id !== this.currentLaunchProfile.id
    ) {
      info.nextLaunchProfileId = this.currentLaunchProfile.id;
      info.nextLaunchProfileLabel = this.currentLaunchProfile.label;
      info.nextLaunchProfileBehavior = formatLaunchProfileBehavior(this.currentLaunchProfile);
      info.nextUnsafeLaunch = this.currentLaunchProfile.unsafe;
    }

    if (this.sessionTokens.input > 0 || this.sessionTokens.cached > 0 || this.sessionTokens.output > 0) {
      info.sessionTokens = { ...this.sessionTokens };
    }

    if (this.lastTurnTokens) {
      info.lastTurnTokens = { ...this.lastTurnTokens };
    }

    const contextWindow = this.getContextWindowInfo(info.model);
    if (contextWindow) {
      info.contextWindow = contextWindow;
    }

    return info;
  }

  isProcessing(): boolean {
    return this.abortController !== null;
  }

  hasActiveThread(): boolean {
    return this.thread !== null || (this.config.enableCodexAppServerRuntime && this.currentThreadId !== null);
  }

  getCurrentWorkspace(): string {
    return this.currentWorkspace;
  }

  async prompt(input: CodexPromptInput, callbacks: CodexSessionCallbacks): Promise<void> {
    if (this.config.enableCodexAppServerRuntime) {
      await this.promptViaAppServer(input, callbacks);
      return;
    }

    if (!this.thread) {
      throw new Error("Codex thread is not initialized");
    }

    if (this.abortController) {
      throw new Error("A Codex turn is already in progress");
    }

    const controller = new AbortController();
    this.abortController = controller;
    let hasEmittedAgentText = false;
    const lastAgentTextByItemId = new Map<string, string>();

    // Track cumulative aggregated_output per command item to compute deltas.
    const lastCommandOutput = new Map<string, string>();

    const emitAgentTextDelta = (item: Extract<ThreadEvent, { type: "item.started" | "item.updated" | "item.completed" }>["item"]): void => {
      if (item.type !== "agent_message") {
        return;
      }

      const previousText = lastAgentTextByItemId.get(item.id);
      const delta = previousText === undefined ? item.text : computeTextDelta(previousText, item.text);
      lastAgentTextByItemId.set(item.id, item.text);

      if (!delta) {
        return;
      }

      const startsNewMessage = previousText === undefined && hasEmittedAgentText;
      const prefix = startsNewMessage ? "\n\n" : "";
      callbacks.onTextDelta(`${prefix}${delta}`, {
        agentMessageId: item.id,
        startsNewMessage,
      });
      hasEmittedAgentText = true;
    };

    try {
      const { events } = await this.thread.runStreamed(this.buildSdkInput(input), { signal: controller.signal });

      for await (const event of events) {
        this.handleThreadEvent(event);

        switch (event.type) {
          case "item.started":
          case "item.updated": {
            const item = event.item;
            if (item.type === "agent_message") {
              emitAgentTextDelta(item);
            } else if (item.type === "command_execution") {
              if (event.type === "item.started") {
                // Record baseline so the first item.updated delta is computed correctly.
                lastCommandOutput.set(item.id, item.aggregated_output);
                callbacks.onToolStart(item.command, item.id);
              } else {
                // aggregated_output grows monotonically; pass only the new portion.
                const prev = lastCommandOutput.get(item.id) ?? "";
                const delta = computeTextDelta(prev, item.aggregated_output);
                lastCommandOutput.set(item.id, item.aggregated_output);
                if (delta) {
                  callbacks.onToolUpdate(item.id, delta);
                }
              }
            } else if (item.type === "web_search") {
              if (event.type === "item.started") {
                const label = truncate(item.query, 60);
                callbacks.onToolStart(`🔍 ${label}`, item.id);
                callbacks.onToolUpdate(item.id, item.query);
              }
            } else if (item.type === "todo_list") {
              callbacks.onTodoUpdate?.(item.items);
            }
            break;
          }
          case "item.completed": {
            const item = event.item;
            if (item.type === "agent_message") {
              emitAgentTextDelta(item);
            } else if (item.type === "command_execution") {
              // Pass any output that arrived only in the completion event (e.g. fast
              // commands that never fired item.updated).
              const prev = lastCommandOutput.get(item.id) ?? "";
              const delta = computeTextDelta(prev, item.aggregated_output);
              if (delta) {
                callbacks.onToolUpdate(item.id, delta);
              }
              callbacks.onToolEnd(item.id, item.status === "failed");
            } else if (item.type === "file_change") {
              const toolId = item.id;
              const summary = item.changes.map((change) => `${change.kind} ${change.path}`).join(", ");
              callbacks.onToolStart("file_change", toolId);
              callbacks.onToolUpdate(toolId, summary);
              callbacks.onToolEnd(toolId, item.status === "failed");
            } else if (item.type === "mcp_tool_call") {
              callbacks.onToolStart(`mcp:${item.server}/${item.tool}`, item.id);
              if (item.error) {
                callbacks.onToolUpdate(item.id, item.error.message);
              }
              callbacks.onToolEnd(item.id, item.status === "failed");
            } else if (item.type === "web_search") {
              callbacks.onToolEnd(item.id, false);
            } else if (item.type === "error") {
              callbacks.onToolStart("⚠️ error", item.id);
              callbacks.onToolUpdate(item.id, item.message);
              callbacks.onToolEnd(item.id, true);
            } else if (item.type === "todo_list") {
              callbacks.onTodoUpdate?.(item.items);
            }
            break;
          }
          case "turn.completed": {
            // Accumulate and deliver usage BEFORE onAgentEnd so that
            // finalizeResponse() can read lastTurnUsage when building the
            // final message text.
            const u = event.usage;
            this.sessionTokens.input += u.input_tokens;
            this.sessionTokens.cached += u.cached_input_tokens;
            this.sessionTokens.output += u.output_tokens;
            this.lastTurnTokens = {
              input: u.input_tokens,
              cached: u.cached_input_tokens,
              output: u.output_tokens,
            };
            callbacks.onTurnComplete?.({
              inputTokens: u.input_tokens,
              cachedInputTokens: u.cached_input_tokens,
              outputTokens: u.output_tokens,
            });
            callbacks.onAgentEnd();
            break;
          }
          case "turn.failed":
            throw new Error(event.error.message);
          case "error":
            throw new Error(event.message);
          default:
            break;
        }
      }
    } finally {
      if (this.abortController === controller) {
        this.abortController = null;
      }
    }
  }

  async abort(): Promise<void> {
    this.abortController?.abort();
    if (this.config.enableCodexAppServerRuntime && this.currentThreadId && this.appServerCurrentTurnId) {
      await this.getAppServerClient().request("turn/interrupt", {
        threadId: this.currentThreadId,
        turnId: this.appServerCurrentTurnId,
      }).catch(() => undefined);
    }
  }

  async newThread(workspace?: string, model?: string): Promise<CodexSessionInfo> {
    this.ensureIdle("start a new thread");

    if (this.config.enableCodexAppServerRuntime) {
      await this.ensureAppServerInitialized();
      const effectiveWorkspace = workspace ?? this.currentWorkspace;
      const effectiveModel = model ?? this.currentModel ?? this.config.codexModel;
      const response = await this.getAppServerClient().request("thread/start", {
        model: effectiveModel ?? null,
        cwd: effectiveWorkspace,
        runtimeWorkspaceRoots: [effectiveWorkspace],
        approvalPolicy: this.currentLaunchProfile.approvalPolicy,
        sandbox: this.currentLaunchProfile.sandboxMode,
        serviceName: "telecodex",
        config: this.currentReasoningEffort
          ? { model_reasoning_effort: this.currentReasoningEffort }
          : undefined,
      });
      const threadId = readString(readRecord(readRecord(response)?.thread)?.id);
      if (!threadId) {
        throw new Error("Codex app-server did not return a thread id.");
      }
      this.thread = null;
      this.activeThreadLaunchProfile = this.currentLaunchProfile;
      this.currentWorkspace = effectiveWorkspace;
      this.currentThreadId = threadId;
      if (model) {
        this.currentModel = model;
      }
      return this.getInfo();
    }

    const effectiveWorkspace = workspace ?? this.currentWorkspace;
    const effectiveModel = model ?? this.currentModel;
    this.thread = this.getCodex().startThread(this.buildThreadOptions(effectiveWorkspace, effectiveModel));
    this.activeThreadLaunchProfile = this.currentLaunchProfile;
    this.currentWorkspace = effectiveWorkspace;
    this.currentThreadId = this.thread.id ?? null;
    if (model) {
      this.currentModel = model;
    }
    return this.getInfo();
  }

  async resumeThread(threadId: string): Promise<CodexSessionInfo> {
    this.ensureIdle("resume a thread");

    const record = getThread(threadId);
    const workspace = record?.cwd ?? this.currentWorkspace;
    const model = record?.model || this.currentModel;

    if (this.config.enableCodexAppServerRuntime) {
      this.resetAppServerClient();
      await this.ensureAppServerInitialized();
      await this.getAppServerClient().request("thread/resume", {
        threadId,
        cwd: workspace,
        model: model ?? this.config.codexModel ?? null,
        runtimeWorkspaceRoots: [workspace],
        approvalPolicy: this.currentLaunchProfile.approvalPolicy,
        sandbox: this.currentLaunchProfile.sandboxMode,
        excludeTurns: true,
      });
      this.thread = null;
      this.activeThreadLaunchProfile = this.currentLaunchProfile;
      this.currentWorkspace = workspace;
      this.currentThreadId = threadId;
      this.lastTurnTokens = undefined;
      if (model) {
        this.currentModel = model;
      }
      return this.getInfo();
    }

    this.thread = null;
    this.resetCodexClient();
    this.thread = this.getCodex().resumeThread(
      threadId,
      this.buildThreadOptions(workspace, model),
    );
    this.activeThreadLaunchProfile = this.currentLaunchProfile;
    this.currentWorkspace = workspace;
    this.currentThreadId = threadId;
    this.lastTurnTokens = undefined;
    if (model) {
      this.currentModel = model;
    }
    return this.getInfo();
  }

  async switchSession(threadId: string): Promise<CodexSessionInfo> {
    this.ensureIdle("switch session");

    const record = getThread(threadId);
    const workspace = record?.cwd ?? this.currentWorkspace;
    const model = record?.model || undefined;

    if (this.config.enableCodexAppServerRuntime) {
      await this.ensureAppServerInitialized();
      await this.getAppServerClient().request("thread/resume", {
        threadId,
        cwd: workspace,
        model: model ?? this.currentModel ?? this.config.codexModel ?? null,
        runtimeWorkspaceRoots: [workspace],
        approvalPolicy: this.currentLaunchProfile.approvalPolicy,
        sandbox: this.currentLaunchProfile.sandboxMode,
        excludeTurns: true,
      });
      this.thread = null;
      this.activeThreadLaunchProfile = this.currentLaunchProfile;
      this.currentWorkspace = workspace;
      this.currentThreadId = threadId;
      if (model) {
        this.currentModel = model;
      }
      return this.getInfo();
    }

    this.thread = this.getCodex().resumeThread(threadId, this.buildThreadOptions(workspace, model));
    this.activeThreadLaunchProfile = this.currentLaunchProfile;
    this.currentWorkspace = workspace;
    this.currentThreadId = threadId;
    if (model) {
      this.currentModel = model;
    }
    return this.getInfo();
  }

  listAllSessions(limit?: number): CodexThreadRecord[] {
    return listThreads(limit ?? 20);
  }

  listWorkspaces(): string[] {
    return listWorkspaces();
  }

  listModels(): CodexModelRecord[] {
    return listModels();
  }

  setModel(slug: string): string {
    this.currentModel = slug;
    return slug;
  }

  setReasoningEffort(effort: ModelReasoningEffort | undefined): void {
    this.currentReasoningEffort = effort;
  }

  setLaunchProfile(profileId: string): CodexLaunchProfile {
    this.currentLaunchProfile = getLaunchProfile(this.config, profileId);
    this.resetCodexClient();
    return this.currentLaunchProfile;
  }

  getSelectedLaunchProfile(): CodexLaunchProfile {
    return this.currentLaunchProfile;
  }

  handback(): { threadId: string | null; workspace: string } {
    const info = { threadId: this.currentThreadId, workspace: this.currentWorkspace };
    this.abortController?.abort();
    this.abortController = null;
    this.thread = null;
    this.currentThreadId = null;
    this.activeThreadLaunchProfile = null;
    return info;
  }

  dispose(): void {
    this.abortController?.abort();
    this.abortController = null;
    this.thread = null;
    this.currentThreadId = null;
    this.activeThreadLaunchProfile = null;
    this.resetAppServerClient();
  }

  private buildSdkInput(input: CodexPromptInput): Input {
    const safetyInstructions = buildSafetyInstructions(this.activeThreadLaunchProfile ?? this.currentLaunchProfile);
    if (typeof input === "string") {
      return safetyInstructions ? `${safetyInstructions}\n\n${input}` : input;
    }

    const parts: UserInput[] = [];
    const textParts: string[] = [];

    if (safetyInstructions) {
      textParts.push(safetyInstructions);
    }
    if (input.stagedFileInstructions) {
      textParts.push(input.stagedFileInstructions);
    }
    if (input.text) {
      textParts.push(input.text);
    }
    if (textParts.length > 0) {
      parts.push({ type: "text", text: textParts.join("\n\n") });
    }

    for (const imagePath of input.imagePaths ?? []) {
      parts.push({ type: "local_image", path: imagePath });
    }

    if (parts.length === 0) {
      return "";
    }
    if (parts.length === 1 && parts[0]?.type === "text") {
      return parts[0].text;
    }
    return parts;
  }

  private buildThreadOptions(workspace: string, model?: string): {
    model?: string;
    sandboxMode: SandboxMode;
    workingDirectory: string;
    approvalPolicy: ApprovalMode;
    skipGitRepoCheck: true;
    modelReasoningEffort?: ModelReasoningEffort;
  } {
    const effectiveModel = model ?? this.currentModel ?? this.config.codexModel;
    const options = {
      model: effectiveModel,
      sandboxMode: this.currentLaunchProfile.sandboxMode,
      workingDirectory: workspace,
      approvalPolicy: this.currentLaunchProfile.approvalPolicy,
      skipGitRepoCheck: true as const,
    };

    if (this.currentReasoningEffort) {
      return {
        ...options,
        modelReasoningEffort: this.currentReasoningEffort,
      };
    }

    return options;
  }

  private ensureIdle(action: string): void {
    if (this.abortController) {
      throw new Error(`Cannot ${action} while a turn is in progress`);
    }
  }

  private handleThreadEvent(event: ThreadEvent): void {
    if (event.type === "thread.started") {
      this.currentThreadId = event.thread_id;
    }
  }

  private getCodex(): Codex {
    if (!this.codex) {
      this.resetCodexClient();
    }

    return this.codex!;
  }

  private resetCodexClient(): void {
    this.codex = new Codex({
      apiKey: this.config.codexApiKey,
      config: {
        approval_policy: this.currentLaunchProfile.approvalPolicy,
      },
      env: buildCodexEnv(this.config.codexApiKey),
    });
  }

  private resetAppServerClient(): void {
    this.appServerClient?.close();
    this.appServerClient = null;
    this.appServerInitialized = false;
    this.appServerCurrentTurnId = null;
    this.appServerCallbacks = undefined;
  }

  private async promptViaAppServer(input: CodexPromptInput, callbacks: CodexSessionCallbacks): Promise<void> {
    if (!this.currentThreadId) {
      throw new Error("Codex app-server thread is not initialized");
    }

    if (this.abortController) {
      throw new Error("A Codex turn is already in progress");
    }

    await this.ensureAppServerInitialized(callbacks);

    const controller = new AbortController();
    this.abortController = controller;
    const client = this.getAppServerClient(callbacks);
    const unsubscribe = client.onNotification((notification) => {
      this.handleAppServerNotification(notification, callbacks);
    });

    try {
      const response = await client.request("turn/start", {
        threadId: this.currentThreadId,
        input: this.buildAppServerInput(input),
        cwd: this.currentWorkspace,
        runtimeWorkspaceRoots: [this.currentWorkspace],
        approvalPolicy: this.currentLaunchProfile.approvalPolicy,
        sandboxPolicy: this.buildAppServerSandboxPolicy(),
        model: this.currentModel ?? this.config.codexModel ?? null,
        effort: this.currentReasoningEffort ?? null,
        summary: "auto",
      });
      this.appServerCurrentTurnId = readString(readRecord(readRecord(response)?.turn)?.id) ?? null;

      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
          reject(new Error("Codex turn was aborted."));
        };
        controller.signal.addEventListener("abort", onAbort, { once: true });
        const done = client.onNotification((notification) => {
          if (notification.method !== "turn/completed") {
            return;
          }

          const params = readRecord(notification.params);
          if (readString(params?.threadId) !== this.currentThreadId) {
            return;
          }

          const turn = readRecord(params?.turn);
          const status = readString(turn?.status);
          controller.signal.removeEventListener("abort", onAbort);
          done();
          if (status === "failed") {
            reject(new Error(readString(readRecord(turn?.error)?.message) ?? "Codex app-server turn failed."));
            return;
          }
          resolve();
        });
      });
    } finally {
      unsubscribe();
      this.appServerCurrentTurnId = null;
      if (this.abortController === controller) {
        this.abortController = null;
      }
    }
  }

  private getAppServerClient(callbacks?: CodexSessionCallbacks): CodexAppServerClient {
    if (!this.appServerClient) {
      this.appServerClient = new CodexAppServerClient({
        cwd: this.currentWorkspace,
        requestHandler: async (request) => this.handleAppServerRequest(request, this.appServerCallbacks),
      });
    }
    if (callbacks) {
      this.appServerCallbacks = callbacks;
    }
    return this.appServerClient;
  }

  private async ensureAppServerInitialized(callbacks?: CodexSessionCallbacks): Promise<void> {
    if (this.appServerInitialized) {
      return;
    }
    await this.getAppServerClient(callbacks).initialize();
    this.appServerInitialized = true;
  }

  private async handleAppServerRequest(
    request: AppServerRequest,
    callbacks?: CodexSessionCallbacks,
  ): Promise<unknown> {
    if (
      request.method === "item/commandExecution/requestApproval" ||
      request.method === "item/fileChange/requestApproval"
    ) {
      console.log(`App-server approval request: ${request.method}`);
      const response = await callbacks?.onApprovalRequest?.({
        method: request.method,
        params: request.params,
      });
      return response ?? { decision: "decline" };
    }

    if (request.method === "item/permissions/requestApproval") {
      return { decision: "decline" };
    }

    return { decision: "cancel" };
  }

  private handleAppServerNotification(
    notification: AppServerNotification,
    callbacks: CodexSessionCallbacks,
  ): void {
    const params = readRecord(notification.params);
    switch (notification.method) {
      case "thread/started": {
        const threadId = readString(readRecord(params?.thread)?.id);
        if (threadId) {
          this.currentThreadId = threadId;
        }
        break;
      }
      case "item/agentMessage/delta": {
        const delta = readString(params?.delta);
        const itemId = readString(params?.itemId) ?? "agent-message";
        if (delta) {
          callbacks.onTextDelta(delta, { agentMessageId: itemId, startsNewMessage: false });
        }
        break;
      }
      case "item/started": {
        const item = readRecord(params?.item);
        const id = readString(item?.id) ?? randomItemId();
        const type = readString(item?.type);
        if (type === "commandExecution") {
          callbacks.onToolStart(readString(item?.command) ?? "shell", id);
        } else if (type === "mcpToolCall") {
          callbacks.onToolStart(`mcp:${readString(item?.server) ?? "unknown"}/${readString(item?.tool) ?? "tool"}`, id);
        } else if (type === "contextCompaction") {
          callbacks.onToolStart("context_compaction", id);
        }
        break;
      }
      case "item/commandExecution/outputDelta": {
        const itemId = readString(params?.itemId);
        const delta = readString(params?.delta);
        if (itemId && delta) {
          callbacks.onToolUpdate(itemId, delta);
        }
        break;
      }
      case "item/completed": {
        const item = readRecord(params?.item);
        const id = readString(item?.id) ?? randomItemId();
        const type = readString(item?.type);
        if (type === "commandExecution") {
          const output = readString(item?.aggregatedOutput);
          if (output) {
            callbacks.onToolUpdate(id, output);
          }
          callbacks.onToolEnd(id, readString(item?.status) === "failed");
        } else if (type === "fileChange") {
          callbacks.onToolStart("file_change", id);
          callbacks.onToolEnd(id, readString(item?.status) === "failed");
        } else if (type === "mcpToolCall") {
          callbacks.onToolEnd(id, readString(item?.status) === "failed");
        }
        break;
      }
      case "thread/tokenUsage/updated": {
        const usage = readRecord(params?.tokenUsage);
        const last = readRecord(usage?.last);
        const input = readNumber(last?.inputTokens) ?? 0;
        const cached = readNumber(last?.cachedInputTokens) ?? 0;
        const output = readNumber(last?.outputTokens) ?? 0;
        this.lastTurnTokens = { input, cached, output };
        this.sessionTokens.input += input;
        this.sessionTokens.cached += cached;
        this.sessionTokens.output += output;
        callbacks.onTurnComplete?.({
          inputTokens: input,
          cachedInputTokens: cached,
          outputTokens: output,
        });
        break;
      }
      case "turn/completed":
        callbacks.onAgentEnd();
        break;
      case "error": {
        const message = readString(readRecord(params?.error)?.message) ?? readString(params?.message) ?? "Codex app-server error";
        const id = `app-server-error-${Date.now()}`;
        callbacks.onToolStart("app_server_error", id);
        callbacks.onToolUpdate(id, message);
        callbacks.onToolEnd(id, true);
        break;
      }
      default:
        break;
    }
  }

  private buildAppServerInput(input: CodexPromptInput): Array<Record<string, unknown>> {
    if (typeof input === "string") {
      return [{ type: "text", text: input, text_elements: [] }];
    }

    const items: Array<Record<string, unknown>> = [];
    const text = [input.stagedFileInstructions, input.text].filter(Boolean).join("\n\n");
    if (text) {
      items.push({ type: "text", text, text_elements: [] });
    }
    for (const imagePath of input.imagePaths ?? []) {
      items.push({ type: "localImage", path: imagePath });
    }
    return items.length > 0 ? items : [{ type: "text", text: "", text_elements: [] }];
  }

  private buildAppServerSandboxPolicy(): Record<string, unknown> {
    if (this.currentLaunchProfile.sandboxMode === "workspace-write") {
      return {
        type: "workspaceWrite",
        writableRoots: [this.currentWorkspace],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      };
    }
    if (this.currentLaunchProfile.sandboxMode === "danger-full-access") {
      return { type: "dangerFullAccess" };
    }
    return { type: "readOnly", networkAccess: false };
  }

  private getContextWindowInfo(model?: string): CodexSessionInfo["contextWindow"] | undefined {
    const modelSlug = model ?? this.config.codexModel;
    if (!modelSlug) {
      return undefined;
    }

    const modelRecord = listModels().find((candidate) => candidate.slug === modelSlug);
    const rawLimit = modelRecord?.contextWindow ?? modelRecord?.maxContextWindow;
    if (!rawLimit) {
      return undefined;
    }

    const percent = modelRecord?.effectiveContextWindowPercent ?? 100;
    const effectiveLimit = Math.floor(rawLimit * (percent / 100));
    const used = this.lastTurnTokens?.input;
    const remaining = used === undefined ? undefined : Math.max(0, effectiveLimit - used);
    const percentUsed = used === undefined ? undefined : Math.round((used / effectiveLimit) * 100);

    return {
      model: modelSlug,
      limit: rawLimit,
      effectiveLimit,
      used,
      remaining,
      percentUsed,
    };
  }
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function randomItemId(): string {
  return `item-${Math.random().toString(36).slice(2)}`;
}

function getLaunchProfile(config: TeleCodexConfig, profileId: string): CodexLaunchProfile {
  const profile = findLaunchProfile(config.launchProfiles, profileId);
  if (!profile) {
    throw new Error(`Unknown launch profile: ${profileId}`);
  }
  return profile;
}

function buildSafetyInstructions(profile: CodexLaunchProfile): string | undefined {
  if (!profile.safetyPolicy) {
    return undefined;
  }

  return profile.safetyPolicy === "full"
    ? buildFullSafetyInstructions()
    : buildRestrictSafetyInstructions();
}

function buildFullSafetyInstructions(): string {
  return buildSafetyInstructionBlock(
    "full",
    [
      "You are running in TeleCodex FULL mode with danger-full-access and approval_policy=never.",
      "Root or sudo commands are pre-authorized when they are necessary for the user's request.",
      "Before destructive deletion, create a practical backup first. If a backup is not practical, stop and ask the user for explicit confirmation before deleting.",
      "Treat destructive deletion broadly: rm/unlink, recursive removal, truncation, overwrite-by-move, git clean/reset, database drops, package removals, and service data deletion.",
      "Keep changes scoped to the user's request and report any destructive or root-level action clearly.",
    ],
  );
}

function buildRestrictSafetyInstructions(): string {
  return buildSafetyInstructionBlock(
    "restrict",
    [
      "You are running in TeleCodex RESTRICT mode with danger-full-access and approval_policy=never, but you must behave conservatively.",
      "Do not run root or sudo commands unless the user explicitly confirms that specific action in the conversation.",
      "Before destructive deletion, create a practical backup first. If a backup is not practical, stop and ask the user for explicit confirmation before deleting.",
      "Treat destructive deletion broadly: rm/unlink, recursive removal, truncation, overwrite-by-move, git clean/reset, database drops, package removals, and service data deletion.",
      "Prefer reversible edits, narrow commands, and workspace-local changes. Explain when you are stopping for confirmation.",
    ],
  );
}

function buildSafetyInstructionBlock(policy: CodexSafetyPolicy, lines: string[]): string {
  return [
    `TeleCodex launch safety policy: ${policy}.`,
    ...lines,
  ].join("\n");
}

function buildCodexEnv(apiKey?: string): Record<string, string> {
  const env: Record<string, string> = {};

  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }

  if (apiKey) {
    env.CODEX_API_KEY = apiKey;
  }

  return env;
}

function computeTextDelta(previousText: string, nextText: string): string {
  return nextText.startsWith(previousText) ? nextText.slice(previousText.length) : nextText;
}

function truncate(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`;
}
