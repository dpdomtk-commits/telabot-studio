import { supabaseAdmin } from "@/integrations/supabase/client.server";
import {
  resolveBotFlow,
  sendMessage,
  sendPhoto,
  sendVideo,
  sendWelcomeMedia,
  sendPixPaymentMessages,
  sendCustomInternationalOfferCheckout,
  getLeadPreferences,
  buildVitrineRow,
  type VitrineScope,
} from "@/lib/telegram.server";
import { formatCurrencyPrice, normalizeAdvancedConfig, type SequenceStep } from "@/lib/flow-advanced";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(v?: string | null): v is string {
  return typeof v === "string" && UUID_REGEX.test(v);
}

const translationCache = new Map<string, string>();

/** Traduz texto PT → EN preservando quebras de linha e tags HTML básicas do Telegram. */
export async function translateToEnglish(rawText: string): Promise<string> {
  const trimmed = rawText.trim();
  if (!trimmed) return "";
  const cached = translationCache.get(trimmed);
  if (cached) return cached;

  try {
    // Protege tags HTML (<b>, </b>, <i>, etc.) e placeholders ({nome}, {plano})
    const tokens: string[] = [];
    const masked = trimmed.replace(/(<\/?[a-z][^>]*>|\{[a-z0-9_.]+\})/gi, (m) => {
      const idx = tokens.length;
      tokens.push(m);
      return `@@T${idx}@@`;
    });

    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=${encodeURIComponent(masked)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
    if (res.ok) {
      const data = (await res.json()) as unknown;
      if (Array.isArray(data) && Array.isArray(data[0])) {
        let translated = (data[0] as Array<[string]>).map((part) => part?.[0] ?? "").join("");
        translated = translated.replace(/@@\s*T\s*(\d+)\s*@@/gi, (_m, n) => tokens[Number(n)] ?? "");
        if (translated.trim()) {
          translationCache.set(trimmed, translated.trim());
          return translated.trim();
        }
      }
    }
  } catch {
    // fallback silencioso mantém texto original
  }
  return trimmed;
}

export type DownsellItem = {
  id: string;
  dedup_key?: string;
  trigger_type: "start" | "pix" | "upsell";
  chat_id: number;
  bot_id: string;
  user_id: string;
  lead_id: string;
  flow_id: string;
  sequence_id: string;
  sequence_title: string;
  order_id?: string | null;
  scheduled_for: string; // ISO 8601 UTC
  status: "pending" | "sent" | "cancelled" | "failed";
  sequence: SequenceStep;
  created_at: string;
  attempts?: number;
  error?: string;
};

/** Calcula o preço final de um plano de fluxo aplicando o desconto da sequência. */
function applySequenceDiscount(origPrice: number, seq: SequenceStep): number {
  const val = Number(seq.discountValue || 0);
  if (seq.discountType === "percent" && val > 0) {
    return Math.max(1, Number((origPrice * (1 - val / 100)).toFixed(2)));
  }
  if (seq.discountType === "fixed" && val > 0) {
    return Math.max(1, Number((origPrice - val).toFixed(2)));
  }
  return origPrice;
}

/**
 * Agenda um Upsell com delay (> 0) para ser enviado após o pagamento aprovado.
 */
export async function scheduleDelayedUpsell(params: {
  userId: string;
  botId: string;
  leadId: string;
  chatId: number;
  flowId: string;
  orderId: string;
  sequence: SequenceStep;
}): Promise<boolean> {
  try {
    const delayMs = computeDelayMs(params.sequence);
    const now = Date.now();
    const scheduledFor = new Date(now + delayMs).toISOString();
    const dedupKey = `upsell:${params.botId}:${params.chatId}:${params.sequence.id}:${params.orderId}`;

    const { data: existing } = await supabaseAdmin
      .from("activity_logs")
      .select("id")
      .eq("entity", "scheduled_upsell")
      .eq("action", "pending")
      .eq("metadata->>dedup_key", dedupKey)
      .limit(1)
      .maybeSingle();

    if (existing) return false;

    const payload: DownsellItem = {
      id: `up-${now}-${Math.random().toString(36).slice(2, 7)}`,
      dedup_key: dedupKey,
      trigger_type: "upsell",
      order_id: params.orderId,
      chat_id: params.chatId,
      bot_id: params.botId,
      user_id: params.userId,
      lead_id: params.leadId,
      flow_id: params.flowId,
      sequence_id: params.sequence.id,
      sequence_title: params.sequence.title || "Upsell Pós-Compra",
      scheduled_for: scheduledFor,
      status: "pending",
      sequence: params.sequence,
      created_at: new Date(now).toISOString(),
    };

    const { error: insErr } = await supabaseAdmin.from("activity_logs").insert({
      user_id: params.userId,
      entity: "scheduled_upsell",
      entity_id: isUuid(params.leadId) ? params.leadId : null,
      action: "pending",
      metadata: payload as unknown as Record<string, unknown>,
    });

    if (insErr) {
      console.error("[upsell-schedule-insert-error]", insErr.message);
      return false;
    }

    return true;
  } catch (err) {
    console.error("[upsell-schedule-error]", err);
    return false;
  }
}

/**
 * Calcula o atraso em milissegundos para uma sequência de downsell.
 */
function computeDelayMs(seq: SequenceStep): number {
  const val = Number(seq.delayValue) || 15;
  switch (seq.delayUnit) {
    case "seconds":
      return Math.max(val, 5) * 1000;
    case "hours":
      return Math.max(val, 1) * 3600 * 1000;
    case "days":
      return Math.max(val, 1) * 86400 * 1000;
    case "minutes":
    default:
      return Math.max(val, 1) * 60 * 1000;
  }
}

/**
 * GATILHO 1: Agenda os downsells pós-/start (Abandono Inicial)
 * Disparado quando o lead dá /start e não comprou.
 */
export async function scheduleStartDownsells(params: {
  userId: string;
  botId: string;
  leadId: string;
  chatId: number;
  flowId?: string;
}): Promise<number> {
  try {
    const flow = params.flowId
      ? { id: params.flowId, simple_config: null }
      : await resolveBotFlow(params.botId);

    if (!flow?.id) return 0;

    let simpleConfig = flow.simple_config;
    if (!simpleConfig) {
      const { data: dbFlow } = await supabaseAdmin
        .from("flows")
        .select("simple_config")
        .eq("id", flow.id)
        .maybeSingle();
      simpleConfig = dbFlow?.simple_config;
    }

    const cfg = normalizeAdvancedConfig(simpleConfig as any);
    if (!cfg.downsell?.enabled) return 0;

    const sequences = cfg.downsell.startSequences ?? [];
    const activeSequences = sequences.filter((s) => s.enabled);
    if (activeSequences.length === 0) return 0;

    // Verifica se o lead já tem pedido pago aprovado antes de agendar (somente se leadId for UUID válido)
    if (isUuid(params.leadId)) {
      const { data: paid } = await supabaseAdmin
        .from("payments")
        .select("id")
        .eq("lead_id", params.leadId)
        .eq("status", "approved")
        .limit(1)
        .maybeSingle();

      if (paid) {
        console.log(`[downsell] Lead ${params.leadId} já possui pedido pago aprovado. Ignorando agendamento de /start.`);
        return 0;
      }
    }

    let scheduledCount = 0;
    const now = Date.now();

    for (const seq of activeSequences) {
      const delayMs = computeDelayMs(seq);
      const scheduledFor = new Date(now + delayMs).toISOString();
      const dedupKey = `start:${params.botId}:${params.chatId}:${seq.id}`;

      // Evita duplicidade se já houver agendamento pendente para a mesma sequência
      const { data: existing } = await supabaseAdmin
        .from("activity_logs")
        .select("id")
        .eq("entity", "scheduled_downsell")
        .eq("action", "pending")
        .eq("metadata->>dedup_key", dedupKey)
        .limit(1)
        .maybeSingle();

      if (existing) continue;

      const payload: DownsellItem = {
        id: `ds-start-${now}-${Math.random().toString(36).slice(2, 7)}`,
        dedup_key: dedupKey,
        trigger_type: "start",
        chat_id: params.chatId,
        bot_id: params.botId,
        user_id: params.userId,
        lead_id: params.leadId,
        flow_id: flow.id,
        sequence_id: seq.id,
        sequence_title: seq.title || "Downsell Início /start",
        scheduled_for: scheduledFor,
        status: "pending",
        sequence: seq,
        created_at: new Date(now).toISOString(),
      };

      const { error: insErr } = await supabaseAdmin.from("activity_logs").insert({
        user_id: params.userId,
        entity: "scheduled_downsell",
        entity_id: isUuid(params.leadId) ? params.leadId : null,
        action: "pending",
        metadata: payload as unknown as Record<string, unknown>,
      });

      if (insErr) {
        console.error("[downsell-start-insert-error]", insErr.message);
        continue;
      }

      scheduledCount++;
    }

    console.log(`[downsell] Agendados ${scheduledCount} downsell(s) de /start para lead ${params.leadId}.`);
    return scheduledCount;
  } catch (error) {
    console.error("[downsell-schedule-start-error]", error);
    return 0;
  }
}

/**
 * GATILHO 2: Agenda os downsells pós-PIX / Checkout Gerado (Carrinho Abandonado)
 * Disparado assim que um PIX ou checkout é gerado para o lead.
 */
export async function schedulePixDownsells(params: {
  userId: string;
  botId: string;
  leadId: string;
  chatId: number;
  orderId: string;
  flowId?: string;
}): Promise<number> {
  try {
    const flow = params.flowId
      ? { id: params.flowId, simple_config: null }
      : await resolveBotFlow(params.botId);

    if (!flow?.id) return 0;

    let simpleConfig = flow.simple_config;
    if (!simpleConfig) {
      const { data: dbFlow } = await supabaseAdmin
        .from("flows")
        .select("simple_config")
        .eq("id", flow.id)
        .maybeSingle();
      simpleConfig = dbFlow?.simple_config;
    }

    const cfg = normalizeAdvancedConfig(simpleConfig as any);
    if (!cfg.downsell?.enabled) return 0;

    const sequences = cfg.downsell.pixSequences ?? [];
    const activeSequences = sequences.filter((s) => s.enabled);
    if (activeSequences.length === 0) return 0;

    let scheduledCount = 0;
    const now = Date.now();

    for (const seq of activeSequences) {
      const delayMs = computeDelayMs(seq);
      const scheduledFor = new Date(now + delayMs).toISOString();
      const dedupKey = `pix:${params.botId}:${params.chatId}:${seq.id}:${params.orderId}`;

      const { data: existing } = await supabaseAdmin
        .from("activity_logs")
        .select("id")
        .eq("entity", "scheduled_downsell")
        .eq("action", "pending")
        .eq("metadata->>dedup_key", dedupKey)
        .limit(1)
        .maybeSingle();

      if (existing) continue;

      const payload: DownsellItem = {
        id: `ds-pix-${now}-${Math.random().toString(36).slice(2, 7)}`,
        dedup_key: dedupKey,
        trigger_type: "pix",
        order_id: params.orderId,
        chat_id: params.chatId,
        bot_id: params.botId,
        user_id: params.userId,
        lead_id: params.leadId,
        flow_id: flow.id,
        sequence_id: seq.id,
        sequence_title: seq.title || "Downsell PIX Pendente",
        scheduled_for: scheduledFor,
        status: "pending",
        sequence: seq,
        created_at: new Date(now).toISOString(),
      };

      const { error: insErr } = await supabaseAdmin.from("activity_logs").insert({
        user_id: params.userId,
        entity: "scheduled_downsell",
        entity_id: isUuid(params.leadId) ? params.leadId : null,
        action: "pending",
        metadata: payload as unknown as Record<string, unknown>,
      });

      if (insErr) {
        console.error("[downsell-pix-insert-error]", insErr.message);
        continue;
      }

      scheduledCount++;
    }

    console.log(`[downsell] Agendados ${scheduledCount} downsell(s) de PIX para lead ${params.leadId} (Pedido: ${params.orderId}).`);
    return scheduledCount;
  } catch (error) {
    console.error("[downsell-schedule-pix-error]", error);
    return 0;
  }
}

/**
 * CANCELAMENTO IMEDIATO: Cancela todos os downsells pendentes de um lead
 * ou pedido específico assim que o pagamento for aprovado.
 */
export async function cancelPendingDownsells(params: {
  leadId: string;
  orderId?: string;
}): Promise<number> {
  try {
    const { data: pendingRows } = await supabaseAdmin
      .from("activity_logs")
      .select("id,metadata")
      .eq("entity", "scheduled_downsell")
      .eq("action", "pending")
      .limit(100);

    if (!pendingRows || pendingRows.length === 0) return 0;

    let cancelledCount = 0;
    const nowIso = new Date().toISOString();

    for (const row of pendingRows) {
      const meta = (row.metadata as unknown as DownsellItem) || {};
      const matchLead = meta.lead_id === params.leadId;
      const matchOrder = params.orderId && meta.order_id === params.orderId;

      if (matchLead || matchOrder) {
        await supabaseAdmin
          .from("activity_logs")
          .update({
            action: "cancelled",
            metadata: {
              ...meta,
              status: "cancelled",
              cancelled_at: nowIso,
              cancellation_reason: "payment_approved",
            },
          })
          .eq("id", row.id);

        cancelledCount++;
      }
    }

    if (cancelledCount > 0) {
      console.log(`[downsell] ${cancelledCount} downsell(s) cancelado(s) para lead ${params.leadId} (pagamento confirmado).`);
    }

    return cancelledCount;
  } catch (error) {
    console.error("[downsell-cancel-error]", error);
    return 0;
  }
}

/**
 * WORKER / CRON: Processa e dispara os downsells com status = 'pending'
 * e scheduled_for <= NOW(), respeitando o idioma do lead e cancelando
 * automaticamente se o lead já tiver pago.
 */
export async function processScheduledDownsells(): Promise<{
  processed: number;
  sent: number;
  cancelled: number;
  errors: number;
}> {
  const result = { processed: 0, sent: 0, cancelled: 0, errors: 0 };
  const now = new Date();

  try {
    // Failsafe: Libera registros travados em 'processing' há mais de 10 minutos
    const tenMinAgo = new Date(now.getTime() - 10 * 60 * 1000).toISOString();
    await supabaseAdmin
      .from("activity_logs")
      .update({ action: "pending" })
      .in("entity", ["scheduled_downsell", "scheduled_upsell"])
      .eq("action", "processing")
      .lt("created_at", tenMinAgo);

    // Busca até 50 itens pendentes (Downsells e Upsells agendados)
    const { data: pendingRows, error } = await supabaseAdmin
      .from("activity_logs")
      .select("id,user_id,entity,metadata")
      .in("entity", ["scheduled_downsell", "scheduled_upsell"])
      .eq("action", "pending")
      .order("created_at", { ascending: true })
      .limit(50);

    if (error || !pendingRows || pendingRows.length === 0) {
      return result;
    }

    for (const row of pendingRows) {
      const item = (row.metadata as unknown as DownsellItem) || {};
      if (!item.scheduled_for) continue;

      const scheduledTime = new Date(item.scheduled_for);
      // Se ainda não chegou o horário agendado, pula
      if (scheduledTime > now) continue;

      // Trava atômica (claim) para garantir concorrência segura e evitar duplicidade de disparos
      const { data: claimed } = await supabaseAdmin
        .from("activity_logs")
        .update({
          action: "processing",
          metadata: {
            ...item,
            status: "processing",
            claimed_at: now.toISOString(),
          },
        })
        .eq("id", row.id)
        .eq("action", "pending")
        .select("id");

      if (!claimed || claimed.length === 0) {
        // Outro worker concorrente já capturou este registro
        continue;
      }

      result.processed++;

      try {
        const isUpsell = row.entity === "scheduled_upsell" || item.trigger_type === "upsell";

        // 1. Para Downsells: se o lead já pagou, cancela imediatamente (Upsells NÃO cancelam!)
        if (!isUpsell && isUuid(item.lead_id)) {
          const { data: paid } = await supabaseAdmin
            .from("payments")
            .select("id")
            .eq("lead_id", item.lead_id)
            .eq("status", "approved")
            .limit(1)
            .maybeSingle();

          if (paid) {
            await supabaseAdmin
              .from("activity_logs")
              .update({
                action: "cancelled",
                metadata: {
                  ...item,
                  status: "cancelled",
                  cancelled_at: now.toISOString(),
                  cancellation_reason: "lead_already_paid",
                },
              })
              .eq("id", row.id);

            result.cancelled++;
            console.log(`[downsell] Cancelado downsell ${item.id} - lead ${item.lead_id} já realizou pagamento.`);
            continue;
          }
        }

        // 2. Busca o bot e token
        const { data: bot } = await supabaseAdmin
          .from("bots")
          .select("id,token,status")
          .eq("id", item.bot_id)
          .maybeSingle();

        if (!bot || !bot.token || bot.status === "paused") {
          console.warn(`[downsell] Bot ${item.bot_id} não encontrado ou pausado. Pulando envio.`);
          continue;
        }

        // 3. Respeita o idioma e moeda escolhidos pelo lead (busca por leadId e fallback por chat_id)
        const prefs = await getLeadPreferences(item.lead_id, item.chat_id);
        const lang: "pt" | "en" = prefs.language === "en" ? "en" : "pt";
        const intlCurrency: "USD" | "EUR" | "GBP" =
          prefs.currency === "EUR" || prefs.currency === "GBP" ? prefs.currency : "USD";

        const seq = item.sequence;
        if (!seq) {
          console.warn(`[downsell] Sequência ausente no item ${item.id}.`);
          continue;
        }

        // 4. Monta a copy no idioma escolhido pelo lead (traduz automaticamente se o lead escolheu Inglês)
        const rawPtCopy =
          seq.message?.trim() ||
          (isUpsell
            ? "🔥 Oferta VIP exclusiva pós-compra liberada para você:"
            : "Aproveite esta condição especial exclusiva para você hoje!");
        const customEnCopy = ((seq as unknown as Record<string, unknown>)["messageEn"] as string | undefined)?.trim();
        const copyText =
          lang === "en"
            ? customEnCopy ||
              (seq.message?.trim()
                ? await translateToEnglish(seq.message.trim())
                : isUpsell
                ? "🔥 Exclusive VIP post-purchase offer unlocked for you:"
                : "🔥 Special limited-time offer unlocked exclusively for you today!")
            : rawPtCopy;

        let offerPlans = Array.isArray(seq.plans) && seq.plans.length > 0 ? seq.plans : [];
        if (offerPlans.length === 0 && item.flow_id) {
          const { data: dbFlow } = await supabaseAdmin
            .from("flows")
            .select("simple_config")
            .eq("id", item.flow_id)
            .maybeSingle();
          if (dbFlow?.simple_config) {
            const flowCfg = normalizeAdvancedConfig(dbFlow.simple_config as any);
            offerPlans = (flowCfg.plans?.items ?? []).map((fp) => {
              const orig = Number(fp.price) || 0;
              return {
                id: fp.id,
                name: fp.name,
                duration: fp.duration || "Vitalício",
                originalPrice: orig,
                discountPrice: applySequenceDiscount(orig, seq),
              };
            });
          }
        }

        const inline_keyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>> = [];
        const cbPrefix = isUpsell ? "upsell_pay" : "downsell_pay";

        for (const plan of offerPlans) {
          const brlPrice = Number(plan.discountPrice || plan.originalPrice || 0);
          let btnLabel: string;
          if (lang === "en") {
            const conv = formatCurrencyPrice(brlPrice, intlCurrency);
            btnLabel = `🔥 ${plan.name} — ${conv.formatted}`;
          } else {
            btnLabel = `🔥 ${plan.name} por R$ ${brlPrice.toFixed(2).replace(".", ",")}`;
          }
          inline_keyboard.push([
            {
              text: btnLabel,
              callback_data: `${cbPrefix}:${seq.id}:${plan.id}`,
            },
          ]);
        }

        if (isUpsell && seq.showRefuseButton) {
          const rawRefuse = seq.refuseButtonText?.trim() || "Não quero, obrigado";
          inline_keyboard.push([
            {
              text: lang === "en" ? await translateToEnglish(rawRefuse) : rawRefuse,
              callback_data: "decline_upsell",
            },
          ]);
        }

        const markup = inline_keyboard.length ? { inline_keyboard } : undefined;

        // 5. Envia com mídia respeitando Separadas / Agrupadas / Vitrine
        const validMedia = (Array.isArray(seq.media) ? seq.media : []).filter((m) =>
          Boolean(m?.fileId || m?.url),
        );

        let sendResult: { ok: boolean; error?: string } = { ok: false };
        if (validMedia.length > 1 && seq.mediaMode === "showcase") {
          const first = validMedia[0]!;
          const mediaRef =
            (first.fileId && !first.fileId.startsWith("local_") ? first.fileId : "") ||
            first.url ||
            "";
          let vitrineScope: VitrineScope = isUpsell ? "u" : item.trigger_type === "pix" ? "dp" : "ds";
          let seqIdx = 0;
          if (item.flow_id) {
            const { data: dbFlow } = await supabaseAdmin
              .from("flows")
              .select("simple_config")
              .eq("id", item.flow_id)
              .maybeSingle();
            if (dbFlow?.simple_config) {
              const flowCfg = normalizeAdvancedConfig(dbFlow.simple_config as any);
              const targetArr =
                vitrineScope === "u"
                  ? flowCfg.upsell?.sequences ?? []
                  : vitrineScope === "dp"
                  ? flowCfg.downsell?.pixSequences ?? []
                  : flowCfg.downsell?.startSequences ?? [];
              const foundIdx = targetArr.findIndex((s) => s.id === seq.id);
              if (foundIdx >= 0) seqIdx = foundIdx;
            }
          }
          const vitrineRow = buildVitrineRow(vitrineScope, seqIdx, 0, validMedia.length);
          const vitrineMarkup = { inline_keyboard: [vitrineRow, ...inline_keyboard] };
          const canCaption = copyText.length <= 1024;
          if (mediaRef) {
            sendResult =
              first.kind === "video"
                ? await sendVideo(
                    bot.token,
                    item.chat_id,
                    mediaRef,
                    canCaption ? copyText : undefined,
                    canCaption ? vitrineMarkup : { inline_keyboard: [vitrineRow] },
                  )
                : await sendPhoto(
                    bot.token,
                    item.chat_id,
                    mediaRef,
                    canCaption ? copyText : undefined,
                    canCaption ? vitrineMarkup : { inline_keyboard: [vitrineRow] },
                  );
            if (!sendResult.ok || !canCaption) {
              sendResult = await sendMessage(bot.token, item.chat_id, copyText, markup);
            }
          } else {
            sendResult = await sendMessage(bot.token, item.chat_id, copyText, markup);
          }
        } else if (validMedia.length > 1) {
          await sendWelcomeMedia(
            bot.token,
            item.chat_id,
            validMedia,
            seq.mediaMode === "grouped" ? "grouped" : "separated",
          ).catch(() => undefined);
          sendResult = await sendMessage(bot.token, item.chat_id, copyText, markup);
        } else if (validMedia.length === 1) {
          const mediaItem = validMedia[0]!;
          const mediaRef =
            (mediaItem.fileId && !mediaItem.fileId.startsWith("local_") ? mediaItem.fileId : "") ||
            mediaItem.url ||
            "";
          const canCaption = copyText.length <= 1024;
          if (mediaRef) {
            sendResult =
              mediaItem.kind === "video"
                ? await sendVideo(
                    bot.token,
                    item.chat_id,
                    mediaRef,
                    canCaption ? copyText : undefined,
                    canCaption ? markup : undefined,
                  )
                : await sendPhoto(
                    bot.token,
                    item.chat_id,
                    mediaRef,
                    canCaption ? copyText : undefined,
                    canCaption ? markup : undefined,
                  );

            if (!sendResult.ok || !canCaption) {
              sendResult = await sendMessage(bot.token, item.chat_id, copyText, markup);
            }
          } else {
            sendResult = await sendMessage(bot.token, item.chat_id, copyText, markup);
          }
        } else {
          sendResult = await sendMessage(bot.token, item.chat_id, copyText, markup);
        }

        if (sendResult.ok) {
          // 6. Marca como enviado com sucesso
          await supabaseAdmin
            .from("activity_logs")
            .update({
              action: "sent",
              metadata: {
                ...item,
                status: "sent",
                sent_at: now.toISOString(),
              },
            })
            .eq("id", row.id);

          result.sent++;
          console.log(`[downsell] Disparado com sucesso: ${item.sequence_title} para chat ${item.chat_id} (Lead: ${item.lead_id}).`);

          // Registra no log de atividades para visibilidade no painel admin
          await supabaseAdmin.from("activity_logs").insert({
            user_id: row.user_id,
            entity: "downsell_execution",
            action: "downsell_sent",
            entity_id: isUuid(item.lead_id) ? item.lead_id : null,
            metadata: {
              trigger_type: item.trigger_type,
              sequence_title: item.sequence_title,
              chat_id: item.chat_id,
              bot_id: item.bot_id,
              language: lang,
              sent_at: now.toISOString(),
            },
          });
        } else {
          // Incrementa tentativas e registra erro
          const attempts = (item.attempts || 0) + 1;
          const status = attempts >= 3 ? "failed" : "pending";
          await supabaseAdmin
            .from("activity_logs")
            .update({
              action: status,
              metadata: {
                ...item,
                attempts,
                status,
                last_error: "Falha ao enviar mensagem no Telegram",
                last_attempt_at: now.toISOString(),
              },
            })
            .eq("id", row.id);

          result.errors++;
        }
      } catch (itemErr: any) {
        console.error(`[downsell-item-error] Falha ao processar item ${item.id}:`, itemErr);
        const attempts = (item.attempts || 0) + 1;
        const nextAction = attempts >= 3 ? "failed" : "pending";
        await supabaseAdmin
          .from("activity_logs")
          .update({
            action: nextAction,
            metadata: {
              ...item,
              attempts,
              status: nextAction,
              last_error: itemErr?.message || "Erro desconhecido",
              last_attempt_at: now.toISOString(),
            },
          })
          .eq("id", row.id);
        result.errors++;
      }
    }

    return result;
  } catch (error) {
    console.error("[downsell-worker-error]", error);
    return result;
  }
}

/**
 * Processa a compra de um plano pelo botão de Downsell no Telegram.
 * Gera a cobrança PIX com o valor promocional e envia o código copia e cola.
 */
export async function handleDownsellPurchase(params: {
  userId: string;
  botId: string;
  token: string;
  leadId: string;
  chatId: number;
  seqId: string;
  planId: string;
}) {
  try {
    const flow = await resolveBotFlow(params.botId);
    let simpleConfig = flow?.simple_config;
    if (!simpleConfig && flow?.id) {
      const { data: dbFlow } = await supabaseAdmin
        .from("flows")
        .select("simple_config")
        .eq("id", flow.id)
        .maybeSingle();
      simpleConfig = dbFlow?.simple_config;
    }

    const cfg = normalizeAdvancedConfig(simpleConfig as any);
    const allSeqs = [
      ...(cfg.downsell?.startSequences ?? []),
      ...(cfg.downsell?.pixSequences ?? []),
      ...(cfg.downsell?.sequences ?? []),
    ];

    const seq = allSeqs.find((s) => s.id === params.seqId);
    let plan = seq?.plans?.find((p) => p.id === params.planId) || seq?.plans?.[0];

    if (!plan) {
      const flowPlan =
        cfg.plans?.items?.find((p) => p.id === params.planId) || cfg.plans?.items?.[0];
      if (flowPlan) {
        const orig = Number(flowPlan.price) || 9.9;
        plan = {
          id: flowPlan.id,
          name: flowPlan.name,
          duration: flowPlan.duration || "Acesso Vitalício",
          originalPrice: orig,
          discountPrice: seq ? applySequenceDiscount(orig, seq) : orig,
        };
      } else {
        plan = {
          id: params.planId,
          name: "Oferta Especial Downsell",
          originalPrice: 9.9,
          discountPrice: 7.9,
          duration: "Acesso Vitalício",
        };
      }
    }

    const brlAmount = Number(plan.discountPrice || plan.originalPrice || 7.9);
    const amountCents = Math.max(100, Math.round(brlAmount * 100));
    const customDelivery =
      seq?.deliveryDestination?.trim() || cfg.downsell?.deliveryDestination?.trim() || "";

    // Respeita o idioma do lead: se Inglês, gera Checkout Internacional (USD/EUR/GBP) em vez de PIX brasileiro
    const prefs = await getLeadPreferences(params.leadId, params.chatId);
    if (prefs.language === "en") {
      const intlCurr: "USD" | "EUR" | "GBP" =
        prefs.currency === "EUR" || prefs.currency === "GBP" ? prefs.currency : "USD";
      const { orderId } = await sendCustomInternationalOfferCheckout({
        userId: params.userId,
        botId: params.botId,
        token: params.token,
        leadId: params.leadId,
        chatId: params.chatId,
        flowId: flow?.id || null,
        productName: plan.name,
        description: `Downsell · ${plan.name}`,
        successMessage: customDelivery
          ? `Payment confirmed! Access your VIP content here:\n\n${customDelivery}`
          : "Payment confirmed! Your special access has been unlocked!",
        amountBrl: brlAmount,
        currency: intlCurr,
        duration: plan.duration || "Lifetime Access",
      });
      await schedulePixDownsells({
        userId: params.userId,
        botId: params.botId,
        leadId: params.leadId,
        chatId: params.chatId,
        orderId,
        flowId: flow?.id,
      });
      return;
    }

    const { createPixCharge } = await import("@/lib/finance.server");
    const charge = await createPixCharge({
      userId: params.userId,
      botId: params.botId,
      leadId: params.leadId,
      amountCents,
      description: `Downsell · ${plan.name} (${plan.duration || "Acesso Imediato"})`,
      productName: plan.name,
      successMessage: customDelivery
        ? `Pagamento confirmado! Acesse seu conteúdo aqui:\n\n${customDelivery}`
        : "Pagamento confirmado! Seu acesso promocional foi liberado com sucesso!",
      expiresAt: new Date(Date.now() + 30 * 60000).toISOString(),
      idempotencyKey: `downsell:${params.seqId}:${plan.id}:${params.leadId}`,
      flowId: flow?.id || null,
    });

    const priceFormatted = (amountCents / 100).toFixed(2).replace(".", ",");
    await sendPixPaymentMessages({
      token: params.token,
      chatId: params.chatId,
      chargeId: charge.id,
      title: `OFERTA ESPECIAL: ${plan.name}`,
      priceFormatted,
      pixCode: charge.pix_code,
      showBackToPlans: true,
      footerText: "Assim que o PIX for confirmado, seu acesso é liberado instantaneamente!",
    });

    // Agenda o downsell de PIX pendente para esta cobrança
    await schedulePixDownsells({
      userId: params.userId,
      botId: params.botId,
      leadId: params.leadId,
      chatId: params.chatId,
      orderId: charge.id,
      flowId: flow?.id,
    });
  } catch (error) {
    console.error("[downsell-purchase-error]", error);
    await sendMessage(
      params.token,
      params.chatId,
      "Não foi possível gerar a cobrança da oferta no momento. Por favor tente novamente em alguns instantes."
    );
  }
}

/**
 * Processa a compra de um plano pelo botão de Upsell no Telegram.
 * Gera a cobrança PIX com entrega específica do Upsell (deliveryMessage + deliveryDestination).
 */
export async function handleUpsellPurchase(params: {
  userId: string;
  botId: string;
  token: string;
  leadId: string;
  chatId: number;
  seqId: string;
  planId: string;
}) {
  try {
    const flow = await resolveBotFlow(params.botId);
    let simpleConfig = flow?.simple_config;
    if (!simpleConfig && flow?.id) {
      const { data: dbFlow } = await supabaseAdmin
        .from("flows")
        .select("simple_config")
        .eq("id", flow.id)
        .maybeSingle();
      simpleConfig = dbFlow?.simple_config;
    }

    const cfg = normalizeAdvancedConfig(simpleConfig as any);
    const seq = (cfg.upsell?.sequences ?? []).find((s) => s.id === params.seqId);
    let plan = seq?.plans?.find((p) => p.id === params.planId) || seq?.plans?.[0];

    if (!plan) {
      const flowPlan =
        cfg.plans?.items?.find((p) => p.id === params.planId) || cfg.plans?.items?.[0];
      if (flowPlan) {
        const orig = Number(flowPlan.price) || 19.9;
        plan = {
          id: flowPlan.id,
          name: flowPlan.name,
          duration: flowPlan.duration || "Acesso Vitalício",
          originalPrice: orig,
          discountPrice: seq ? applySequenceDiscount(orig, seq) : orig,
        };
      } else {
        plan = {
          id: params.planId,
          name: "Oferta VIP Upsell",
          originalPrice: 29.9,
          discountPrice: 19.9,
          duration: "Acesso Vitalício",
        };
      }
    }

    const brlAmount = Number(plan.discountPrice || plan.originalPrice || 19.9);
    const amountCents = Math.max(100, Math.round(brlAmount * 100));
    const upsellDest =
      seq?.deliveryDestination?.trim() || cfg.upsell?.deliveryDestination?.trim() || "";
    const upsellMsgRaw =
      seq?.deliveryMessage?.trim() ||
      cfg.upsell?.deliveryMessage?.trim() ||
      "Parabéns! Seu acesso VIP de Upsell foi liberado!";
    const upsellDeliveryMsg = upsellMsgRaw.includes("{link}")
      ? upsellMsgRaw.replace(/\{link\}/gi, upsellDest)
      : upsellDest
      ? `${upsellMsgRaw}\n\n${upsellDest}`
      : upsellMsgRaw;

    // Respeita o idioma do lead: se Inglês, gera Checkout Internacional (USD/EUR/GBP)
    const prefs = await getLeadPreferences(params.leadId, params.chatId);
    if (prefs.language === "en") {
      const intlCurr: "USD" | "EUR" | "GBP" =
        prefs.currency === "EUR" || prefs.currency === "GBP" ? prefs.currency : "USD";
      const enDelivery = await translateToEnglish(upsellDeliveryMsg);
      await sendCustomInternationalOfferCheckout({
        userId: params.userId,
        botId: params.botId,
        token: params.token,
        leadId: params.leadId,
        chatId: params.chatId,
        flowId: flow?.id || null,
        productName: `Upsell: ${plan.name}`,
        description: `Upsell · ${plan.name}`,
        successMessage: enDelivery,
        amountBrl: brlAmount,
        currency: intlCurr,
        duration: plan.duration || "Lifetime Access",
      });
      return;
    }

    const { createPixCharge } = await import("@/lib/finance.server");
    const charge = await createPixCharge({
      userId: params.userId,
      botId: params.botId,
      leadId: params.leadId,
      amountCents,
      description: `Upsell · ${plan.name} (${plan.duration || "Acesso Imediato"})`,
      productName: `Upsell: ${plan.name}`,
      successMessage: upsellDeliveryMsg,
      expiresAt: new Date(Date.now() + 30 * 60000).toISOString(),
      idempotencyKey: `upsell:${params.seqId}:${plan.id}:${params.leadId}`,
      flowId: flow?.id || null,
    });

    const priceFormatted = (amountCents / 100).toFixed(2).replace(".", ",");
    await sendPixPaymentMessages({
      token: params.token,
      chatId: params.chatId,
      chargeId: charge.id,
      title: `UPSELL VIP: ${plan.name}`,
      priceFormatted,
      pixCode: charge.pix_code,
      showBackToPlans: false,
      footerText: "Assim que o PIX for confirmado, seu conteúdo extra de Upsell é liberado na hora!",
    });
  } catch (error) {
    console.error("[upsell-purchase-error]", error);
    await sendMessage(
      params.token,
      params.chatId,
      "Não foi possível gerar o PIX do Upsell no momento. Tente novamente em instantes."
    );
  }
}
