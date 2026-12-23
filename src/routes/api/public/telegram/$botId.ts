import { createFileRoute } from "@tanstack/react-router";

// Cache em memória de update_id para evitar reenvio em duplicidade pelo Telegram
const processedUpdates = new Map<number, number>();
function isDuplicateUpdate(updateId?: number): boolean {
  if (!updateId) return false;
  const now = Date.now();
  for (const [id, time] of processedUpdates.entries()) {
    if (now - time > 60_000) processedUpdates.delete(id);
  }
  if (processedUpdates.has(updateId)) return true;
  processedUpdates.set(updateId, now);
  return false;
}

// Cache em memória do bot com TTL de 30 min e stale-while-revalidate
const BOT_CACHE_TTL_MS = 1_800_000;
const LEAD_CACHE_TTL_MS = 600_000;

export interface BotCacheItem {
  id: string;
  user_id: string;
  token: string;
  status: string;
  webhook_secret: string | null;
  expiresAt: number;
  refreshing?: boolean;
}

const localBotDbCache = new Map<string, BotCacheItem>();
const leadCache = new Map<string, { id: string; expiresAt: number }>();

export function primeBotDbCache(bot: {
  id: string;
  user_id: string;
  token: string;
  status?: string;
  webhook_secret?: string | null;
}): BotCacheItem {
  const existing = localBotDbCache.get(bot.id);
  const item: BotCacheItem = {
    id: bot.id,
    user_id: bot.user_id || existing?.user_id || "",
    token: bot.token,
    status: bot.status || "active",
    webhook_secret: bot.webhook_secret !== undefined ? bot.webhook_secret : (existing?.webhook_secret ?? null),
    expiresAt: Date.now() + BOT_CACHE_TTL_MS,
    refreshing: false,
  };
  localBotDbCache.set(bot.id, item);
  return item;
}

type TelegramUpdate = {
  update_id?: number;
  message?: {
    message_id?: number;
    chat?: { id?: number };
    from?: { id?: number; username?: string; first_name?: string; language_code?: string };
    text?: string;
    caption?: string;
    photo?: Array<{ file_id?: string }>;
    video?: { file_id?: string; file_name?: string };
    voice?: { file_id?: string };
    audio?: { file_id?: string; file_name?: string };
    document?: { file_id?: string; file_name?: string };
  };
  callback_query?: {
    id?: string;
    data?: string;
    message?: {
      chat?: { id?: number };
      message_id?: number;
      caption?: string;
      reply_markup?: { inline_keyboard?: Array<Array<Record<string, unknown>>> };
    };
    from?: { id?: number; username?: string; first_name?: string };
  };
  my_chat_member?: {
    chat?: { id?: number; type?: string };
    from?: { id?: number; username?: string; first_name?: string };
    new_chat_member?: { status?: string };
    old_chat_member?: { status?: string };
  };
};

async function refreshBotCache(
  supabaseAdmin: any,
  botId: string,
  sharedBotDbCache?: Map<string, BotCacheItem>,
): Promise<BotCacheItem | null> {
  const { data: dbBot } = await supabaseAdmin
    .from("bots")
    .select("id,user_id,token,status,webhook_secret")
    .eq("id", botId)
    .maybeSingle();

  if (!dbBot) return null;
  const item = primeBotDbCache(dbBot);
  sharedBotDbCache?.set(botId, item);
  return item;
}

async function resolveCachedBot(
  supabaseAdmin: any,
  botId: string,
  sharedBotDbCache?: Map<string, BotCacheItem>,
): Promise<BotCacheItem | null> {
  const now = Date.now();
  const cached = sharedBotDbCache?.get(botId) ?? localBotDbCache.get(botId);
  if (cached) {
    if (cached.expiresAt < now && !cached.refreshing) {
      cached.refreshing = true;
      refreshBotCache(supabaseAdmin, botId, sharedBotDbCache).catch(() => {
        cached.refreshing = false;
      });
    }
    return cached;
  }
  return refreshBotCache(supabaseAdmin, botId, sharedBotDbCache);
}

async function resolveOrCreateLead(
  supabaseAdmin: any,
  bot: BotCacheItem,
  from: { id: number; username?: string; first_name?: string },
): Promise<string | null> {
  const leadKey = `${bot.id}:${from.id}`;
  const cached = leadCache.get(leadKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.id;
  }

  try {
    const { data: existing } = await supabaseAdmin
      .from("leads")
      .select("id,status")
      .eq("bot_id", bot.id)
      .eq("telegram_id", from.id)
      .maybeSingle();

    let leadId: string | null = existing?.id ?? null;
    if (!leadId) {
      const { data: created } = await supabaseAdmin
        .from("leads")
        .insert({
          user_id: bot.user_id,
          bot_id: bot.id,
          telegram_id: from.id,
          telegram_username: from.username ?? null,
          name: from.first_name ?? null,
          status: "new",
        })
        .select("id")
        .maybeSingle();
      leadId = created?.id ?? null;
    } else if (existing?.status === "new") {
      supabaseAdmin
        .from("leads")
        .update({ status: "engaged" })
        .eq("id", leadId)
        .then(
          () => undefined,
          () => undefined,
        );
    }

    if (leadId) {
      leadCache.set(leadKey, { id: leadId, expiresAt: Date.now() + LEAD_CACHE_TTL_MS });
    }
    return leadId;
  } catch (e) {
    console.warn("[lead-upsert-warn]", e);
    return cached?.id ?? null;
  }
}

