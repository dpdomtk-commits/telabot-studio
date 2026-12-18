import { createFileRoute } from "@tanstack/react-router";

type CheckoutInput = {
  plan_name?: string;
  price?: string | number;
  currency?: string;
  lead_id?: string;
  bot_id?: string;
  plan_id?: string;
  whop_plan_id?: string;
  payment_id?: string;
  bot_user?: string;
  mode?: string;
  price_id?: string;
  provider?: string;
  origin?: string;
};

async function buildHostedInternationalSession(input: CheckoutInput) {
  const [{ resolveWhopCredentials, createWhopCheckoutSession }, { createNativeStripeCheckoutSession }] =
    await Promise.all([
      import("@/lib/payments/whop.server"),
      import("@/lib/stripe.server"),
    ]);

  const planName = input.plan_name || "VIP Access";
  const currency = (input.currency || "USD").toUpperCase();
  const parsedPrice = Number(input.price || "29.90");
  const amountCents =
    Number.isFinite(parsedPrice) && parsedPrice > 0 ? Math.round(parsedPrice * 100) : 2990;
  const mode: "payment" | "subscription" =
    input.mode === "subscription" ? "subscription" : "payment";

  let userId: string | undefined;
  let paymentId = input.payment_id;
  let botUsername = input.bot_user ? input.bot_user.replace("@", "") : "";

  if (input.bot_id) {
    try {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      const { data: bot } = await supabaseAdmin
        .from("bots")
        .select("id, user_id, telegram_username")
        .eq("id", input.bot_id)
        .maybeSingle();

      if (bot?.user_id) {
        userId = bot.user_id;
        if (!botUsername && bot.telegram_username) {
          botUsername = bot.telegram_username.replace("@", "");
        }
      }
    } catch (botLookupErr) {
      console.warn("[intl-checkout-bot-lookup-warning]", botLookupErr);
    }
  }

  const whopCreds =
    input.provider !== "stripe" ? await resolveWhopCredentials(userId).catch(() => null) : null;
  const chosenProvider: "whop" | "stripe" = whopCreds ? "whop" : "stripe";

  if (
    userId &&
    input.bot_id &&
    (!paymentId || paymentId.startsWith("stripe-") || paymentId.startsWith("whop-")) &&
    input.lead_id
  ) {
    try {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      const { data: pendingPayment } = await supabaseAdmin
        .from("payments")
        .insert({
          user_id: userId,
          bot_id: input.bot_id,
          lead_id: input.lead_id,
          amount_cents: amountCents,
          status: "pending",
          provider: chosenProvider,
          product_name: planName,
          currency,
        })
        .select("id")
        .maybeSingle();

      if (pendingPayment?.id) {
        paymentId = pendingPayment.id;
        // Garante notificação + Web Push imediato para vendas internacionais criadas pela rota de checkout
        try {
          const [{ notify, logActivity }, { formatAmountWithCurrency }] = await Promise.all([
            import("@/lib/telegram.server"),
            import("@/lib/finance.server"),
          ]);
          const formatted = formatAmountWithCurrency(amountCents, currency);
          await Promise.allSettled([
            notify(
              userId,
              "info",
              `🛒 Pedido Internacional (${currency}) Gerado`,
              `Novo pedido de ${formatted} aguardando pagamento (${planName}).`,
              "payment",
              paymentId,
            ),
            logActivity(
              userId,
              "pagamento",
              `Pedido Internacional (${currency}) gerado · ${planName} (${formatted})`,
              paymentId,
              { plan_name: planName, amount_cents: amountCents, currency },
            ),
          ]);
        } catch {}
      }
    } catch (initErr) {
      console.warn("[intl-init-payment-warning]", initErr);
    }
  }

  const domain = (
    process.env.DOMAIN ||
    process.env.PUBLIC_SITE_URL ||
    input.origin ||
    "https://www.botcashx.online"
  ).replace(/\/+$/, "");

  const successParams = new URLSearchParams({
    success: "true",
    plan_name: planName,
    price: (amountCents / 100).toFixed(2),
    currency,
  });
  if (paymentId) successParams.set("payment_id", paymentId);
  if (botUsername) successParams.set("bot_user", botUsername);

  const metadata: Record<string, string> = {
    plan_name: planName,
    currency,
  };
  if (userId) metadata.user_id = userId;
  if (input.bot_id) metadata.bot_id = input.bot_id;
  if (input.lead_id) metadata.lead_id = input.lead_id;
  if (input.plan_id) metadata.plan_id = input.plan_id;
  if (paymentId) metadata.payment_id = paymentId;

  // 1. Whop (gateway internacional principal)
  if (chosenProvider === "whop" && whopCreds) {
    const whopRedirectUrl = `${domain}/checkout?${successParams.toString()}`;
    const whopSession = await createWhopCheckoutSession({
      userId,
      mode,
      currency,
      unitAmountCents: amountCents,
      productName: planName,
      productDescription: `VIP Access ${planName}`,
      whopPlanId: input.whop_plan_id || undefined,
      redirectUrl: whopRedirectUrl,
      metadata,
    });
    return { ...whopSession, provider: "whop" as const };
  }

  // 2. Fallback Stripe caso Whop não esteja configurada
  const successUrl = `${domain}/checkout?${successParams.toString()}&session_id={CHECKOUT_SESSION_ID}`;
  const cancelUrl = botUsername
    ? `https://t.me/${botUsername}`
    : `${domain}/checkout?cancelled=true`;

  const stripeSession = await createNativeStripeCheckoutSession({
    userId,
    mode,
    currency,
    unitAmountCents: amountCents,
    productName: planName,
    productDescription: `Acesso VIP ${planName}`,
    priceId: input.price_id || undefined,
    successUrl,
    cancelUrl,
    clientReferenceId: paymentId,
    metadata,
  });
  return { ...stripeSession, provider: "stripe" as const };
}

