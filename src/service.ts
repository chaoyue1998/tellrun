import { join } from "node:path";
import { agentDefinitions, appDirectory, configuredAgents, loadConfig } from "./config.js";
import { manageLaunchdService } from "./launchd.js";
import { manageSystemdService } from "./systemd.js";

export type ServiceAction = "start" | "stop" | "restart" | "status" | "logs" | "uninstall";

export type ServiceOptions = { enable?: boolean; follow?: boolean };

export async function manageService(action: ServiceAction, options: ServiceOptions = {}) {
  if (action === "status") {
    let agentLine = "";
    try {
      const config = loadConfig({});
      const list = configuredAgents(config)
        .map(
          ({ type, path }) =>
            `${agentDefinitions[type].label} (${path})${type === config.defaultAgent ? " [default]" : ""}`,
        )
        .join(", ");
      agentLine = `\nAgents: ${list}`;
    } catch {}
    console.log(
      `Config: ${join(appDirectory, "config.json")}\nSchedules: ${join(appDirectory, "cron.json")}\nState: ${join(appDirectory, "state.json")}${agentLine}`,
    );
  }
  if (process.platform === "darwin") return manageLaunchdService(action, options);
  if (process.platform === "linux") return manageSystemdService(action, options);
  throw new Error("Background mode requires Linux or macOS. Use tellrun run instead.");
}
