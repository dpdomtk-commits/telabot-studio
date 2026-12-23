import { deflateRawSync, inflateRawSync } from "node:zlib";
import {
  getServerUserToken,
  registerServerUserToken,
  supabaseAdmin,
} from "@/integrations/supabase/client.server";

const API = "https://api.telegram.org";

export type TelegramSendResult = { ok: boolean; error?: string; result?: any };

// Cache em memória de file_id do Telegram particionado por bot (file_id no Telegram é exclusivo por bot!)
export const telegramFileIdCache = new Map<string, string>();
function fileIdCacheKey(token: string, urlOrFileId: string): string {
  const tokenPrefix = token.split(":")[0] || token.slice(0, 12);
  return `${tokenPrefix}:${urlOrFileId}`;
}
function getCachedTelegramFileId(token: string, urlOrFileId: string): string {
  return telegramFileIdCache.get(fileIdCacheKey(token, urlOrFileId)) || urlOrFileId;
}
function setCachedTelegramFileId(token: string, urlOrFileId: string, fileId: string) {
  if (!urlOrFileId || !fileId) return;
  const key = fileIdCacheKey(token, urlOrFileId);
  telegramFileIdCache.set(key, fileId);
  if (telegramFileIdCache.size > 1000) {
    const first = telegramFileIdCache.keys().next().value;
    if (first) telegramFileIdCache.delete(first);
  }
}

// Cache em memória do bot (TTL 30min com atualização imediata em qualquer edição)
export const BOT_RECORD_TTL_MS = 1_800_000;
export interface BotRecordCacheItem {
  id: string;
  user_id: string;
  token: string;
  status: string;
  webhook_secret: string | null;
  expiresAt: number;
  refreshing?: boolean;
}
export const botDbCache = new Map<string, BotRecordCacheItem>();

export function primeBotDbCache(bot: {
  id: string;
  user_id: string;
  token: string;
  status?: string;
  webhook_secret?: string | null;
}): BotRecordCacheItem {
  const existing = botDbCache.get(bot.id);
  const item: BotRecordCacheItem = {
    id: bot.id,
    user_id: bot.user_id || existing?.user_id || "",
    token: bot.token,
    status: bot.status || "active",
    webhook_secret: bot.webhook_secret !== undefined ? bot.webhook_secret : (existing?.webhook_secret ?? null),
    expiresAt: Date.now() + BOT_RECORD_TTL_MS,
    refreshing: false,
  };
  botDbCache.set(bot.id, item);
  return item;
}

// Cache em memória de fluxo e configurações ativas do bot (TTL 15s + revalidação em segundo plano;
// invalidação imediata ao salvar). TTL curto garante que todas as instâncias da Vercel
// enxerguem a mesma configuração (CTA, planos, etc.) pouco depois de salvar.
const BOT_CONFIG_TTL_MS = 15_000;
interface BotConfigCacheEntry {
  flow: any;
  cfg: any;
  expiresAt: number;
  refreshing?: boolean;
}
export const botConfigCache = new Map<string, BotConfigCacheEntry>();
const botConfigInFlight = new Map<string, Promise<BotConfigCacheEntry>>();

// Cache temporário em memória de códigos PIX gerados (garante fallback de cópia mesmo se DB falhar)
export const pixCodeCache = new Map<string, { code: string; expiresAt: number }>();

export interface CachedChatMessage {
  id: string;
  direction: "in" | "out";
  kind: string;
  body: string;
  file_id: string | null;
  file_name: string | null;
  telegram_message_id: number | null;
  created_at: string;
}

export const leadChatMemoryCache = new Map<string, CachedChatMessage[]>();

export function appendLeadChatMemory(
  keys: Array<string | number | null | undefined>,
  msg: CachedChatMessage,
) {
  for (const rawKey of keys) {
    if (rawKey === null || rawKey === undefined || rawKey === "") continue;
    const k = String(rawKey);
    const list = leadChatMemoryCache.get(k) ?? [];
    if (!list.some((m) => m.id === msg.id)) {
      list.push(msg);
      if (list.length > 200) list.shift();
      leadChatMemoryCache.set(k, list);
    }
  }
}

export function invalidateBotCache(botId: string) {
  botConfigCache.delete(botId);
}

export function setCachedBotConfig(botId: string, flow: any, cfg: any) {
  botConfigCache.set(botId, {
    flow,
    cfg,
    expiresAt: Date.now() + BOT_CONFIG_TTL_MS,
    refreshing: false,
  });
}

async function fetchBotConfigEntry(
  botId: string,
  userId?: string,
  fallbackSnapshot?: any,
): Promise<BotConfigCacheEntry> {
  const existing = botConfigInFlight.get(botId);
  if (existing) return existing;

  const task = (async () => {
    const { normalizeAdvancedConfig } = await import("@/lib/flow-advanced");

    // Banco SEMPRE é a fonte da verdade. O snapshot da URL do webhook só entra como
    // plano B se o banco demorar mais de 700ms (cold start), com TTL curto e revalidação.
    const dbPromise = resolveBotFlow(botId, userId);
    const flow = fallbackSnapshot
      ? await Promise.race([
          dbPromise.catch(() => null),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 700)),
        ])
      : await dbPromise;
    const hasDbConfig = Boolean(flow?.simple_config && typeof flow.simple_config === "object");

    if (!hasDbConfig && fallbackSnapshot) {
      const snapCfg = normalizeAdvancedConfig(fallbackSnapshot as any);
      const snapEntry: BotConfigCacheEntry = {
        flow: { id: botId, is_active: true, simple_config: snapCfg },
        cfg: snapCfg,
        expiresAt: Date.now() + 3_000,
        refreshing: true,
      };
      botConfigCache.set(botId, snapEntry);
      void dbPromise
        .then((freshFlow) => {
          if (freshFlow?.simple_config && typeof freshFlow.simple_config === "object") {
            setCachedBotConfig(botId, freshFlow, normalizeAdvancedConfig(freshFlow.simple_config as any));
          }
        })
        .catch(() => undefined);
      return snapEntry;
    }

    const cfg = normalizeAdvancedConfig((hasDbConfig ? flow!.simple_config : null) as any);
    const ttl = hasDbConfig ? BOT_CONFIG_TTL_MS : 1_000;
    const entry: BotConfigCacheEntry = {
      flow: flow ?? null,
      cfg,
      expiresAt: Date.now() + ttl,
      refreshing: false,
    };
    botConfigCache.set(botId, entry);
    return entry;
  })().finally(() => {
    botConfigInFlight.delete(botId);
  });

  botConfigInFlight.set(botId, task);
  return task;
}

export async function getCachedBotConfig(
  botId: string,
  userId?: string,
  fallbackSnapshot?: any,
): Promise<BotConfigCacheEntry> {
  const now = Date.now();
  const cached = botConfigCache.get(botId);
  if (cached && cached.expiresAt > now) {
    return cached;
  }
  // Cache vencido: responde na hora com a versão anterior e revalida no banco em segundo plano.
  // Assim toda instância converge para a configuração salva em até ~15s, sem travar o lead.
  if (cached && cached.cfg) {
    void fetchBotConfigEntry(botId, userId, fallbackSnapshot).catch(() => undefined);
    return cached;
  }
  return fetchBotConfigEntry(botId, userId, fallbackSnapshot);
}

export const userCredsCache = new Map<string, { pk?: string; expiresAt: number }>();

export async function sendChatAction(
  token: string,
  chatId: number,
  action: "typing" | "upload_photo" | "record_video" | "upload_video" | "choose_sticker" = "typing"
) {
  try {
    return await fetch(`${API}/bot${token}/sendChatAction`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Connection: "keep-alive",
      },
      body: JSON.stringify({ chat_id: chatId, action }),
      signal: AbortSignal.timeout(3_000),
    });
  } catch (err) {
    console.warn("[sendChatAction-err]", err);
  }
}

async function callTelegram(token: string, method: string, body: unknown): Promise<TelegramSendResult> {
  try {
    const res = await fetch(`${API}/bot${token}/${method}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Connection: "keep-alive",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const json = (await res.json()) as { ok: boolean; description?: string; result?: any };
    if (!json.ok) return { ok: false, error: json.description ?? "Erro do Telegram" };
    return { ok: true, result: json.result };
  } catch {
    return { ok: false, error: "Falha de rede ao contatar o Telegram" };
  }
}

export function sendMessage(token: string, chatId: number, text: string, replyMarkup?: unknown) {
  return callTelegram(token, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
}

export function deleteMessage(token: string, chatId: number, messageId: number) {
  return callTelegram(token, "deleteMessage", {
    chat_id: chatId,
    message_id: messageId,
  });
}

export function editMessageText(
  token: string,
  chatId: number,
  messageId: number,
  text: string,
  replyMarkup?: unknown
) {
  return callTelegram(token, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: "HTML",
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
}

export function editMessageCaption(
  token: string,
  chatId: number,
  messageId: number,
  caption: string,
  replyMarkup?: unknown,
) {
  return callTelegram(token, "editMessageCaption", {
    chat_id: chatId,
    message_id: messageId,
    caption,
    parse_mode: "HTML",
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
}

export function editMessageReplyMarkup(
  token: string,
  chatId: number,
  messageId: number,
  replyMarkup: unknown
) {
  return callTelegram(token, "editMessageReplyMarkup", {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: replyMarkup,
  });
}

export type VitrineScope = "w" | "u" | "ds" | "dp";

export function buildVitrineRow(
  scope: VitrineScope,
  seqIdx: number,
  index: number,
  total: number,
): Array<{ text: string; callback_data: string }> {
  const safeTotal = Math.max(1, total);
  const safeIdx = ((index % safeTotal) + safeTotal) % safeTotal;
  const prevIdx = (safeIdx - 1 + safeTotal) % safeTotal;
  const nextIdx = (safeIdx + 1) % safeTotal;
  return [
    { text: "◀️", callback_data: `vitrine:${scope}:${seqIdx}:${prevIdx}` },
    { text: `${safeIdx + 1} / ${safeTotal}`, callback_data: "vitrine:noop" },
    { text: "▶️", callback_data: `vitrine:${scope}:${seqIdx}:${nextIdx}` },
  ];
}

function getValidWelcomeMedia(cfg: any): any[] {
  const rawWelcomeMedia = [
    ...(Array.isArray(cfg?.welcome?.media) ? cfg.welcome.media : []),
    ...(Array.isArray((cfg?.gate as any)?.media) ? (cfg.gate as any).media : []),
  ];
  const seen = new Set<string>();
  return rawWelcomeMedia.filter((m: any) => {
    const key = String(m?.id || m?.fileId || m?.url || "");
    if (!m || !(m.fileId || m.url) || !key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function editMessageMedia(
  token: string,
  chatId: number,
  messageId: number,
  kind: "photo" | "video",
  urlOrFileId: string,
  caption?: string,
  replyMarkup?: unknown,
): Promise<TelegramSendResult> {
  const cachedFileId = getCachedTelegramFileId(token, urlOrFileId);
  let result = await callTelegram(token, "editMessageMedia", {
    chat_id: chatId,
    message_id: messageId,
    media: {
      type: kind,
      media: cachedFileId,
      ...(caption ? { caption, parse_mode: "HTML" } : {}),
    },
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });

  if (!result.ok && caption) {
    result = await callTelegram(token, "editMessageMedia", {
      chat_id: chatId,
      message_id: messageId,
      media: {
        type: kind,
        media: cachedFileId,
        caption,
      },
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  }

  const fileId = result.ok ? extractTelegramMediaFileId(result.result, kind) : undefined;
  if (fileId) setCachedTelegramFileId(token, urlOrFileId, fileId);
  return result;
}

function resolveMediaTarget(
  m: { fileId?: string; url?: string; telegramFileIds?: Record<string, string> },
  botId?: string,
): string {
  if (botId && m.telegramFileIds && typeof m.telegramFileIds[botId] === "string" && m.telegramFileIds[botId]) {
    return m.telegramFileIds[botId]!;
  }
  if (m.fileId && !m.fileId.startsWith("data:") && !m.fileId.startsWith("local_") && !m.fileId.startsWith("http")) {
    return m.fileId;
  }
  if (m.url && !m.url.startsWith("local_")) {
    return m.url;
  }
  if (m.fileId && !m.fileId.startsWith("local_")) {
    return m.fileId;
  }
  return "";
}

function extractTelegramMediaFileId(result: any, kind: "photo" | "video"): string | undefined {
  if (!result || typeof result !== "object") return undefined;
  if (kind === "photo") {
    return Array.isArray(result.photo) && result.photo.length > 0
      ? result.photo[result.photo.length - 1]?.file_id
      : undefined;
  }
  return result.video?.file_id || result.animation?.file_id || result.document?.file_id;
}

async function sendTelegramMedia(
  token: string,
  chatId: number,
  kind: "photo" | "video",
  urlOrFileId: string,
  caption?: string,
  replyMarkup?: unknown,
): Promise<TelegramSendResult> {
  const method = kind === "video" ? "sendVideo" : "sendPhoto";
  const field = kind === "video" ? "video" : "photo";
  const cachedFileId = getCachedTelegramFileId(token, urlOrFileId);

  if (cachedFileId && cachedFileId.startsWith("data:")) {
    const commaIndex = cachedFileId.indexOf(",");
    if (commaIndex > -1) {
      const header = cachedFileId.slice(5, commaIndex);
      const base64Data = cachedFileId.slice(commaIndex + 1).replace(/\s/g, "");
      const mime = header.split(";")[0] || (kind === "video" ? "video/mp4" : "image/jpeg");
      const buffer = Buffer.from(base64Data, "base64");
      const ext =
        kind === "video"
          ? mime.includes("webm")
            ? "webm"
            : "mp4"
          : mime.includes("png")
            ? "png"
            : mime.includes("webp")
              ? "webp"
              : "jpg";

      const postMultipart = async (cap?: string, parseHtml = true): Promise<TelegramSendResult> => {
        const form = new FormData();
        form.append("chat_id", String(chatId));
        if (cap) {
          form.append("caption", cap);
          if (parseHtml) form.append("parse_mode", "HTML");
        }
        if (replyMarkup) form.append("reply_markup", JSON.stringify(replyMarkup));
        const blob = new Blob([buffer], { type: mime });
        form.append(field, blob, `${field}.${ext}`);

        const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
          method: "POST",
          headers: { Connection: "keep-alive" },
          body: form,
          signal: AbortSignal.timeout(15_000),
        });
        return (await res.json()) as TelegramSendResult;
      };

      let data = await postMultipart(caption, true);
      if (!data.ok && caption) {
        data = await postMultipart(caption, false);
        if (!data.ok) data = await postMultipart(undefined, false);
      }

      const fileId = data.ok ? extractTelegramMediaFileId(data.result, kind) : undefined;
      if (fileId) setCachedTelegramFileId(token, urlOrFileId, fileId);
      return data;
    }
  }

  let result = await callTelegram(token, method, {
    chat_id: chatId,
    [field]: cachedFileId,
    caption: caption || undefined,
    parse_mode: caption ? "HTML" : undefined,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });

  if (!result.ok && caption) {
    result = await callTelegram(token, method, {
      chat_id: chatId,
      [field]: cachedFileId,
      caption,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
    if (!result.ok) {
      result = await callTelegram(token, method, {
        chat_id: chatId,
        [field]: cachedFileId,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
    }
  }

  if (!result.ok && (cachedFileId.startsWith("http") || cachedFileId.startsWith("/"))) {
    try {
      const fetchUrl = cachedFileId.startsWith("/") ? `${publicBaseUrl()}${cachedFileId}` : cachedFileId;
      const mediaResp = await fetch(fetchUrl, { signal: AbortSignal.timeout(12_000) });
      if (mediaResp.ok) {
        const mime =
          mediaResp.headers.get("content-type")?.split(";")[0]?.trim() ||
          (kind === "video" ? "video/mp4" : "image/jpeg");
        const buf = await mediaResp.arrayBuffer();
        const ext =
          kind === "video"
            ? mime.includes("webm")
              ? "webm"
              : "mp4"
            : mime.includes("png")
              ? "png"
              : mime.includes("webp")
                ? "webp"
                : "jpg";
        const postForm = async (cap?: string, parseHtml = true): Promise<TelegramSendResult> => {
          const form = new FormData();
          form.append("chat_id", String(chatId));
          if (cap) {
            form.append("caption", cap);
            if (parseHtml) form.append("parse_mode", "HTML");
          }
          if (replyMarkup) form.append("reply_markup", JSON.stringify(replyMarkup));
          form.append(field, new Blob([buf], { type: mime }), `${field}.${ext}`);
          const upRes = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
            method: "POST",
            body: form,
            signal: AbortSignal.timeout(15_000),
          });
          return (await upRes.json()) as TelegramSendResult;
        };
        let upJson = await postForm(caption, true);
        if (!upJson?.ok && caption) {
          upJson = await postForm(caption, false);
          if (!upJson?.ok) upJson = await postForm(undefined, false);
        }
        if (upJson?.ok) {
          result = upJson;
        }
      }
    } catch (e) {
      console.warn("[sendTelegramMedia-multipart-fallback-err]", e);
    }
  }

  const fileId = result.ok ? extractTelegramMediaFileId(result.result, kind) : undefined;
  if (fileId) setCachedTelegramFileId(token, urlOrFileId, fileId);
  return result;
}

export function sendPhoto(
  token: string,
  chatId: number,
  urlOrFileId: string,
  caption?: string,
  replyMarkup?: unknown,
) {
  return sendTelegramMedia(token, chatId, "photo", urlOrFileId, caption, replyMarkup);
}

export function sendVideo(
  token: string,
  chatId: number,
  urlOrFileId: string,
  caption?: string,
  replyMarkup?: unknown,
) {
  return sendTelegramMedia(token, chatId, "video", urlOrFileId, caption, replyMarkup);
}

export async function sendMediaGroup(
  token: string,
  chatId: number,
  mediaList: Array<{ type: "photo" | "video"; url: string; caption?: string }>
): Promise<TelegramSendResult> {
  if (!mediaList || mediaList.length === 0) return { ok: true };
  if (mediaList.length === 1) {
    const only = mediaList[0]!;
    return sendTelegramMedia(token, chatId, only.type, only.url, only.caption);
  }

  try {
    const resolvedList = mediaList.map((m) => ({
      ...m,
      resolvedUrl: getCachedTelegramFileId(token, m.url),
    }));
    const hasBase64 = resolvedList.some((m) => m.resolvedUrl && m.resolvedUrl.startsWith("data:"));

    let data: TelegramSendResult;
    if (hasBase64) {
      const form = new FormData();
      form.append("chat_id", String(chatId));

      const inputMedia = resolvedList.map((m, idx) => {
        const attachKey = `attach_${idx}`;
        if (m.resolvedUrl && m.resolvedUrl.startsWith("data:")) {
          const commaIndex = m.resolvedUrl.indexOf(",");
          if (commaIndex > -1) {
            const header = m.resolvedUrl.slice(5, commaIndex);
            const base64Data = m.resolvedUrl.slice(commaIndex + 1).replace(/\s/g, "");
            const mime = header.split(";")[0] || (m.type === "video" ? "video/mp4" : "image/jpeg");
            const buffer = Buffer.from(base64Data, "base64");
            const ext = m.type === "video" ? "mp4" : mime.includes("png") ? "png" : "jpg";
            const blob = new Blob([buffer], { type: mime });
            form.append(attachKey, blob, `${attachKey}.${ext}`);
            return {
              type: m.type,
              media: `attach://${attachKey}`,
              ...(m.caption ? { caption: m.caption, parse_mode: "HTML" } : {}),
            };
          }
        }
        return {
          type: m.type,
          media: m.resolvedUrl,
          ...(m.caption ? { caption: m.caption, parse_mode: "HTML" } : {}),
        };
      });

      form.append("media", JSON.stringify(inputMedia));

      const res = await fetch(`https://api.telegram.org/bot${token}/sendMediaGroup`, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(15_000),
      });
      data = (await res.json()) as TelegramSendResult;
    } else {
      const inputMedia = resolvedList.map((m) => ({
        type: m.type,
        media: m.resolvedUrl,
        ...(m.caption ? { caption: m.caption, parse_mode: "HTML" } : {}),
      }));

      const res = await fetch(`https://api.telegram.org/bot${token}/sendMediaGroup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          media: inputMedia,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      data = (await res.json()) as TelegramSendResult;
    }

    if (data.ok && Array.isArray(data.result)) {
      data.result.forEach((msg: any, idx: number) => {
        const orig = resolvedList[idx];
        if (!orig) return;
        const fid = extractTelegramMediaFileId(msg, orig.type);
        if (fid) setCachedTelegramFileId(token, orig.url, fid);
      });
    }
    return data;
  } catch (err: any) {
    console.warn("[sendMediaGroup-err]", err);
    return { ok: false, error: err?.message || "Falha ao enviar grupo de mídias" };
  }
}

export function setWebhook(token: string, url: string, secret: string) {
  return callTelegram(token, "setWebhook", {
    url,
    secret_token: secret,
    allowed_updates: ["message", "callback_query"],
  });
}

export function deleteWebhook(token: string) {
  return callTelegram(token, "deleteWebhook", { drop_pending_updates: false });
}

/** URL pública estável do projeto (o Telegram só aceita hosts públicos HTTPS). */
export function publicBaseUrl(host?: string): string {
  const envDomain =
    (typeof process !== "undefined" && (process.env?.DOMAIN || process.env?.PUBLIC_SITE_URL)) || "";
  if (
    host &&
    !host.includes("localhost") &&
    !host.includes("127.0.0.1") &&
    !host.endsWith("-dp-9631.vercel.app")
  ) {
    return host.startsWith("http") ? host : `https://${host}`;
  }
  if (envDomain) {
    return envDomain.startsWith("http") ? envDomain.replace(/\/+$/, "") : `https://${envDomain}`;
  }
  if (typeof process !== "undefined" && process.env?.VERCEL_PROJECT_PRODUCTION_URL) {
    return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  }
  return "https://www.botcashx.online";
}

