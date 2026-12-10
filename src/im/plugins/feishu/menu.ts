import type { Client } from "@larksuiteoapi/node-sdk";
import { z } from "zod";

export const feishuMenuEvent = "application.bot.menu_v6";

const groups = [
  {
    id: "sessions",
    labels: ["会话", "Sessions"],
    commands: [
      ["new", "新建会话", "New session"],
      ["list", "切换会话", "Switch session"],
      ["cwd", "项目目录", "Projects"],
      ["last", "最近问答", "History"],
      ["agent", "切换 Agent", "Switch agent"],
    ],
  },
  {
    id: "tasks",
    labels: ["任务", "Tasks"],
    commands: [
      ["status", "运行状态", "Status"],
      ["usage", "查看用量", "Usage"],
      ["cron", "定时任务", "Schedules"],
      ["interrupt", "中断任务", "Interrupt"],
    ],
  },
  {
    id: "settings",
    labels: ["设置", "Settings"],
    commands: [
      ["model", "选择模型", "Model"],
      ["permissions", "权限模式", "Permissions"],
      ["update", "更新服务", "Update"],
      ["restart", "重启服务", "Restart"],
      ["help", "命令帮助", "Help"],
    ],
  },
] as const;

const botMenus = groups.flatMap(({ id, labels: [zh, en], commands }, groupIndex) => [
  {
    menu_id: id,
    sort: groupIndex + 1,
    default_name: zh,
    i18n_name: { zh_cn: zh, en_us: en },
    menu_content_type: 3, // Expand submenu
  },
  ...commands.map(([command, zh, en], index) => ({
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
  event_key: z.enum(groups.flatMap(({ commands }) => commands.map(([command]) => command))),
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
