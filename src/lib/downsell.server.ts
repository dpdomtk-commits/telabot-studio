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
import {
  formatCurrencyPrice,
  isLegacyDefaultPixDownsell,
  normalizeAdvancedConfig,
  type SequenceStep,
} from "@/lib/flow-advanced";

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

    let scheduledCount = 0;
    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    for (const seq of activeSequences) {
      const delayMs = computeDelayMs(seq);
      const scheduledFor = new Date(now + delayMs).toISOString();
      const dedupKey = `start:${params.botId}:${params.chatId}:${seq.id}`;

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
        created_at: nowIso,
      };

      // Se já houver agendamento pendente para este /start, reinicia a contagem a partir do novo /start
      const { data: existing } = await supabaseAdmin
        .from("activity_logs")
        .select("id")
        .eq("entity", "scheduled_downsell")
        .eq("action", "pending")
        .eq("metadata->>dedup_key", dedupKey)
        .limit(1)
        .maybeSingle();

      if (existing?.id) {
        const { error: updErr } = await supabaseAdmin
          .from("activity_logs")
          .update({
            entity_id: isUuid(params.leadId) ? params.leadId : null,
            metadata: payload as unknown as Record<string, unknown>,
          })
          .eq("id", existing.id);
        if (!updErr) scheduledCount++;
        continue;
      }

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
    // Downsell de PIX só deve ser agendado para leads em português e pagamento PIX (BRL)
    const prefs = await getLeadPreferences(params.leadId, params.chatId);
    if (prefs.language === "en" || (prefs.currency && prefs.currency !== "BRL")) {
      return 0;
    }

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
    const activeSequences = sequences.filter((s) => s.enabled && !isLegacyDefaultPixDownsell(s));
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
    const queries: Array<PromiseLike<{ data: any[] | null }>> = [];
    if (params.leadId) {
      queries.push(
        supabaseAdmin
          .from("activity_logs")
          .select("id,metadata")
          .eq("entity", "scheduled_downsell")
          .eq("action", "pending")
          .filter("metadata->>lead_id", "eq", params.leadId)
          .limit(200),
      );
    }
    if (params.orderId) {
      queries.push(
        supabaseAdmin
          .from("activity_logs")
          .select("id,metadata")
          .eq("entity", "scheduled_downsell")
          .eq("action", "pending")
          .filter("metadata->>order_id", "eq", params.orderId)
          .limit(200),
      );
    }
    if (queries.length === 0) return 0;

    const results = await Promise.all(queries);
    const seenIds = new Set<string>();
    const pendingRows: Array<{ id: string; metadata: any }> = [];
    for (const r of results) {
      for (const row of r.data ?? []) {
        if (!seenIds.has(row.id)) {
          seenIds.add(row.id);
          pendingRows.push(row);
        }
      }
    }
    if (pendingRows.length === 0) return 0;

    let cancelledCount = 0;
    const nowIso = new Date().toISOString();

    await Promise.allSettled(
      pendingRows.map(async (row) => {
        const meta = (row.metadata as unknown as DownsellItem) || {};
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
      }),
    );

    if (cancelledCount > 0) {
      console.log(`[downsell] ${cancelledCount} downsell(s) cancelado(s) para lead ${params.leadId || params.orderId}.`);
    }

    return cancelledCount;
  } catch (error) {
    console.error("[downsell-cancel-error]", error);
    return 0;
  }
}

