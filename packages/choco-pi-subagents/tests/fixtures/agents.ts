import type { AgentConfig, AgentRecord } from "../../src/types.ts";

export function defaultAgentRecord(): AgentRecord {
  return {
    id: "agent-1",
    type: "general-purpose",
    description: "test agent",
    status: "running",
    toolUses: 0,
    startedAt: 0,
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
  };
}

export function makeAgentRecord(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return { ...defaultAgentRecord(), ...overrides };
}

export function defaultAgentConfig(): AgentConfig {
  return {
    name: "general-purpose",
    description: "test agent",
    extensions: true,
    skills: true,
    systemPrompt: "",
    promptMode: "append",
  };
}

export function makeAgentConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return { ...defaultAgentConfig(), ...overrides };
}
