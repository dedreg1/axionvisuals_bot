import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const dataDir = path.join(__dirname, "data");
const envFile = path.join(__dirname, "support-bot.env");
const ticketsFile = path.join(dataDir, "support-tickets.json");
const usersFile = path.join(dataDir, "users.json");
const ordersFile = path.join(dataDir, "orders.json");
const keysFile = path.join(dataDir, "keys.json");

const STATUS = {
  open: "Открыт",
  work: "В работе",
  closed: "Закрыт",
};

const STATUS_MARK = {
  open: "🟢 Открыт",
  work: "🟡 В работе",
  closed: "⚫ Закрыт",
};

const UI_LINE = "━━━━━━━━━━━━";

async function loadEnv() {
  if (!existsSync(envFile)) return;
  const text = await readFile(envFile, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const index = trimmed.indexOf("=");
    if (index === -1) continue;
    const key = trimmed.slice(0, index).trim();
    const value = trimmed.slice(index + 1).trim();
    if (key && !process.env[key]) process.env[key] = value;
  }
}

await mkdir(dataDir, { recursive: true });
await loadEnv();

const token = process.env.BOT_TOKEN;
const adminChatId = process.env.ADMIN_CHAT_ID || "";
const brandName = process.env.BOT_BRAND || "AxionVisuals";
const port = Number(process.env.PORT || 3000);

if (!token) {
  console.error("No BOT_TOKEN. Create support-bot.env from support-bot.env.example");
  process.exit(1);
}

let offset = 0;
let tickets = await readJson(ticketsFile, []);
const userStates = new Map();
let retryDelayMs = 2500;

http
  .createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    response.end(`${brandName} support bot is running\n`);
  })
  .listen(port, () => {
    console.log(`Health server listening on port ${port}`);
  });

async function readJson(filePath, fallback) {
  try {
    return JSON.parse((await readFile(filePath, "utf8")).replace(/^\uFEFF/, ""));
  } catch {
    return fallback;
  }
}

async function writeJson(filePath, value) {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function saveTickets() {
  await writeJson(ticketsFile, tickets);
}

function nextTicketId() {
  return Math.max(123, ...tickets.map((ticket) => Number(ticket.id) || 0)) + 1;
}

function escapeHtml(value = "") {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function api(method, payload = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 35000);
  let response;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }

  const raw = await response.text();
  let result;
  try {
    result = JSON.parse(raw);
  } catch {
    throw new Error(`Telegram ${method} HTTP ${response.status}: ${raw.slice(0, 120)}`);
  }
  if (!result.ok) throw new Error(result.description || `Telegram ${method} failed`);
  return result.result;
}

async function send(chatId, text, extra = {}) {
  return api("sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: false,
    ...extra,
  });
}

async function copyMessage(toChatId, fromChatId, messageId, extra = {}) {
  return api("copyMessage", {
    chat_id: toChatId,
    from_chat_id: fromChatId,
    message_id: messageId,
    ...extra,
  });
}

function isAdminChat(message) {
  return String(message.chat?.id) === String(adminChatId);
}

function isCommand(message, command) {
  const text = String(message.text || "").trim().toLowerCase();
  return text === `/${command}` || text.startsWith(`/${command}@`);
}

function userLabel(user = {}) {
  const name = [user.first_name, user.last_name].filter(Boolean).join(" ");
  const username = user.username ? `@${user.username}` : "";
  return [name, username, `id:${user.id}`].filter(Boolean).join(" ");
}

function formatUserLabel(value = "") {
  const label = String(value);
  const idMatch = label.match(/\s*id:(\d+)\s*$/);
  const withoutId = idMatch ? label.slice(0, idMatch.index).trim() : label.trim();
  const usernameMatch = withoutId.match(/(?:^|\s)(@[^\s]+)$/);
  const username = usernameMatch ? usernameMatch[1] : "";
  const name = usernameMatch ? withoutId.slice(0, usernameMatch.index).trim() : withoutId;
  return [
    name ? `Пользователь: ${escapeHtml(name)}` : "Пользователь: -",
    username ? `Telegram: ${escapeHtml(username)}` : "",
    idMatch ? `ID: <code>${escapeHtml(idMatch[1])}</code>` : "",
  ].filter(Boolean).join("\n");
}

