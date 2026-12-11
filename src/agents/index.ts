import { type AgentType, agentDefinitions, type Config, configuredAgents } from "../config.js";
import { type Agent, AgentError, type AgentRegistry } from "../core/types.js";
import { createAgyAgent } from "./agy/index.js";
import { createCodexAgent } from "./codex/index.js";

export function createAgent(type: AgentType, path: string): Promise<Agent> {
  switch (type) {
    case "codex":
      return createCodexAgent(path);
    case "agy":
      return createAgyAgent(path);
  }
}

function unavailableAgent(type: AgentType, path: string, error: unknown): Agent {
  const { name, envVar } = agentDefinitions[type];
  const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
  const reason = `${name} is unavailable: ${missing ? "executable not found" : "CLI startup check failed"} (${path}). Check ${envVar} or run tellrun setup.`;
  const reject = async (): Promise<never> => {
    throw new AgentError(reason);
  };
  return {
    name,
    version: "Unavailable",
    unavailableReason: reason,
    permissionModes: [],
    listSessions: reject,
    listDirectories: reject,
    createSession: reject,
    readSession: reject,
    readLastResult: reject,
    listModels: reject,
    describeModel: reject,
    readUsage: reject,
    run: reject,
    steer: reject,
    respond: reject,
    disconnect() {},
    interrupt() {},
  };
}

export async function createAgentRegistry(config: Config): Promise<AgentRegistry> {
  const entries = configuredAgents(config);
  const loaded = await Promise.all(
    entries.map(async ({ type, path }) => {
      try {
        return [type, await createAgent(type, path)] as const;
      } catch (error) {
        return [type, unavailableAgent(type, path, error)] as const;
      }
    }),
  );
  if (loaded.every(([, agent]) => agent.unavailableReason)) {
    throw new Error(
      `No coding agent is available. ${loaded.map(([, agent]) => agent.unavailableReason).join(" ")}`,
    );
  }
  const map = new Map<string, Agent>(loaded);
  const defaultId = config.defaultAgent;
  const fallback = map.get(defaultId);
  if (!fallback) throw new Error(`Default agent "${defaultId}" not initialized.`);

  return {
    defaultId,
    list: () =>
      loaded.map(([id, agent]) => ({
        id,
        label: agent.unavailableReason
          ? `${agent.name} (unavailable)`
          : `${agent.name} (${agent.version})`,
      })),
    has: (id) => map.has(id),
    get: (id) => (id ? map.get(id) : undefined),
    resolve: (id) => (id ? map.get(id) : undefined) ?? fallback,
    all: () => [...map.values()],
  };
}
