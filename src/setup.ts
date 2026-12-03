import type { BotCommand, BotCommandScope, WebhookInfo } from "grammy/types";
import { commands } from "./commands";
import type { Env } from "./types";

type TelegramResult<T = unknown> = { ok: boolean; result?: T; description?: string; error_code?: number };
type WebhookChange = { webhook?: TelegramResult; webhook_warning?: string };
const REQUIRED_UPDATES = ["message", "callback_query"] as const;

export async function handleSetup(url: URL, env: Env, webhookPath: string): Promise<Response> {
  if (url.searchParams.get("key") !== env.WEBHOOK_SECRET) {
    return new Response("forbidden", { status: 403 });
  }

  // TELEGRAM_API_ROOT lets local tests use the mock without hitting Telegram.
  const apiRoot = env.TELEGRAM_API_ROOT ?? "https://api.telegram.org";
  const webhookUrl = `https://${url.host}${webhookPath}`;
  async function call<T = unknown>(method: string, body?: object) {
    const res = await fetch(`${apiRoot}/bot${env.BOT_TOKEN}/${method}`, {
      method: body ? "POST" : "GET",
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json<TelegramResult<T>>() };
  }

  function publish(scope: BotCommandScope, includeAdmin = false) {
    const menu: BotCommand[] = commands
      .filter((cmd) => includeAdmin || !cmd.adminOnly)
      .map(({ name: command, description }) => ({ command, description }));
    return call("setMyCommands", { scope, commands: menu });
  }

  async function registerWebhook(allowedUpdates: readonly string[] = REQUIRED_UPDATES, maxConnections?: number): Promise<WebhookChange> {
    const { data } = await call("setWebhook", {
      url: webhookUrl,
      secret_token: env.WEBHOOK_SECRET,
      allowed_updates: allowedUpdates,
      max_connections: maxConnections,
      drop_pending_updates: false,
    });
    return { webhook: data };
  }

  async function repairSubscriptions(): Promise<WebhookChange> {
    const { data } = await call<WebhookInfo>("getWebhookInfo");
    if (!data.ok) return { webhook: data };
    const info = data.result;
    // No explicit allowlist means Telegram's defaults already include button clicks.
    if (!info?.url || !info.allowed_updates?.length || REQUIRED_UPDATES.every((type) => info.allowed_updates?.includes(type))) {
      return {};
    }
    if (info.url !== webhookUrl || info.has_custom_certificate) {
      return { webhook_warning: "The existing webhook is missing required update types. It was not changed. Enable message and callback_query on its registered endpoint." };
    }
    const allowedUpdates = [...new Set([...info.allowed_updates, ...REQUIRED_UPDATES])];
    return registerWebhook(allowedUpdates, info.max_connections);
  }

  try {
    const mode = url.searchParams.get("mode") ?? "set";
    if (mode === "info" || mode === "delete") {
      const result = mode === "info"
        ? await call("getWebhookInfo")
        : await call("deleteWebhook", { drop_pending_updates: true });
      return Response.json(result.data, { status: result.status });
    }
    if (mode !== "set" && mode !== "commands") {
      return new Response("unknown setup mode", { status: 400 });
    }

    const [publicMenu, adminMenu, webhookChange] = await Promise.all([
      publish({ type: "default" }),
      publish({ type: "all_chat_administrators" }, true),
      mode === "set" ? registerWebhook() : repairSubscriptions(),
    ]);
    const ok = publicMenu.data.ok && adminMenu.data.ok && (webhookChange.webhook?.ok ?? true);
    return Response.json({
      ok,
      commands: { default: publicMenu.data, all_chat_administrators: adminMenu.data },
      ...webhookChange,
    }, { status: ok ? 200 : 502 });
  } catch {
    return Response.json({ ok: false, description: "Could not reach Telegram or read its response." }, { status: 502 });
  }
}