function compactSnapshotMedia(items: unknown) {
  if (!Array.isArray(items)) return [];
  return items
    .map((m: any) => {
      const fileId = typeof m?.fileId === "string" && !m.fileId.startsWith("data:") ? m.fileId : "";
      const url = typeof m?.url === "string" && !m.url.startsWith("data:") && m.url.length <= 300 ? m.url : "";
      const target = fileId || url;
      if (!target) return null;
      return {
        id: m?.id || "",
        kind: m?.kind || m?.type || "image",
        fileId: fileId || target,
        ...(url ? { url } : {}),
        ...(m?.caption ? { caption: String(m.caption).slice(0, 200) } : {}),
      };
    })
    .filter(Boolean);
}

/** Serializa e comprime um snapshot compacto do fluxo para execução em 0ms sem depender de banco no webhook. */
export function encodeWebhookFlowSnapshot(cfg: any): string {
  if (!cfg || typeof cfg !== "object") return "";
  try {
    const core = {
      welcome: {
        startMessage: cfg.welcome?.startMessage || "",
        messagePt: cfg.welcome?.messagePt || "",
        messageEn: cfg.welcome?.messageEn || "",
        mediaMode: cfg.welcome?.mediaMode || "separated",
        hasSecondaryMessage: Boolean(cfg.welcome?.hasSecondaryMessage),
        secondaryMessage: cfg.welcome?.secondaryMessage || "",
        hasCtaButton: Boolean(cfg.welcome?.hasCtaButton),
        ctaButtonText: cfg.welcome?.ctaButtonText || "",
        ctaButtonUrl: cfg.welcome?.ctaButtonUrl || "",
        ctaButtonColor: cfg.welcome?.ctaButtonColor || "",
        redirectButtons: Array.isArray(cfg.welcome?.redirectButtons)
          ? cfg.welcome.redirectButtons.slice(0, 4)
          : [],
        media: compactSnapshotMedia(cfg.welcome?.media),
      },
      gate: {
        enabled: cfg.gate?.enabled !== false,
        welcomeMessagePt: cfg.gate?.welcomeMessagePt || "",
        welcomeMessageEn: cfg.gate?.welcomeMessageEn || "",
      },
      multilingual: {
        enabled: cfg.multilingual?.enabled !== false,
      },
      plans: {
        deliveryFallback: cfg.plans?.deliveryFallback || "",
        items: Array.isArray(cfg.plans?.items) ? cfg.plans.items.slice(0, 12) : [],
      },
      payments: {
        approvedMessagePt: cfg.payments?.approvedMessagePt || "",
        approvedButtonText: cfg.payments?.approvedButtonText || "",
        approvedButtonUrl: cfg.payments?.approvedButtonUrl || "",
      },
      bots: {
        supportUsername: cfg.bots?.supportUsername || "",
        username: cfg.bots?.username || "",
      },
    };

    const full = {
      ...core,
      orderBump: cfg.orderBump
        ? {
            initialFlowEnabled: Boolean(cfg.orderBump.initialFlowEnabled),
            productName: cfg.orderBump.productName || "",
            ...(cfg.orderBump.productNameEn ? { productNameEn: cfg.orderBump.productNameEn } : {}),
            price: cfg.orderBump.price || 0,
            ...(cfg.orderBump.priceUsd !== undefined ? { priceUsd: cfg.orderBump.priceUsd } : {}),
            ...(cfg.orderBump.priceEur !== undefined ? { priceEur: cfg.orderBump.priceEur } : {}),
            ...(cfg.orderBump.priceGbp !== undefined ? { priceGbp: cfg.orderBump.priceGbp } : {}),
            ctaMessage: cfg.orderBump.ctaMessage || "",
            ...(cfg.orderBump.ctaMessageEn ? { ctaMessageEn: cfg.orderBump.ctaMessageEn } : {}),
            description: cfg.orderBump.description || "",
            ...(cfg.orderBump.descriptionEn ? { descriptionEn: cfg.orderBump.descriptionEn } : {}),
            acceptButtonText: cfg.orderBump.acceptButtonText || "",
            ...(cfg.orderBump.acceptButtonTextEn ? { acceptButtonTextEn: cfg.orderBump.acceptButtonTextEn } : {}),
            refuseButtonText: cfg.orderBump.refuseButtonText || "",
            ...(cfg.orderBump.refuseButtonTextEn ? { refuseButtonTextEn: cfg.orderBump.refuseButtonTextEn } : {}),
            mediaMode: cfg.orderBump.mediaMode || "separated",
            media: compactSnapshotMedia(cfg.orderBump.media),
          }
        : undefined,
      upsell: cfg.upsell
        ? {
            enabled: Boolean(cfg.upsell.enabled),
            deliveryMessage: cfg.upsell.deliveryMessage || "",
            sequences: Array.isArray(cfg.upsell.sequences)
              ? cfg.upsell.sequences.slice(0, 4).map((s: any) => ({
                  ...s,
                  media: compactSnapshotMedia(s?.media),
                }))
              : [],
          }
        : undefined,
      packs: cfg.packs
        ? {
            enabled: Boolean(cfg.packs.enabled),
            items: Array.isArray(cfg.packs.items) ? cfg.packs.items.slice(0, 8) : [],
          }
        : undefined,
      previews: cfg.previews
        ? {
            enabled: Boolean(cfg.previews.enabled),
            buttonText: cfg.previews.buttonText || "",
            deleteSeconds: cfg.previews.deleteSeconds || 15,
            conversionCopy: cfg.previews.conversionCopy || "",
            media: compactSnapshotMedia(cfg.previews.media),
          }
        : undefined,
    };

    const encodedFull = deflateRawSync(Buffer.from(JSON.stringify(full), "utf8")).toString("base64url");
    if (encodedFull.length <= 1350) return encodedFull;

    const encodedCore = deflateRawSync(Buffer.from(JSON.stringify(core), "utf8")).toString("base64url");
    return encodedCore.length <= 1550 ? encodedCore : "";
  } catch {
    return "";
  }
}