function messageKind(message) {
  if (message.photo) return "photo";
  if (message.video) return "video";
  if (message.animation) return "gif";
  if (message.document) return "file";
  if (message.sticker) return "sticker";
  if (message.voice) return "voice";
  if (message.video_note) return "video_note";
  if (message.text) return "text";
  return "message";
}

function ticketByAdminMessage(messageId) {
  return tickets.find((ticket) => Array.isArray(ticket.adminMessageIds) && ticket.adminMessageIds.includes(messageId));
}

function ticketById(value) {
  const id = Number(String(value || "").replace("#", ""));
  return tickets.find((ticket) => Number(ticket.id) === id);
}

function openTicketsByUser(chatId) {
  return tickets.filter((ticket) => String(ticket.userChatId) === String(chatId) && ticket.status !== "closed");
}

function latestOpenTicketByUser(chatId) {
  return openTicketsByUser(chatId).slice(-1)[0];
}

function ticketSummary(ticket) {
  const uid = ticket.uid ? `\nUID: <code>${escapeHtml(ticket.uid)}</code>` : "";
  return [
    `🎫 <b>Обращение #${ticket.id}</b>`,
    UI_LINE,
    `Тип: <b>${escapeHtml(ticket.typeLabel)}</b>`,
    `Статус: <b>${STATUS_MARK[ticket.status] || ticket.status}</b>${uid}`,
    formatUserLabel(ticket.userLabel),
    `Сообщений: ${ticket.messages.length}`,
  ].join("\n");
}

function mainKeyboard() {
  return {
    keyboard: [["🆔 Помощь по UID", "❓ Вопрос"], ["🎫 Мои обращения"]],
    resize_keyboard: true,
    one_time_keyboard: false,
  };
}

function removeKeyboard() {
  return { remove_keyboard: true };
}

async function handleChatIdCommand(message) {
  if (!isCommand(message, "id")) return false;
  const chat = message.chat || {};
  const lines = [
    "Chat ID:",
    `<code>${chat.id}</code>`,
    "",
    `Type: <code>${chat.type || "unknown"}</code>`,
  ];
  if (chat.title) lines.push(`Title: ${escapeHtml(chat.title)}`);
  if (chat.username) lines.push(`Username: @${escapeHtml(chat.username)}`);
  await send(chat.id, lines.join("\n"));
  return true;
}

async function startUserFlow(chatId) {
  userStates.set(chatId, { step: "choose" });
  await send(chatId, [
    `💬 <b>Поддержка ${escapeHtml(brandName)}</b>`,
    UI_LINE,
    "Выбери, с чем нужна помощь.",
  ].join("\n"), {
    reply_markup: mainKeyboard(),
  });
}

async function createTicket(message, state) {
  const chatId = message.chat.id;
  const ticket = {
    id: nextTicketId(),
    status: "open",
    type: state.type,
    typeLabel: state.type === "visuals" ? "Помощь по UID" : "Общий вопрос",
    uid: state.uid || "",
    userChatId: chatId,
    userId: message.from?.id || null,
    userLabel: userLabel(message.from),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    adminMessageIds: [],
    messages: [
      {
        direction: "user",
        kind: messageKind(message),
        text: message.text || message.caption || "",
        messageId: message.message_id,
        at: new Date().toISOString(),
      },
    ],
  };
  tickets.push(ticket);
  await saveTickets();

  const header = [
    `🆕 <b>Новое обращение #${ticket.id}</b>`,
    UI_LINE,
    `Тип: <b>${escapeHtml(ticket.typeLabel)}</b>`,
    `Статус: <b>${STATUS_MARK[ticket.status]}</b>`,
    ticket.uid ? `UID: <code>${escapeHtml(ticket.uid)}</code>` : "",
    formatUserLabel(ticket.userLabel),
    `chat_id: <code>${chatId}</code>`,
    "",
    "Ответь реплаем на это сообщение или на сообщение ниже.",
  ].filter(Boolean).join("\n");

  const headerMessage = await send(adminChatId, header);
  ticket.adminMessageIds.push(headerMessage.message_id);

  const copied = await copyMessage(adminChatId, chatId, message.message_id);
  ticket.adminMessageIds.push(copied.message_id);
  await saveTickets();

  userStates.delete(chatId);
  await send(chatId, [
    `✅ <b>Обращение #${ticket.id} создано</b>`,
    UI_LINE,
    `Статус: <b>${STATUS_MARK[ticket.status]}</b>`,
    "Ответ придет сюда.",
  ].join("\n"), {
    reply_markup: mainKeyboard(),
  });
}

