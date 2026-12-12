import { defineImPlugin } from "../../plugin.js";
import { configureTelegram, telegramEnv, telegramSchema } from "./config.js";

export const telegramPlugin = defineImPlugin({
  id: "telegram",
  label: "Telegram",
  schema: telegramSchema,
  envPrefix: "TELEGRAM_",
  secretFields: ["token", "TELEGRAM_BOT_TOKEN"],
  capabilities: {
    markdownLimit: 30_000,
    attachments: "caption",
    choices: "buttons",
    editMessages: true,
  },
  readEnv: telegramEnv,
  configure: configureTelegram,
  async createConnection(config, context) {
    const { createTelegramConnection } = await import("./connection.js");
    return createTelegramConnection(config, context);
  },
});
