import type { ToolExecution, ToolImplementation, ToolResult } from "./registry.ts";

/** What agent_start passes: the brief, what the agent needs to know, the check that makes it done, and optionally the model to run it on. */
export interface AgentStartRequest {
  brief: string;
  context?: string;
  acceptance: string;
  model?: string;
  folder?: string;
}
export interface AgentMessageRequest {
  to: string;
  text: string;
}
/** The engine's agents capability for one chat turn. start() returns, or resolves to, the receipt the model reads. */
export interface AgentsCapability {
  start(request: AgentStartRequest): unknown;
  message(request: AgentMessageRequest): string;
}

// The agent slots act only through the narrow agents capability the engine binds to the calling chat and turn.
const implementation = (
  execute: (
    input: any,
    execution: ToolExecution & { agents: AgentsCapability },
  ) => Promise<ToolResult>,
): ToolImplementation => ({ id: "jai-agents", version: "1", execute });

export const agentTools = {
  agent_start: implementation(
    async ({ brief, context, acceptance, model, folder }: AgentStartRequest, { agents }) => ({
      content: JSON.stringify(await agents.start({ brief, context, acceptance, model, folder })),
    }),
  ),
  agent_message: implementation(async ({ to, text }: AgentMessageRequest, { agents }) => ({
    content: agents.message({ to, text }),
  })),
};