async function closeTicket(ticket, closedBy) {
  if (!ticket) return false;
  const wasClosed = ticket.status === "closed";
  ticket.status = "closed";
  ticket.updatedAt = new Date().toISOString();
  ticket.closedBy = closedBy;
  await saveTickets();

  const title = wasClosed ? "Обращение уже закрыто" : "Обращение закрыто";
  const lines = [
    `✅ <b>${title}</b>`,
    UI_LINE,
    `Обращение: <b>#${ticket.id}</b>`,
    `Статус: <b>${STATUS_MARK[ticket.status]}</b>`,
  ].join("\n");

  await send(ticket.userChatId, lines, { reply_markup: mainKeyboard() });
  if (adminChatId) {
    await send(adminChatId, [
      `✅ <b>${title}</b>`,
      UI_LINE,
      `Обращение: <b>#${ticket.id}</b>`,
      `Закрыл: <b>${closedBy === "user" ? "игрок" : "админ"}</b>`,
    ].join("\n"));
  }
  return true;
}

async function handleMyTickets(message) {
  const normalized = String(message.text || "").trim().toLowerCase();
  if (normalized !== "🎫 мои обращения" && normalized !== "[#] мои обращения" && normalized !== "мои обращения") return false;
  const ownTickets = openTicketsByUser(message.chat.id).slice(-5).reverse();
  if (!ownTickets.length) {
    await send(message.chat.id, [
      "🎫 <b>Мои обращения</b>",
      UI_LINE,
      "У тебя пока нет обращений.",
    ].join("\n"), { reply_markup: mainKeyboard() });
    return true;
  }
  await send(message.chat.id, ownTickets.map(ticketSummary).join("\n\n"), { reply_markup: mainKeyboard() });
  return true;
}

async function handleUserClose(message) {
  const chatId = message.chat.id;
  const normalized = String(message.text || "").trim().toLowerCase();
  const isCloseCommand = normalized === "/close" || normalized.startsWith("/close ");
  const isCloseButton = normalized === "[x] закрыть последнее" || normalized === "закрыть последнее";
  if (!isCloseCommand && !isCloseButton) return false;

  const [, argRaw = ""] = String(message.text || "").trim().split(/\s+/, 2);
  let ticket = argRaw ? ticketById(argRaw) : latestOpenTicketByUser(chatId);
  if (ticket && String(ticket.userChatId) !== String(chatId)) ticket = null;

  if (!ticket) {
    await send(chatId, [
      "🔎 <b>Открытое обращение не найдено</b>",
      UI_LINE,
      "Закрыть обращение можно командой: <code>/close #124</code>",
      "Или просто <code>/close</code>, если нужно закрыть последнее открытое.",
    ].join("\n"), { reply_markup: mainKeyboard() });
    return true;
  }

  await closeTicket(ticket, "user");
  return true;
}

