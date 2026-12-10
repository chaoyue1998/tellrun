import type { Logger } from "pino";
import type { Config } from "../config.js";
import type { createRelayService } from "../core/relay.js";
import type { ImPluginStatus } from "../core/types.js";
import { type DeliveryState, deliverReplies } from "./delivery.js";
import type { ImConnection, ImContext, ImPlugin, ImSource } from "./plugin.js";

export function startImPlugins(options: {
  plugins: ReadonlyMap<string, ImPlugin>;
  config: Pick<Config, "enabledIms" | "im">;
  state: ImContext["state"] & DeliveryState;
  relay: Pick<
    ReturnType<typeof createRelayService>,
    "addSource" | "removeSource" | "handleMessage"
  >;
  logger: Logger;
  onReady(label: string): void | Promise<void>;
}) {
  const { config, relay, logger } = options;
  const connections = new Map<ImConnection, AbortController>();
  const statuses = new Map<string, ImPluginStatus>();
  const cleanups: Promise<void>[] = [];
  const cleanupErrors: unknown[] = [];
  let stopping = false;
  let ready: Promise<void> | undefined;

  function stopConnection(connection: ImConnection) {
    const shutdown = connections.get(connection);
    if (!shutdown) return;
    connections.delete(connection);
    shutdown.abort();
    cleanups.push(
      (async () => {
        try {
          await connection.stop();
        } catch (error) {
          cleanupErrors.push(error);
        }
      })(),
    );
  }

  function stop() {
    stopping = true;
    for (const connection of connections.keys()) stopConnection(connection);
  }

  async function run(id: string) {
    const plugin = options.plugins.get(id);
    if (!plugin) throw new Error(`Unknown IM plugin: ${id}`);
    const label = plugin.label;
    statuses.set(id, { label, state: "connecting" });
    function reportStatus(state: ImPluginStatus["state"], detail?: string) {
      if (!stopping && statuses.get(id)?.state !== "stopped")
        statuses.set(id, detail ? { label, state, detail } : { label, state });
    }
    let connection: ImConnection | undefined;
    let source: ImSource | undefined;
    const shutdown = new AbortController();
    try {
      try {
        connection = await plugin.createConnection(config.im[id], {
          state: options.state,
          logger,
          capabilities: plugin.capabilities,
          reportStatus,
          handleMessage: (message) => {
            if (message.channel.platform !== id) throw new Error(`Invalid IM channel for ${id}`);
            return relay.handleMessage(message);
          },
        });
        connections.set(connection, shutdown);
        if (stopping) return;
        source = await connection.initialize();
        if (source && source.platform !== id) throw new Error(`Invalid IM source for ${id}`);
      } catch (error) {
        reportStatus("stopped", "initialization failed");
        if (stopping) return;
        if (config.enabledIms.length === 1) throw error;
        logger.error(
          { platform: id, errorType: error instanceof Error ? error.name : "UnknownError" },
          "Cannot initialize messaging platform. Check credentials and restart Tellrun.",
        );
        return;
      }
      if (!source || stopping) return;
      reportStatus("online");
      relay.addSource(source, connection.prepareAttachments);
      try {
        ready ??= Promise.resolve(options.onReady(plugin.label));
        await ready;
        if (!stopping) {
          const input = connection.start();
          const workers = [input];
          for (const kind of ["priority", "text", "attachment"] as const)
            workers.push(
              deliverReplies(kind, source, connection, options.state, logger, shutdown.signal),
            );
          try {
            await Promise.race(workers);
          } finally {
            stopConnection(connection);
            await Promise.allSettled(workers);
          }
          // Also surface a failed receipt write while other workers were shutting down.
          await Promise.all(workers);
        }
      } finally {
        relay.removeSource(source);
      }
    } finally {
      if (statuses.get(id)?.state !== "stopped") statuses.set(id, { label, state: "stopped" });
      if (connection) stopConnection(connection);
    }
  }

  const workers = config.enabledIms.map(run);
  const done = (async () => {
    try {
      await Promise.all(workers);
      if (!stopping) throw new Error("All messaging platforms have stopped.");
    } finally {
      stop();
      await Promise.allSettled(workers);
      await Promise.all(cleanups);
    }
    if (cleanupErrors.length)
      throw new AggregateError(cleanupErrors, "Cannot stop messaging plugins.");
  })();
  return { done, stop, statuses: (): readonly ImPluginStatus[] => [...statuses.values()] };
}
