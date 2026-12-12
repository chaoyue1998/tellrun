import { defineImPlugin } from "../../plugin.js";
import { configureFeishu, feishuEnv, feishuSchema } from "./config.js";

export const feishuPlugin = defineImPlugin({
  id: "feishu",
  label: "Feishu",
  schema: feishuSchema,
  envPrefix: "FEISHU_",
  secretFields: ["appSecret", "FEISHU_APP_SECRET"],
  capabilities: {
    markdownLimit: 4000,
    deduplicationTtlMs: 86_400_000,
    attachments: "separate",
    choices: "buttons",
    editMessages: true,
  },
  readEnv: feishuEnv,
  configure: configureFeishu,
  async createConnection(config, context) {
    const { createFeishuConnection } = await import("./connection.js");
    return createFeishuConnection(config, context);
  },
});
