import { createFileRoute } from "@tanstack/react-router";

/**
 * Webhook oficial da Whop (https://telabot-studio.vercel.app/api/public/webhooks/whop).
 * Recebe eventos internacionais da Whop (payment.succeeded, membership.went_valid, etc.),
 * valida a assinatura Standard Webhooks quando configurada e libera o acesso VIP no Telegram.
 */
export const Route = createFileRoute("/api/public/webhooks/whop")({
  server: {
    handlers: {
      GET: async () => {
        return Response.json({ ok: true, provider: "whop", status: "ready" });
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

          // Valida assinatura Standard Webhooks se houver webhookSecret configurado
          let webhookSecret = (process.env.WHOP_WEBHOOK_SECRET || "").trim();
          const metaUserId = typeof metadata?.user_id === "string" ? metadata.user_id : undefined;
          if (!webhookSecret && metaUserId) {
            const creds = await resolveWhopCredentials(metaUserId);
            if (creds?.webhookSecret) webhookSecret = creds.webhookSecret;
          }

          if (webhookSecret && request.headers.get("webhook-signature")) {
            const valid = verifyWhopWebhookSignature(raw, request.headers, webhookSecret);
            if (!valid) {
              console.warn("[whop-webhook-invalid-signature]", { eventType, id: body?.id });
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

          console.log("[whop-webhook-received]", {
            eventType,
            externalId,
            status,
            substatus,
            paymentId: metadata?.payment_id,
          });

          // Registra evento para auditoria e idempotência
          if (externalId) {
            try {
              await supabaseAdmin.from("webhook_events").insert({
                provider: "whop",
                event_id: `${externalId}_${eventType || status || "event"}`,
                event_type: eventType || status || "payment.succeeded",
                payload: body as never,
              });
            } catch {}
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

            // Fallback 1: busca pelo external_id na tabela payments
            if (!paymentId && externalId) {
              const { data: byExt } = await supabaseAdmin
                .from("payments")
                .select("id")
                .eq("external_id", externalId)
                .maybeSingle();
              if (byExt?.id) paymentId = byExt.id;
            }

            // Fallback 2: busca último pedido pendente do lead_id informado no metadata
            if (!paymentId && typeof metadata?.lead_id === "string" && metadata.lead_id) {
              const { data: byLead } = await supabaseAdmin
                .from("payments")
                .select("id")
                .eq("lead_id", metadata.lead_id)
                .eq("status", "pending")
                .order("created_at", { ascending: false })
                .limit(1)
                .maybeSingle();
              if (byLead?.id) paymentId = byLead.id;
            }

            if (paymentId) {
              const result = await approvePayment(paymentId);
              console.log("[whop-payment-approved]", { paymentId, result });

              try {
                const { cancelPendingDownsells } = await import("@/lib/downsell.server");
                await cancelPendingDownsells({ orderId: paymentId });
              } catch {}
            } else {
              console.warn("[whop-no-payment-id-found]", { externalId, metadata });
            }
          }

          return Response.json({ ok: true, received: true });
        } catch (err: any) {
          console.error("[whop-webhook-error]", err);
          return Response.json(
            { ok: false, error: err?.message || "Internal Whop webhook error" },
            { status: 500 },
          );
        }
      },
    },
  },
});
