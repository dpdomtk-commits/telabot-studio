import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

const payloadSchema = z.object({
  data: z.object({
    id: z.string().min(6).max(120),
    status: z.string().min(2).max(40),
    amount: z.number().optional(),
    final_amount: z.number().optional(),
    end_to_end: z.string().max(120).optional().nullable(),
  }),
});

function statusFor(raw: string): "approved" | "refunded" | "failed" | "expired" | "pending" {
  const status = raw.toLowerCase();
  if (["completed", "paid", "approved", "success"].includes(status)) return "approved";
  if (["refunded", "chargeback", "med"].includes(status)) return "refunded";
  if (["failed", "cancelled", "canceled", "error"].includes(status)) return "failed";
  if (["expired"].includes(status)) return "expired";
  return "pending";
}

export const Route = createFileRoute("/api/public/webhooks/syncpay")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { syncpayWebhookTokenMatches } = await import("@/lib/payments/syncpay.server");

        const url = new URL(request.url, "https://www.botcashx.online");
        const headerToken = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
        const token = url.searchParams.get("token") ?? headerToken;
        if (!syncpayWebhookTokenMatches(token)) {
          return new Response("Unauthorized", { status: 401 });
        }

        const raw = await request.text();
        let parsed: z.infer<typeof payloadSchema>;
        try {
          parsed = payloadSchema.parse(JSON.parse(raw));
        } catch {
          return new Response("Invalid payload", { status: 422 });
        }

        const rawEvent = request.headers.get("event") ?? "cashin";
        const mapped = statusFor(parsed.data.status);
        const eventType = `${rawEvent}:${mapped}`;

        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

        // Idempotência diferenciada por status final (pending não bloqueia approved)
        const { error: dedupeError } = await supabaseAdmin.from("webhook_events").insert({
          provider: "syncpay",
          event_id: parsed.data.id,
          event_type: eventType,
          payload: JSON.parse(raw) as never,
        });
        if (dedupeError?.code === "23505") {
          return Response.json({ ok: true, duplicate: true });
        }

        const { data: payment } = await supabaseAdmin
          .from("payments")
          .select("id,user_id,lead_id,status")
          .eq("external_id", parsed.data.id)
          .maybeSingle();

        if (!payment) {
          await supabaseAdmin
            .from("webhook_events")
            .update({ processed_at: new Date().toISOString() })
            .eq("provider", "syncpay")
            .eq("event_id", parsed.data.id)
            .eq("event_type", eventType);
          return Response.json({ ok: true, ignored: "payment_not_found" });
        }

        const ip =
          (request.headers.get("cf-connecting-ip") ?? request.headers.get("x-forwarded-for") ?? "")
            .split(",")[0]
            ?.trim() || null;

        if (mapped === "approved") {
          const { approvePayment } = await import("@/lib/finance.server");
          await approvePayment(payment.id, ip);
          try {
            const { cancelPendingDownsells } = await import("@/lib/downsell.server");
            await cancelPendingDownsells({ leadId: payment.lead_id || undefined, orderId: payment.id });
          } catch {}
        } else if (mapped !== "pending" && payment.status !== "approved") {
          await supabaseAdmin.from("payments").update({ status: mapped }).eq("id", payment.id);
        }

        await supabaseAdmin
          .from("webhook_events")
          .update({ processed_at: new Date().toISOString() })
          .eq("provider", "syncpay")
          .eq("event_id", parsed.data.id)
          .eq("event_type", eventType);

        return Response.json({ ok: true, status: mapped });
      },
      GET: async () => {
        return Response.json({ ok: true, status: "ready" });
      },
    },
  },
});