export const Route = createFileRoute("/api/create-checkout-session")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        try {
          const url = new URL(request.url);
          const sp = url.searchParams;
          const session = await buildHostedInternationalSession({
            plan_name: sp.get("plan_name") || undefined,
            price: sp.get("price") || undefined,
            currency: sp.get("currency") || undefined,
            lead_id: sp.get("lead_id") || undefined,
            bot_id: sp.get("bot_id") || undefined,
            plan_id: sp.get("plan_id") || undefined,
            whop_plan_id: sp.get("whop_plan_id") || undefined,
            payment_id: sp.get("payment_id") || undefined,
            bot_user: sp.get("bot_user") || undefined,
            mode: sp.get("mode") || undefined,
            price_id: sp.get("price_id") || undefined,
            provider: sp.get("provider") || undefined,
            origin: url.origin,
          });
          return Response.redirect(session.url, 302);
        } catch (error: any) {
          console.error("[intl-checkout-session-get-error]", error);
          return Response.json(
            { error: "Não foi possível iniciar o checkout CashX no momento." },
            { status: 500 },
          );
        }
      },
      POST: async ({ request }) => {
        try {
          const url = new URL(request.url);
          const body = (await request.json().catch(() => ({}))) as Record<string, any>;
          const meta = body?.metadata || {};

          const session = await buildHostedInternationalSession({
            plan_name: body?.plan_name || meta?.plan_name,
            price: body?.price,
            currency: body?.currency || meta?.currency,
            lead_id: body?.lead_id || meta?.lead_id,
            bot_id: body?.bot_id || meta?.bot_id,
            plan_id: body?.plan_id || meta?.plan_id,
            whop_plan_id: body?.whop_plan_id || meta?.whop_plan_id,
            payment_id: body?.payment_id || meta?.payment_id,
            bot_user: body?.bot_user,
            mode: body?.mode,
            price_id: body?.price_id,
            provider: body?.provider,
            origin: url.origin,
          });

          return Response.json({ url: session.url, id: session.id });
        } catch (error: any) {
          console.error("[intl-checkout-session-post-error]", error);
          return Response.json(
            { error: "Não foi possível iniciar o checkout CashX no momento." },
            { status: 500 },
          );
        }
      },
    },
  },
});
