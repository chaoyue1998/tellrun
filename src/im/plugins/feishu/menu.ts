import type { Client } from "@larksuiteoapi/node-sdk";
import { z } from "zod";
import { commandGroups, commands } from "../../../core/commands.js";

export const feishuMenuEvent = "application.bot.menu_v6";

const botMenus = commandGroups.flatMap(({ id, zh, en, commands }, groupIndex) => [
  {
    menu_id: id,
    sort: groupIndex + 1,
    default_name: zh,
    i18n_name: { zh_cn: zh, en_us: en },
    menu_content_type: 3, // Expand submenu
  },
  ...commands.map(({ command, zh, en }, index) => ({
    menu_id: command,
    parent_menu_id: id,
    sort: index + 1,
    default_name: zh,
    i18n_name: { zh_cn: zh, en_us: en },
    menu_content_type: 2, // Push event
    event_key: command,
  })),
]);

// The SDK's EventDispatcher merges the event envelope header and body before delivery.
export const feishuMenuClick = z.object({
  app_id: z.string(),
  event_id: z.string().min(1),
  event_key: z.enum(commands.map(({ command }) => command)),
  operator: z.object({ operator_id: z.object({ open_id: z.string() }) }),
});

export async function configureFeishuMenu(client: Client) {
  const path = { app_id: client.appId };
  const { applicationConfig, applicationAbility } = client.application.v7;
  const subscription = await applicationConfig.patch({
    path,
    data: { event: { subscription_type: "websocket", add_events: [feishuMenuEvent] } },
  });
  if (subscription.code !== 0) throw new Error("Feishu rejected the menu event subscription.");
  const result = await applicationAbility.patch({
    path,
    data: { bot: { enable: true, bot_menu_enable: true, bot_menus: botMenus } },
  });
  if (result.code !== 0) throw new Error("Feishu rejected the bot menu.");
}