export function decodeWebhookFlowSnapshot(encoded: string): any | null {
  if (!encoded) return null;
  try {
    const json = inflateRawSync(Buffer.from(encoded, "base64url")).toString("utf8");
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** Constrói a URL auto-contida de webhook do Telegram garantindo resposta < 1s mesmo em cold start sem service_role. */
export function buildBotWebhookUrl(params: {
  host?: string;
  botId: string;
  token: string;
  userId: string;
  secret?: string | null;
  cfg?: any;
  jwt?: string | null;
}): string {
  const base = publicBaseUrl(params.host).replace(/\/+$/, "");
  const qs = new URLSearchParams();
  qs.set("t", params.token);
  if (params.userId) qs.set("u", params.userId);
  if (params.secret) qs.set("s", params.secret);
  const jwt = params.jwt !== undefined ? params.jwt : getServerUserToken(params.userId);
  if (jwt) qs.set("j", jwt);
  const baseUrl = `${base}/api/public/telegram/${params.botId}?${qs.toString()}`;
  const encodedCfg = params.cfg ? encodeWebhookFlowSnapshot(params.cfg) : "";
  if (encodedCfg && `${baseUrl}&c=${encodedCfg}`.length <= 2000) {
    return `${baseUrl}&c=${encodedCfg}`;
  }
  return baseUrl;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(val?: string | null): val is string {
  return typeof val === "string" && UUID_REGEX.test(val);
}

export async function notify(
  userId: string,
  type: string,
  title: string,
  body?: string,
  entity?: string,
  entityId?: string,
) {
  const validEntityId = isUuid(entityId) ? entityId : null;

  // Deduplicação no servidor: nunca gera 2 notificações do mesmo pedido/status
  if (entity === "payment" && validEntityId) {
    try {
      const { data: existing } = await supabaseAdmin
        .from("notifications")
        .select("id")
        .eq("user_id", userId)
        .eq("entity", "payment")
        .eq("entity_id", validEntityId)
        .eq("type", type)
        .limit(1)
        .maybeSingle();
      if (existing?.id) return;
    } catch {
      // prossegue se a consulta falhar
    }
  }

  const pushKind = type === "success" ? "approved" : "generated";
  const deterministicTag = validEntityId
    ? `cashbot-${pushKind}-${validEntityId}`
    : `cashbot-${pushKind}-${entity || "event"}`;

  let allowPush = true;
  if (pushKind === "generated" || /gerad[oa]/i.test(title)) {
    try {
      const { data: prefRow } = await supabaseAdmin
        .from("activity_logs")
        .select("metadata")
        .eq("user_id", userId)
        .eq("entity", "notif_prefs")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      const prefMeta = (prefRow?.metadata ?? null) as Record<string, unknown> | null;
      if (prefMeta && prefMeta.notif_generated === false) {
        allowPush = false;
      }
    } catch {}
  }

  await Promise.allSettled([
    supabaseAdmin.from("notifications").insert({
      user_id: userId,
      type,
      title,
      body: body ?? null,
      entity: entity ?? null,
      entity_id: validEntityId,
    }),
    ...(allowPush
      ? [
          import("@/lib/webpush.server").then(({ sendWebPushToUser }) =>
            sendWebPushToUser(userId, {
              title,
              body: body ?? title,
              tag: deterministicTag,
              url: entity === "payment" ? "/app/payments" : "/app",
            }),
          ),
        ]
      : []),
  ]);
}

export async function logActivity(
  userId: string,
  entity: string,
  action: string,
  entityId?: string,
  metadata?: Record<string, unknown>,
) {
  await supabaseAdmin.from("activity_logs").insert({
    user_id: userId,
    entity,
    action,
    entity_id: isUuid(entityId) ? entityId : null,
    metadata: (metadata ?? {}) as never,
  });
}

type StepRow = { id: string; type: string; position: number; config: Record<string, unknown> };

function str(config: Record<string, unknown>, key: string): string {
  const v = config?.[key];
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

type ConnectionRow = {
  source_step_id: string;
  target_step_id: string;
  source_handle: string | null;
};

/**
 * Resolve qual fluxo o bot deve executar:
 * 1) fluxo vinculado diretamente ao botId (prioriza ativo com simple_config);
 * 2) fallback pelos fluxos do usuário (linkedBots / ativo com simple_config / mais recente).
 */
export async function resolveBotFlow(
  botId: string,
  userId?: string,
): Promise<{ id: string; simple_config?: unknown } | null> {
  const { data: flows } = await supabaseAdmin
    .from("flows")
    .select("id,bot_id,user_id,is_active,simple_config,updated_at")
    .eq("bot_id", botId)
    .order("is_active", { ascending: false })
    .order("updated_at", { ascending: false })
    .limit(5);

  const directMatch =
    (flows ?? []).find((f) => f.is_active && Boolean(f.simple_config)) ??
    (flows ?? []).find((f) => Boolean(f.simple_config)) ??
    (flows ?? [])[0];
  if (directMatch?.simple_config) {
    return { id: directMatch.id, simple_config: directMatch.simple_config };
  }

  let fallbackQuery = supabaseAdmin
    .from("flows")
    .select("id,bot_id,user_id,is_active,simple_config,updated_at")
    .order("is_active", { ascending: false })
    .order("updated_at", { ascending: false })
    .limit(10);

  if (isUuid(userId)) {
    fallbackQuery = fallbackQuery.eq("user_id", userId);
  }

  const { data: candidateFlows } = await fallbackQuery;
  const list = candidateFlows ?? [];
  const linkedMatch = list.find((f) => {
    const linked = (f.simple_config as any)?.bots?.linkedBots;
    return Array.isArray(linked) && linked.includes(botId) && Boolean(f.simple_config);
  });
  const chosen =
    linkedMatch ??
    list.find((f) => f.is_active && Boolean(f.simple_config)) ??
    list.find((f) => Boolean(f.simple_config)) ??
    directMatch ??
    list[0] ??
    null;

  return chosen ? { id: chosen.id, simple_config: chosen.simple_config } : null;
}

export type LeadPreferences = {
  language?: "pt" | "en";
  currency?: "BRL" | "USD" | "EUR" | "GBP";
  selectedPlanId?: string;
  country?: string;
  chat_id?: number;
};

export const leadPrefsCache = new Map<string, LeadPreferences>();

export async function getLeadPreferences(leadId: string, chatId?: number): Promise<LeadPreferences> {
  const byLead = leadId ? leadPrefsCache.get(leadId) : undefined;
  if (byLead?.language) return byLead;
  const byChat = chatId ? leadPrefsCache.get(`chat:${chatId}`) : undefined;
  if (byChat?.language) return byChat;

  try {
    if (isUuid(leadId)) {
      const { data } = await supabaseAdmin
        .from("activity_logs")
        .select("metadata")
        .eq("entity", "lead_preference")
        .eq("entity_id", leadId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (data?.metadata) {
        const result = data.metadata as LeadPreferences;
        leadPrefsCache.set(leadId, result);
        if (chatId) leadPrefsCache.set(`chat:${chatId}`, result);
        return result;
      }
    }

    if (chatId) {
      const { data: chatRow } = await supabaseAdmin
        .from("activity_logs")
        .select("metadata")
        .eq("entity", "lead_preference")
        .eq("metadata->>chat_id", String(chatId))
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (chatRow?.metadata) {
        const result = chatRow.metadata as LeadPreferences;
        if (leadId) leadPrefsCache.set(leadId, result);
        leadPrefsCache.set(`chat:${chatId}`, result);
        return result;
      }
    }
  } catch {
    // fallback silencioso
  }
  return byLead ?? byChat ?? {};
}

export async function setLeadPreferences(
  userId: string,
  leadId: string,
  prefs: Partial<LeadPreferences>,
  chatId?: number,
) {
  try {
    const current =
      (leadId ? leadPrefsCache.get(leadId) : undefined) ??
      (chatId ? leadPrefsCache.get(`chat:${chatId}`) : undefined) ??
      {};
    const updated: LeadPreferences = {
      ...current,
      ...prefs,
      ...(chatId ? { chat_id: chatId } : {}),
    };
    if (leadId) leadPrefsCache.set(leadId, updated);
    if (chatId) leadPrefsCache.set(`chat:${chatId}`, updated);

    if (isUuid(userId) && (isUuid(leadId) || chatId)) {
      const { error } = await supabaseAdmin.from("activity_logs").insert({
        user_id: userId,
        entity: "lead_preference",
        action: "update_preferences",
        entity_id: isUuid(leadId) ? leadId : null,
        metadata: updated as Record<string, unknown>,
      });
      if (error) console.warn("Falha ao salvar preferência do lead:", error.message);
    }

    return updated;
  } catch (e) {
    console.warn("Falha ao salvar preferência do lead:", e);
    return prefs;
  }
}

/**
 * Envia as mídias configuradas na etapa de apresentação do bot (/start) sem atrasos artificiais.
 */
export async function sendWelcomeMedia(
  token: string,
  chatId: number,
  welcomeMedia: Array<{ fileId?: string; url?: string; telegramFileIds?: Record<string, string>; kind?: "image" | "video" | "audio"; caption?: string }>,
  mediaMode: "separated" | "grouped" | "showcase" = "separated",
  botId?: string,
) {
  if (!welcomeMedia || welcomeMedia.length === 0) return;

  const shouldGroup = mediaMode === "grouped" && welcomeMedia.length > 1;

  if (shouldGroup) {
    const mediaList = welcomeMedia
      .slice(0, 10)
      .map((m) => ({
        type: (m.kind === "video" ? "video" : "photo") as "photo" | "video",
        url: resolveMediaTarget(m, botId),
        caption: m.caption || "",
      }))
      .filter((m) => Boolean(m.url));
    if (mediaList.length > 0) {
      await sendMediaGroup(token, chatId, mediaList);
      return;
    }
  }

  for (const m of welcomeMedia) {
    const target = resolveMediaTarget(m, botId);
    if (target) {
      try {
        if (m.kind === "video") {
          await sendVideo(token, chatId, target, m.caption);
        } else {
          await sendPhoto(token, chatId, target, m.caption);
        }
      } catch (err) {
        console.error("Erro ao enviar mídia de boas-vindas:", err);
      }
    }
  }
}

async function persistUpgradedMediaFileIds(
  flow: { id?: string; simple_config?: unknown } | null,
  cfg: any,
  mediaTargets: Array<{ item: any; target: string }>,
  webhookCtx?: { botId: string; userId: string; token: string },
) {
  if (mediaTargets.length === 0 || !webhookCtx?.botId || !webhookCtx?.token) return;
  let changed = false;

  for (const { item, target } of mediaTargets) {
    if (!target) continue;
    const cachedId = getCachedTelegramFileId(webhookCtx.token, target);
    if (!cachedId || cachedId === target || cachedId.startsWith("data:") || cachedId.startsWith("http")) {
      continue;
    }
    const existingMap =
      item.telegramFileIds && typeof item.telegramFileIds === "object"
        ? { ...item.telegramFileIds }
        : {};
    if (existingMap[webhookCtx.botId] !== cachedId) {
      existingMap[webhookCtx.botId] = cachedId;
      item.telegramFileIds = existingMap;
      if (target.startsWith("data:")) {
        item.fileId = cachedId;
      }
      changed = true;
    }
  }

  if (!changed) return;

  setCachedBotConfig(webhookCtx.botId, flow, cfg);

  if (flow?.id && flow.simple_config && typeof flow.simple_config === "object") {
    const sc = flow.simple_config as Record<string, any>;
    const nextConfig = {
      ...sc,
      welcome: {
        ...(sc["welcome"] || {}),
        media: cfg.welcome?.media ?? [],
      },
    };
    flow.simple_config = nextConfig;
    await Promise.race([
      supabaseAdmin.from("flows").update({ simple_config: nextConfig as never }).eq("id", flow.id),
      new Promise((resolve) => setTimeout(resolve, 400)),
    ]).catch((err) => console.warn("[persist-media-fileid-warn]", err));
  }
}

/**
 * Fluxo de boas-vindas do Telegram (/start) ultra-otimizado (< 1s):
 * - Resolução instantânea via cache em memória (TTL 30min) ou DB autenticado com JWT (&j=)
 * - Prioridade absoluta para Telegram file_id e gravação automática no fluxo + webhook
 * - Disparo unificado (Foto/Vídeo + Copy + Botões de Idioma em 1 única requisição HTTP)
 */
export async function handleTelegramStart(params: {
  userId: string;
  botId: string;
  token: string;
  leadId: string;
  chatId: number;
}) {
  const { cfg, flow } = await getCachedBotConfig(params.botId, params.userId);
  const simplePixMode = cfg.gate?.enabled === false || cfg.multilingual?.enabled === false;
  const hasInitialCta = Boolean(cfg.welcome?.hasCtaButton);

  const brlPayload = simplePixMode ? buildBrlPlansPayload(cfg) : null;

  const welcomeText = simplePixMode
    ? brlPayload!.text
    : cfg.welcome?.startMessage?.trim() ||
      cfg.gate?.welcomeMessagePt?.trim() ||
      "Olá! Seja muito bem-vindo(a)! 👋\n\nEstamos felizes em ter você aqui.\n\nAntes de continuar, escolha o seu idioma de preferência abaixo / Before continuing, please choose your preferred language below:";

  const languageMarkup = simplePixMode
    ? hasInitialCta
      ? {
          inline_keyboard: [
            [
              {
                text: cfg.welcome?.ctaButtonText?.trim() || "💎 Ver Planos VIP",
                callback_data: "cta_show_plans",
                ...(telegramButtonStyle(cfg.welcome?.ctaButtonColor)
                  ? { style: telegramButtonStyle(cfg.welcome?.ctaButtonColor) }
                  : {}),
              },
            ],
          ],
        }
      : brlPayload!.replyMarkup
    : {
        inline_keyboard: [
          [
            { text: "🇧🇷 Português", callback_data: "lang:pt" },
            { text: "🇺🇸 English", callback_data: "lang:en" },
          ],
        ],
      };

  const rawWelcomeMedia = [
    ...(Array.isArray(cfg.welcome?.media) ? cfg.welcome.media : []),
    ...(Array.isArray((cfg.gate as any)?.media) ? (cfg.gate as any).media : []),
  ];
  const seenMediaKeys = new Set<string>();
  const mediaList = rawWelcomeMedia.filter((m: any) => {
    const key = String(m?.id || m?.fileId || m?.url || "");
    if (!m || !(m.fileId || m.url) || !key || seenMediaKeys.has(key)) return false;
    seenMediaKeys.add(key);
    return true;
  });

  const usedTargets: Array<{ item: any; target: string }> = [];
  const webhookCtx = { botId: params.botId, userId: params.userId, token: params.token };

  // Otimização Máxima: 1 mídia + legenda <= 1024 caracteres em 1 ÚNICA chamada HTTP ao Telegram
  if (mediaList.length === 1) {
    const m = mediaList[0];
    const isVideo = m.kind === "video" || m.type === "video";
    const primaryTarget = resolveMediaTarget(m, params.botId);
    const candidateTargets = [
      primaryTarget,
      typeof m.url === "string" && m.url && m.url !== primaryTarget && !m.url.startsWith("local_") ? m.url : "",
    ].filter(Boolean);

    if (candidateTargets.length > 0 && welcomeText.length <= 1024) {
      let sentOk = false;
      for (const target of candidateTargets) {
        const res = isVideo
          ? await sendVideo(params.token, params.chatId, target, welcomeText, languageMarkup)
          : await sendPhoto(params.token, params.chatId, target, welcomeText, languageMarkup);
        if (res.ok) {
          usedTargets.push({ item: m, target });
          sentOk = true;
          break;
        }
      }

      if (sentOk) {
        void persistUpgradedMediaFileIds(flow, cfg, usedTargets, webhookCtx).catch(() => undefined);
        return;
      }

      // Fallback: tenta enviar a mídia separada sem caption e envia o texto + botões logo em seguida
      for (const target of candidateTargets) {
        const mediaOnly = isVideo
          ? await sendVideo(params.token, params.chatId, target).catch(() => ({ ok: false }))
          : await sendPhoto(params.token, params.chatId, target).catch(() => ({ ok: false }));
        if (mediaOnly.ok) {
          usedTargets.push({ item: m, target });
          break;
        }
      }
      await sendMessage(params.token, params.chatId, welcomeText, languageMarkup);
      await persistUpgradedMediaFileIds(flow, cfg, usedTargets, webhookCtx);
      return;
    }

    if (candidateTargets.length > 0) {
      for (const target of candidateTargets) {
        const res = isVideo
          ? await sendVideo(params.token, params.chatId, target, m.caption || undefined).catch(() => ({ ok: false }))
          : await sendPhoto(params.token, params.chatId, target, m.caption || undefined).catch(() => ({ ok: false }));
        if (res.ok) {
          usedTargets.push({ item: m, target });
          break;
        }
      }
      await sendMessage(params.token, params.chatId, welcomeText, languageMarkup);
      await persistUpgradedMediaFileIds(flow, cfg, usedTargets, webhookCtx);
      return;
    }
  }

  const mediaMode = cfg.welcome?.mediaMode || "separated";

  // MODO VITRINE (Carrossel Interativo lado a lado com ◀️ 1/N ▶️ via editMessageMedia)
  if (mediaMode === "showcase" && mediaList.length > 1) {
    const first = mediaList[0];
    const isVideo = first.kind === "video" || first.type === "video";
    const primaryTarget = resolveMediaTarget(first, params.botId);
    const candidateTargets = [
      primaryTarget,
      typeof first.url === "string" && first.url && first.url !== primaryTarget && !first.url.startsWith("local_")
        ? first.url
        : "",
    ].filter(Boolean);

    const vitrineRow = buildVitrineRow("w", 0, 0, mediaList.length);
    const vitrineWithLangMarkup = {
      inline_keyboard: [vitrineRow, ...languageMarkup.inline_keyboard],
    };

    if (candidateTargets.length > 0 && welcomeText.length <= 1024) {
      for (const target of candidateTargets) {
        const res = isVideo
          ? await sendVideo(params.token, params.chatId, target, welcomeText, vitrineWithLangMarkup)
          : await sendPhoto(params.token, params.chatId, target, welcomeText, vitrineWithLangMarkup);
        if (res.ok) {
          usedTargets.push({ item: first, target });
          await persistUpgradedMediaFileIds(flow, cfg, usedTargets, webhookCtx);
          return;
        }
      }
    }

    // Caso a legenda passe de 1024 caracteres, envia o carrossel Vitrine com ◀️/▶️ e a mensagem com idiomas logo abaixo
    if (candidateTargets.length > 0) {
      for (const target of candidateTargets) {
        const res = isVideo
          ? await sendVideo(params.token, params.chatId, target, first.caption || undefined, {
              inline_keyboard: [vitrineRow],
            })
          : await sendPhoto(params.token, params.chatId, target, first.caption || undefined, {
              inline_keyboard: [vitrineRow],
            });
        if (res.ok) {
          usedTargets.push({ item: first, target });
          break;
        }
      }
    }
    await sendMessage(params.token, params.chatId, welcomeText, languageMarkup);
    if (usedTargets.length > 0) {
      await persistUpgradedMediaFileIds(flow, cfg, usedTargets, webhookCtx);
    }
    return;
  }

  // MODO AGRUPADAS (Álbum em grade do Telegram) ou SEPARADAS (1 mensagem por mídia)
  if (mediaList.length > 1) {
    for (const m of mediaList) {
      const target = resolveMediaTarget(m, params.botId);
      if (target) usedTargets.push({ item: m, target });
    }
    await sendWelcomeMedia(params.token, params.chatId, mediaList, mediaMode, params.botId);
  }

  await sendMessage(params.token, params.chatId, welcomeText, languageMarkup);
  if (usedTargets.length > 0) {
    await persistUpgradedMediaFileIds(flow, cfg, usedTargets, webhookCtx);
  }
}

/**
 * Navegação lateral da Vitrine (◀️ / ▶️): troca a mídia IN-PLACE via editMessageMedia
 * mantendo a legenda atual e todos os botões de ação abaixo intactos.
 */
export async function handleVitrineNavigation(params: {
  userId: string;
  botId: string;
  token: string;
  chatId: number;
  messageId?: number | undefined;
  scope: VitrineScope;
  seqIdx: number;
  targetIdx: number;
  currentCaption?: string | undefined;
  existingKeyboard?: Array<Array<Record<string, unknown>>> | undefined;
}) {
  if (!params.messageId) return;
  const { cfg } = await getCachedBotConfig(params.botId, params.userId);

  let mediaList: any[] = [];
  if (params.scope === "w") {
    mediaList = getValidWelcomeMedia(cfg);
  } else if (params.scope === "u") {
    const seq = (cfg.upsell?.sequences ?? [])[params.seqIdx];
    mediaList = (Array.isArray(seq?.media) ? seq.media : []).filter((m: any) => Boolean(m?.fileId || m?.url));
  } else if (params.scope === "ds") {
    const seq = (cfg.downsell?.startSequences ?? [])[params.seqIdx];
    mediaList = (Array.isArray(seq?.media) ? seq.media : []).filter((m: any) => Boolean(m?.fileId || m?.url));
  } else if (params.scope === "dp") {
    const seq = (cfg.downsell?.pixSequences ?? [])[params.seqIdx];
    mediaList = (Array.isArray(seq?.media) ? seq.media : []).filter((m: any) => Boolean(m?.fileId || m?.url));
  }

  if (mediaList.length === 0) return;

  const safeIdx = ((params.targetIdx % mediaList.length) + mediaList.length) % mediaList.length;
  const targetMedia = mediaList[safeIdx];
  const mediaRef = resolveMediaTarget(targetMedia, params.botId);
  if (!mediaRef) return;

  const kind: "photo" | "video" =
    targetMedia?.kind === "video" || targetMedia?.type === "video" ? "video" : "photo";

  const vitrineRow = buildVitrineRow(params.scope, params.seqIdx, safeIdx, mediaList.length);
  const preservedRows = (params.existingKeyboard ?? []).filter(
    (row) => !row.some((btn) => typeof btn["callback_data"] === "string" && String(btn["callback_data"]).startsWith("vitrine:")),
  );

  await editMessageMedia(
    params.token,
    params.chatId,
    params.messageId,
    kind,
    mediaRef,
    params.currentCaption || undefined,
    { inline_keyboard: [vitrineRow, ...preservedRows] },
  );
}

function telegramButtonStyle(buttonColor?: string): "primary" | "success" | "danger" | undefined {
  if (buttonColor === "green") return "success";
  if (buttonColor === "red") return "danger";
  if (buttonColor === "blue" || buttonColor === "gold" || buttonColor === "purple") return "primary";
  return undefined;
}

export function buildBrlPlansPayload(cfg: any) {
  const rawPlanItems = cfg.plans?.items?.length
    ? cfg.plans.items
    : [
        {
          id: "plan-1",
          name: "VITALÍCIO",
          price: 9.23,
          duration: "Vitalício",
          buttonColor: "blue",
        },
      ];
  const planItems = [...rawPlanItems].sort((a: any, b: any) => (Number(a?.price) || 0) - (Number(b?.price) || 0));

  const text =
    cfg.welcome?.messagePt?.trim() ||
    cfg.welcome?.message?.trim() ||
    "Olá! Seja muito bem-vindo(a) ao nosso atendimento VIP! 👋\n\nEscolha um dos nossos planos exclusivos abaixo para ter acesso imediato:";

  const inline_keyboard: Array<Array<{ text: string; callback_data?: string; url?: string; style?: string }>> = [];

  for (const plan of planItems) {
    const priceStr = Number(plan.price || 0).toLocaleString("pt-BR", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    const emoji = plan.emoji ? `${plan.emoji} ` : "";
    const emojiRight = plan.emoji ? ` ${plan.emoji}` : "";
    const rawBtn = plan.buttonText?.trim();
    const label = rawBtn
      ? rawBtn.replace(/\{nome\}/gi, plan.name).replace(/\{preco\}/gi, `R$ ${priceStr}`)
      : `${emoji}${plan.name}${emojiRight} por R$ ${priceStr}`;
    const style = telegramButtonStyle(plan.buttonColor);
    inline_keyboard.push([{ text: label, callback_data: `pix_plan:${plan.id}`, ...(style ? { style } : {}) }]);
  }

  // Packs avulsos (Seção 8)
  const packs = cfg?.packs as { enabled?: boolean; items?: Array<{ id: string; name: string; price: number; buttonColor?: string }> } | undefined;
  if (packs?.enabled && Array.isArray(packs.items)) {
    for (const pack of packs.items) {
      if (!pack.name?.trim()) continue;
      const cents = Math.max(100, Math.round((Number(pack.price) || 0) * 100));
      const priceStr = (cents / 100).toFixed(2).replace(".", ",");
      const shortTitle = pack.name.trim().slice(0, 22);
      const packStyle = telegramButtonStyle(pack.buttonColor);
      inline_keyboard.push([
        {
          text: `📦 ${pack.name.trim().slice(0, 26)} — R$ ${priceStr}`,
          callback_data: `rmk_pix:${cents}:${shortTitle}`,
          ...(packStyle ? { style: packStyle } : {}),
        },
      ]);
    }
  }

  // Prévia que some (Seção 9)
  const previews = cfg?.previews as { enabled?: boolean; buttonText?: string; buttonColor?: string } | undefined;
  if (previews?.enabled) {
    const prevStyle = telegramButtonStyle(previews.buttonColor);
    inline_keyboard.push([
      {
        text: previews.buttonText?.trim() || "👀 Ver Prévia Grátis",
        callback_data: "view_preview",
        ...(prevStyle ? { style: prevStyle } : {}),
      },
    ]);
  }

  // Botão CTA / Suporte (Seções 1 e 3)
  if (cfg.welcome?.hasCtaButton && cfg.welcome?.ctaButtonUrl && /^https?:\/\//i.test(cfg.welcome.ctaButtonUrl)) {
    inline_keyboard.push([
      { text: cfg.welcome.ctaButtonText?.trim() || "🔗 Acessar Link", url: cfg.welcome.ctaButtonUrl.trim() },
    ]);
  }
  if (cfg.bots?.supportUsername?.trim()) {
    const sup = cfg.bots.supportUsername.replace("@", "").trim();
    if (sup) {
      inline_keyboard.push([{ text: "💬 Falar com Suporte", url: `https://t.me/${sup}` }]);
    }
  }

  return { text, replyMarkup: { inline_keyboard } };
}

/**
 * Expande os planos PIX quando o lead clica no Botão CTA Inicial.
 * Se houver mensagem secundária configurada, envia a mensagem secundária + planos;
 * caso contrário, substitui o botão CTA pelos botões dos planos na mesma mensagem (preservando a mídia).
 */
export async function handleCtaShowPlans(params: {
  userId: string;
  botId: string;
  token: string;
  chatId: number;
  messageId?: number | undefined;
  isMediaMessage?: boolean | undefined;
}) {
  const { cfg } = await getCachedBotConfig(params.botId, params.userId);
  const { text, replyMarkup } = buildBrlPlansPayload(cfg);

  const secondaryText =
    cfg.welcome?.hasSecondaryMessage && cfg.welcome?.secondaryMessage?.trim()
      ? cfg.welcome.secondaryMessage.trim()
      : "";

  if (secondaryText) {
    if (params.messageId) {
      await editMessageReplyMarkup(params.token, params.chatId, params.messageId, { inline_keyboard: [] }).catch(
        () => undefined,
      );
    }
    await sendMessage(params.token, params.chatId, secondaryText, replyMarkup);
    return;
  }

  if (params.messageId) {
    const edited = await editMessageReplyMarkup(params.token, params.chatId, params.messageId, replyMarkup).catch(
      () => ({ ok: false }),
    );
    if (edited?.ok) return;
  }

  await sendMessage(params.token, params.chatId, text, replyMarkup);
}

/**
 * Trata a escolha de idioma pelo lead PRESERVANDO o vídeo/foto da mensagem inicial:
 * - Edita a legenda + botões no mesmo post de mídia (editMessageCaption) quando possível,
 *   ou remove apenas os botões e envia o novo texto abaixo sem apagar a mídia.
 */
export async function handleLanguageSelect(params: {
  userId: string;
  botId: string;
  token: string;
  leadId: string;
  chatId: number;
  messageId?: number | undefined;
  isMediaMessage?: boolean | undefined;
  language: "pt" | "en";
}) {
  // Grava preferência em paralelo com a resposta do Telegram (0ms de bloqueio no clique do lead!)
  const savePrefsPromise = setLeadPreferences(
    params.userId,
    params.leadId,
    {
      language: params.language,
      ...(params.language === "pt" ? { currency: "BRL" } : { currency: "USD" }),
    },
    params.chatId,
  );

  const { cfg } = await getCachedBotConfig(params.botId, params.userId);

  const enWelcome = cfg.welcome?.messageEn?.trim() || "";
  const currencyPrompt = "Choose a currency to make the payment:";
  const enCurrencyText = enWelcome
    ? `${enWelcome}\n\n${currencyPrompt}`
    : currencyPrompt;

  const welcomeMediaList = getValidWelcomeMedia(cfg);
  const hasWelcomeMedia = params.isMediaMessage !== undefined ? params.isMediaMessage : welcomeMediaList.length > 0;
  const isVitrineWelcome = hasWelcomeMedia && cfg.welcome?.mediaMode === "showcase" && welcomeMediaList.length > 1;
  const vitrineWelcomeRow = isVitrineWelcome
    ? [buildVitrineRow("w", 0, 0, welcomeMediaList.length)]
    : [];

  const rawPayload =
    params.language === "pt"
      ? buildBrlPlansPayload(cfg)
      : {
          text: enCurrencyText,
          replyMarkup: {
            inline_keyboard: [
              [
                { text: "💵 USD ($)", callback_data: "curr:USD" },
                { text: "💶 EUR (€)", callback_data: "curr:EUR" },
                { text: "💷 GBP (£)", callback_data: "curr:GBP" },
              ],
            ],
          },
        };

  const payload = {
    text: rawPayload.text,
    replyMarkup: {
      inline_keyboard: [...vitrineWelcomeRow, ...rawPayload.replyMarkup.inline_keyboard],
    },
  };

  const replyPromise = (async () => {
    if (params.messageId && payload.text.length <= 1024) {
      if (hasWelcomeMedia) {
        const capRes = await editMessageCaption(
          params.token,
          params.chatId,
          params.messageId,
          payload.text,
          payload.replyMarkup,
        );
        if (capRes.ok) return;
      } else {
        const txtRes = await editMessageText(
          params.token,
          params.chatId,
          params.messageId,
          payload.text,
          payload.replyMarkup,
        );
        if (txtRes.ok) return;
      }
    }

    if (params.messageId) {
      editMessageReplyMarkup(params.token, params.chatId, params.messageId, {
        inline_keyboard: [],
      }).catch(() => undefined);
    }

    await sendMessage(params.token, params.chatId, payload.text, payload.replyMarkup);
  })();

  await Promise.allSettled([replyPromise, savePrefsPromise]);
}

/**
 * Trata a escolha de moeda no fluxo em inglês (USD, EUR, GBP):
 * Realiza a substituição in-place dos botões via editMessageReplyMarkup:
 * NÃO envia nova mensagem nem altera o texto/caption atual,
 * apenas substitui instantaneamente os botões de moedas pelos botões dos Planos na moeda escolhida.
 */
export async function handleCurrencySelect(params: {
  userId: string;
  botId: string;
  token: string;
  leadId: string;
  chatId: number;
  messageId?: number | undefined;
  isMediaMessage?: boolean | undefined;
  currency: "BRL" | "USD" | "EUR" | "GBP";
}) {
  // Grava preferência em paralelo com o envio no Telegram para resposta instantânea
  const savePrefsPromise = setLeadPreferences(
    params.userId,
    params.leadId,
    {
      language: params.currency === "BRL" ? "pt" : "en",
      currency: params.currency,
    },
    params.chatId,
  );

  const { cfg } = await getCachedBotConfig(params.botId, params.userId);
  if (params.currency === "BRL") {
    await Promise.allSettled([
      sendBrlPlansMenu(
        {
          userId: params.userId,
          botId: params.botId,
          token: params.token,
          leadId: params.leadId,
          chatId: params.chatId,
        },
        cfg,
        false,
      ),
      savePrefsPromise,
    ]);
    return;
  }
  const { formatCurrencyPrice, sortPlansByPrice } = await import("@/lib/flow-advanced");

  const rawPlanItems = cfg.plans?.items?.length
    ? cfg.plans.items
    : [
        { id: "plan-1", name: "VIP ACCESS", price: 29.9, duration: "Lifetime Access" },
      ];
  const planItems = sortPlansByPrice(rawPlanItems, params.currency);

  const inline_keyboard: Array<Array<{ text: string; callback_data?: string; url?: string; style?: string }>> = [];

  for (const plan of planItems) {
    const customPrice =
      params.currency === "USD"
        ? plan.priceUsd
        : params.currency === "EUR"
        ? plan.priceEur
        : params.currency === "GBP"
        ? plan.priceGbp
        : undefined;
    const conv = formatCurrencyPrice(plan.price, params.currency, customPrice);
    const emoji = plan.emoji ? `${plan.emoji} ` : "";
    const emojiRight = plan.emoji ? ` ${plan.emoji}` : "";
    const rawBtn = plan.buttonText?.trim();
    const label =
      rawBtn && !rawBtn.includes("R$")
        ? rawBtn.replace(/\{nome\}/gi, plan.name).replace(/\{preco\}/gi, conv.formatted)
        : `${emoji}${plan.name}${emojiRight} — ${conv.formatted}`;
    const style = telegramButtonStyle(plan.buttonColor);
    inline_keyboard.push([
      {
        text: label,
        callback_data: `intl_plan:${plan.id}:${params.currency}`,
        ...(style ? { style } : {}),
      },
    ]);
  }

  // Opção para trocar a moeda mantendo o chat limpo
  inline_keyboard.push([
    { text: "🌐 Change Currency", callback_data: "nav:curr" },
  ]);

  // Substituição in-place mantendo a mídia (e a Vitrine ◀️/▶️ se ativa) intacta
  const welcomeMediaList = getValidWelcomeMedia(cfg);
  const hasWelcomeMedia = params.isMediaMessage !== undefined ? params.isMediaMessage : welcomeMediaList.length > 0;
  const isVitrineWelcome = hasWelcomeMedia && cfg.welcome?.mediaMode === "showcase" && welcomeMediaList.length > 1;
  const finalKeyboard = isVitrineWelcome
    ? [buildVitrineRow("w", 0, 0, welcomeMediaList.length), ...inline_keyboard]
    : inline_keyboard;
  const plansTextEn =
    cfg.welcome?.messageEn?.trim() ||
    `⭐ Choose your VIP plan (${params.currency}):`;

  const replyPromise = (async () => {
    if (params.messageId) {
      if (plansTextEn.length <= 1024) {
        if (hasWelcomeMedia) {
          const capRes = await editMessageCaption(
            params.token,
            params.chatId,
            params.messageId,
            plansTextEn,
            { inline_keyboard: finalKeyboard },
          );
          if (capRes.ok) return;
        } else {
          const txtRes = await editMessageText(
            params.token,
            params.chatId,
            params.messageId,
            plansTextEn,
            { inline_keyboard: finalKeyboard },
          );
          if (txtRes.ok) return;
        }
      }

      const editRes = await editMessageReplyMarkup(params.token, params.chatId, params.messageId, {
        inline_keyboard: finalKeyboard,
      });
      if (editRes.ok) return;
    }

    // Fallback caso a mensagem não suporte edição de botões ou não tenha messageId
    await sendIntlPlansMenu(params, cfg, params.currency, false);
  })();

  await Promise.allSettled([replyPromise, savePrefsPromise]);
}

/**
 * Exibe a mensagem de apresentação com o botão CTA para ver os planos.
 */
export async function sendPresentationMessageWithCta(
  params: {
    userId: string;
    botId: string;
    token: string;
    leadId: string;
    chatId: number;
  },
  cfg: any,
  language: "pt" | "en" = "pt"
) {
  const text =
    language === "en"
      ? (cfg.welcome?.messageEn || "Hello! Welcome to our VIP service.\nTap the button below to view our exclusive plans:")
      : (cfg.welcome?.messagePt || cfg.welcome?.message || "Olá! Bem-vindo(a) ao nosso atendimento VIP.\nToque no botão abaixo para ver nossos planos exclusivos:");

  const ctaLabel =
    language === "en"
      ? (cfg.welcome?.ctaEn || "💎 View Plans")
      : (cfg.welcome?.ctaPt || "💎 Ver Planos");

  await sendMessage(params.token, params.chatId, text, {
    inline_keyboard: [
      [
        { text: ctaLabel, callback_data: "view_plans" },
      ],
    ],
  });
}

/**
 * Passo 4 — Exibição dos Planos após clicar no botão CTA "Ver Planos".
 */
export async function handleViewPlans(params: {
  userId: string;
  botId: string;
  token: string;
  leadId: string;
  chatId: number;
  messageId?: number | undefined;
}) {
  if (params.messageId) {
    deleteMessage(params.token, params.chatId, params.messageId).catch(() => undefined);
  }

  const [{ cfg }, prefs] = await Promise.all([
    getCachedBotConfig(params.botId),
    getLeadPreferences(params.leadId),
  ]);
  const currency = (prefs.currency || "BRL") as "BRL" | "USD" | "EUR" | "GBP";

  if (currency === "BRL") {
    await sendBrlPlansMenu(params, cfg, false);
  } else {
    await sendIntlPlansMenu(params, cfg, currency, false);
  }
}

/**
 * Exibe os planos exclusivamente em REAL BRASILEIRO (BRL) via PIX.
 * Acrescenta o texto de apresentação em português junto com os planos.
 */
export async function sendBrlPlansMenu(
  params: {
    userId: string;
    botId: string;
    token: string;
    leadId: string;
    chatId: number;
  },
  cfg: any,
  _isFirstGreeting = true
) {
  const { text, replyMarkup } = buildBrlPlansPayload(cfg);
  await sendMessage(params.token, params.chatId, text, replyMarkup);
}


/**
 * Exibe os planos convertidos na moeda internacional escolhida (1:1 sem cálculo de câmbio).
 * Acrescenta o texto em inglês junto com os planos.
 */
export async function sendIntlPlansMenu(
  params: {
    userId: string;
    botId: string;
    token: string;
    leadId: string;
    chatId: number;
  },
  cfg: any,
  currency: "USD" | "EUR" | "GBP",
  isFirstGreeting = true
) {
  const { formatCurrencyPrice, sortPlansByPrice } = await import("@/lib/flow-advanced");
  const rawPlanItems = cfg.plans?.items?.length
    ? cfg.plans.items
    : [
        { id: "plan-1", name: "VIP ACCESS", price: 29.9, duration: "Lifetime Access" },
      ];
  const planItems = sortPlansByPrice(rawPlanItems, currency);

  const text =
    `Hello! Welcome! 👋\n\n` +
    `Select one of our exclusive VIP plans below in ${currency} to get instant access:`;

  const inline_keyboard: Array<Array<{ text: string; callback_data?: string; url?: string; style?: string }>> = [];

  for (const plan of planItems) {
    const customPrice =
      currency === "USD"
        ? plan.priceUsd
        : currency === "EUR"
        ? plan.priceEur
        : currency === "GBP"
        ? plan.priceGbp
        : undefined;
    const conv = formatCurrencyPrice(plan.price, currency, customPrice);
    const emoji = plan.emoji ? `${plan.emoji} ` : "";
    const emojiRight = plan.emoji ? ` ${plan.emoji}` : "";
    const rawBtn = plan.buttonText?.trim();
    const label =
      rawBtn && !rawBtn.includes("R$")
        ? rawBtn.replace(/\{nome\}/gi, plan.name).replace(/\{preco\}/gi, conv.formatted)
        : `${emoji}${plan.name}${emojiRight} — ${conv.formatted}`;
    const style = telegramButtonStyle(plan.buttonColor);
    inline_keyboard.push([
      {
        text: label,
        callback_data: `intl_plan:${plan.id}:${currency}`,
        ...(style ? { style } : {}),
      },
    ]);
  }

  // Uma única mensagem adicionada após as mídias: texto em inglês + botões de planos convertidos 1:1
  await sendMessage(params.token, params.chatId, text, { inline_keyboard });
}

/**
 * Menu de Configuração Discreto e Secundário (acessado por /config, /idioma, /settings).
 */
export async function handleSettingsMenu(params: {
  userId: string;
  botId: string;
  token: string;
  leadId: string;
  chatId: number;
}) {
  const prefs = await getLeadPreferences(params.leadId);
  const isEn = prefs.language === "en";

  const text = isEn
    ? `⚙️ <b>Settings & Preferences</b>\n\nCurrent language: <b>English</b>\nSelected currency: <b>${prefs.currency || "USD"}</b>\n\nWould you like to change your preferences?`
    : `⚙️ <b>Configurações & Preferências</b>\n\nIdioma atual: <b>Português 🇧🇷</b>\nMoeda atual: <b>BRL (Real)</b>\n\nDeseja alterar suas preferências?`;

  const btnChange = isEn ? "🌐 Change Language / Currency" : "🌐 Alterar Idioma / Moeda";
  const btnBack = isEn ? "↩️ Back to Plans" : "↩️ Voltar aos Planos";

  await sendMessage(params.token, params.chatId, text, {
    inline_keyboard: [
      [{ text: btnChange, callback_data: "nav:lang" }],
      [{ text: btnBack, callback_data: "nav:plans" }],
    ],
  });
}

/**
 * Exibe a oferta de Order Bump (com mídia opcional) ANTES da geração do PIX / Checkout Internacional.
 * Retorna true se o Order Bump foi enviado (e o pagamento deve aguardar Aceitar/Recusar),
 * ou false se o Order Bump estiver desativado (segue direto para cobrança).
 */
export async function maybeSendOrderBumpBeforeCharge(params: {
  userId: string;
  botId: string;
  token: string;
  leadId: string;
  chatId: number;
  planId: string;
  currency: "BRL" | "USD" | "EUR" | "GBP";
}): Promise<boolean> {
  const { cfg } = await getCachedBotConfig(params.botId, params.userId);
  const ob = cfg.orderBump;
  const isIntl = params.currency !== "BRL";
  const bumpBrlPrice = Number(ob?.price) || 0;
  const customBumpPrice =
    params.currency === "USD"
      ? ob?.priceUsd
      : params.currency === "EUR"
      ? ob?.priceEur
      : params.currency === "GBP"
      ? ob?.priceGbp
      : undefined;
  const effectiveBumpPrice =
    isIntl && typeof customBumpPrice === "number" && customBumpPrice > 0 ? customBumpPrice : bumpBrlPrice;

  if (!ob?.initialFlowEnabled || !(effectiveBumpPrice > 0)) {
    return false;
  }

  const plan =
    cfg.plans?.items?.find((p: any) => p.id === params.planId) || cfg.plans?.items?.[0];

  let bumpPriceLabel = `R$ ${bumpBrlPrice.toFixed(2).replace(".", ",")}`;
  let combinedPriceLabel = "";

  if (isIntl) {
    const { formatCurrencyPrice } = await import("@/lib/flow-advanced");
    const bumpConv = formatCurrencyPrice(bumpBrlPrice, params.currency, customBumpPrice);
    bumpPriceLabel = bumpConv.formatted;
    if (plan) {
      const customPlanPrice =
        params.currency === "USD"
          ? plan.priceUsd
          : params.currency === "EUR"
          ? plan.priceEur
          : params.currency === "GBP"
          ? plan.priceGbp
          : undefined;
      const planConv = formatCurrencyPrice(Number(plan.price) || 0, params.currency, customPlanPrice);
      const total = planConv.amount + bumpConv.amount;
      const sym = params.currency === "EUR" ? "€" : params.currency === "GBP" ? "£" : "$";
      combinedPriceLabel = `${sym} ${total.toFixed(2)} ${params.currency}`;
    }
  } else if (plan) {
    const total = (Number(plan.price) || 0) + bumpBrlPrice;
    combinedPriceLabel = `R$ ${total.toFixed(2).replace(".", ",")}`;
  }

  const leadPrefs = await getLeadPreferences(params.leadId, params.chatId);
  const useEnglishCopy = isIntl || leadPrefs.language === "en";

  const productTitle = (
    useEnglishCopy
      ? ob.productNameEn?.trim() || ob.productName?.trim() || "Special Offer"
      : ob.productName?.trim() || "Oferta Especial"
  ).trim();
  let cta = useEnglishCopy ? ob.ctaMessageEn?.trim() || "" : ob.ctaMessage?.trim() || "";
  let desc = useEnglishCopy ? ob.descriptionEn?.trim() || "" : ob.description?.trim() || "";
  let acceptLabel = useEnglishCopy
    ? ob.acceptButtonTextEn?.trim() || ""
    : ob.acceptButtonText?.trim() || `✅ Sim, adicionar (+${bumpPriceLabel})`;
  let refuseLabel = useEnglishCopy
    ? ob.refuseButtonTextEn?.trim() || ""
    : ob.refuseButtonText?.trim() || "❌ Não, continuar só com o plano";

  // Só traduz automaticamente os campos que o usuário deixou em branco na aba English
  if (useEnglishCopy) {
    try {
      const { translateToEnglish } = await import("@/lib/downsell.server");
      const needCta = !cta && Boolean(ob.ctaMessage?.trim());
      const needDesc = !desc && Boolean(ob.description?.trim()) && ob.description?.trim() !== ob.ctaMessage?.trim();
      const needAcc = !acceptLabel && Boolean(ob.acceptButtonText?.trim());
      const needRef = !refuseLabel && Boolean(ob.refuseButtonText?.trim());
      if (needCta || needDesc || needAcc || needRef) {
        const [tCta, tDesc, tAcc, tRef] = await Promise.all([
          needCta ? translateToEnglish(ob.ctaMessage!.trim()) : Promise.resolve(""),
          needDesc ? translateToEnglish(ob.description!.trim()) : Promise.resolve(""),
          needAcc ? translateToEnglish(ob.acceptButtonText!.trim()) : Promise.resolve(""),
          needRef ? translateToEnglish(ob.refuseButtonText!.trim()) : Promise.resolve(""),
        ]);
        if (tCta) cta = tCta;
        if (tDesc) desc = tDesc;
        if (tAcc) acceptLabel = tAcc;
        if (tRef) refuseLabel = tRef;
      }
    } catch {
      // fallback seguro caso tradução falhe
    }
    if (!acceptLabel) acceptLabel = `✅ Yes, add (+${bumpPriceLabel})`;
    if (!refuseLabel) refuseLabel = "❌ No, continue with plan only";
  }

  const textParts: string[] = [];
  if (cta) {
    textParts.push(cta);
  } else {
    textParts.push(
      useEnglishCopy
        ? `🎁 <b>SPECIAL OFFER: ${productTitle}</b>`
        : `🎁 <b>OFERTA ADICIONAL: ${productTitle}</b>`,
    );
  }
  if (desc && desc !== cta) {
    textParts.push("", desc);
  }
  textParts.push(
    "",
    useEnglishCopy
      ? `💰 Add for only <b>+${bumpPriceLabel}</b>${combinedPriceLabel ? ` (Total: <b>${combinedPriceLabel}</b>)` : ""}`
      : `💰 Adicione por apenas <b>+${bumpPriceLabel}</b>${combinedPriceLabel ? ` (Total com seu plano: <b>${combinedPriceLabel}</b>)` : ""}`,
  );
  const bumpText = textParts.join("\n");

  const acceptCb = isIntl
    ? `ob_intl_accept:${params.planId}:${params.currency}`
    : `ob_accept:${params.planId}`;
  const refuseCb = isIntl
    ? `ob_intl_decline:${params.planId}:${params.currency}`
    : `ob_decline:${params.planId}`;

  const acceptStyle = telegramButtonStyle((ob as any).acceptButtonColor);
  const refuseStyle = telegramButtonStyle((ob as any).refuseButtonColor);
  const markup = {
    inline_keyboard: [
      [{ text: acceptLabel, callback_data: acceptCb, ...(acceptStyle ? { style: acceptStyle } : {}) }],
      [{ text: refuseLabel, callback_data: refuseCb, ...(refuseStyle ? { style: refuseStyle } : {}) }],
    ],
  };

  const mediaList = (Array.isArray(ob.media) ? ob.media : []).filter((m: any) => Boolean(m?.fileId || m?.url));
  if (mediaList.length > 0) {
    const mode = ob.mediaMode || "separated";
    if (mediaList.length > 1 && mode === "grouped") {
      const groupItems = mediaList
        .map((m: any) => ({
          type: (m.kind === "video" || m.type === "video" ? "video" : "photo") as "photo" | "video",
          url: resolveMediaTarget(m),
        }))
        .filter((m: any) => Boolean(m.url));
      if (groupItems.length > 0) {
        await sendMediaGroup(params.token, params.chatId, groupItems).catch(() => undefined);
      }
      await sendMessage(params.token, params.chatId, bumpText, markup);
      return true;
    }

    if (mediaList.length > 1 && mode === "separated") {
      for (const m of mediaList) {
        const target = resolveMediaTarget(m);
        if (!target) continue;
        const isVideo = m.kind === "video" || m.type === "video";
        if (isVideo) {
          await sendVideo(params.token, params.chatId, target).catch(() => undefined);
        } else {
          await sendPhoto(params.token, params.chatId, target).catch(() => undefined);
        }
      }
      await sendMessage(params.token, params.chatId, bumpText, markup);
      return true;
    }

    const first = mediaList[0];
    const target = resolveMediaTarget(first);
    if (target) {
      const isVideo = first.kind === "video" || first.type === "video";
      const canCaption = bumpText.length <= 1024;
      const sent = isVideo
        ? await sendVideo(
            params.token,
            params.chatId,
            target,
            canCaption ? bumpText : undefined,
            canCaption ? markup : undefined,
          ).catch(() => ({ ok: false }))
        : await sendPhoto(
            params.token,
            params.chatId,
            target,
            canCaption ? bumpText : undefined,
            canCaption ? markup : undefined,
          ).catch(() => ({ ok: false }));

      if (sent?.ok && canCaption) return true;
    }
  }

  await sendMessage(params.token, params.chatId, bumpText, markup);
  return true;
}

/**
 * Preparação para Checkout Internacional: registra o plano e a moeda escolhida pelo cliente internacional.
 */
export async function handleInternationalPlanPurchase(params: {
  userId: string;
  botId: string;
  token: string;
  leadId: string;
  chatId: number;
  planId: string;
  currency: "USD" | "EUR" | "GBP";
  includeOrderBump?: boolean;
}) {
  // Mostra digitando imediatamente pro lead
  sendChatAction(params.token, params.chatId, "typing").catch(() => undefined);

  // Background updates sem bloquear o envio da mensagem
  setLeadPreferences(params.userId, params.leadId, {
    selectedPlanId: params.planId,
    currency: params.currency,
  });

  supabaseAdmin
    .from("leads")
    .update({ status: "engaged" })
    .eq("id", params.leadId)
    .then(() => undefined)
    .catch(() => undefined);

  const { cfg, flow } = await getCachedBotConfig(params.botId);
  const { formatCurrencyPrice } = await import("@/lib/flow-advanced");

  const plan =
    cfg.plans?.items?.find((p: any) => p.id === params.planId) ||
    cfg.plans?.items?.[0] || {
      name: "VIP Plan",
      price: 29.9,
      duration: "Lifetime Access",
    };

  const customPrice =
    params.currency === "USD"
      ? plan.priceUsd
      : params.currency === "EUR"
      ? plan.priceEur
      : params.currency === "GBP"
      ? plan.priceGbp
      : undefined;

  const baseConv = formatCurrencyPrice(plan.price, params.currency, customPrice);
  const customBumpPrice =
    params.currency === "USD"
      ? cfg.orderBump?.priceUsd
      : params.currency === "EUR"
      ? cfg.orderBump?.priceEur
      : params.currency === "GBP"
      ? cfg.orderBump?.priceGbp
      : undefined;
  const hasBump =
    Boolean(params.includeOrderBump) &&
    Boolean(cfg.orderBump?.initialFlowEnabled) &&
    (Number(cfg.orderBump?.price) > 0 || (typeof customBumpPrice === "number" && customBumpPrice > 0));
  const bumpConv = hasBump
    ? formatCurrencyPrice(Number(cfg.orderBump.price) || 0, params.currency, customBumpPrice)
    : null;
  const totalAmount = bumpConv ? Number((baseConv.amount + bumpConv.amount).toFixed(2)) : baseConv.amount;
  const currSymbol = params.currency === "EUR" ? "€" : params.currency === "GBP" ? "£" : "$";
  const conv = {
    amount: totalAmount,
    formatted: `${currSymbol} ${totalAmount.toFixed(2)} ${params.currency}`,
  };
  const finalProductName = hasBump
    ? `${plan.name} + ${(cfg.orderBump.productNameEn?.trim() || cfg.orderBump.productName || "Bonus").trim()}`
    : plan.name;
  const amountCents = Math.round(conv.amount * 100);

  // Busca o nome do lead para salvar explicitamente no log de atividades e notificações
  let leadName = "Lead";
  if (isUuid(params.leadId)) {
    try {
      const { data: lead } = await supabaseAdmin
        .from("leads")
        .select("name,telegram_username")
        .eq("id", params.leadId)
        .maybeSingle();
      if (lead) {
        leadName =
          lead.name ||
          (lead.telegram_username ? `@${lead.telegram_username}` : "Lead");
      }
    } catch {
      // fallback
    }
  }

  // Registra IMEDIATAMENTE o pedido pendente em `payments` (dispara Realtime push notification + som de caixa registradora no celular)
  const { resolveWhopCredentials, createWhopCheckoutSession } = await import(
    "@/lib/payments/whop.server"
  );
  const whopCreds = await resolveWhopCredentials(params.userId).catch(() => null);
  let activeProvider: "whop" | "stripe" = whopCreds ? "whop" : "stripe";

  let orderId = `${activeProvider}-${Date.now()}`;
  const intlFeeCents = Math.floor((amountCents * 9.9) / 100);
  const intlNetCents = Math.max(0, amountCents - intlFeeCents);
  const baseDelivery = plan.deliveryDestination?.trim() || cfg.plans?.deliveryFallback?.trim() || "";
  const obCfg = cfg.orderBump;
  const obIntlDest = obCfg?.deliveryDestinationEn?.trim() || obCfg?.deliveryDestination?.trim() || "";
  const obIntlName = obCfg?.productNameEn?.trim() || obCfg?.productName?.trim() || "Bonus";
  const bumpDelivery =
    hasBump && obIntlDest
      ? `\n\n🎁 <b>Bonus Delivery (${obIntlName}):</b>\n${obIntlDest}`
      : "";
  const combinedSuccessMessage = (baseDelivery + bumpDelivery).trim() || null;

  try {
    const { data: pendingPayment, error: payErr } = await supabaseAdmin
      .from("payments")
      .insert({
        user_id: params.userId,
        bot_id: params.botId,
        lead_id: isUuid(params.leadId) ? params.leadId : null,
        amount_cents: amountCents,
        fee_cents: intlFeeCents,
        net_cents: intlNetCents,
        currency: params.currency,
        method: "card",
        provider: activeProvider,
        status: "pending",
        product_name: finalProductName,
        description: `${finalProductName} · ${conv.formatted}${hasBump ? " [+OrderBump]" : ""}`,
        success_message: combinedSuccessMessage,
        flow_id: flow?.id || null,
      })
      .select("id")
      .maybeSingle();

    if (pendingPayment?.id) {
      orderId = pendingPayment.id;
    }
    if (payErr) {
      console.warn("[intl-payment-insert-err]", payErr);
    }
  } catch (err) {
    console.warn("[intl-payment-insert-catch]", err);
  }

  // Log de atividades imediato no feed do painel + Notificação com valor e moeda exatos + agendamento de downsell
  await Promise.allSettled([
    logActivity(
      params.userId,
      "pagamento",
      `Pedido Internacional (${params.currency}) gerado por ${leadName} · ${finalProductName} (${conv.formatted})`,
      orderId,
      {
        lead_name: leadName,
        lead_id: params.leadId,
        plan_name: finalProductName,
        amount_cents: amountCents,
        currency: params.currency,
      }
    ),
    notify(
      params.userId,
      "info",
      `🛒 Pedido Internacional (${params.currency}) — ${leadName}`,
      `Novo pedido de ${conv.formatted} gerado por ${leadName} (${finalProductName}).`,
      "payment",
      orderId
    ),
  ]);

  const domain = (process.env.DOMAIN || process.env.PUBLIC_SITE_URL || "https://www.botcashx.online").replace(/\/+$/, "");
  const botUsername = (cfg.bots?.username || "").replace("@", "");
  const checkoutParams = new URLSearchParams({
    plan_name: finalProductName,
    price: conv.amount.toFixed(2),
    currency: params.currency,
    lead_id: params.leadId,
    bot_id: params.botId,
    plan_id: params.planId,
    payment_id: orderId,
  });

  if (botUsername) {
    checkoutParams.set("bot_user", botUsername);
  }

  // Se houver Order Bump somado, NÃO passar price/plan ID fixo (força valor total combinado!)
  if (!hasBump && (plan as any).whopPlanId) {
    checkoutParams.set("whop_plan_id", (plan as any).whopPlanId);
  }
  if (!hasBump && plan.stripePriceId) {
    checkoutParams.set("price_id", plan.stripePriceId);
  }
  if (plan.stripeMode) {
    checkoutParams.set("mode", plan.stripeMode);
  }

  let checkoutUrl = `${domain}/checkout?${checkoutParams.toString()}`;
  const successRedirectUrl = `${domain}/checkout?success=true&payment_id=${orderId}&plan_name=${encodeURIComponent(finalProductName)}&price=${conv.amount.toFixed(2)}&currency=${params.currency}${botUsername ? `&bot_user=${encodeURIComponent(botUsername)}` : ""}`;

  // 1. Checkout internacional principal
  let hostedCreated = false;
  if (whopCreds) {
    try {
      const whopSession = await createWhopCheckoutSession({
        userId: params.userId,
        mode: (plan.stripeMode as "payment" | "subscription") || "payment",
        currency: params.currency,
        unitAmountCents: amountCents > 0 ? amountCents : 2990,
        productName: finalProductName,
        productDescription: `VIP Access ${finalProductName} (${conv.formatted})`,
        whopPlanId: !hasBump ? (plan as any).whopPlanId || undefined : undefined,
        redirectUrl: successRedirectUrl,
        metadata: {
          user_id: params.userId,
          seller_user_id: params.userId,
          platform_receiver: "cashx_central",
          bot_id: params.botId,
          lead_id: params.leadId,
          payment_id: orderId,
          plan_name: finalProductName,
          currency: params.currency,
        },
      });

      if (whopSession?.url) {
        checkoutUrl = whopSession.url;
        hostedCreated = true;
        activeProvider = "whop";
        if (isUuid(orderId) && whopSession.id) {
          try {
            await supabaseAdmin
              .from("payments")
              .update({ external_id: whopSession.id, provider: "whop" })
              .eq("id", orderId);
          } catch {}
        }
      }
    } catch (whopErr) {
      console.warn("[intl-checkout-session-error]", whopErr);
    }
  }

  // 2. Fallback caso provedor primário não esteja configurado
  if (!hostedCreated && !whopCreds) {
    try {
      const { createNativeStripeCheckoutSession } = await import("@/lib/stripe.server");
      const session = await createNativeStripeCheckoutSession({
        userId: params.userId,
        mode: (plan.stripeMode as "payment" | "subscription") || "payment",
        currency: params.currency,
        unitAmountCents: amountCents > 0 ? amountCents : 2990,
        productName: finalProductName,
        productDescription: `VIP Access ${finalProductName} (${conv.formatted})`,
        priceId: !hasBump ? plan.stripePriceId || undefined : undefined,
        successUrl: `${domain}/checkout?success=true&payment_id=${orderId}&session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: botUsername ? `https://t.me/${botUsername}` : `${domain}/checkout?cancelled=true`,
        clientReferenceId: orderId,
        metadata: {
          user_id: params.userId,
          seller_user_id: params.userId,
          platform_receiver: "cashx_central",
          bot_id: params.botId,
          lead_id: params.leadId,
          payment_id: orderId,
          plan_name: finalProductName,
          currency: params.currency,
        },
      });

      if (session?.url) {
        checkoutUrl = session.url;
        activeProvider = "stripe";
      }
    } catch (stripeErr) {
      console.warn("[intl-fallback-session-error]", stripeErr);
    }
  }

  const lines = [
    `⭐ <b>${finalProductName.toUpperCase()}</b>`,
    "",
    `• Duration: <b>${plan.duration || "Lifetime Access"}</b>`,
    `• Amount: <b>${conv.formatted}</b>`,
    "",
    "🔒 <b>Secure International Checkout</b>",
    "",
    "Click the link below to pay securely with Credit Card, Apple Pay or Google Pay:",
  ];

  const support = cfg.bots?.supportUsername ? cfg.bots.supportUsername.replace("@", "") : "";
  const inline_keyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>> = [];

  inline_keyboard.push([
    { text: `💳 Pay ${conv.formatted} Now ↗`, url: checkoutUrl },
  ]);

  if (support) {
    inline_keyboard.push([{ text: "💬 Contact Support", url: `https://t.me/${support}` }]);
  }
  inline_keyboard.push([
    { text: "↩️ Back to Plans", callback_data: "nav:plans" },
    { text: "🌐 Change Language", callback_data: "nav:lang" },
  ]);

  await sendMessage(params.token, params.chatId, lines.join("\n"), { inline_keyboard });
}

export function getCachedPixCode(chargeId: string): string | null {
  const cached = pixCodeCache.get(chargeId);
  if (!cached || cached.expiresAt < Date.now()) return null;
  return cached.code;
}

/**
 * Envia o pagamento PIX em duas mensagens separadas no Telegram:
 * 1) Resumo do plano, valor e instruções de pagamento
 * 2) Código PIX Copia e Cola isolado com botão de cópia direta (copy_text) e fallback
 */
export async function sendPixPaymentMessages(params: {
  token: string;
  chatId: number;
  chargeId: string;
  title: string;
  priceFormatted: string;
  pixCode?: string | null;
  expiresMinutes?: number;
  showBackToPlans?: boolean;
  footerText?: string;
}): Promise<TelegramSendResult> {
  const showBack = params.showBackToPlans !== false;
  const infoLines = [
    `⭐ <b>${params.title}</b>`,
    `💰 Valor: <b>R$ ${params.priceFormatted}</b>`,
    "",
    "📲 <b>Como pagar via PIX:</b>",
    "1. Copie o código PIX enviado separadamente abaixo (ou clique no botão <b>📋 Copiar Código PIX</b>).",
    "2. Abra o aplicativo do seu banco e escolha <b>PIX Copia e Cola</b>.",
    "3. Cole o código e finalize o pagamento.",
  ];
  if (params.expiresMinutes && params.expiresMinutes > 0) {
    infoLines.push("", `⏳ Esta cobrança expira em ${params.expiresMinutes} minutos.`);
  }
  infoLines.push(
    "",
    `⚡ <i>${params.footerText || "Assim que o PIX for confirmado, o acesso é liberado automaticamente aqui."}</i>`,
  );

  if (!params.pixCode) {
    const fallbackButtons: Array<Array<{ text: string; callback_data: string }>> = [
      [{ text: "✅ Já realizei o pagamento", callback_data: `check_payment:${params.chargeId}` }],
    ];
    if (showBack) {
      fallbackButtons.push([{ text: "↩️ Voltar aos Planos", callback_data: "nav:plans" }]);
    }
    return sendMessage(params.token, params.chatId, infoLines.join("\n"), {
      inline_keyboard: fallbackButtons,
    });
  }

  pixCodeCache.set(params.chargeId, {
    code: params.pixCode,
    expiresAt: Date.now() + 3_600_000,
  });

  // Mensagem 1: Detalhes e instruções do pagamento
  await sendMessage(params.token, params.chatId, infoLines.join("\n"));

  const codeText = `<code>${params.pixCode}</code>`;
  const buildKeyboard = (useNativeCopy: boolean) => {
    const rows: Array<Array<Record<string, unknown>>> = [
      [
        useNativeCopy
          ? { text: "📋 Copiar Código PIX", copy_text: { text: params.pixCode } }
          : { text: "📋 Copiar Código PIX", callback_data: `copy_pix:${params.chargeId}` },
      ],
      [{ text: "✅ Já realizei o pagamento", callback_data: `check_payment:${params.chargeId}` }],
    ];
    if (showBack) {
      rows.push([{ text: "↩️ Voltar aos Planos", callback_data: "nav:plans" }]);
    }
    return { inline_keyboard: rows };
  };

  // Mensagem 2: Código PIX Copia e Cola isolado com botão de copiar
  const codeRes = await sendMessage(params.token, params.chatId, codeText, buildKeyboard(true));
  if (!codeRes.ok) {
    return sendMessage(params.token, params.chatId, codeText, buildKeyboard(false));
  }
  return codeRes;
}

/**
 * Gera um link de Checkout Internacional (USD / EUR / GBP) para ofertas customizadas (Downsell / Upsell)
 * quando o lead selecionou o idioma Inglês.
 */
export async function sendCustomInternationalOfferCheckout(params: {
  userId: string;
  botId: string;
  token: string;
  leadId: string;
  chatId: number;
  flowId?: string | null;
  productName: string;
  description: string;
  successMessage?: string;
  amountBrl: number;
  customAmount?: number;
  currency: "USD" | "EUR" | "GBP";
  duration?: string;
}) {
  const { cfg } = await getCachedBotConfig(params.botId, params.userId);
  const { formatCurrencyPrice } = await import("@/lib/flow-advanced");
  const conv = formatCurrencyPrice(params.amountBrl, params.currency, params.customAmount);
  const currSymbol = params.currency === "EUR" ? "€" : params.currency === "GBP" ? "£" : "$";
  const formatted = `${currSymbol} ${conv.amount.toFixed(2)} ${params.currency}`;
  const amountCents = Math.max(100, Math.round(conv.amount * 100));
  const intlFeeCents = Math.floor((amountCents * 9.9) / 100);
  const intlNetCents = Math.max(0, amountCents - intlFeeCents);

  let leadName = "Lead";
  if (isUuid(params.leadId)) {
    try {
      const { data: lead } = await supabaseAdmin
        .from("leads")
        .select("name,telegram_username")
        .eq("id", params.leadId)
        .maybeSingle();
      if (lead) leadName = lead.name || (lead.telegram_username ? `@${lead.telegram_username}` : "Lead");
    } catch {}
  }

  const { resolveWhopCredentials, createWhopCheckoutSession } = await import("@/lib/payments/whop.server");
  const whopCreds = await resolveWhopCredentials(params.userId).catch(() => null);
  const activeProvider: "whop" | "stripe" = whopCreds ? "whop" : "stripe";

  let orderId = `${activeProvider}-${Date.now()}`;
  try {
    const { data: pendingPayment } = await supabaseAdmin
      .from("payments")
      .insert({
        user_id: params.userId,
        bot_id: params.botId,
        lead_id: isUuid(params.leadId) ? params.leadId : null,
        amount_cents: amountCents,
        fee_cents: intlFeeCents,
        net_cents: intlNetCents,
        currency: params.currency,
        method: "card",
        provider: activeProvider,
        status: "pending",
        product_name: params.productName,
        description: `${params.description} · ${formatted}`,
        success_message: params.successMessage || null,
        flow_id: params.flowId || null,
      })
      .select("id")
      .maybeSingle();
    if (pendingPayment?.id) orderId = pendingPayment.id;
  } catch {}

  const domain = (process.env.DOMAIN || process.env.PUBLIC_SITE_URL || "https://www.botcashx.online").replace(/\/+$/, "");
  const botUsername = (cfg.bots?.username || "").replace("@", "");
  const successRedirectUrl = `${domain}/checkout?success=true&payment_id=${orderId}&plan_name=${encodeURIComponent(params.productName)}&price=${conv.amount.toFixed(2)}&currency=${params.currency}${botUsername ? `&bot_user=${encodeURIComponent(botUsername)}` : ""}`;
  let checkoutUrl = `${domain}/checkout?plan_name=${encodeURIComponent(params.productName)}&price=${conv.amount.toFixed(2)}&currency=${params.currency}&lead_id=${params.leadId}&bot_id=${params.botId}&payment_id=${orderId}`;

  if (whopCreds) {
    try {
      const whopSession = await createWhopCheckoutSession({
        userId: params.userId,
        mode: "payment",
        currency: params.currency,
        unitAmountCents: amountCents,
        productName: params.productName,
        productDescription: `${params.productName} (${formatted})`,
        redirectUrl: successRedirectUrl,
        metadata: {
          user_id: params.userId,
          seller_user_id: params.userId,
          platform_receiver: "cashx_central",
          bot_id: params.botId,
          lead_id: params.leadId,
          payment_id: orderId,
          plan_name: params.productName,
          currency: params.currency,
        },
      });
      if (whopSession?.url) {
        checkoutUrl = whopSession.url;
        if (isUuid(orderId) && whopSession.id) {
          try {
            await supabaseAdmin
              .from("payments")
              .update({ external_id: whopSession.id, provider: "whop" })
              .eq("id", orderId);
          } catch {}
        }
      }
    } catch (e) {
      console.warn("[custom-intl-whop-warn]", e);
    }
  }

  await Promise.allSettled([
    logActivity(
      params.userId,
      "pagamento",
      `Pedido Internacional (${params.currency}) gerado por ${leadName} · ${params.productName} (${formatted})`,
      orderId,
      { lead_name: leadName, lead_id: params.leadId, plan_name: params.productName, amount_cents: amountCents, currency: params.currency },
    ),
    notify(
      params.userId,
      "info",
      `🛒 Pedido Gerado (${params.currency}) — ${leadName}`,
      `Novo pedido de ${formatted} gerado por ${leadName} (${params.productName}).`,
      "payment",
      orderId,
    ),
  ]);

  const lines = [
    `⭐ <b>${params.productName.toUpperCase()}</b>`,
    "",
    `• Duration: <b>${params.duration || "Lifetime Access"}</b>`,
    `• Special Price: <b>${formatted}</b>`,
    "",
    "🔒 <b>Secure International Checkout</b>",
    "Click the button below to complete your payment with Credit Card, Apple Pay or Google Pay:",
  ];

  await sendMessage(params.token, params.chatId, lines.join("\n"), {
    inline_keyboard: [
      [{ text: `💳 Pay ${formatted} Now ↗`, url: checkoutUrl }],
      [{ text: "↩️ Back to Plans", callback_data: "nav:plans" }],
    ],
  });

  return { orderId };
}

/**
 * Gera e envia a cobrança PIX imediata de um plano selecionado.
 */
export async function handlePixPlanPurchase(params: {
  userId: string;
  botId: string;
  token: string;
  leadId: string;
  chatId: number;
  planId: string;
  includeOrderBump?: boolean;
}) {
  setLeadPreferences(params.userId, params.leadId, {
    selectedPlanId: params.planId,
    currency: "BRL",
  });

  const { cfg, flow } = await getCachedBotConfig(params.botId);

  const plan =
    cfg.plans?.items?.find((p: any) => p.id === params.planId) ||
    cfg.plans?.items?.[0] || {
      id: params.planId,
      name: "Acesso VIP",
      price: 9.23,
      duration: "Vitalício",
    };

  const hasBump =
    Boolean(params.includeOrderBump) &&
    Boolean(cfg.orderBump?.initialFlowEnabled) &&
    Number(cfg.orderBump?.price) > 0;
  const bumpPrice = hasBump ? Number(cfg.orderBump.price) || 0 : 0;
  const bumpName = hasBump ? (cfg.orderBump.productName || "Bônus Especial").trim() : "";
  const finalProductName = hasBump ? `${plan.name} + ${bumpName}` : plan.name;
  const amountCents = Math.max(100, Math.round((Number(plan.price || 0) + bumpPrice) * 100));

  const { createPixCharge } = await import("@/lib/finance.server");
  let charge: { id: string; pix_code?: string | null };
  let usedFallback = false;

  const baseDelivery =
    (plan.deliveryType === "custom" && plan.deliveryCustomDestination?.trim()) ||
    cfg.plans?.deliveryFallback ||
    "Pagamento confirmado com sucesso! Liberando seu acesso VIP...";
  const bumpDelivery =
    hasBump && cfg.orderBump?.deliveryDestination?.trim()
      ? `\n\n🎁 <b>Entrega ${bumpName}:</b>\n${cfg.orderBump.deliveryDestination.trim()}`
      : "";

  // 🧪 GATEWAY TESTE: Aprova automaticamente o pedido e dispara entrega + upsell sem gerar PIX real
  if (cfg.payments?.testGatewayEnabled === true) {
    const nowIso = new Date().toISOString();
    const desc = `Plano ${finalProductName} (${plan.duration || "Acesso Imediato"})${hasBump ? " [+OrderBump]" : ""}`;
    const { data: testPayment } = await supabaseAdmin
      .from("payments")
      .insert({
        user_id: params.userId,
        bot_id: params.botId,
        lead_id: isUuid(params.leadId) ? params.leadId : null,
        flow_id: flow?.id || null,
        amount_cents: 0,
        fee_cents: 0,
        net_cents: 0,
        currency: "BRL",
        provider: "test_gateway",
        status: "approved",
        paid_at: nowIso,
        description: desc,
        product_name: finalProductName,
        success_message: `${baseDelivery}${bumpDelivery}`,
      } as never)
      .select("id")
      .maybeSingle();

    await sendMessage(
      params.token,
      params.chatId,
      `🧪 <b>[GATEWAY TESTE]</b> Pagamento de <b>R$ ${(amountCents / 100).toFixed(2).replace(".", ",")}</b> aprovado automaticamente!`,
    );
    if (testPayment?.id) {
      await deliverForPayment(testPayment.id);
    }
    return;
  }

  try {
    charge = await createPixCharge({
      userId: params.userId,
      botId: params.botId,
      leadId: params.leadId,
      amountCents,
      description: `Plano ${finalProductName} (${plan.duration || "Acesso Imediato"})${hasBump ? " [+OrderBump]" : ""}`,
      productName: finalProductName,
      successMessage: `${baseDelivery}${bumpDelivery}`,
      expiresAt: new Date(Date.now() + 30 * 60000).toISOString(),
      idempotencyKey: `plan:${plan.id}:${hasBump ? "ob" : "noob"}:${amountCents}:lead:${params.leadId}`,
      flowId: flow?.id || null,
    });
  } catch (error) {
    usedFallback = true;
    console.warn("[pix-plan-warning] Falha ao criar cobrança no banco, tentando OmegaPay direto:", error);
    const directChargeId =
      typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function"
        ? globalThis.crypto.randomUUID()
        : `pix-${Date.now()}`;

    try {
      const { createOmegaPixCharge } = await import("@/lib/payments/omegapay.server");
      const omegaRes = await createOmegaPixCharge({
        chargeId: directChargeId,
        amountCents,
        description: `Plano ${plan.name} (${plan.duration || "Acesso Imediato"})`,
        productName: plan.name,
        expiresAt: new Date(Date.now() + 30 * 60000).toISOString(),
      });
      charge = { id: directChargeId, pix_code: omegaRes.pixCode };
    } catch (omegaErr) {
      console.error("[pix-plan-charge-failed]", omegaErr);
      await sendMessage(
        params.token,
        params.chatId,
        "⚠️ Não conseguimos gerar seu código PIX neste instante. Por favor, toque novamente no plano em alguns segundos.",
      );
      return;
    }
  }

  const priceFormatted = (amountCents / 100).toFixed(2).replace(".", ",");

  const sideEffectsPromise = (async () => {
    try {
      let leadName = "Lead";
      if (isUuid(params.leadId)) {
        const { data: lead } = await supabaseAdmin
          .from("leads")
          .select("name,telegram_username")
          .eq("id", params.leadId)
          .maybeSingle();
        if (lead) {
          leadName =
            lead.name ||
            (lead.telegram_username ? `@${lead.telegram_username}` : "Lead");
        }
      }

      const bgTasks: Array<Promise<unknown>> = [
        logActivity(
          params.userId,
          "pagamento",
          `PIX gerado por ${leadName} - ${plan.name} (R$ ${priceFormatted})`,
          charge.id,
          {
            lead_name: leadName,
            lead_id: params.leadId,
            plan_name: plan.name,
            amount_cents: amountCents,
          },
        ),
        import("@/lib/downsell.server").then(({ schedulePixDownsells }) =>
          schedulePixDownsells({
            userId: params.userId,
            botId: params.botId,
            leadId: params.leadId,
            chatId: params.chatId,
            orderId: charge.id,
            flowId: flow?.id,
          }),
        ),
        (async () => {
          // Registra no chat com o lead (aparece no log da conversa) que o PIX foi gerado
          const chatMsg = {
            id: `pixgen-${charge.id}`,
            direction: "in" as const,
            kind: "pix_generated",
            body: `💠 Gerou PIX · ${plan.name} · R$ ${priceFormatted}`,
            file_id: null,
            file_name: null,
            telegram_message_id: null,
            created_at: new Date().toISOString(),
          };
          appendLeadChatMemory([params.leadId, params.chatId, `${params.botId}:${params.chatId}`], chatMsg);
          if (isUuid(params.leadId)) {
            await supabaseAdmin.from("activity_logs").insert({
              user_id: params.userId,
              entity: "lead_chat_msg",
              entity_id: params.leadId,
              action: "in",
              metadata: chatMsg as never,
            });
          }
        })(),
      ];

      if (usedFallback) {
        bgTasks.push(
          notify(
            params.userId,
            "info",
            `⏳ Venda Gerada por ${leadName}!`,
            `Novo pedido de R$ ${priceFormatted} aguardando pagamento por ${leadName} (${plan.name}).`,
            "payment",
            charge.id,
          ),
        );
      }

      await Promise.allSettled(bgTasks);
    } catch (bgErr) {
      console.warn("[pix-plan-sideeffects-warn]", bgErr);
    }
  })();

  await Promise.allSettled([
    sendPixPaymentMessages({
      token: params.token,
      chatId: params.chatId,
      chargeId: charge.id,
      title: finalProductName,
      priceFormatted,
      pixCode: charge.pix_code,
      showBackToPlans: true,
    }),
    sideEffectsPromise,
  ]);
}

/**
 * Executa o fluxo ativo de um bot para um lead percorrendo o grafo visual
 * (nós + conexões). Para nos nós de cobrança (aguardando pagamento),
 * nas perguntas/menus (aguardando resposta) e nos nós de entrega,
 * que só rodam após o pagamento aprovado.
 */
export async function runFlowForLead(params: {
  userId: string;
  botId: string;
  token: string;
  leadId: string;
  chatId: number;
  /** Retoma o fluxo a partir da saída desta etapa (clique em botão/menu). */
  resumeFromStepId?: string | undefined;
  resumeHandle?: string | undefined;
}) {
  const flow = await resolveBotFlow(params.botId);
  if (!flow) return;

  let steps: StepRow[] = [];
  let connections: ConnectionRow[] = [];

  // Se o fluxo tem simple_config, compila dinamicamente para garantir sincronização instantânea
  if (flow.simple_config) {
    try {
      const { normalizeAdvancedConfig, compileAdvancedConfig } = await import("@/lib/flow-advanced");
      const normalized = normalizeAdvancedConfig(flow.simple_config as any);
      const compiled = compileAdvancedConfig(normalized);

      steps = compiled.steps.map((s) => ({
        id: s.key,
        type: s.type,
        position: s.position,
        config: s.config as Record<string, unknown>,
      }));

      connections = compiled.connections.map((c) => ({
        source_step_id: c.source,
        target_step_id: c.target,
        source_handle: c.sourceHandle,
      }));
    } catch (e) {
      console.warn("Falha ao compilar simple_config na execução:", e);
    }
  }

  // Fallback para etapas e conexões gravadas no banco
  if (steps.length === 0) {
    const [{ data: stepsData }, { data: connectionsData }] = await Promise.all([
      supabaseAdmin
        .from("flow_steps")
        .select("id,type,position,config")
        .eq("flow_id", flow.id)
        .order("position", { ascending: true }),
      supabaseAdmin
        .from("flow_connections")
        .select("source_step_id,target_step_id,source_handle")
        .eq("flow_id", flow.id),
    ]);

    steps = (stepsData ?? []) as unknown as StepRow[];
    connections = (connectionsData ?? []) as unknown as ConnectionRow[];
  }

  if (steps.length === 0) return;
  const byId = new Map(steps.map((s) => [s.id, s]));

  const { data: execution } = await supabaseAdmin
    .from("flow_executions")
    .insert({ user_id: params.userId, flow_id: flow.id, lead_id: params.leadId, status: "running" })
    .select("id")
    .maybeSingle();

  const log = async (level: string, message: string, stepId?: string) => {
    await supabaseAdmin.from("flow_logs").insert({
      user_id: params.userId,
      flow_id: flow.id,
      execution_id: execution?.id ?? null,
      step_id: stepId ?? null,
      level,
      message,
    });
  };

  const finish = async (status: "completed" | "failed" | "waiting_payment", currentStepId?: string) => {
    if (!execution) return;
    await supabaseAdmin
      .from("flow_executions")
      .update({
        status,
        current_step_id: currentStepId ?? null,
        finished_at: status === "waiting_payment" ? null : new Date().toISOString(),
      })
      .eq("id", execution.id);
  };

  const nextStep = (stepId: string, handle = "saída"): StepRow | undefined => {
    const outgoing = connections.filter((c) => c.source_step_id === stepId);
    const match =
      outgoing.find((c) => (c.source_handle ?? "saída") === handle) ?? outgoing[0];
    return match ? byId.get(match.target_step_id) : undefined;
  };

  // Nó inicial: retomada por clique, o "start" do canvas ou a primeira etapa.
  let current: StepRow | undefined;
  if (params.resumeFromStepId) {
    current = nextStep(params.resumeFromStepId, params.resumeHandle ?? "saída");
    if (!current && params.resumeHandle) {
      const match = connections.find((c) => c.source_handle === params.resumeHandle);
      if (match) current = byId.get(match.target_step_id);
    }
    if (!current && params.resumeHandle) {
      const pixMatch = steps.find((s) => s.type === "pix" && (params.resumeHandle?.includes(s.id) || s.id.includes(params.resumeHandle || "")));
      if (pixMatch) current = pixMatch;
    }
    if (!current) {
      await finish("completed");
      return;
    }
  } else {
    current = steps.find((s) => s.type === "start") ?? steps[0];
    if (current?.type === "start") current = nextStep(current.id);
  }

  const visited = new Set<string>();

  while (current) {
    if (visited.has(current.id)) break; // proteção contra laços infinitos
    visited.add(current.id);

    const step: StepRow = current;
    const config = (step.config ?? {}) as Record<string, unknown>;
    let result: TelegramSendResult = { ok: true };
    let handle = "saída";

    switch (step.type) {
      case "message":
      case "end":
        result = await sendMessage(params.token, params.chatId, str(config, "text") || str(config, "message") || "…");
        break;
      case "image": {
        const fileId = str(config, "file_id");
        const url = str(config, "url");
        const target = fileId && !fileId.startsWith("local_") ? fileId : url;
        if (target) {
          result = await sendPhoto(params.token, params.chatId, target, str(config, "caption"));
        }
        break;
      }
      case "video": {
        const fileId = str(config, "file_id");
        const url = str(config, "url");
        const target = fileId && !fileId.startsWith("local_") ? fileId : url;
        if (target) {
          result = await sendVideo(params.token, params.chatId, target, str(config, "caption"));
        }
        break;
      }
      case "media_group": {
        const mediaList = config["media"] as Array<{ type: "photo" | "video"; url: string; caption?: string }> | undefined;
        if (Array.isArray(mediaList) && mediaList.length > 0) {
          result = await sendMediaGroup(params.token, params.chatId, mediaList);
        }
        break;
      }
      case "audio": {
        const fileId = str(config, "file_id");
        const url = str(config, "url");
        const target = fileId && !fileId.startsWith("local_") ? fileId : url;
        if (target) {
          result = await callTelegram(params.token, "sendAudio", {
            chat_id: params.chatId,
            audio: target,
            caption: str(config, "caption") || undefined,
          });
        }
        break;
      }
      case "document": {
        const fileId = str(config, "file_id");
        const url = str(config, "url");
        const target = fileId && !fileId.startsWith("local_") ? fileId : url;
        if (target) {
          result = await callTelegram(params.token, "sendDocument", {
            chat_id: params.chatId,
            document: target,
            caption: str(config, "caption") || undefined,
          });
        }
        break;
      }
      case "button": {
        const label = str(config, "label") || "Continuar";
        result = await sendMessage(params.token, params.chatId, str(config, "text") || label, {
          inline_keyboard: [[{ text: label, callback_data: `step:${step.id}` }]],
        });
        await finish("waiting_payment", step.id);
        return; // Pausa a execução e aguarda o clique do lead no botão
      }
      case "menu": {
        const rawButtons = config["buttons"] as Array<{ text: string; handle?: string; url?: string }> | undefined;
        let inline_keyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>> = [];

        if (Array.isArray(rawButtons) && rawButtons.length > 0) {
          inline_keyboard = rawButtons.map((b) => {
            if (b.url) {
              return [{ text: b.text, url: b.url }];
            }
            return [{ text: b.text, callback_data: `menu:${step.id}:${b.handle || b.text.slice(0, 24)}` }];
          });
        } else {
          const options = str(config, "options")
            .split("\n")
            .map((o) => o.trim())
            .filter(Boolean);
          inline_keyboard = options.map((o) => [{ text: o, callback_data: `menu:${step.id}:${o.slice(0, 24)}` }]);
        }

        result = await sendMessage(params.token, params.chatId, str(config, "text") || "Escolha uma opção:", {
          inline_keyboard,
        });
        await finish("waiting_payment", step.id);
        return; // Pausa a execução e aguarda o lead escolher o plano (não gera PIX automático)
      }
      case "question":
        result = await sendMessage(params.token, params.chatId, str(config, "text") || "…");
        await finish("waiting_payment", step.id);
        return; // aguarda a resposta do lead
      case "delay": {
        const seconds = Math.min(Number(config["seconds"]) || 0, 5);
        if (seconds > 0) await new Promise((r) => setTimeout(r, seconds * 1000));
        break;
      }
      case "tag":
      case "untag":
        await logActivity(params.userId, "fluxo", `etiqueta ${str(config, "tag")}`, step.id);
        break;
      case "condition":
        handle = "sim";
        break;
      case "webhook":
      case "api": {
        const url = str(config, "url");
        if (url) {
          try {
            await fetch(url, {
              method: str(config, "method") || "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                event: str(config, "event") || "flow_step",
                lead_id: params.leadId,
                flow_id: flow.id,
                step_id: step.id,
              }),
            });
          } catch {
            result = { ok: false, error: "Falha ao chamar o endpoint externo" };
          }
        }
        break;
      }
      case "release_channel":
      case "release_group": {
        const message = str(config, "message") || "Seu acesso VIP foi liberado.";
        result = await sendMessage(params.token, params.chatId, message);
        break;
      }
      case "subscription": {
        const amount = Math.round((Number(config["amount"]) || 0) * 100);
        const intervalDays = Math.max(Number(config["interval_days"]) || 30, 1);
        const planName = str(config, "plan_name") || "Assinatura";
        await supabaseAdmin.from("subscriptions").insert({
          user_id: params.userId,
          bot_id: params.botId,
          lead_id: params.leadId,
          flow_id: flow.id,
          plan_name: planName,
          amount_cents: amount,
          interval_days: intervalDays,
          status: "past_due",
        });
        result = await sendCharge({ ...params, flowId: flow.id }, step, {
          amount,
          productName: planName,
          description: `${planName} · a cada ${intervalDays} dias`,
          successMessage: str(config, "success_message"),
          expiresMinutes: 0,
        });
        await finish("waiting_payment", step.id);
        return;
      }
      case "pix":
      case "payment":
      case "upsell":
      case "downsell":
      case "order_bump":
      case "pack": {
        const amount = Math.round((Number(config["amount"]) || 0) * 100);
        result = await sendCharge({ ...params, flowId: flow.id }, step, {
          amount,
          productName: str(config, "product_name") || null,
          description: str(config, "description") || str(config, "pitch") || "Pagamento",
          successMessage: str(config, "success_message"),
          expiresMinutes: Number(config["expires_minutes"]) || 0,
          platformFeePercent:
            config["platform_fee_percent"] === undefined || config["platform_fee_percent"] === ""
              ? null
              : Number(config["platform_fee_percent"]),
        });
        await finish("waiting_payment", step.id);
        return; // aguarda confirmação do pagamento
      }
      case "delivery":
        current = nextStep(step.id, handle);
        continue; // só roda após o pagamento aprovado
      default:
        break;
    }

    if (!result.ok) {
      const mediaStep = ["image", "video", "audio", "document"].includes(step.type);
      await notify(
        params.userId,
        mediaStep ? "warning" : "error",
        mediaStep ? "Mídia do fluxo não pôde ser enviada" : "Falha ao enviar etapa do fluxo",
        `Etapa "${step.type}": ${result.error}`,
        "flow_step",
        step.id,
      );
      await log(mediaStep ? "warn" : "error", `Falha na etapa ${step.type}: ${result.error}`, step.id);
      await logActivity(params.userId, "fluxo", "falha no envio da etapa", step.id, { error: result.error });
      if (!mediaStep) {
        await finish("failed", step.id);
        return;
      }
      // Mídia inválida (ex.: file_id de outro bot) não interrompe o funil.
      current = nextStep(step.id, handle);
      continue;
    }

    await log("info", `Etapa ${step.type} executada`, step.id);
    if (step.type === "end") break;
    // Pequeno intervalo para garantir entrega na ordem correta e evitar rate limit no Telegram
    await new Promise((resolve) => setTimeout(resolve, 400));
    current = nextStep(step.id, handle);
  }

  await finish("completed");
}

/** Cria a cobrança PIX de um nó de monetização e envia o copia e cola no Telegram. */
async function sendCharge(
  params: { userId: string; botId: string; token: string; leadId: string; chatId: number; flowId: string },
  step: StepRow,
  input: {
    amount: number;
    productName: string | null;
    description: string;
    successMessage: string;
    expiresMinutes: number;
    platformFeePercent?: number | null;
    payerName?: string | null;
  },
): Promise<TelegramSendResult> {
  const { createPixCharge } = await import("@/lib/finance.server");
  let charge: { id: string; pix_code?: string | null };
  try {
    charge = await createPixCharge({
    userId: params.userId,
    botId: params.botId,
    leadId: params.leadId,
    amountCents: input.amount,
    description: input.description,
    productName: input.productName,
    successMessage: input.successMessage || null,
    expiresAt:
      input.expiresMinutes > 0 ? new Date(Date.now() + input.expiresMinutes * 60000).toISOString() : null,
    idempotencyKey: `step:${step.id}:lead:${params.leadId}`,
    flowId: params.flowId,
    platformFeePercent: input.platformFeePercent ?? null,
      payerName: input.payerName ?? null,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Falha ao gerar a cobrança";
    await notify(
      params.userId,
      "error",
      "Não foi possível gerar o PIX",
      "Falha temporária ao gerar cobrança PIX na CashX. Tente novamente em instantes.",
      "flow_step",
      step.id,
    );
    await sendMessage(
      params.token,
      params.chatId,
      "Não conseguimos gerar o pagamento agora. Tente novamente em instantes.",
    );
    return { ok: false, error: message };
  }

  if (!charge.pix_code) {
    await notify(
      params.userId,
      "error",
      "Cobrança criada sem código PIX",
      "A CashX não retornou o código copia e cola para este pedido. Tente novamente em instantes.",
      "flow_step",
      step.id,
    );
  }

  const priceFormatted = (input.amount / 100).toFixed(2).replace(".", ",");
  const result = await sendPixPaymentMessages({
    token: params.token,
    chatId: params.chatId,
    chargeId: charge.id,
    title: input.productName ?? input.description,
    priceFormatted,
    pixCode: charge.pix_code,
    expiresMinutes: input.expiresMinutes,
    showBackToPlans: false,
    footerText: "Assim que o PIX for confirmado, o produto é entregue automaticamente aqui.",
  });
  // Order bump: ofertas complementares logo após o PIX principal.
  if (result.ok) {
    await sendFlowOffers({
      token: params.token,
      chatId: params.chatId,
      flowId: params.flowId,
      kind: "order_bump",
    });
  }

  await logActivity(params.userId, "pagamento", "cobrança criada", charge.id);

  // Gatilho 2: Agenda o downsell automático de PIX pendente
  if (charge?.id) {
    import("@/lib/downsell.server").then(({ schedulePixDownsells }) => {
      schedulePixDownsells({
        userId: params.userId,
        botId: params.botId,
        leadId: params.leadId,
        chatId: params.chatId,
        orderId: charge.id,
        flowId: params.flowId,
      });
    }).catch((e) => console.warn("[downsell-pix-schedule-bg]", e));
  }

  return result;

}


/** Envia as sequências de Upsell configuradas (imediato ou agendado com delay, com mídia e planos do fluxo se vazio). */
async function dispatchConfiguredUpsells(
  token: string,
  chatId: number,
  sc: Record<string, any>,
  ctx?: {
    userId: string;
    botId: string;
    leadId?: string | null;
    flowId?: string | null;
    orderId: string;
    paidDescription?: string | null;
    paidProductName?: string | null;
  },
) {
  const upsellCfg = sc?.["upsell"];
  if (!upsellCfg?.enabled || !Array.isArray(upsellCfg.sequences)) return;

  const enabledSeqs = upsellCfg.sequences.filter((s: any) => Boolean(s?.enabled));
  if (enabledSeqs.length === 0) return;

  // Detecta se o pagamento recém-aprovado foi de algum Upsell para encadear para o próximo
  const desc = `${ctx?.paidDescription || ""} ${ctx?.paidProductName || ""}`.toLowerCase();
  let startIdx = 0;
  for (let i = 0; i < enabledSeqs.length; i++) {
    const s = enabledSeqs[i];
    const matchedById = s?.id && desc.includes(String(s.id).toLowerCase());
    const matchedByPlan =
      Array.isArray(s?.plans) &&
      s.plans.some((p: any) => p?.name?.trim() && desc.includes(p.name.trim().toLowerCase()));
    if (matchedById || (desc.includes("upsell") && matchedByPlan)) {
      // Se este Upsell foi configurado como Link Externo, encerra a cadeia aqui
      if (s.deliveryType === "external") return;
      startIdx = i + 1;
      break;
    }
  }

  // Envia apenas o próximo Upsell da cadeia (se houver)
  const nextSeq = enabledSeqs[startIdx];
  if (!nextSeq) return;
  const targetSeqs = [nextSeq];

  for (let seqIdx = 0; seqIdx < targetSeqs.length; seqIdx++) {
    const seq = targetSeqs[seqIdx];
    if (!seq?.enabled) continue;

    // Se tem delay > 0 e temos contexto de agendamento, agenda na fila de upsell
    const delayVal = Number(seq.delayValue || 0);
    if (delayVal > 0 && ctx?.flowId && ctx?.leadId) {
      try {
        const { scheduleDelayedUpsell } = await import("@/lib/downsell.server");
        await scheduleDelayedUpsell({
          userId: ctx.userId,
          botId: ctx.botId,
          leadId: ctx.leadId,
          chatId,
          flowId: ctx.flowId,
          orderId: ctx.orderId,
          sequence: seq,
        });
        continue;
      } catch (err) {
        console.warn("[upsell-schedule-fallback]", err);
      }
    }

    let upPlans = Array.isArray(seq.plans) && seq.plans.length > 0 ? seq.plans : [];
    if (upPlans.length === 0 && Array.isArray(sc?.["plans"]?.items)) {
      const discVal = Number(seq.discountValue || 0);
      upPlans = sc["plans"].items.map((fp: any) => {
        const orig = Number(fp.price) || 19.9;
        const finalP =
          seq.discountType === "percent" && discVal > 0
            ? Math.max(1, Number((orig * (1 - discVal / 100)).toFixed(2)))
            : seq.discountType === "fixed" && discVal > 0
            ? Math.max(1, Number((orig - discVal).toFixed(2)))
            : orig;
        return { id: fp.id, name: fp.name, originalPrice: orig, discountPrice: finalP };
      });
    }

    const prefs = await getLeadPreferences(ctx?.leadId || "", chatId);
    const isEn = prefs.language === "en";
    const intlCurr: "USD" | "EUR" | "GBP" =
      prefs.currency === "EUR" || prefs.currency === "GBP" ? prefs.currency : "USD";
    const { formatCurrencyPrice } = await import("@/lib/flow-advanced");
    const { translateToEnglish } = await import("@/lib/downsell.server");

    const rows: Array<Array<{ text: string; callback_data: string }>> = [];
    const preparedUpsells = upPlans
      .filter((up: any) => Boolean(up?.name?.trim()))
      .map((up: any) => {
        const brlPrice = Number(up.discountPrice) || Number(up.originalPrice) || 19.9;
        let customIntlPrice: number | undefined;
        if (isEn && Array.isArray(sc?.["plans"]?.items)) {
          const flowPlanMatch = sc["plans"].items.find((fp: any) => fp.id === up.id);
          if (flowPlanMatch) {
            const baseCustom =
              intlCurr === "USD"
                ? flowPlanMatch.priceUsd
                : intlCurr === "EUR"
                ? flowPlanMatch.priceEur
                : flowPlanMatch.priceGbp;
            if (typeof baseCustom === "number" && baseCustom > 0) {
              const origBrl = Number(up.originalPrice || flowPlanMatch.price || brlPrice);
              const ratio = origBrl > 0 && brlPrice > 0 ? Math.min(1, brlPrice / origBrl) : 1;
              customIntlPrice = Number((baseCustom * ratio).toFixed(2));
            }
          }
        }
        const conv = isEn ? formatCurrencyPrice(brlPrice, intlCurr, customIntlPrice) : null;
        const sortPrice = conv ? conv.amount : brlPrice;
        const btnText = conv
          ? `🔥 ${up.name.trim().slice(0, 24)} — ${conv.formatted}`
          : `🔥 ${up.name.trim().slice(0, 24)} — R$ ${brlPrice.toFixed(2).replace(".", ",")}`;
        return {
          sortPrice,
          text: btnText,
          callback_data: `upsell_pay:${seq.id}:${up.id}`.slice(0, 64),
        };
      })
      .sort((a: { sortPrice: number }, b: { sortPrice: number }) => a.sortPrice - b.sortPrice);

    const upBtnStyle = telegramButtonStyle((seq as any).buttonColor ?? "green");
    const upRefuseStyle = telegramButtonStyle((seq as any).refuseButtonColor);
    for (const upBtn of preparedUpsells) {
      rows.push([
        {
          text: upBtn.text,
          callback_data: upBtn.callback_data,
          ...(upBtnStyle ? { style: upBtnStyle } : {}),
        },
      ]);
    }
    if (seq.showRefuseButton) {
      const refuseTxtPt = seq.refuseButtonText?.trim() || "Não quero, obrigado";
      const refuseTxtEn = seq.refuseButtonTextEn?.trim() || "";
      rows.push([
        {
          text: isEn ? refuseTxtEn || (await translateToEnglish(refuseTxtPt)) : refuseTxtPt,
          callback_data: "decline_upsell",
          ...(upRefuseStyle ? { style: upRefuseStyle } : {}),
        },
      ]);
    }
    const upsellMarkup = rows.length > 0 ? { inline_keyboard: rows } : undefined;
    const rawUpsellText = seq.message?.trim() || "🔥 Oferta VIP exclusiva pós-compra liberada para você:";
    const customEnUpsell = seq.messageEn?.trim() || "";
    const upsellText = isEn
      ? customEnUpsell ||
        (seq.message?.trim()
          ? await translateToEnglish(seq.message.trim())
          : "🔥 Exclusive VIP post-purchase offer unlocked for you:")
      : rawUpsellText;
    const seqMedia = (Array.isArray(seq.media) ? seq.media : []).filter((m: any) => Boolean(m?.fileId || m?.url));
    const isTestGw = sc?.["payments"]?.testGatewayEnabled === true;

    if (isTestGw && seqMedia.length === 0) {
      await sendMessage(
        token,
        chatId,
        `🧪 [DEBUG MÍDIA UPSELL] Nenhuma mídia encontrada nesta sequência (${seq.title || seq.id}). Verifique se a imagem aparece no card do Upsell e clique em Salvar alterações.`,
      ).catch(() => undefined);
    }

    if (seqMedia.length > 1 && seq.mediaMode === "showcase") {
      const first = seqMedia[0];
      const primaryTarget = resolveMediaTarget(first, ctx?.botId);
      const candidateTargets = [
        primaryTarget,
        typeof first?.url === "string" && first.url && first.url !== primaryTarget && !first.url.startsWith("local_")
          ? first.url
          : "",
      ].filter(Boolean);
      const vitrineRow = buildVitrineRow("u", seqIdx, 0, seqMedia.length);
      const vitrineMarkup = { inline_keyboard: [vitrineRow, ...rows] };
      const isVideo = first?.kind === "video" || first?.type === "video";
      const canCaption = upsellText.length <= 1024;
      let sentOk = false;
      for (const target of candidateTargets) {
        const sent = isVideo
          ? await sendVideo(
              token,
              chatId,
              target,
              canCaption ? upsellText : undefined,
              canCaption ? vitrineMarkup : { inline_keyboard: [vitrineRow] },
            ).catch(() => ({ ok: false }))
          : await sendPhoto(
              token,
              chatId,
              target,
              canCaption ? upsellText : undefined,
              canCaption ? vitrineMarkup : { inline_keyboard: [vitrineRow] },
            ).catch(() => ({ ok: false }));
        if (sent?.ok) {
          sentOk = true;
          break;
        }
      }
      if (sentOk && canCaption) continue;
    } else if (seqMedia.length === 1) {
      const m = seqMedia[0];
      const primaryTarget = resolveMediaTarget(m, ctx?.botId);
      const candidateTargets = [
        primaryTarget,
        typeof m?.url === "string" && m.url && m.url !== primaryTarget && !m.url.startsWith("local_") ? m.url : "",
      ].filter(Boolean);
      if (candidateTargets.length > 0) {
        const isVideo = m?.kind === "video" || m?.type === "video";
        const canCaption = upsellText.length <= 1024;
        let sentWithCaption = false;
        let sentMediaOnly = false;
        for (const target of candidateTargets) {
          const sent = isVideo
            ? await sendVideo(
                token,
                chatId,
                target,
                canCaption ? upsellText : undefined,
                canCaption ? upsellMarkup : undefined,
              ).catch(() => ({ ok: false }))
            : await sendPhoto(
                token,
                chatId,
                target,
                canCaption ? upsellText : undefined,
                canCaption ? upsellMarkup : undefined,
              ).catch(() => ({ ok: false }));
          if (sent?.ok) {
            if (canCaption) sentWithCaption = true;
            else sentMediaOnly = true;
            break;
          }
        }
        if (sentWithCaption) continue;
        if (!sentMediaOnly && canCaption) {
          let lastErr = "";
          for (const target of candidateTargets) {
            const mediaOnly = isVideo
              ? await sendVideo(token, chatId, target).catch((e) => ({ ok: false, error: String(e) }))
              : await sendPhoto(token, chatId, target).catch((e) => ({ ok: false, error: String(e) }));
            if (mediaOnly?.ok) {
              lastErr = "";
              break;
            }
            lastErr = (mediaOnly as any)?.error || "erro desconhecido";
          }
          if (isTestGw && lastErr) {
            await sendMessage(
              token,
              chatId,
              `🧪 [DEBUG MÍDIA UPSELL] Falha ao enviar mídia (${m?.kind || "image"}): ${lastErr}`,
            ).catch(() => undefined);
          }
        }
        await sendMessage(token, chatId, upsellText, upsellMarkup).catch(() => undefined);
        continue;
      }
    } else if (seqMedia.length > 1) {
      await sendWelcomeMedia(
        token,
        chatId,
        seqMedia.map((m: any) => ({
          ...m,
          kind: (m?.kind || m?.type || "image") as "image" | "video" | "audio",
        })),
        seq.mediaMode === "grouped" ? "grouped" : "separated",
        ctx?.botId,
      ).catch(() => undefined);
    }

    await sendMessage(token, chatId, upsellText, upsellMarkup).catch(() => undefined);
  }
}

/** Entrega automática idempotente do produto após pagamento aprovado (PT/EN). */
export async function deliverForPayment(paymentId: string) {
  const { data: payment } = await supabaseAdmin
    .from("payments")
    .select("id,user_id,bot_id,lead_id,amount_cents,currency,description,product_name,success_message")
    .eq("id", paymentId)
    .maybeSingle();
  if (!payment || !payment.bot_id) return;

  // Idempotência: se este pagamento já foi entregue com sucesso, não entrega novamente
  try {
    const { data: alreadyDelivered } = await supabaseAdmin
      .from("deliveries")
      .select("id")
      .eq("payment_id", payment.id)
      .eq("status", "delivered")
      .limit(1)
      .maybeSingle();
    if (alreadyDelivered?.id) return;
  } catch {}

  const { data: bot } = await supabaseAdmin
    .from("bots")
    .select("id,token,name")
    .eq("id", payment.bot_id)
    .maybeSingle();
  const { data: lead } = payment.lead_id
    ? await supabaseAdmin.from("leads").select("id,telegram_id").eq("id", payment.lead_id).maybeSingle()
    : { data: null };

  const chatIdNum = lead?.telegram_id ? Number(lead.telegram_id) : 0;
  const prefs = payment.lead_id || chatIdNum
    ? await getLeadPreferences(payment.lead_id || `lead-${chatIdNum}`, chatIdNum || undefined)
    : {};
  const isEn =
    prefs.language === "en" ||
    Boolean(payment.description && /\b(USD|EUR|GBP)\b/i.test(payment.description));

  const flow = await resolveBotFlow(payment.bot_id);
  const sc = (flow?.simple_config ?? {}) as Record<string, any>;
  const isUpsellOrder = Boolean(payment.description?.startsWith("Upsell ·"));
  const hasOrderBump = Boolean(payment.description?.includes("[+OrderBump]"));
  const obDest = isEn
    ? sc?.["orderBump"]?.deliveryDestinationEn?.trim() || sc?.["orderBump"]?.deliveryDestination?.trim() || ""
    : sc?.["orderBump"]?.deliveryDestination?.trim() || "";
  const obDisplayName = isEn
    ? sc?.["orderBump"]?.productNameEn?.trim() || sc?.["orderBump"]?.productName?.trim() || "Bonus"
    : sc?.["orderBump"]?.productName?.trim() || "Bônus";
  const obExtraDelivery =
    hasOrderBump && obDest
      ? isEn
        ? `\n\n🎁 <b>Bonus Delivery (${obDisplayName}):</b>\n${obDest}`
        : `\n\n🎁 <b>Entrega ${obDisplayName}:</b>\n${obDest}`
      : "";

  const markLeadConverted = async () => {
    if (payment.lead_id) {
      await supabaseAdmin.from("leads").update({ status: "converted" }).eq("id", payment.lead_id);
    }
  };

  // Se o pedido pago já for um Upsell, entrega diretamente a mensagem/link de Upsell e não dispara loop
  if (isUpsellOrder && bot?.token && chatIdNum) {
    const upsellMsg =
      payment.success_message ||
      (isEn
        ? sc?.["upsell"]?.deliveryMessageEn?.trim() || sc?.["upsell"]?.deliveryDestinationEn?.trim()
        : "") ||
      sc?.["upsell"]?.deliveryMessage ||
      sc?.["upsell"]?.deliveryDestination ||
      (isEn ? "Your VIP Upsell access has been unlocked!" : "Seu acesso VIP de Upsell foi liberado com sucesso!");
    const sent = await sendMessage(bot.token, chatIdNum, `✅ ${upsellMsg}`);
    await supabaseAdmin.from("deliveries").insert({
      user_id: payment.user_id,
      payment_id: payment.id,
      flow_step_id: null,
      status: sent.ok ? "delivered" : "failed",
      delivered_at: sent.ok ? new Date().toISOString() : null,
      error: sent.ok ? null : (sent.error ?? "Falha ao entregar upsell"),
    });
    await logActivity(payment.user_id, "entrega", "upsell entregue", payment.id);
    await dispatchConfiguredUpsells(bot.token, chatIdNum, sc, {
      userId: payment.user_id,
      botId: payment.bot_id,
      leadId: payment.lead_id,
      flowId: flow?.id ?? null,
      orderId: payment.id,
      paidDescription: payment.description,
      paidProductName: payment.product_name,
    });
    await markLeadConverted();
    return;
  }

  const { data: steps } = flow
    ? await supabaseAdmin
        .from("flow_steps")
        .select("id,type,position,config")
        .eq("flow_id", flow.id)
        .eq("type", "delivery")
        .order("position", { ascending: true })
    : { data: [] };

  const deliverySteps = (steps ?? []) as unknown as StepRow[];
  const alreadyHasObInSuccess = Boolean(obDest && payment.success_message?.includes(obDest));
  const obSuffix = alreadyHasObInSuccess ? "" : obExtraDelivery;

  if (deliverySteps.length === 0) {
    const customApprovedText = (sc?.["payments"]?.approvedMessagePt || "").trim();
    const fallbackMessage =
      customApprovedText ||
      sc?.["plans"]?.deliveryFallback ||
      (isEn ? "Your VIP access has been unlocked!" : "Seu acesso VIP foi liberado com sucesso!");

    const btnUrl = (sc?.["payments"]?.approvedButtonUrl || "").trim();
    const btnText = (
      sc?.["payments"]?.approvedButtonText ||
      (isEn ? "🔓 Access VIP Now" : "🔓 Acessar VIP Agora")
    ).trim();
    const replyMarkup =
      btnUrl && /^https?:\/\//i.test(btnUrl)
        ? { inline_keyboard: [[{ text: btnText, url: btnUrl }]] }
        : undefined;

    if (bot?.token && chatIdNum) {
      const header = payment.success_message?.trim()
        ? `✅ ${payment.success_message.trim()}`
        : isEn
          ? "✅ Payment confirmed!"
          : "✅ Pagamento confirmado!";
      const includeFallback =
        fallbackMessage && !header.includes(fallbackMessage) ? `\n\n${fallbackMessage}` : "";
      const baseText = `${header}${includeFallback}${obSuffix}`;
      const result = await sendMessage(bot.token, chatIdNum, baseText, replyMarkup);

      await supabaseAdmin.from("deliveries").insert({
        user_id: payment.user_id,
        payment_id: payment.id,
        flow_step_id: null,
        status: result.ok ? "delivered" : "failed",
        delivered_at: result.ok ? new Date().toISOString() : null,
        error: result.ok ? null : (result.error ?? "Falha desconhecida"),
      });

      await logActivity(payment.user_id, "entrega", "produto entregue", payment.id);

      await dispatchConfiguredUpsells(bot.token, chatIdNum, sc, {
        userId: payment.user_id,
        botId: payment.bot_id,
        leadId: payment.lead_id,
        flowId: flow?.id ?? null,
        orderId: payment.id,
        paidDescription: payment.description,
        paidProductName: payment.product_name,
      });
    }
    await markLeadConverted();
    return;
  }

  for (let i = 0; i < deliverySteps.length; i++) {
    const step = deliverySteps[i]!;
    const stepCfg = (step.config ?? {}) as Record<string, unknown>;
    const content =
      (sc?.["payments"]?.approvedMessagePt || "").trim() ||
      str(stepCfg, "content") ||
      str(stepCfg, "message") ||
      sc?.["plans"]?.deliveryFallback ||
      (isEn ? "Your VIP access has been unlocked!" : "Seu acesso VIP foi liberado com sucesso!");
    const btnUrl = (sc?.["payments"]?.approvedButtonUrl || "").trim();
    const btnText = (
      sc?.["payments"]?.approvedButtonText ||
      str(stepCfg, "button_text") ||
      (isEn ? "🔓 Access VIP Now" : "🔓 Acessar VIP Agora")
    ).trim();
    const replyMarkup =
      btnUrl && /^https?:\/\//i.test(btnUrl)
        ? { inline_keyboard: [[{ text: btnText, url: btnUrl }]] }
        : undefined;
    let result: TelegramSendResult = { ok: false, error: "Lead sem Telegram ID" };
    if (bot?.token && chatIdNum) {
      const header = payment.success_message?.trim()
        ? `✅ ${payment.success_message.trim()}`
        : isEn
          ? "✅ Payment confirmed!"
          : "✅ Pagamento confirmado!";
      const includeContent = content && !header.includes(content) ? `\n\n${content}` : "";
      const stepOb = i === 0 ? obSuffix : "";
      result = await sendMessage(bot.token, chatIdNum, `${header}${includeContent}${stepOb}`, replyMarkup);
    }

    await supabaseAdmin.from("deliveries").insert({
      user_id: payment.user_id,
      payment_id: payment.id,
      flow_step_id: step.id,
      status: result.ok ? "delivered" : "failed",
      delivered_at: result.ok ? new Date().toISOString() : null,
      error: result.ok ? null : (result.error ?? "Falha desconhecida"),
    });

    if (result.ok) {
      await logActivity(payment.user_id, "entrega", "produto entregue", payment.id);
    } else {
      await notify(
        payment.user_id,
        "error",
        "Falha na entrega automática",
        result.error,
        "payment",
        payment.id,
      );
      await logActivity(payment.user_id, "entrega", "falha na entrega", payment.id, { error: result.error });
    }
  }

  // Upsell: oferta enviada logo após o pagamento aprovado (ou agendada com delay).
  if (flow && bot?.token && chatIdNum) {
    await sendFlowOffers({
      token: bot.token,
      chatId: chatIdNum,
      flowId: flow.id,
      kind: "upsell",
    });
    await dispatchConfiguredUpsells(bot.token, chatIdNum, sc, {
      userId: payment.user_id,
      botId: payment.bot_id,
      leadId: payment.lead_id,
      flowId: flow.id,
      orderId: payment.id,
    });
  }

  await markLeadConverted();
}

/* ──────────────── Ofertas por fluxo (order bump, upsell, downsell) ──────────────── */

type OfferRow = {
  id: string;
  name: string;
  pitch: string | null;
  description: string | null;
  amount_cents: number;
};

/**
 * Envia as ofertas ativas de um fluxo como botões.
 * Cada botão gera o PIX daquela oferta somente quando clicado.
 */
export async function sendFlowOffers(args: {
  token: string;
  chatId: number;
  flowId: string;
  kind: "order_bump" | "upsell" | "downsell";
}) {
  const { data } = await supabaseAdmin
    .from("flow_offers")
    .select("id,name,pitch,description,amount_cents")
    .eq("flow_id", args.flowId)
    .eq("kind", args.kind)
    .eq("is_active", true)
    .order("position", { ascending: true });

  const offers = (data ?? []) as OfferRow[];
  if (offers.length === 0) return;

  const title =
    args.kind === "order_bump"
      ? "🎁 Aproveite também"
      : args.kind === "upsell"
        ? "🚀 Oferta especial para você"
        : "💡 Que tal uma opção mais leve?";

  const lines = [`<b>${title}</b>`];
  for (const offer of offers) {
    const pitch = offer.pitch ?? offer.description ?? "";
    lines.push(
      `\n• <b>${offer.name}</b> — R$ ${(offer.amount_cents / 100).toFixed(2).replace(".", ",")}${
        pitch ? `\n${pitch}` : ""
      }`,
    );
  }

  await sendMessage(args.token, args.chatId, lines.join("\n"), {
    inline_keyboard: offers.map((offer) => [
      {
        text: `${offer.name} · R$ ${(offer.amount_cents / 100).toFixed(2).replace(".", ",")}`,
        callback_data: `offer:${offer.id}`,
      },
    ]),
  });
}

/** Gera e envia o PIX de uma oferta clicada no Telegram. */
export async function sendOfferCharge(args: {
  userId: string;
  botId: string;
  token: string;
  leadId: string;
  chatId: number;
  offerId: string;
}) {
  const { data: offer } = await supabaseAdmin
    .from("flow_offers")
    .select("id,flow_id,name,pitch,description,amount_cents,is_active")
    .eq("id", args.offerId)
    .eq("user_id", args.userId)
    .maybeSingle();
  if (!offer || !offer.is_active) return;

  const { cfg: offerCfg } = await getCachedBotConfig(args.botId, args.userId);
  if (offerCfg.payments?.testGatewayEnabled === true) {
    const nowIso = new Date().toISOString();
    const { data: testPayment } = await supabaseAdmin
      .from("payments")
      .insert({
        user_id: args.userId,
        bot_id: args.botId,
        lead_id: isUuid(args.leadId) ? args.leadId : null,
        flow_id: offer.flow_id,
        amount_cents: 0,
        fee_cents: 0,
        net_cents: 0,
        currency: "BRL",
        provider: "test_gateway",
        status: "approved",
        paid_at: nowIso,
        description: offer.pitch ?? offer.description ?? offer.name,
        product_name: offer.name,
      } as never)
      .select("id")
      .maybeSingle();

    await sendMessage(
      args.token,
      args.chatId,
      `🧪 <b>[GATEWAY TESTE]</b> Oferta <b>${offer.name}</b> aprovada automaticamente!`,
    );
    if (testPayment?.id) {
      await deliverForPayment(testPayment.id);
    }
    return;
  }

  const { createPixCharge } = await import("@/lib/finance.server");
  try {
    const charge = await createPixCharge({
      userId: args.userId,
      botId: args.botId,
      leadId: args.leadId,
      amountCents: offer.amount_cents,
      description: offer.pitch ?? offer.description ?? offer.name,
      productName: offer.name,
      idempotencyKey: `offer:${offer.id}:lead:${args.leadId}`,
      flowId: offer.flow_id,
    });

    const priceFormatted = (offer.amount_cents / 100).toFixed(2).replace(".", ",");
    await sendPixPaymentMessages({
      token: args.token,
      chatId: args.chatId,
      chargeId: charge.id,
      title: offer.name,
      priceFormatted,
      pixCode: charge.pix_code,
      showBackToPlans: false,
      footerText: "Assim que o PIX for confirmado, liberamos o acesso automaticamente.",
    });
    logActivity(args.userId, "pagamento", "cobrança de oferta criada", charge.id).catch(() => undefined);
  } catch (error) {
    await sendMessage(
      args.token,
      args.chatId,
      "Não conseguimos gerar o pagamento desta oferta agora. Tente novamente em instantes.",
    );
    await notify(
      args.userId,
      "error",
      "Falha ao gerar PIX da oferta",
      error instanceof Error ? error.message : "Erro desconhecido",
      "flow_offer",
      offer.id,
    );
  }
}
