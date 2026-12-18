import { createFileRoute } from "@tanstack/react-router";

/**
 * Webhook internacional (https://www.botcashx.online/api/public/webhooks/whop).
 * Valida assinatura Standard Webhooks, garante idempotência e libera acesso VIP no Telegram.
 */
export const Route = createFileRoute("/api/public/webhooks/whop")({
  server: {
    handlers: {
      GET: async () => {
        return Response.json({ ok: true, status: "ready" });
      },
      POST: async ({ request }) => {
        try {
          const [
            { approvePayment },
            { supabaseAdmin },
            { resolveWhopCredentials, verifyWhopWebhookSignature },
          ] = await Promise.all([
            import("@/lib/finance.server"),
            import("@/integrations/supabase/client.server"),
            import("@/lib/payments/whop.server"),
          ]);

          const raw = await request.text();
          let body: any = {};
          try {
            body = JSON.parse(raw);
          } catch {
            return new Response("Invalid JSON", { status: 400 });
          }

          const eventType = String(body?.type || body?.action || body?.event || "").toLowerCase();
          const data = body?.data || body || {};
          const metadata =
            data?.metadata ||
            data?.checkout_configuration?.metadata ||
            body?.metadata ||
            {};

          // Validação obrigatória da assinatura quando o segredo estiver configurado
          let webhookSecret = (process.env.WHOP_WEBHOOK_SECRET || "").trim();
          const metaUserId = typeof metadata?.user_id === "string" ? metadata.user_id : undefined;
          if (!webhookSecret && metaUserId) {
            const creds = await resolveWhopCredentials(metaUserId);
            if (creds?.webhookSecret) webhookSecret = creds.webhookSecret;
          }

          if (webhookSecret) {
            const hasSig = Boolean(request.headers.get("webhook-signature"));
            const valid = hasSig && verifyWhopWebhookSignature(raw, request.headers, webhookSecret);
            if (!valid) {
              console.warn("[intl-webhook-invalid-signature]", { eventType, id: body?.id, hasSig });
              return Response.json({ ok: false, error: "Invalid signature" }, { status: 401 });
            }
          }

          const externalId = String(
            data?.id ||
              data?.payment_id ||
              data?.checkout_configuration_id ||
              body?.id ||
              "",
          );
          const status = String(data?.status || "").toLowerCase();
          const substatus = String(data?.substatus || "").toLowerCase();

          // Idempotência real em webhook_events
          if (externalId) {
            const { error: dedupeErr } = await supabaseAdmin.from("webhook_events").insert({
              provider: "whop",
              event_id: `${externalId}_${eventType || status || "event"}`,
              event_type: eventType || status || "payment.succeeded",
              payload: body as never,
            });
            if (dedupeErr?.code === "23505") {
              return Response.json({ ok: true, duplicate: true });
            }
          }

          const isPaid =
            eventType === "payment.succeeded" ||
            eventType === "payment_succeeded" ||
            eventType === "checkout.completed" ||
            eventType === "membership.activated" ||
            eventType === "membership.went_valid" ||
            eventType === "membership_went_valid" ||
            status === "paid" ||
            substatus === "succeeded";

          if (isPaid) {
            let paymentId: string | undefined =
              typeof metadata?.payment_id === "string" && metadata.payment_id
                ? metadata.payment_id
                : typeof metadata?.order_id === "string" && metadata.order_id
                  ? metadata.order_id
                  : undefined;

            let leadId: string | undefined =
              typeof metadata?.lead_id === "string" && metadata.lead_id
                ? metadata.lead_id
                : undefined;

            if (!paymentId && externalId) {
              const { data: byExt } = await supabaseAdmin
                .from("payments")
                .select("id,lead_id")
                .eq("external_id", externalId)
                .maybeSingle();
              if (byExt?.id) {
                paymentId = byExt.id;
                if (!leadId && byExt.lead_id) leadId = byExt.lead_id;
              }
            }

            if (!paymentId && leadId) {
              const { data: byLead } = await supabaseAdmin
                .from("payments")
                .select("id")
                .eq("lead_id", leadId)
                .eq("status", "pending")
                .order("created_at", { ascending: false })
                .limit(1)
                .maybeSingle();
              if (byLead?.id) paymentId = byLead.id;
            }

            if (paymentId) {
              if (!leadId) {
                const { data: pRow } = await supabaseAdmin
                  .from("payments")
                  .select("lead_id")
                  .eq("id", paymentId)
                  .maybeSingle();
                if (pRow?.lead_id) leadId = pRow.lead_id;
              }

              const result = await approvePayment(paymentId);
              console.log("[intl-payment-approved]", { paymentId, result });

              try {
                const { cancelPendingDownsells } = await import("@/lib/downsell.server");
                await cancelPendingDownsells({ leadId, orderId: paymentId });
              } catch {}
            } else {
              console.warn("[intl-no-payment-id-found]", { externalId });
            }
          }

          return Response.json({ ok: true, received: true });
        } catch (err: any) {
          console.error("[intl-webhook-error]", err);
          return Response.json(
            { ok: false, error: "Internal webhook error" },
            { status: 500 },
          );
        }
      },
    },
  },
});
