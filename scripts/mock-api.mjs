#!/usr/bin/env node
/**
 * Local mock of the Telegram Bot API for development/testing.
 * Accepts every /bot<token>/<method> call, answers {"ok":true,...} and logs
 * the method + payload so you can inspect what the bot sends.
 */
import http from "node:http";

const PORT = Number(process.env.PORT ?? 8081);
const menus = new Map();
const calls = [];
let webhookUrl = "";
let allowedUpdates = [];
let maxConnections = 40;

http
  .createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const method = req.url?.split("/").pop() ?? "?";
      const payload = body ? JSON.parse(body) : {};
      const scope = payload.scope?.type ?? "default";
      const logged = payload.secret_token ? { ...payload, secret_token: "(hidden)" } : payload;
      console.log(`→ ${method}`, JSON.stringify(logged), "\n");

      if (method === "setWebhook") {
        webhookUrl = payload.url;
        allowedUpdates = payload.allowed_updates ?? allowedUpdates;
        maxConnections = payload.max_connections ?? 40;
      }
      if (["sendMessage", "editMessageText", "answerCallbackQuery"].includes(method)) {
        calls.push({ method, ...payload });
      }
      if (method === "answerCallbackQuery" && payload.callback_query_id.startsWith("expired-")) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: query is too old and response timeout expired or query ID is invalid" }));
        return;
      }
      if (method === "sendMessage" && payload.chat_id === 44499) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error_code: 403, description: "Forbidden: bot can't initiate conversation with a user" }));
        return;
      }
      if (method === "deleteWebhook") webhookUrl = "";
      if (method === "setMyCommands") menus.set(scope, payload.commands);

      // Realistic canned responses for the methods the bot depends on.
      const results = {
        getMe: { id: 1, is_bot: true, first_name: "TestBot", username: "test_bot" },
        setWebhook: true,
        deleteWebhook: true,
        getWebhookInfo: {
          url: webhookUrl, has_custom_certificate: false, pending_update_count: 0,
          max_connections: maxConnections, allowed_updates: allowedUpdates,
        },
        getTestCalls: calls,
        answerCallbackQuery: true,
        setMyCommands: true,
        getMyCommands: menus.get(scope) ?? [],
        // id 111 acts as an admin, everyone else is "member"
        getChatMember: payload.user_id
          ? {
              user: { id: payload.user_id, is_bot: false, first_name: "Member" },
              status: payload.user_id === 111 ? "administrator" : "member",
            }
          : { user: { id: 0, is_bot: false }, status: "member" },
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: results[method] ?? { message_id: 999 } }));
    });
  })
  .listen(PORT, () => console.log(`mock Bot API on :${PORT}`));