async function recordInboundLeadMessage(
  supabaseAdmin: any,
  bot: BotCacheItem,
  leadId: string | null,
  message: NonNullable<TelegramUpdate["message"]>,
  fromUser: { id: number; username?: string | undefined; first_name?: string | undefined },
) {
  try {
    let realLeadId = leadId && !leadId.startsWith("lead-") ? leadId : null;
    if (!realLeadId) {
      realLeadId = await resolveOrCreateLead(supabaseAdmin, bot, fromUser);
    }

    const rawText = (message.text ?? message.caption ?? "").trim();
    let kind = "text";
    let fileId: string | null = null;
    let fileName: string | null = null;
    let body = rawText;

    if (message.photo && message.photo.length > 0) {
      kind = "photo";
      fileId = message.photo[message.photo.length - 1]?.file_id ?? null;
      body = rawText || "📷 Foto enviada pelo cliente";
    } else if (message.video) {
      kind = "video";
      fileId = message.video.file_id ?? null;
      fileName = message.video.file_name ?? null;
      body = rawText || "🎬 Vídeo enviado pelo cliente";
    } else if (message.voice || message.audio) {
      kind = "audio";
      fileId = message.voice?.file_id ?? message.audio?.file_id ?? null;
      fileName = message.audio?.file_name ?? null;
      body = rawText || "🎤 Áudio enviado pelo cliente";
    } else if (message.document) {
      kind = "document";
      fileId = message.document.file_id ?? null;
      fileName = message.document.file_name ?? null;
      body = rawText || "📎 Documento enviado pelo cliente";
    }

    if (!body && !fileId) return;

    const nowIso = new Date().toISOString();
    const preview = (body || "Mídia recebida").slice(0, 160);
    const { appendLeadChatMemory } = await import("@/lib/telegram.server");

    const chatMsg = {
      id: `in-${message.message_id ?? Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      direction: "in" as const,
      kind,
      body: body || "",
      file_id: fileId,
      file_name: fileName,
      telegram_message_id: message.message_id ?? null,
      created_at: nowIso,
    };

    appendLeadChatMemory([realLeadId, fromUser.id, `${bot.id}:${fromUser.id}`], chatMsg);

    if (!realLeadId || realLeadId.startsWith("lead-")) return;

    const { data: existingConv } = await supabaseAdmin
      .from("conversations")
      .select("id,unread_count")
      .eq("lead_id", realLeadId)
      .maybeSingle();

    let convId: string | null = existingConv?.id ?? null;
    if (convId) {
      await supabaseAdmin
        .from("conversations")
        .update({
          bot_id: bot.id,
          status: "open",
          last_message_at: nowIso,
          last_inbound_at: nowIso,
          last_message_preview: preview,
          unread_count: (existingConv?.unread_count ?? 0) + 1,
        })
        .eq("id", convId);
    } else {
      const { data: createdConv } = await supabaseAdmin
        .from("conversations")
        .insert({
          user_id: bot.user_id,
          bot_id: bot.id,
          lead_id: realLeadId,
          status: "open",
          last_message_at: nowIso,
          last_inbound_at: nowIso,
          last_message_preview: preview,
          unread_count: 1,
        })
        .select("id")
        .maybeSingle();
      convId = createdConv?.id ?? null;
    }

    await Promise.allSettled([
      supabaseAdmin.from("activity_logs").insert({
        user_id: bot.user_id,
        entity: "lead_chat_msg",
        entity_id: realLeadId,
        action: "in",
        metadata: chatMsg as never,
      }),
      convId
        ? supabaseAdmin.from("messages").insert({
            conversation_id: convId,
            user_id: bot.user_id,
            direction: "in",
            kind,
            body: body || null,
            file_id: fileId,
            file_name: fileName,
            telegram_message_id: message.message_id ?? null,
          })
        : Promise.resolve(),
    ]);
  } catch (err) {
    console.warn("[recordInboundLeadMessage-warn]", err);
  }
}

function formatCallbackActionLabel(data: string): string {
  if (data === "lang:pt") return "🇧🇷 Clicou no botão: Português";
  if (data === "lang:en") return "🇺🇸 Clicou no botão: English";
  if (data === "cta_show_plans") return "👆 Clicou no botão CTA inicial";
  if (data.startsWith("curr:")) return `💱 Selecionou moeda: ${data.slice(5)}`;
  if (data === "view_plans" || data === "nav:plans") return "📋 Clicou em: Ver Planos";
  if (data === "nav:lang") return "🌐 Clicou em: Alterar Idioma";
  if (data === "nav:curr") return "💱 Clicou em: Alterar Moeda";
  if (data.startsWith("pix_plan:")) return "💠 Selecionou plano no bot";
  if (data.startsWith("intl_plan:")) return "💳 Selecionou plano internacional";
  if (data.startsWith("ob_accept:") || data.startsWith("ob_intl_accept:")) return "🎁 Aceitou Order Bump";
  if (data.startsWith("ob_decline:") || data.startsWith("ob_intl_decline:")) return "➡️ Continuou sem Order Bump";
  if (data.startsWith("upsell_pay:")) return "🚀 Clicou na oferta de Upsell";
  if (data.startsWith("copy_pix:")) return "📋 Clicou em: Copiar Código PIX";
  if (data.startsWith("check_payment:")) return "✅ Clicou em: Já Paguei";
  if (data.startsWith("downsell_pay:")) return "🔥 Clicou na oferta de Downsell";
  if (data.startsWith("rmk_pix:")) return "🎁 Clicou na oferta promocional";
  if (data === "view_preview") return "👀 Clicou em: Ver Prévia";
  if (data === "decline_upsell") return "🙅 Clicou em: Não quero (Upsell)";
  if (data.startsWith("offer:")) return "✨ Clicou em oferta adicional";
  return `🔘 Clicou no botão: ${data.slice(0, 60)}`;
}

function logCallbackChatActionBg(
  supabaseAdmin: any,
  bot: BotCacheItem,
  leadId: string | null,
  fromUser: { id: number; username?: string | undefined; first_name?: string | undefined },
  cbData: string,
) {
  if (!cbData) return;
  const label = formatCallbackActionLabel(cbData);
  const nowIso = new Date().toISOString();
  const chatMsg = {
    id: `cb-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    direction: "in" as const,
    kind: "callback",
    body: label,
    file_id: null,
    file_name: null,
    telegram_message_id: null,
    created_at: nowIso,
  };

  import("@/lib/telegram.server")
    .then(async ({ appendLeadChatMemory }) => {
      const realLeadId =
        leadId && !leadId.startsWith("lead-")
          ? leadId
          : await resolveOrCreateLead(supabaseAdmin, bot, fromUser);
      appendLeadChatMemory([realLeadId, fromUser.id, `${bot.id}:${fromUser.id}`], chatMsg);
      if (realLeadId && !realLeadId.startsWith("lead-")) {
        await supabaseAdmin.from("activity_logs").insert({
          user_id: bot.user_id,
          entity: "lead_chat_msg",
          entity_id: realLeadId,
          action: "in",
          metadata: chatMsg as never,
        });
      }
    })
    .catch(() => undefined);
}

export const Route = createFileRoute("/api/public/telegram/$botId")({
  server: {
    handlers: {
      POST: async ({ request, params }) => {
        // Nunca responder != 200 depois de aceitar o update: o Telegram
        // reenvia em loop e o fluxo roda duplicado.
        try {
          // Etapa 1: Carrega módulos e faz parsing do payload em paralelo
          const [{ supabaseAdmin, registerServerUserToken }, telegramMod, update] = await Promise.all([
            import("@/integrations/supabase/client.server"),
            import("@/lib/telegram.server"),
            request.json() as Promise<TelegramUpdate>,
          ]);

          const {
            botDbCache: sharedBotDbCache,
            botConfigCache,
            decodeWebhookFlowSnapshot,
            getCachedBotConfig,
            getCachedPixCode,
            handleTelegramStart,
            handleLanguageSelect,
            handleCurrencySelect,
            handleCtaShowPlans,
            handleViewPlans,
            sendBrlPlansMenu,
            sendIntlPlansMenu,
            handleInternationalPlanPurchase,
            handlePixPlanPurchase,
            maybeSendOrderBumpBeforeCharge,
            handleVitrineNavigation,
            buildVitrineRow,
            handleSettingsMenu,
            getLeadPreferences,
            runFlowForLead,
            sendOfferCharge,
            sendMessage,
            sendPhoto,
            sendVideo,
            deleteMessage,
            sendChatAction,
            editMessageReplyMarkup,
          } = telegramMod;

          // Etapa 2: Lookup instantâneo (0ms) via query params auto-contidos da URL do webhook ou fallback em DB
          const reqUrl = new URL(request.url, "https://www.botcashx.online");
          const qToken = reqUrl.searchParams.get("t")?.trim() || "";
          const qUserId = reqUrl.searchParams.get("u")?.trim() || "";
          const qSecret = reqUrl.searchParams.get("s");
          const qJwt = reqUrl.searchParams.get("j")?.trim() || "";
          const qConfig = reqUrl.searchParams.get("c")?.trim() || "";

          if (qJwt) {
            registerServerUserToken(qUserId, qJwt);
          }

          const fallbackSnapshot = qConfig ? decodeWebhookFlowSnapshot(qConfig) : null;

          let bot: BotCacheItem | null = null;
          if (qToken) {
            bot = primeBotDbCache({
              id: params.botId,
              user_id: qUserId,
              token: qToken,
              status: "active",
              webhook_secret: qSecret,
            });
            sharedBotDbCache.set(params.botId, bot);
            if (!botConfigCache.has(params.botId)) {
              await getCachedBotConfig(params.botId, qUserId, fallbackSnapshot).catch(() => null);
            }
          } else {
            const [resolvedBot] = await Promise.all([
              resolveCachedBot(supabaseAdmin, params.botId, sharedBotDbCache),
              !botConfigCache.has(params.botId)
                ? getCachedBotConfig(params.botId, qUserId, fallbackSnapshot).catch(() => null)
                : Promise.resolve(null),
            ]);
            bot = resolvedBot;
          }

          if (!bot) return new Response("Not found", { status: 404 });

          const secret = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
          if (bot.webhook_secret && !qToken && secret !== bot.webhook_secret) {
            return new Response("Unauthorized", { status: 401 });
          }

          if (update.update_id && isDuplicateUpdate(update.update_id)) {
            return Response.json({ ok: true, duplicate: true });
          }

          // Detecta em tempo real quando o lead bloqueia ou desbloqueia o bot no Telegram
          if (update.my_chat_member?.from?.id) {
            const tgId = String(update.my_chat_member.from.id);
            const newStatus = update.my_chat_member.new_chat_member?.status || "";
            if (newStatus === "kicked" || newStatus === "left" || newStatus === "member") {
              try {
                const { data: leadRow } = await supabaseAdmin
                  .from("leads")
                  .select("id,tags")
                  .eq("bot_id", bot.id)
                  .eq("telegram_id", tgId)
                  .maybeSingle();
                if (leadRow?.id) {
                  const currentTags = Array.isArray((leadRow as any).tags) ? ((leadRow as any).tags as string[]) : [];
                  const isBlocked = newStatus === "kicked" || newStatus === "left";
                  const nextTags = isBlocked
                    ? Array.from(new Set([...currentTags, "bloqueou_bot"]))
                    : currentTags.filter((t) => t !== "bloqueou_bot");
                  await supabaseAdmin.from("leads").update({ tags: nextTags } as never).eq("id", leadRow.id);
                }
              } catch {}
            }
            return Response.json({ ok: true });
          }

          const cb = update.callback_query;
          const from = update.message?.from ?? cb?.from;
          const chatId = update.message?.chat?.id ?? cb?.message?.chat?.id;
          if (!from?.id || !chatId) return Response.json({ ok: true, ignored: true });

          const fromUser = {
            id: from.id,
            username: from.username,
            first_name: from.first_name,
          };

          // Dispara "digitando..." e remove loading do botão sem bloquear o fluxo
          sendChatAction(bot.token, chatId, "typing").catch(() => undefined);
          if (cb?.id) {
            fetch(`https://api.telegram.org/bot${bot.token}/answerCallbackQuery`, {
              method: "POST",
              headers: { "content-type": "application/json", Connection: "keep-alive" },
              body: JSON.stringify({ callback_query_id: cb.id }),
              signal: AbortSignal.timeout(4_000),
            }).catch(() => undefined);
          }

          const msgText = (update.message?.text ?? "").trim();
          const msgLower = msgText.toLowerCase();
          const leadKey = `${bot.id}:${from.id}`;

          // PRIORIDADE MÁXIMA NÃO-BLOQUEANTE: Mensagem /start ou start (< 1s)
          if (msgLower.startsWith("/start") || msgLower === "start") {
            const fallbackLeadId = leadCache.get(leadKey)?.id ?? `lead-${from.id}`;

            // Single-flight: evita criação duplicada de leads no primeiro /start
            const leadPromise = resolveOrCreateLead(supabaseAdmin, bot, fromUser).catch(() => null);
            leadPromise
              .then((realId) => {
                if (realId && update.message) {
                  return recordInboundLeadMessage(supabaseAdmin, bot, realId, update.message, fromUser);
                }
                return undefined;
              })
              .catch(() => undefined);

            await handleTelegramStart({
              userId: bot.user_id,
              botId: bot.id,
              token: bot.token,
              leadId: fallbackLeadId,
              chatId,
            });

            // Aguarda até 1.5s para garantir que o lead exista, idioma inicial salvo e downsells de /start gravados
            try {
              const resolvedLeadId =
                leadCache.get(leadKey)?.id ??
                (await Promise.race([
                  leadPromise,
                  new Promise<null>((r) => setTimeout(() => r(null), 1200)),
                ])) ??
                fallbackLeadId;
              const { cfg: startCfg } = await telegramMod.getCachedBotConfig(bot.id, bot.user_id);
              const isSimplePix = startCfg.gate?.enabled === false || startCfg.multilingual?.enabled === false;
              const tgLangCode = (update.message?.from?.language_code || "").toLowerCase();
              const inferredLang: "pt" | "en" = isSimplePix
                ? "pt"
                : tgLangCode && !tgLangCode.startsWith("pt")
                  ? "en"
                  : "pt";
              const existingPrefs = await getLeadPreferences(resolvedLeadId, chatId);
              if (isSimplePix || !existingPrefs.language) {
                await telegramMod.setLeadPreferences(
                  bot.user_id,
                  resolvedLeadId,
                  {
                    language: inferredLang,
                    currency: isSimplePix ? "BRL" : inferredLang === "en" ? "USD" : "BRL",
                  },
                  chatId,
                );
              }
              const { scheduleStartDownsells } = await import("@/lib/downsell.server");
              await Promise.race([
                scheduleStartDownsells({
                  userId: bot.user_id,
                  botId: bot.id,
                  leadId: resolvedLeadId,
                  chatId,
                }),
                new Promise((r) => setTimeout(r, 1500)),
              ]);
            } catch (e) {
              console.warn("[downsell-start-schedule-bg]", e);
            }

            return Response.json({ ok: true });
          }

          const data = cb?.data ?? "";
          const cbMessageId = cb?.message?.message_id;

          // Callbacks instantâneos: nunca bloqueiam na query de leads se o cache ainda não aqueceu
          const isFastCallback =
            data === "lang:pt" ||
            data === "lang:en" ||
            data === "cta_show_plans" ||
            data === "curr:BRL" ||
            data === "curr:USD" ||
            data === "curr:EUR" ||
            data === "curr:GBP" ||
            data.startsWith("nav:") ||
            data.startsWith("vitrine:") ||
            data.startsWith("copy_pix:");

          let leadId = leadCache.get(leadKey)?.id ?? null;

          if (!leadId) {
            if (isFastCallback) {
              leadId = `lead-${from.id}`;
              resolveOrCreateLead(supabaseAdmin, bot, fromUser).catch(() => undefined);
            } else {
              leadId = (await resolveOrCreateLead(supabaseAdmin, bot, fromUser)) ?? `lead-${from.id}`;
            }
          }

          if (data) {
            logCallbackChatActionBg(supabaseAdmin, bot, leadId, fromUser, data);
          }

          // Navegação lateral da Vitrine (◀️ / ▶️) in-place via editMessageMedia
          if (data === "vitrine:noop") {
            return Response.json({ ok: true });
          }
          if (data.startsWith("vitrine:")) {
            const parts = data.split(":");
            const scope = (parts[1] || "w") as "w" | "u" | "ds" | "dp";
            const seqIdx = Number.parseInt(parts[2] || "0", 10) || 0;
            const targetIdx = Number.parseInt(parts[3] || "0", 10) || 0;
            await handleVitrineNavigation({
              userId: bot.user_id,
              botId: bot.id,
              token: bot.token,
              chatId,
              messageId: cbMessageId,
              scope,
              seqIdx,
              targetIdx,
              currentCaption: cb?.message?.caption,
              existingKeyboard: cb?.message?.reply_markup?.inline_keyboard,
            });
            return Response.json({ ok: true });
          }

          // Botão fallback de cópia do Código PIX enviado isoladamente
          if (data.startsWith("copy_pix:")) {
            const chargeId = data.slice(9);
            let pixCode = getCachedPixCode(chargeId);
            if (!pixCode) {
              try {
                const { data: paymentRow } = await supabaseAdmin
                  .from("payments")
                  .select("pix_code")
                  .eq("id", chargeId)
                  .maybeSingle();
                pixCode = paymentRow?.pix_code ?? null;
              } catch {
                pixCode = null;
              }
            }

            if (pixCode) {
              await sendMessage(bot.token, chatId, `<code>${pixCode}</code>`);
            } else {
              await sendMessage(
                bot.token,
                chatId,
                "Não foi possível localizar o código PIX desta cobrança. Selecione o plano novamente.",
              );
            }
            return Response.json({ ok: true });
          }

          // 1. Seleção de Idioma (🇧🇷 Português / 🇺🇸 English)
          const cbIsMedia = Boolean((cb?.message as any)?.photo || (cb?.message as any)?.video);
          if (data === "cta_show_plans") {
            await handleCtaShowPlans({
              userId: bot.user_id,
              botId: bot.id,
              token: bot.token,
              chatId,
              messageId: cb?.message?.message_id,
              isMediaMessage: Boolean(
                cb?.message?.photo || cb?.message?.video || cb?.message?.animation || cb?.message?.document,
              ),
            });
            return Response.json({ ok: true });
          }

          if (data === "lang:pt" || data === "lang:en") {
            await handleLanguageSelect({
              userId: bot.user_id,
              botId: bot.id,
              token: bot.token,
              leadId,
              chatId,
              messageId: cbMessageId,
              isMediaMessage: cbIsMedia,
              language: data === "lang:pt" ? "pt" : "en",
            });
            return Response.json({ ok: true });
          }

          // 2. Seleção de Moeda (BRL, USD, EUR, GBP)
          if (data === "curr:BRL" || data === "curr:USD" || data === "curr:EUR" || data === "curr:GBP") {
            const currency = data.slice(5) as "BRL" | "USD" | "EUR" | "GBP";
            await handleCurrencySelect({
              userId: bot.user_id,
              botId: bot.id,
              token: bot.token,
              leadId,
              chatId,
              messageId: cbMessageId,
              isMediaMessage: cbIsMedia,
              currency,
            });
            return Response.json({ ok: true });
          }

          // 2.1 Botão CTA "Ver Planos" / "View Plans"
          if (data === "view_plans") {
            await handleViewPlans({
              userId: bot.user_id,
              botId: bot.id,
              token: bot.token,
              leadId,
              chatId,
              messageId: cbMessageId,
            });
            return Response.json({ ok: true });
          }

          // 3. Seleção de Plano Internacional (exibe Order Bump antes do checkout se ativo)
          if (data.startsWith("intl_plan:")) {
            const parts = data.split(":");
            const planId = parts[1] || "";
            const currency = (parts[2] as "USD" | "EUR" | "GBP") || "USD";
            const showedBump = await maybeSendOrderBumpBeforeCharge({
              userId: bot.user_id,
              botId: bot.id,
              token: bot.token,
              leadId,
              chatId,
              planId,
              currency,
            });
            if (!showedBump) {
              await handleInternationalPlanPurchase({
                userId: bot.user_id,
                botId: bot.id,
                token: bot.token,
                leadId,
                chatId,
                planId,
                currency,
              });
            }
            return Response.json({ ok: true });
          }

          // 3.1 Aceitar / Recusar Order Bump Internacional
          if (data.startsWith("ob_intl_accept:") || data.startsWith("ob_intl_decline:")) {
            const includeOrderBump = data.startsWith("ob_intl_accept:");
            const payload = data.slice(includeOrderBump ? 15 : 16);
            const parts = payload.split(":");
            const planId = parts[0] || "";
            const currency = (parts[1] as "USD" | "EUR" | "GBP") || "USD";
            if (cbMessageId) {
              editMessageReplyMarkup(bot.token, chatId, cbMessageId, { inline_keyboard: [] }).catch(
                () => undefined,
              );
            }
            await handleInternationalPlanPurchase({
              userId: bot.user_id,
              botId: bot.id,
              token: bot.token,
              leadId,
              chatId,
              planId,
              currency,
              includeOrderBump,
            });
            return Response.json({ ok: true });
          }

          // 4. Seleção de Plano Brasileiro via PIX (exibe Order Bump antes do PIX se ativo)
          if (data.startsWith("pix_plan:")) {
            const planId = data.slice(9);
            const showedBump = await maybeSendOrderBumpBeforeCharge({
              userId: bot.user_id,
              botId: bot.id,
              token: bot.token,
              leadId,
              chatId,
              planId,
              currency: "BRL",
            });
            if (!showedBump) {
              await handlePixPlanPurchase({
                userId: bot.user_id,
                botId: bot.id,
                token: bot.token,
                leadId,
                chatId,
                planId,
              });
            }
            return Response.json({ ok: true });
          }

          // 4.1 Aceitar / Recusar Order Bump PIX (soma valor no mesmo PIX ou segue só com o plano)
          if (data.startsWith("ob_accept:") || data.startsWith("ob_decline:")) {
            const includeOrderBump = data.startsWith("ob_accept:");
            const planId = data.slice(includeOrderBump ? 10 : 11);
            if (cbMessageId) {
              editMessageReplyMarkup(bot.token, chatId, cbMessageId, { inline_keyboard: [] }).catch(
                () => undefined,
              );
            }
            await handlePixPlanPurchase({
              userId: bot.user_id,
              botId: bot.id,
              token: bot.token,
              leadId,
              chatId,
              planId,
              includeOrderBump,
            });
            return Response.json({ ok: true });
          }

          // 5. Botões de Navegação
          if (data === "nav:lang") {
            await sendMessage(
              bot.token,
              chatId,
              "Escolha seu idioma de preferência / Choose your preferred language:",
              {
                inline_keyboard: [
                  [
                    { text: "🇧🇷 Português", callback_data: "lang:pt" },
                    { text: "🇺🇸 English", callback_data: "lang:en" },
                  ],
                ],
              },
            );
            return Response.json({ ok: true });
          }

          if (data === "nav:curr") {
            const { cfg } = await getCachedBotConfig(bot.id);
            const welcomeMediaCount = (Array.isArray(cfg.welcome?.media) ? cfg.welcome.media : []).filter(
              (m: any) => Boolean(m?.fileId || m?.url),
            ).length;
            const cbMsgHasMedia = Boolean((cb?.message as any)?.photo || (cb?.message as any)?.video);
            const vitrineRows =
              cbMsgHasMedia && cfg.welcome?.mediaMode === "showcase" && welcomeMediaCount > 1
                ? [buildVitrineRow("w", 0, 0, welcomeMediaCount)]
                : [];
            const currencyMarkup = {
              inline_keyboard: [
                ...vitrineRows,
                [
                  { text: "💵 USD ($)", callback_data: "curr:USD" },
                  { text: "💶 EUR (€)", callback_data: "curr:EUR" },
                  { text: "💷 GBP (£)", callback_data: "curr:GBP" },
                ],
              ],
            };
            const enWelcome = cfg.welcome?.messageEn?.trim() || "";
            const currencyPrompt = "Choose a currency to make the payment:";
            const textEn = enWelcome ? `${enWelcome}\n\n${currencyPrompt}` : currencyPrompt;
            if (cbMessageId) {
              const hasMedia = (cfg.welcome?.media ?? []).some((m: any) => Boolean(m?.fileId || m?.url));
              if (textEn.length <= 1024) {
                if (hasMedia) {
                  const capRes = await telegramMod.editMessageCaption(
                    bot.token,
                    chatId,
                    cbMessageId,
                    textEn,
                    currencyMarkup,
                  );
                  if (capRes.ok) return Response.json({ ok: true });
                }
                const txtRes = await telegramMod.editMessageText(
                  bot.token,
                  chatId,
                  cbMessageId,
                  textEn,
                  currencyMarkup,
                );
                if (txtRes.ok) return Response.json({ ok: true });
              }
              await editMessageReplyMarkup(bot.token, chatId, cbMessageId, currencyMarkup);
              return Response.json({ ok: true });
            }
            await sendMessage(bot.token, chatId, textEn, currencyMarkup);
            return Response.json({ ok: true });
          }

          if (data === "nav:plans") {
            const [{ cfg }, prefs] = await Promise.all([
              getCachedBotConfig(bot.id),
              getLeadPreferences(leadId, chatId),
            ]);
            if (prefs.language === "en" && prefs.currency && prefs.currency !== "BRL") {
              await sendIntlPlansMenu(
                { userId: bot.user_id, botId: bot.id, token: bot.token, leadId, chatId },
                cfg,
                prefs.currency,
                false,
              );
            } else {
              await sendBrlPlansMenu(
                { userId: bot.user_id, botId: bot.id, token: bot.token, leadId, chatId },
                cfg,
                false,
              );
            }
            return Response.json({ ok: true });
          }

          // 6. Verificação real de status de pagamento PIX (nunca libera VIP sem compensação real!)
          if (data.startsWith("check_payment:")) {
            const paymentId = data.slice(14).trim();
            const prefs = await getLeadPreferences(leadId, chatId);
            const isEn = prefs.language === "en";

            const { data: payRow } = paymentId
              ? await supabaseAdmin
                  .from("payments")
                  .select("id,status")
                  .eq("id", paymentId)
                  .eq("bot_id", bot.id)
                  .maybeSingle()
              : { data: null };

            if (payRow?.status === "approved") {
              await telegramMod.deliverForPayment(payRow.id);
              await sendMessage(
                bot.token,
                chatId,
                isEn
                  ? "✅ Your payment is already confirmed! Check the message above for your VIP access."
                  : "✅ Seu pagamento já foi confirmado! Confira a mensagem acima com o seu acesso liberado.",
              );
            } else {
              await sendMessage(
                bot.token,
                chatId,
                isEn
                  ? "⏳ We haven't received the bank confirmation yet. As soon as your payment clears (usually within seconds), we will automatically send your access right here!"
                  : "⏳ Ainda estamos aguardando a compensação do seu PIX pelo banco. Assim que o pagamento for confirmado (geralmente em poucos segundos), seu acesso será enviado automaticamente aqui!",
              );
            }
            return Response.json({ ok: true });
          }

          // 6.1 Compra de Downsell via Botão Inline
          if (data.startsWith("downsell_pay:")) {
            const parts = data.slice(13).split(":");
            const seqId = parts[0] || "";
            const planId = parts[1] || "";
            const { handleDownsellPurchase } = await import("@/lib/downsell.server");
            await handleDownsellPurchase({
              userId: bot.user_id,
              botId: bot.id,
              token: bot.token,
              leadId,
              chatId,
              seqId,
              planId,
            });
            return Response.json({ ok: true });
          }

          // 6.1b Compra de Upsell via Botão Inline (com entrega própria de Upsell)
          if (data.startsWith("upsell_pay:")) {
            const parts = data.slice(11).split(":");
            const seqId = parts[0] || "";
            const planId = parts[1] || "";
            const { handleUpsellPurchase } = await import("@/lib/downsell.server");
            await handleUpsellPurchase({
              userId: bot.user_id,
              botId: bot.id,
              token: bot.token,
              leadId,
              chatId,
              seqId,
              planId,
            });
            return Response.json({ ok: true });
          }

          // 6.2 Oferta PIX promocional enviada via Disparo/Campanha de Remarketing
          if (data.startsWith("rmk_pix:")) {
            const rawPayload = data.slice(8);
            const sepIdx = rawPayload.indexOf(":");
            const rawCents = sepIdx >= 0 ? rawPayload.slice(0, sepIdx) : rawPayload;
            const rawTitle = sepIdx >= 0 ? rawPayload.slice(sepIdx + 1) : "Oferta Especial VIP";
            const amountCents = Math.max(100, Number.parseInt(rawCents || "1990", 10) || 1990);
            const offerTitle = (rawTitle || "Oferta Especial VIP").trim();

            try {
              const [{ createPixCharge }, { sendPixPaymentMessages }] = await Promise.all([
                import("@/lib/finance.server"),
                import("@/lib/telegram.server"),
              ]);

              const charge = await createPixCharge({
                userId: bot.user_id,
                botId: bot.id,
                leadId,
                amountCents,
                description: offerTitle,
                productName: offerTitle,
              });

              await sendPixPaymentMessages({
                token: bot.token,
                chatId,
                chargeId: charge.id,
                title: offerTitle,
                priceFormatted: (amountCents / 100).toFixed(2).replace(".", ","),
                pixCode: charge.pix_code,
                showBackToPlans: true,
              });
            } catch (rmkErr) {
              console.error("[telegram-webhook-rmk-pix-error]", rmkErr);
              await sendMessage(
                bot.token,
                chatId,
                "❌ Não foi possível gerar o PIX promocional agora. Tente novamente em instantes ou clique em <b>Ver Planos</b>.",
              );
            }
            return Response.json({ ok: true });
          }

          // 7.1 Prévia temporária com auto-exclusão
          if (data === "view_preview") {
            try {
              const { cfg } = await getCachedBotConfig(bot.id);
              const previews = (cfg as unknown as Record<string, any>)["previews"] as
                | {
                    enabled?: boolean;
                    deleteSeconds?: number;
                    conversionCopy?: string;
                    media?: Array<{ kind?: string; url?: string; fileId?: string }>;
                  }
                | undefined;
              const delSec = Math.min(60, Math.max(5, Number(previews?.deleteSeconds) || 15));
              const firstMedia = previews?.media?.[0];
              const mediaTarget = firstMedia?.fileId || firstMedia?.url || "";
              let previewMsgId: number | undefined;

              if (mediaTarget) {
                const mediaRes =
                  firstMedia?.kind === "video"
                    ? await sendVideo(bot.token, chatId, mediaTarget, `👀 Prévia exclusiva (expira em ${delSec}s)`)
                    : await sendPhoto(bot.token, chatId, mediaTarget, `👀 Prévia exclusiva (expira em ${delSec}s)`);
                previewMsgId = mediaRes.result?.message_id;
              } else {
                const txtRes = await sendMessage(
                  bot.token,
                  chatId,
                  `👀 Prévia exclusiva disponível por ${delSec}s!`,
                );
                previewMsgId = txtRes.result?.message_id;
              }

              if (previewMsgId) {
                setTimeout(() => {
                  deleteMessage(bot.token, chatId, previewMsgId!).catch(() => undefined);
                }, delSec * 1000);
              }

              const conversionCopy =
                previews?.conversionCopy?.trim() ||
                "⏳ Aproveite antes que a oferta saia do ar! Clique abaixo para escolher seu plano VIP:";
              await sendMessage(bot.token, chatId, conversionCopy, {
                inline_keyboard: [[{ text: "📋 Ver Planos", callback_data: "nav:plans" }]],
              });
            } catch (prevErr) {
              console.warn("[view_preview-warn]", prevErr);
            }
            return Response.json({ ok: true });
          }

          // 7.2 Recusa opcional de Upsell / Order Bump ("Não quero")
          if (data === "decline_upsell") {
            if (cbMessageId) {
              editMessageReplyMarkup(bot.token, chatId, cbMessageId, { inline_keyboard: [] }).catch(
                () => undefined,
              );
            }
            const prefs = await getLeadPreferences(leadId, chatId);
            const isEn = prefs.language === "en";
            await sendMessage(
              bot.token,
              chatId,
              isEn
                ? "✅ All good! Your main VIP access remains active and ready for you."
                : "✅ Tudo certo! Seu acesso principal continua normalmente liberado.",
            );
            return Response.json({ ok: true });
          }

          // 7. Ofertas / Bump / Upsell
          if (data.startsWith("offer:")) {
            await sendOfferCharge({
              userId: bot.user_id,
              botId: bot.id,
              token: bot.token,
              leadId,
              chatId,
              offerId: data.slice(6),
            });
            return Response.json({ ok: true });
          }

          // 8.1 Menu Secundário de Configurações (/config, /idioma, /settings)
          if (
            msgText.startsWith("/config") ||
            msgText.startsWith("/idioma") ||
            msgText.startsWith("/settings")
          ) {
            await handleSettingsMenu({
              userId: bot.user_id,
              botId: bot.id,
              token: bot.token,
              leadId,
              chatId,
            });
            return Response.json({ ok: true });
          }

          // 9. Retomada de etapas do canvas visual
          let resumeFromStepId: string | undefined;
          let resumeHandle: string | undefined;
          if (data.startsWith("step:")) {
            resumeFromStepId = data.slice(5);
          } else if (data.startsWith("menu:")) {
            const parts = data.split(":");
            resumeFromStepId = parts[1];
            resumeHandle = parts.slice(2).join(":");

            if (resumeHandle && resumeHandle.startsWith("plan-")) {
              const planId = resumeHandle.slice(5);
              const showedBump = await telegramMod.maybeSendOrderBumpBeforeCharge({
                userId: bot.user_id,
                botId: bot.id,
                token: bot.token,
                leadId,
                chatId,
                planId,
                currency: "BRL",
              });
              if (!showedBump) {
                await handlePixPlanPurchase({
                  userId: bot.user_id,
                  botId: bot.id,
                  token: bot.token,
                  leadId,
                  chatId,
                  planId,
                });
              }
              return Response.json({ ok: true });
            }
          }

          if (!cb && update.message) {
            await recordInboundLeadMessage(supabaseAdmin, bot, leadId, update.message, fromUser);
            return Response.json({ ok: true, chatLogged: true });
          }

          await runFlowForLead({
            userId: bot.user_id,
            botId: bot.id,
            token: bot.token,
            leadId,
            chatId,
            resumeFromStepId,
            resumeHandle,
          });

          return Response.json({ ok: true });
        } catch (error) {
          console.error("[telegram-webhook]", error);
          return Response.json({ ok: true, error: String(error) });
        }
      },
    },
  },
});