async function handleUserMessage(message) {
  const chatId = message.chat.id;
  if (String(chatId) === String(adminChatId)) return;

  if (!adminChatId) {
    await send(chatId, `Bot is almost ready.\n\nYour chat id: <code>${chatId}</code>\nPut it into ADMIN_CHAT_ID if this is the admin chat.`);
    return;
  }

  if (isCommand(message, "start")) {
    await startUserFlow(chatId);
    return;
  }

  if (await handleMyTickets(message)) return;
  if (await handleUserClose(message)) return;

  const state = userStates.get(chatId) || { step: "choose" };
  const text = String(message.text || "").trim();
  const normalized = text.toLowerCase();

  if (state.step === "choose") {
    if (normalized === "🆔 помощь по uid" || normalized === "[uid] помощь" || normalized === "помощь по uid" || normalized === "визуалы") {
      userStates.set(chatId, { step: "uid", type: "visuals" });
      await send(chatId, [
        "🆔 <b>Помощь по UID</b>",
        UI_LINE,
        "Напиши UID аккаунта числом от 1 и выше.",
      ].join("\n"), { reply_markup: removeKeyboard() });
      return;
    }
    if (normalized === "❓ вопрос" || normalized === "[?] вопрос" || normalized === "просто вопрос") {
      userStates.set(chatId, { step: "message", type: "general", uid: "" });
      await send(chatId, [
        "❓ <b>Общий вопрос</b>",
        UI_LINE,
        "Опиши вопрос одним сообщением.",
        "Можно прикрепить фото, видео, гифку, файл или ссылку.",
      ].join("\n"), {
        reply_markup: removeKeyboard(),
      });
      return;
    }
    await send(chatId, [
      "📌 <b>Тип обращения</b>",
      UI_LINE,
      "Выбери вариант на клавиатуре ниже.",
    ].join("\n"), { reply_markup: mainKeyboard() });
    return;
  }

  if (state.step === "uid") {
    if (!/^\d+$/.test(text) || Number(text) < 1) {
      await send(chatId, [
        "⚠️ <b>UID не подходит</b>",
        UI_LINE,
        "Нужно число от 1 и выше.",
        "Напиши UID ещё раз.",
      ].join("\n"));
      return;
    }
    userStates.set(chatId, { step: "message", type: "visuals", uid: text });
    await send(chatId, [
      "✅ <b>UID принят</b>",
      UI_LINE,
      "Теперь опиши проблему одним сообщением.",
      "Можно прикрепить фото, видео, гифку, файл или ссылку.",
    ].join("\n"));
    return;
  }

  if (state.step === "message") {
    await createTicket(message, state);
  }
}

async function handleAdminReply(message) {
  if (!isAdminChat(message)) return false;
  const replyId = message.reply_to_message?.message_id;
  const ticket = ticketByAdminMessage(replyId);
  if (!ticket) return false;

  if (message.text) {
    await send(ticket.userChatId, [
      `💬 <b>Ответ поддержки ${escapeHtml(brandName)}</b>`,
      UI_LINE,
      `Обращение: <b>#${ticket.id}</b>`,
      "",
      escapeHtml(message.text),
    ].join("\n"));
  } else {
    await copyMessage(ticket.userChatId, adminChatId, message.message_id);
  }

  ticket.status = ticket.status === "closed" ? "closed" : "work";
  ticket.updatedAt = new Date().toISOString();
  ticket.messages.push({
    direction: "admin",
    kind: messageKind(message),
    text: message.text || message.caption || "",
    messageId: message.message_id,
    at: new Date().toISOString(),
  });
  await saveTickets();
  await send(adminChatId, [
    `✅ <b>Ответ отправлен</b>`,
    UI_LINE,
    `Обращение: <b>#${ticket.id}</b>`,
    `Статус: <b>${STATUS_MARK[ticket.status]}</b>`,
  ].join("\n"));
  return true;
}

