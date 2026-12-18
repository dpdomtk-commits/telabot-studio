import { createFileRoute } from "@tanstack/react-router";
import { getStripe } from "@/lib/stripe.server";

export const Route = createFileRoute("/api/webhook")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const stripe = getStripe();
        const payload = await request.text();
        const signature = request.headers.get("stripe-signature") || "";
        const endpointSecret = (process.env.STRIPE_WEBHOOK_SECRET || "").trim();

        if (!stripe || !endpointSecret || endpointSecret === "whsec_placeholder") {
          console.error("[payment-webhook-misconfigured] STRIPE_WEBHOOK_SECRET ausente");
          return new Response("Webhook secret not configured", { status: 500 });
        }

        if (!signature) {
          return new Response("Missing signature", { status: 400 });
        }

        let event: any;
        try {
          event = stripe.webhooks.constructEvent(payload, signature, endpointSecret);
        } catch (err: any) {
          console.warn("[payment-webhook-invalid-signature]", err?.message);
          return new Response("Invalid signature", { status: 400 });
        }

        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

        if (event?.id) {
          const { error: dedupeErr } = await supabaseAdmin.from("webhook_events").insert({
            provider: "stripe",
            event_id: String(event.id),
            event_type: String(event.type || "event"),
            payload: event as never,
          });
          if (dedupeErr?.code === "23505") {
            return Response.json({ received: true, duplicate: true });
          }
        }

        switch (event.type) {
          case "checkout.session.completed": {
            const session = event.data.object;
            if (session.payment_status && session.payment_status !== "paid") {
              break;
            }

            try {
              let paymentId = session.metadata?.payment_id;
              let leadId = session.metadata?.lead_id;

              if (!paymentId && leadId) {
                const { data: p } = await supabaseAdmin
                  .from("payments")
                  .select("id,lead_id")
                  .eq("lead_id", leadId)
                  .eq("status", "pending")
                  .order("created_at", { ascending: false })
                  .limit(1)
                  .maybeSingle();

                if (p?.id) paymentId = p.id;
              }

              if (paymentId) {
                const { approvePayment } = await import("@/lib/finance.server");
                await approvePayment(paymentId);
                try {
                  const { cancelPendingDownsells } = await import("@/lib/downsell.server");
                  await cancelPendingDownsells({ leadId: leadId || undefined, orderId: paymentId });
                } catch {}
              }
            } catch (fulfillErr) {
              console.error("[payment-webhook-fulfill-error]", fulfillErr);
            }
            break;
          }
          default:
            break;
        }

        return Response.json({ received: true });
      },
    },
  },
});
