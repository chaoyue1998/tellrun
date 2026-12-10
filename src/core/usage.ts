import { type Agent, AgentError, type AgentRegistry, type AgentUsage } from "./types.js";

function formatResetTime(resetsAt: number, now = Date.now()) {
  const diffMins = Math.max(0, Math.round((resetsAt - now) / 60_000));
  let relative: string;
  if (diffMins < 1) relative = "soon";
  else if (diffMins < 60) relative = `in ${diffMins}m`;
  else if (diffMins < 1_440) {
    const hours = Math.floor(diffMins / 60);
    const mins = diffMins % 60;
    relative = mins ? `in ${hours}h ${mins}m` : `in ${hours}h`;
  } else {
    const days = Math.floor(diffMins / 1_440);
    const hours = Math.floor((diffMins % 1_440) / 60);
    relative = hours ? `in ${days}d ${hours}h` : `in ${days}d`;
  }
  const timestamp = new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(resetsAt);
  return `resets ${relative} · ${timestamp}`;
}

function formatUsageReport(agentName: string, usage: AgentUsage) {
  const header = [
    `Usage · ${agentName}`,
    usage.plan ? `Plan: ${usage.plan}` : undefined,
    usage.status ? `Status: ${usage.status}` : undefined,
  ]
    .filter((line) => line !== undefined)
    .join("\n");
  const groups = usage.groups.map((group) =>
    [
      group.name,
      ...group.windows.map(
        (window) =>
          `- ${window.label}: ${window.remainingPercent}% left${window.resetsAt ? ` (${formatResetTime(window.resetsAt)})` : ""}`,
      ),
    ].join("\n"),
  );
  const details = usage.details?.length ? usage.details.join("\n") : undefined;
  const sections = [header, ...groups, details].filter((section): section is string =>
    Boolean(section),
  );
  return sections.length > 1 || usage.plan || usage.status
    ? sections.join("\n\n")
    : `${header}\nNo usage data reported.`;
}

export function selectUsageAgents(
  agents: AgentRegistry,
  current: Agent,
  args: string,
): readonly Agent[] | string {
  const target = args.trim().toLowerCase();
  if (!target) return [current];
  if (target === "all") return agents.all();

  const candidates = agents.list();
  const match = candidates.find(
    ({ id }) => id.toLowerCase() === target || agents.get(id)?.name.toLowerCase() === target,
  );
  const agent = match && agents.get(match.id);
  return agent
    ? [agent]
    : `Unknown or unconfigured agent: ${args}.\nUse /usage, /usage all, or /usage <${candidates.map(({ id }) => id).join("|")}>.`;
}

export async function readUsageReport(agents: readonly Agent[], cwd: string, signal: AbortSignal) {
  const sections = await Promise.all(
    agents.map(async (agent) => {
      if (agent.unavailableReason) return `Usage · ${agent.name}\n${agent.unavailableReason}`;
      if (!agent.readUsage)
        return `Usage · ${agent.name}\nUsage query is not supported by this agent.`;
      try {
        return formatUsageReport(agent.name, await agent.readUsage(cwd, signal));
      } catch (error) {
        return `Usage · ${agent.name}\n${error instanceof AgentError ? error.message : "Cannot load usage. Try /usage again."}`;
      }
    }),
  );
  return sections.join("\n\n──────────\n\n");
}
