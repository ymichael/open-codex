#!/usr/bin/env bun
import "dotenv/config";

import type { ChatCompletionMessageParam } from "openai/resources/chat/completions/completions.mjs";
import type { ReviewDecision } from "./utils/agent/review.js";
import type { ApplyPatchCommand } from "./approvals.js";
import type { CommandConfirmation } from "./utils/agent/agent-loop.js";
import type { AppConfig } from "./utils/config.js";

import { AgentLoop } from "./utils/agent/agent-loop.js";
import { AutoApprovalMode } from "./utils/auto-approval-mode.js";
import { loadConfig, setApiKey } from "./utils/config.js";
import { createInputItem } from "./utils/input-utils.js";
import { setInkRenderer } from "./utils/terminal.js";

type ToolCallPayload = {
  name: string;
  arguments: string;
  call_id: string;
  command: Array<string>;
};

type SSEEvent =
  | { event: "message"; data: ChatCompletionMessageParam }
  | { event: "tool_call"; data: ToolCallPayload }
  | { event: "tool_result"; data: { call_id: string; output: string; exit_code: number } }
  | { event: "error"; data: { message: string } }
  | { event: "done"; data: { session_id: string } }
  | { event: "loading"; data: { loading: boolean } };

function sendSSE(event: SSEEvent): void {
  const output = `event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`;
  process.stdout.write(output);
}

function readStdinLine(): Promise<string> {
  return new Promise((resolve) => {
    const onData = (data: Buffer) => {
      process.stdin.off("data", onData);
      process.stdin.off("error", onError);
      process.stdin.pause();
      resolve(data.toString("utf-8").trim());
    };
    const onError = (err: Error) => {
      process.stdin.off("data", onData);
      process.stdin.off("error", onError);
      process.stdin.pause();
      resolve("deny");
    };
    process.stdin.on("data", onData);
    process.stdin.on("error", onError);
    process.stdin.resume();
  });
}

async function getConfirmation(
  command: Array<string>,
  applyPatch: ApplyPatchCommand | undefined,
  approvalPolicy: AutoApprovalMode,
): Promise<CommandConfirmation> {
  if (approvalPolicy === AutoApprovalMode.FULL_AUTO) {
    return { review: "yes" as ReviewDecision, applyPatch };
  }

  sendSSE({
    event: "tool_call",
    data: {
      name: applyPatch ? "apply_patch" : "shell",
      arguments: applyPatch ? JSON.stringify(applyPatch) : JSON.stringify({ command }),
      call_id: command.join(" "),
      command,
    },
  });

  const response = await readStdinLine();
  const lower = response.toLowerCase();

  if (lower === "yes" || lower === "y" || lower === "approve") {
    return { review: "yes" as ReviewDecision, applyPatch };
  }
  if (lower === "no_continue" || lower === "stop" || lower === "deny") {
    return { review: "no_continue" as ReviewDecision };
  }
  return { review: "no" as ReviewDecision };
}

async function main(): Promise<void> {
  const prompt = process.argv[2];
  if (!prompt) {
    sendSSE({ event: "error", data: { message: "Usage: sse-agent <prompt>" } });
    process.exit(1);
  }

  setInkRenderer({ clear: () => {}, unmount: () => {} } as never);

  const config = loadConfig(undefined, undefined, { cwd: process.cwd() });

  const approvalModeEnv = process.env["CODEX_APPROVAL_MODE"];
  const approvalMode: AutoApprovalMode = (
    approvalModeEnv === "full-auto"
      ? AutoApprovalMode.FULL_AUTO
      : approvalModeEnv === "auto-edit"
        ? AutoApprovalMode.AUTO_EDIT
        : config.approvalMode ?? AutoApprovalMode.SUGGEST
  ) as AutoApprovalMode;

  const model = process.env["CODEX_MODEL"] ?? config.model;
  const provider = process.env["CODEX_PROVIDER"] ?? config.provider;

  const agentConfig: AppConfig = {
    ...config,
    model,
    provider,
    approvalMode,
  };

  if (process.env["OPENAI_API_KEY"]) {
    setApiKey(process.env["OPENAI_API_KEY"]);
  }

  const agent = new AgentLoop({
    model: agentConfig.model,
    config: agentConfig,
    instructions: agentConfig.instructions,
    approvalPolicy: approvalMode,
    onItem: (item: ChatCompletionMessageParam) => {
      sendSSE({ event: "message", data: item });
    },
    onLoading: (loading: boolean) => {
      sendSSE({ event: "loading", data: { loading } });
    },
    getCommandConfirmation: async (
      command: Array<string>,
      applyPatch?: ApplyPatchCommand,
    ) => getConfirmation(command, applyPatch, approvalMode),
    onReset: () => {},
  });

  const inputItem = await createInputItem(prompt, []);
  await agent.run([inputItem]);

  // Small delay to let the final onLoading(false) flush via setTimeout
  await new Promise((r) => setTimeout(r, 50));
  sendSSE({ event: "done", data: { session_id: agent.sessionId } });
}

main().catch((err) => {
  sendSSE({ event: "error", data: { message: err instanceof Error ? err.message : String(err) } });
  process.exit(1);
});
