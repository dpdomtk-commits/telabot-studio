import { createFileRoute } from "@tanstack/react-router";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { approvePayment } from "@/lib/finance.server";

export const Route = createFileRoute("/api/confirm-stripe-payment")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        try {
          const body = (await request.json().catch(() => ({}))) as {
            payment_id?: string;
            session_id?: string;
          };

          const paymentId = typeof body?.payment_id === "string" ? body.payment_id.trim() : "";
          const sessionId = typeof body?.session_id === "string" ? body.session_id.trim() : "";

          if (!paymentId && !sessionId) {
            return Response.json(
              { ok: false, error: "Identificador de pagamento ausente." },
              { status: 400 },
            );
          }

          // 1. Se o pagamento já foi aprovado via webhook oficial, apenas confirma status
          if (paymentId) {
            const { data: existing } = await supabaseAdmin
              .from("payments")
              .select("id,status,provider,external_id")
              .eq("id", paymentId)
              .maybeSingle();

            if (existing?.status === "approved") {
              return Response.json({ ok: true, payment_id: existing.id, status: "approved" });
            }
          }

          // 2. Se houver session_id, valida server-side se a sessão realmente está paga
          if (sessionId && sessionId.startsWith("cs_")) {
            const { getStripe } = await import("@/lib/stripe.server");
            const stripe = getStripe();
            if (stripe) {
              const session = await stripe.checkout.sessions.retrieve(sessionId);
              if (session && session.payment_status === "paid") {
                const resolvedId = session.metadata?.payment_id || paymentId;
                if (resolvedId) {
                  const result = await approvePayment(resolvedId);
                  return Response.json({ ok: true, payment_id: resolvedId, status: "approved", result });
                }
              }
            }
          }

          // Sem confirmação criptográfica/server-side do provedor, aguarda o webhook oficial.
          return Response.json({
            ok: true,
            payment_id: paymentId || null,
            status: "pending_webhook",
          });
        } catch (error: any) {
          console.error("[confirm-payment-error]", error);
          return Response.json(
            { ok: false, error: "Não foi possível verificar o pagamento no momento." },
            { status: 500 },
          );
        }
      },
    },
  },
});
