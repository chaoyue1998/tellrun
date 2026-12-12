import { randomBytes } from "node:crypto";
import { z } from "zod";
import { tellrunVersion } from "../../../version.js";
import type { WeixinConfig } from "./config.js";

export const loginOrigin = "https://ilinkai.weixin.qq.com";
export const weixinOrigin = z
  .string()
  .trim()
  .refine((value) => {
    const url = URL.parse(value);
    return (
      url !== null &&
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash &&
      /\.(?:weixin\.qq|wechat)\.com$/u.test(url.hostname)
    );
  });

export class WeixinError extends Error {
  constructor(
    readonly code: string | number,
    readonly retryAfterSeconds?: number,
  ) {
    super(`WeChat ClawBot request failed (${code}).`);
  }

  get unauthorized() {
    return this.code === 401 || this.code === 403;
  }

  get transient() {
    return (
      this.code === "timeout" ||
      this.code === "network" ||
      this.code === 408 ||
      this.code === 429 ||
      (typeof this.code === "number" && this.code >= 500)
    );
  }
}

const resultSchema = z.object({ ret: z.number().nullish(), errcode: z.number().nullish() });

// iLink uses uint64 identifiers, including numbers larger than Number.MAX_SAFE_INTEGER.
function parseId(key: string, value: unknown, context?: { source?: string }) {
  if (typeof value === "number" && ["message_id", "msg_id", "svr_id", "seq"].includes(key))
    return context?.source ?? String(value);
  return value;
}

export async function requestWeixin<T>(
  url: URL,
  schema: z.ZodType<T>,
  signal: AbortSignal,
  body?: object,
  token?: string,
): Promise<T> {
  const headers = new Headers({
    "iLink-App-Id": "bot",
    "iLink-App-ClientVersion": String(3 << 16),
  });
  if (body) {
    headers.set("Content-Type", "application/json");
    headers.set("AuthorizationType", "ilink_bot_token");
    headers.set(
      "X-WECHAT-UIN",
      Buffer.from(String(randomBytes(4).readUInt32BE())).toString("base64"),
    );
  }
  if (token) headers.set("Authorization", `Bearer ${token}`);

  let raw: string;
  try {
    const response = await fetch(url, {
      headers,
      signal,
      redirect: "error",
      ...(body && { method: "POST", body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      const seconds = Number(response.headers.get("retry-after"));
      throw new WeixinError(
        response.status,
        Number.isFinite(seconds) && seconds > 0 ? seconds : undefined,
      );
    }
    raw = await response.text();
  } catch (error) {
    if (error instanceof WeixinError) throw error;
    if (signal.aborted && signal.reason?.name === "TimeoutError") throw new WeixinError("timeout");
    throw new WeixinError("network");
  }
  let data: unknown;
  try {
    data = !raw.trim() && url.pathname === "/ilink/bot/sendtyping" ? {} : JSON.parse(raw, parseId);
  } catch {
    throw new WeixinError("invalid_response");
  }
  const result = resultSchema.safeParse(data);
  if (!result.success) throw new WeixinError("invalid_response");
  const { ret, errcode } = result.data;
  if (ret === -14 || errcode === -14) throw new WeixinError(-14);
  if (errcode) throw new WeixinError(errcode);
  if (ret) throw new WeixinError(ret);
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new WeixinError("invalid_response");
  return parsed.data;
}

export function botRequest<T>(
  config: WeixinConfig,
  method: "getupdates" | "sendmessage" | "getuploadurl" | "getconfig" | "sendtyping",
  body: object,
  schema: z.ZodType<T>,
  signal: AbortSignal,
  timeout = 15_000,
) {
  return requestWeixin(
    new URL(`/ilink/bot/${method}`, config.baseUrl),
    schema,
    AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    {
      ...body,
      base_info: {
        channel_version: `3.0.0/tellrun-${tellrunVersion}`,
        bot_agent: `Tellrun/${tellrunVersion}`,
      },
    },
    config.token,
  );
}

const botConfigSchema = z.object({ typing_ticket: z.string().nullish() });

export function getWeixinBotConfig(config: WeixinConfig, signal: AbortSignal, context?: string) {
  return botRequest(
    config,
    "getconfig",
    { ilink_user_id: config.ownerId, context_token: context },
    botConfigSchema,
    signal,
    5_000,
  );
}
