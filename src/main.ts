import { execFile } from "node:child_process";
import { readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { createAgentRegistry } from "./agents/index.js";
import { appDirectory, configuredAgents, loadConfig } from "./config.js";
import { createRelayService } from "./core/relay.js";
import { createState } from "./core/state.js";
import { imPlugins } from "./im/registry.js";
import { startImPlugins } from "./im/runtime.js";
import { createLogger } from "./logger.js";
import { openStore, type Store } from "./storage/store.js";
import { createUpdateChecker } from "./updates.js";

const logger = createLogger();
const readyFile =
  process.platform === "darwin" && process.env.TELLRUN_LAUNCHD === "1"
    ? join(appDirectory, "launchd.ready")
    : undefined;
let store: Store | undefined;
let ims: ReturnType<typeof startImPlugins> | undefined;
let relay: ReturnType<typeof createRelayService> | undefined;
const running: Promise<void>[] = [];
let phase = "Loading config";
let stopping = false;
let restarting = false;

function clearReady() {
  if (!readyFile) return;
  try {
    if (readFileSync(readyFile, "utf8") === String(process.pid)) rmSync(readyFile);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
      logger.warn("Cannot clear service readiness.");
  }
}

function stop(signal?: NodeJS.Signals) {
  if (signal) restarting = false;
  if (stopping) return;
  stopping = true;
  clearReady();
  logger.info("Stopping service");
  ims?.stop();
  relay?.stop();
}

process.once("SIGINT", stop);
process.once("SIGTERM", stop);

try {
  const config = loadConfig();
  phase = "Loading state";
  store = openStore();
  if (readyFile) rmSync(readyFile, { force: true });
  phase = "Checking agents";
  const agents = await createAgentRegistry(config);
  for (const agent of agents.all()) {
    if (agent.unavailableReason) logger.warn({ agent: agent.name }, agent.unavailableReason);
    else logger.info({ agent: agent.name, version: agent.version }, "Agent CLI ready");
  }
  phase = "Loading schedules";
  const state = createState({
    initialState: store.initialState,
    readCrons: store.readCrons,
    saveCrons: store.saveCrons,
    save: store.save,
    cwd: realpathSync(process.cwd()),
    defaultAgent: config.defaultAgent,
    availableAgents: configuredAgents(config).map((entry) => entry.type),
    capabilitiesFor: (id) => {
      const plugin = imPlugins.get(id);
      if (!plugin) throw new Error(`Unknown IM plugin: ${id}`);
      return plugin.capabilities;
    },
    platformLabel: (id) => imPlugins.get(id)?.label ?? id,
    agentLabel: (id) => agents.get(id)?.name ?? id,
    permissionLabel: (agentId, mode) => {
      const modes = agents.get(agentId)?.permissionModes;
      return (
        modes?.find((option) => option.id === mode)?.label ?? mode ?? modes?.[0]?.label ?? "Default"
      );
    },
  });

  if (!stopping) {
    const service = createRelayService({
      state,
      agents,
      imStatuses: () => ims?.statuses() ?? [],
      updates: createUpdateChecker(config.updateProxyUrl),
      restart: process.execve
        ? () => {
            restarting = true;
            stop();
          }
        : undefined,
    });
    relay = service;
    phase = "Connecting messaging platforms";
    ims = startImPlugins({
      plugins: imPlugins,
      config,
      state,
      relay: service,
      logger,
      async onReady(platform) {
        if (process.env.NOTIFY_SOCKET)
          await promisify(execFile)(
            "systemd-notify",
            [
              "--ready",
              config.enabledIms.length > 1
                ? "--status=Accepting chat messages"
                : `--status=${platform} connected`,
            ],
            {
              timeout: 5_000,
            },
          );
        if (!stopping && readyFile) writeFileSync(readyFile, String(process.pid), { mode: 0o600 });
        phase = "Processing messages";
      },
    });
    running.push(ims.done, service.run(), service.schedule());
    await Promise.all(running);
  }
} catch (error) {
  process.exitCode = 1;
  const errorCode =
    error instanceof Error &&
    "code" in error &&
    (typeof error.code === "string" || typeof error.code === "number")
      ? error.code
      : undefined;
  logger.fatal(
    {
      phase,
      errorType: error instanceof Error ? error.name : "UnknownError",
      errorCode,
    },
    ["Checking agents", "Loading config", "Loading state", "Loading schedules"].includes(phase) &&
      error instanceof Error
      ? error.message
      : "Service failed",
  );
} finally {
  stopping = true;
  clearReady();
  ims?.stop();
  relay?.stop();
  await Promise.allSettled(running);
  store?.close();
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
  logger.info("Tellrun stopped");
}

if (restarting && !process.exitCode)
  process.execve?.(process.execPath, [
    process.execPath,
    ...process.execArgv,
    ...process.argv.slice(1),
  ]);