/**
 * WORKER / CRON: Processa e dispara os downsells e upsells com status = 'pending'
 * e scheduled_for <= NOW(), respeitando o idioma/moeda do lead e cancelando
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
  const nowIso = now.toISOString();

  try {
    // Failsafe baseado em claimed_at (NUNCA created_at) para destravar registros presos >10min em 'processing'
    const tenMinAgo = new Date(now.getTime() - 10 * 60 * 1000).toISOString();
    await supabaseAdmin
      .from("activity_logs")
      .update({ action: "pending" })
      .in("entity", ["scheduled_downsell", "scheduled_upsell"])
      .eq("action", "processing")
      .filter("metadata->>claimed_at", "lt", tenMinAgo);

    // Filtra diretamente no SQL apenas itens vencidos (scheduled_for <= nowIso) — elimina starvation!
    const { data: pendingRows, error } = await supabaseAdmin
      .from("activity_logs")
      .select("id,user_id,entity,metadata")
      .in("entity", ["scheduled_downsell", "scheduled_upsell"])
      .eq("action", "pending")
      .filter("metadata->>scheduled_for", "lte", nowIso)
      .order("created_at", { ascending: true })
      .limit(30);

    if (error || !pendingRows || pendingRows.length === 0) {
      return result;
    }

    // Batch-load de bots e flows para eliminar N+1 em picos de tráfego
    const uniqueBotIds = Array.from(
      new Set(
        pendingRows
          .map((r) => ((r.metadata as any)?.bot_id ? String((r.metadata as any).bot_id) : ""))
          .filter(Boolean),
      ),
    );
    const uniqueFlowIds = Array.from(
      new Set(
        pendingRows
          .map((r) => ((r.metadata as any)?.flow_id ? String((r.metadata as any).flow_id) : ""))
          .filter(Boolean),
      ),
    );

    const [botsRes, flowsRes] = await Promise.all([
      uniqueBotIds.length > 0
        ? supabaseAdmin.from("bots").select("id,token,status").in("id", uniqueBotIds)
        : Promise.resolve({ data: [] as any[] }),
      uniqueFlowIds.length > 0
        ? supabaseAdmin.from("flows").select("id,simple_config").in("id", uniqueFlowIds)
        : Promise.resolve({ data: [] as any[] }),
    ]);

    const botMap = new Map<string, { id: string; token: string; status: string }>(
      (botsRes.data ?? []).map((b: any) => [b.id, b]),
    );
    const flowMap = new Map<string, any>((flowsRes.data ?? []).map((f: any) => [f.id, f]));

    for (const row of pendingRows) {
      const item = (row.metadata as unknown as DownsellItem) || {};
      if (!item.scheduled_for) continue;

      const scheduledTime = new Date(item.scheduled_for);
      if (scheduledTime > now) continue;

      // Trava atômica (claim) para garantir concorrência segura e evitar duplicidade de disparos
      const { data: claimed } = await supabaseAdmin
        .from("activity_logs")
        .update({
          action: "processing",
          metadata: {
            ...item,
            status: "processing",
            claimed_at: nowIso,
          },
        })
        .eq("id", row.id)
        .eq("action", "pending")
        .select("id");

      if (!claimed || claimed.length === 0) {
        continue;
      }

      result.processed++;

      try {
        const isUpsell = row.entity === "scheduled_upsell" || item.trigger_type === "upsell";

        // 1. Para Downsells: se o lead pagou APÓS o /start ou geração do PIX que agendou este downsell, cancela (Upsells NÃO cancelam!)
        if (!isUpsell && isUuid(item.lead_id)) {
          let paidQuery = supabaseAdmin
            .from("payments")
            .select("id")
            .eq("lead_id", item.lead_id)
            .eq("status", "approved");
          if (item.created_at) {
            paidQuery = paidQuery.gte("paid_at", item.created_at);
          }
          const { data: paid } = await paidQuery.limit(1).maybeSingle();

          if (paid) {
            await supabaseAdmin
              .from("activity_logs")
              .update({
                action: "cancelled",
                metadata: {
                  ...item,
                  status: "cancelled",
                  cancelled_at: nowIso,
                  cancellation_reason: "lead_already_paid",
                },
              })
              .eq("id", row.id);

            result.cancelled++;
            continue;
          }
        }

        // 2. Busca o bot do mapa pré-carregado
        const bot = botMap.get(item.bot_id);
        if (!bot || !bot.token || bot.status === "paused" || bot.status === "inactive") {
          await supabaseAdmin
            .from("activity_logs")
            .update({
              action: "cancelled",
              metadata: {
                ...item,
                status: "cancelled",
                cancelled_at: nowIso,
                cancellation_reason: "bot_unavailable_or_paused",
              },
            })
            .eq("id", row.id);
          result.cancelled++;
          continue;
        }

        // 3. Respeita o idioma e moeda escolhidos pelo lead
        const prefs = await getLeadPreferences(item.lead_id, item.chat_id);
        const lang: "pt" | "en" = prefs.language === "en" ? "en" : "pt";
        const intlCurrency: "USD" | "EUR" | "GBP" =
          prefs.currency === "EUR" || prefs.currency === "GBP" ? prefs.currency : "USD";

        // Downsell de PIX NÃO deve aparecer para leads em inglês ou pagamentos fora do PIX (USD/EUR/GBP)
        if (item.trigger_type === "pix") {
          let isNonPixOrder = false;
          if (item.order_id && isUuid(item.order_id)) {
            const { data: ord } = await supabaseAdmin
              .from("payments")
              .select("currency, method")
              .eq("id", item.order_id)
              .maybeSingle();
            const ordCurr = String((ord as any)?.currency || "").toUpperCase();
            const ordMethod = String((ord as any)?.method || "").toLowerCase();
            if (ord && ((ordCurr && ordCurr !== "BRL") || (ordMethod && ordMethod !== "pix"))) {
              isNonPixOrder = true;
            }
          }
          if (lang === "en" || (prefs.currency && prefs.currency !== "BRL") || isNonPixOrder) {
            await supabaseAdmin
              .from("activity_logs")
              .update({
                action: "cancelled",
                metadata: {
                  ...item,
                  status: "cancelled",
                  cancelled_at: nowIso,
                  cancellation_reason: "pix_downsell_only_pt_brl",
                },
              })
              .eq("id", row.id);
            result.cancelled++;
            continue;
          }
        }

        const seq = item.sequence;
        if (!seq || isLegacyDefaultPixDownsell(seq)) {
          await supabaseAdmin
            .from("activity_logs")
            .update({
              action: "cancelled",
              metadata: {
                ...item,
                status: "cancelled",
                cancelled_at: nowIso,
                cancellation_reason: !seq ? "missing_sequence" : "legacy_default_pix_disabled",
              },
            })
            .eq("id", row.id);
          result.cancelled++;
          continue;
        }

        // Respeita filtro targetBots se configurado para bots específicos (ignora quando contém "all")
        const targetBots = (seq as any).targetBots as string[] | undefined;
        if (
          Array.isArray(targetBots) &&
          targetBots.length > 0 &&
          !targetBots.includes("all") &&
          !targetBots.includes(item.bot_id)
        ) {
          await supabaseAdmin
            .from("activity_logs")
            .update({
              action: "cancelled",
              metadata: { ...item, status: "cancelled", cancelled_at: nowIso, cancellation_reason: "bot_not_targeted" },
            })
            .eq("id", row.id);
          result.cancelled++;
          continue;
        }

        // 4. Monta a copy no idioma escolhido pelo lead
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

        const dbFlow = item.flow_id ? flowMap.get(item.flow_id) : null;
        const flowCfg = dbFlow?.simple_config ? normalizeAdvancedConfig(dbFlow.simple_config as any) : null;

        let offerPlans = Array.isArray(seq.plans) && seq.plans.length > 0 ? seq.plans : [];
        if (offerPlans.length === 0 && flowCfg) {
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

        const inline_keyboard: Array<Array<{ text: string; callback_data?: string; url?: string; style?: string }>> = [];
        const cbPrefix = isUpsell ? "upsell_pay" : "downsell_pay";
        const rawBtnColor = String((seq as any)?.buttonColor ?? "green");
        const seqBtnStyle =
          rawBtnColor === "green"
            ? "success"
            : rawBtnColor === "red"
              ? "danger"
              : rawBtnColor === "blue" || rawBtnColor === "gold" || rawBtnColor === "purple"
                ? "primary"
                : undefined;

        const preparedOfferPlans = offerPlans
          .map((plan) => {
            const brlPrice = Number(plan.discountPrice || plan.originalPrice || 0);
            const flowPlanMatch = flowCfg?.plans?.items?.find((fp) => fp.id === plan.id);
            let customIntl: number | undefined;
            if (lang === "en" && flowPlanMatch) {
              const baseCustom =
                intlCurrency === "USD"
                  ? flowPlanMatch.priceUsd
                  : intlCurrency === "EUR"
                    ? flowPlanMatch.priceEur
                    : flowPlanMatch.priceGbp;
              if (typeof baseCustom === "number" && baseCustom > 0) {
                const origBrl = Number(plan.originalPrice || flowPlanMatch.price || brlPrice);
                const ratio = origBrl > 0 && brlPrice > 0 ? Math.min(1, brlPrice / origBrl) : 1;
                customIntl = Number((baseCustom * ratio).toFixed(2));
              }
            }
            const conv = lang === "en" ? formatCurrencyPrice(brlPrice, intlCurrency, customIntl) : null;
            const sortPrice = conv ? conv.amount : brlPrice;
            const btnLabel = conv
              ? `🔥 ${plan.name} — ${conv.formatted}`
              : `🔥 ${plan.name} por R$ ${brlPrice.toFixed(2).replace(".", ",")}`;
            return {
              plan,
              sortPrice,
              btnLabel,
              cbData: `${cbPrefix}:${seq.id}:${plan.id}`.slice(0, 64),
            };
          })
          .sort((a, b) => a.sortPrice - b.sortPrice);

        for (const entry of preparedOfferPlans) {
          const flowPlanForColor = flowCfg?.plans?.items?.find(
            (fp) => fp.id === entry.plan.id || fp.name === entry.plan.name,
          );
          const itemColor = String(
            (entry.plan as any)?.buttonColor || flowPlanForColor?.buttonColor || rawBtnColor || "green",
          );
          const itemStyle =
            itemColor === "green"
              ? "success"
              : itemColor === "red"
                ? "danger"
                : itemColor === "blue" || itemColor === "gold" || itemColor === "purple"
                  ? "primary"
                  : undefined;
          inline_keyboard.push([
            {
              text: entry.btnLabel,
              callback_data: entry.cbData,
              ...(itemStyle ? { style: itemStyle } : {}),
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
      const flowPlanMatch = cfg.plans?.items?.find((fp) => fp.id === plan.id);
      let customIntlAmount: number | undefined;
      if (flowPlanMatch) {
        const baseCustom =
          intlCurr === "USD"
            ? flowPlanMatch.priceUsd
            : intlCurr === "EUR"
              ? flowPlanMatch.priceEur
              : flowPlanMatch.priceGbp;
        if (typeof baseCustom === "number" && baseCustom > 0) {
          const origBrl = Number(plan.originalPrice || flowPlanMatch.price || brlAmount);
          const ratio = origBrl > 0 && brlAmount > 0 ? Math.min(1, brlAmount / origBrl) : 1;
          customIntlAmount = Number((baseCustom * ratio).toFixed(2));
        }
      }
      await sendCustomInternationalOfferCheckout({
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
        customAmount: customIntlAmount,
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
  } catch (error) {
    console.error("[downsell-purchase-error]", error);
    const prefs = await getLeadPreferences(params.leadId, params.chatId).catch(() => ({ language: "pt" }));
    await sendMessage(
      params.token,
      params.chatId,
      prefs.language === "en"
        ? "Unable to generate the offer checkout right now. Please try again in a moment."
        : "Não foi possível gerar a cobrança da oferta no momento. Por favor tente novamente em alguns instantes."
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

    // Respeita o idioma do lead: se Inglês, usa textos configurados em EN (com fallback automático) e Checkout Internacional
    const prefs = await getLeadPreferences(params.leadId, params.chatId);
    if (prefs.language === "en") {
      const intlCurr: "USD" | "EUR" | "GBP" =
        prefs.currency === "EUR" || prefs.currency === "GBP" ? prefs.currency : "USD";
      const enDest =
        seq?.deliveryDestinationEn?.trim() ||
        cfg.upsell?.deliveryDestinationEn?.trim() ||
        upsellDest;
      const enMsgConfigured =
        seq?.deliveryMessageEn?.trim() || cfg.upsell?.deliveryMessageEn?.trim() || "";
      const enDelivery = enMsgConfigured
        ? enMsgConfigured.includes("{link}")
          ? enMsgConfigured.replace(/\{link\}/gi, enDest)
          : enDest
          ? `${enMsgConfigured}\n\n${enDest}`
          : enMsgConfigured
        : await translateToEnglish(upsellDeliveryMsg);

      const flowPlanMatch = cfg.plans?.items?.find((fp) => fp.id === plan.id);
      let customIntlAmount: number | undefined;
      if (flowPlanMatch) {
        const baseCustom =
          intlCurr === "USD"
            ? flowPlanMatch.priceUsd
            : intlCurr === "EUR"
            ? flowPlanMatch.priceEur
            : flowPlanMatch.priceGbp;
        if (typeof baseCustom === "number" && baseCustom > 0) {
          const origBrl = Number(plan.originalPrice || flowPlanMatch.price || brlAmount);
          const ratio = origBrl > 0 && brlAmount > 0 ? Math.min(1, brlAmount / origBrl) : 1;
          customIntlAmount = Number((baseCustom * ratio).toFixed(2));
        }
      }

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
        customAmount: customIntlAmount,
        currency: intlCurr,
        duration: plan.duration || "Lifetime Access",
      });
      return;
    }

    if (cfg.payments?.testGatewayEnabled === true) {
      const { deliverForPayment } = await import("@/lib/telegram.server");
      const nowIso = new Date().toISOString();
      const { data: testPayment } = await supabaseAdmin
        .from("payments")
        .insert({
          user_id: params.userId,
          bot_id: params.botId,
          lead_id: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(params.leadId)
            ? params.leadId
            : null,
          flow_id: flow?.id || null,
          amount_cents: 0,
          fee_cents: 0,
          net_cents: 0,
          currency: "BRL",
          provider: "test_gateway",
          status: "approved",
          paid_at: nowIso,
          description: `Upsell · ${plan.name} [${params.seqId}]`,
          product_name: `Upsell: ${plan.name}`,
          success_message: upsellDeliveryMsg,
        } as never)
        .select("id")
        .maybeSingle();

      await sendMessage(
        params.token,
        params.chatId,
        `🧪 <b>[GATEWAY TESTE]</b> Upsell <b>${plan.name}</b> (R$ ${(amountCents / 100).toFixed(2).replace(".", ",")}) aprovado automaticamente!`,
      );
      if (testPayment?.id) {
        await deliverForPayment(testPayment.id);
      }
      return;
    }

    const { createPixCharge } = await import("@/lib/finance.server");
    const charge = await createPixCharge({
      userId: params.userId,
      botId: params.botId,
      leadId: params.leadId,
      amountCents,
      description: `Upsell · ${plan.name} (${plan.duration || "Acesso Imediato"}) [${params.seqId}]`,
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