async function handleAdminCommand(message) {
  if (!isAdminChat(message) || !message.text?.startsWith("/")) return false;
  const [commandRaw, argRaw] = message.text.trim().split(/\s+/, 2);
  const command = commandRaw.split("@")[0].toLowerCase();
  const arg = argRaw || "";

  if (command === "/help") {
    await send(adminChatId, [
      "🛠 <b>Команды админа</b>",
      UI_LINE,
      "<code>/help</code> — список команд",
      "<code>/stats</code> — статистика тикетов",
      "<code>/users</code> — последние пользователи сайта",
      "<code>/orders</code> — последние заказы",
      "<code>/keys</code> — последние ключи",
      "<code>/tickets</code> — последние тикеты",
      "<code>/work #124</code> — статус В работе",
      "<code>/close #124</code> — закрыть тикет",
      "<code>/close</code> реплаем — закрыть тикет",
    ].join("\n"));
    return true;
  }

  if (command === "/stats") {
    const open = tickets.filter((ticket) => ticket.status === "open").length;
    const work = tickets.filter((ticket) => ticket.status === "work").length;
    const closed = tickets.filter((ticket) => ticket.status === "closed").length;
    await send(adminChatId, [
      "📊 <b>Статистика тикетов</b>",
      UI_LINE,
      `Всего: <b>${tickets.length}</b>`,
      `Открыт: <b>${open}</b>`,
      `В работе: <b>${work}</b>`,
      `Закрыт: <b>${closed}</b>`,
    ].join("\n"));
    return true;
  }

  if (command === "/tickets") {
    const recent = tickets.slice(-10).reverse();
    await send(adminChatId, recent.length ? recent.map(ticketSummary).join("\n\n") : "🎫 Тикетов пока нет.");
    return true;
  }

  if (command === "/work" || command === "/close") {
    const ticket = arg ? ticketById(arg) : ticketByAdminMessage(message.reply_to_message?.message_id);
    if (!ticket) {
      await send(adminChatId, [
        "🔎 <b>Тикет не найден</b>",
        UI_LINE,
        "Пример: <code>/close #124</code>",
        "Или отправь <code>/close</code> реплаем на сообщение тикета.",
      ].join("\n"));
      return true;
    }
    if (command === "/close") {
      await closeTicket(ticket, "admin");
      return true;
    }
    ticket.status = command === "/work" ? "work" : "closed";
    ticket.updatedAt = new Date().toISOString();
    await saveTickets();
    await send(adminChatId, [
      "✅ <b>Статус обновлен</b>",
      UI_LINE,
      `Обращение: <b>#${ticket.id}</b>`,
      `Статус: <b>${STATUS_MARK[ticket.status]}</b>`,
    ].join("\n"));
    await send(ticket.userChatId, [
      "✅ <b>Статус обращения обновлен</b>",
      UI_LINE,
      `Обращение: <b>#${ticket.id}</b>`,
      `Статус: <b>${STATUS_MARK[ticket.status]}</b>`,
    ].join("\n"));
    return true;
  }

  if (command === "/users") {
    const users = await readJson(usersFile, []);
    const lines = users.slice(-10).reverse().map((user) => {
      const group = user.group || "user";
      const uid = user.uid || "-";
      return `${escapeHtml(user.username || user.name || user.id)} | ${escapeHtml(group)} | UID: <code>${escapeHtml(uid)}</code>`;
    });
    await send(adminChatId, lines.length ? lines.join("\n") : "Пользователей нет.");
    return true;
  }

  if (command === "/orders") {
    const orders = await readJson(ordersFile, []);
    const lines = orders.slice(-10).reverse().map((order) => {
      return `#${escapeHtml(order.id || "-")} | ${escapeHtml(order.contact || "-")} | ${escapeHtml(order.productName || order.productId || "-")} | ${escapeHtml(order.status || "-")}`;
    });
    await send(adminChatId, lines.length ? lines.join("\n") : "Заказов нет.");
    return true;
  }

  if (command === "/keys") {
    const keys = await readJson(keysFile, []);
    const lines = keys.slice(-10).reverse().map((key) => {
      const used = Array.isArray(key.activations) ? key.activations.length : key.usedBy ? 1 : 0;
      const max = key.maxActivations || 1;
      return `<code>${escapeHtml(key.key || "-")}</code> | ${escapeHtml(key.productId || "-")} | ${used}/${max}`;
    });
    await send(adminChatId, lines.length ? lines.join("\n") : "Ключей нет.");
    return true;
  }

  return false;
}

console.log(`${brandName} support bot started`);

while (true) {
  try {
    const updates = await api("getUpdates", {
      offset,
      timeout: 25,
      allowed_updates: ["message"],
    });

    for (const update of updates) {
      offset = update.update_id + 1;
      const message = update.message;
      if (!message) continue;
      if (await handleChatIdCommand(message)) continue;
      if (await handleAdminCommand(message)) continue;
      if (await handleAdminReply(message)) continue;
      await handleUserMessage(message);
    }
    retryDelayMs = 2500;
  } catch (error) {
    const message = error?.name === "AbortError" ? "Telegram request timeout" : error.message;
    console.error(`${message}. Retry in ${Math.round(retryDelayMs / 1000)}s`);
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    retryDelayMs = Math.min(Math.round(retryDelayMs * 1.6), 30000);
  }
}
