import { z } from "zod";
import { loginOrigin, weixinOrigin } from "./api.js";

const identifier = z.string().trim().min(1).regex(/^\S+$/u);
export const weixinSchema = z.strictObject({
  botId: identifier,
  ownerId: identifier,
  token: z
    .string()
    .trim()
    .regex(/^[\x21-\x7e]+$/),
  baseUrl: weixinOrigin.default(loginOrigin),
});
export type WeixinConfig = z.output<typeof weixinSchema>;

export function weixinEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return {
    ...(env.WEIXIN_BOT_ID !== undefined && { botId: env.WEIXIN_BOT_ID }),
    ...(env.WEIXIN_OWNER_ID !== undefined && { ownerId: env.WEIXIN_OWNER_ID }),
    ...(env.WEIXIN_BOT_TOKEN !== undefined && { token: env.WEIXIN_BOT_TOKEN }),
    ...(env.WEIXIN_BASE_URL !== undefined && { baseUrl: env.WEIXIN_BASE_URL }),
  };
}
