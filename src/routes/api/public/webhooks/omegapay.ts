import { createFileRoute } from "@tanstack/react-router";
import { approvePayment } from "@/lib/finance.server";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

/**
 * Webhook PIX em tempo real (https://www.botcashx.online/api/public/webhooks/omegapay).
 */
export const Route = createFileRoute("/api/public/webhooks/omegapay")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        try {
          // Se um segredo opcional estiver configurado, exige ?token= ou header x-webhook-secret
          const expectedToken = (process.env.OMEGAPAY_WEBHOOK_SECRET || "").trim();
          if (expectedToken) {
            const url = new URL(request.url, "https://www.botcashx.online");
            const provided =
              url.searchParams.get("token") ||
              request.headers.get("x-webhook-secret") ||
              (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
            if (provided !== expectedToken) {
              return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
            }
          }

          const raw = await request.text();
          let body: any = {};
          try {
            body = JSON.parse(raw);
          } catch {
            return new Response("Invalid JSON", { status: 400 });
          }

          const event = String(body.event || "");
          const transaction = body.transaction || {};
          const status = String(transaction.status || body.status || "").toUpperCase();
          const identifier = String(transaction.identifier || body.identifier || body.metadata?.orderId || "").trim();
          const transactionId = String(transaction.id || body.transactionId || "").trim();

          // Idempotência real
          if (transactionId) {
            const { error: dedupeErr } = await supabaseAdmin.from("webhook_events").insert({
              provider: "omegapay",
              event_id: `${transactionId}_${event || status}`,
              event_type: event || status || "event",
              payload: body as never,
            });
            if (dedupeErr?.code === "23505") {
              return Response.json({ ok: true, duplicate: true });
            }
          }

          const isPaid =
            event === "TRANSACTION_PAID" ||
            status === "COMPLETED" ||
            status === "OK" ||
            status === "PAID" ||
            Boolean(transaction.payedAt);

          if (isPaid) {
            let paymentRow: { id: string; lead_id: string | null; external_id: string | null; status: string } | null = null;

            if (identifier) {
              const { data: byId } = await supabaseAdmin
                .from("payments")
                .select("id,lead_id,external_id,status")
                .eq("id", identifier)
                .maybeSingle();
              if (byId) paymentRow = byId;
            }

            if (!paymentRow && transactionId) {
              const { data: byExt } = await supabaseAdmin
                .from("payments")
                .select("id,lead_id,external_id,status")
                .eq("external_id", transactionId)
                .maybeSingle();
              if (byExt) paymentRow = byExt;
            }

            if (paymentRow) {
              // Validação de consistência: se temos external_id salvo e o webhook trouxe outro transactionId, rejeita
              if (
                paymentRow.external_id &&
                transactionId &&
                paymentRow.external_id !== transactionId
              ) {
                console.warn("[pix-webhook-tx-mismatch]", {
                  paymentId: paymentRow.id,
                  expected: paymentRow.external_id,
                  received: transactionId,
                });
                return Response.json({ ok: false, error: "Transaction mismatch" }, { status: 400 });
              }

              const result = await approvePayment(paymentRow.id);
              console.log("[pix-payment-approved]", { paymentId: paymentRow.id, result });

              try {
                const { cancelPendingDownsells } = await import("@/lib/downsell.server");
                await cancelPendingDownsells({
                  leadId: paymentRow.lead_id || undefined,
                  orderId: paymentRow.id,
                });
              } catch {}
            }
          }

          return Response.json({ ok: true, received: true });
        } catch (err: any) {
          console.error("[pix-webhook-error]", err);
          return Response.json({ ok: false, error: "Internal error" }, { status: 500 });
        }
      },
    },
  },
});
