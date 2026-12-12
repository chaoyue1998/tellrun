import { defineImPlugin } from "../../plugin.js";
import { configureWeixin } from "./auth.js";
import { weixinEnv, weixinSchema } from "./config.js";

export const weixinPlugin = defineImPlugin({
  id: "weixin",
  label: "WeChat (ClawBot)",
  schema: weixinSchema,
  envPrefix: "WEIXIN_",
  secretFields: [
    "token",
    "WEIXIN_BOT_TOKEN",
    "bot_token",
    "context_token",
    "replyContext",
    "pollCursor",
    "get_updates_buf",
    "typing_ticket",
    "aeskey",
    "aes_key",
  ],
  capabilities: {
    markdownLimit: 2000,
    deduplicationTtlMs: 86_400_000,
    attachments: "separate",
    choices: "numbered",
    editMessages: false,
  },
  readEnv: weixinEnv,
  configure: configureWeixin,
  async createConnection(config, context) {
    const { createWeixinConnection } = await import("./connection.js");
    return createWeixinConnection(config, context);
  },
});
