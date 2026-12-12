import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { ChannelIdentity } from "../../../core/types.js";
import type { ImContext } from "../../plugin.js";
import { botRequest, getWeixinBotConfig, WeixinError } from "./api.js";
import type { WeixinConfig } from "./config.js";

const typingResult = z.object({});

// An independent loop keeps slow typing requests out of polling and message delivery.
export async function runWeixinTyping(
  config: WeixinConfig,
  channel: ChannelIdentity,
  { state, logger }: Pick<ImContext, "state" | "logger">,
  available: () => boolean,
  signal: AbortSignal,
) {
  let ticket: string | undefined;
  let context: string | undefined;
  let refreshAt = 0;
  while (!signal.aborted) {
    const ready = available() && state.replyRetryAt(channel) <= Date.now();
    const working = ready && state.hasWorkingTask(channel);
    if (!ready) {
      ticket = undefined;
    } else if (working ? Date.now() >= refreshAt : ticket) {
      try {
        const token = state.pollingState(channel).replyContext;
        if (working && (!ticket || token !== context)) {
          context = token;
          ticket = (await getWeixinBotConfig(config, signal, token)).typing_ticket || undefined;
        }
        if (ticket && available() && !signal.aborted) {
          const typing = working && state.hasWorkingTask(channel);
          await botRequest(
            config,
            "sendtyping",
            { ilink_user_id: config.ownerId, typing_ticket: ticket, status: typing ? 1 : 2 },
            typingResult,
            signal,
            5_000,
          );
          if (!typing) ticket = undefined;
          refreshAt = typing ? Date.now() + 5_000 : 0;
        } else refreshAt = Date.now() + 60_000;
      } catch (error) {
        if (signal.aborted) return;
        if (!(error instanceof WeixinError)) throw error;
        ticket = undefined;
        refreshAt = Date.now() + (error.retryAfterSeconds ?? 30) * 1_000;
        logger.warn({ code: error.code }, "WeChat typing update failed; task continues");
      }
    }
    await delay(500, undefined, { signal });
  }
}
