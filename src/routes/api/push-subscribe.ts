import { createFileRoute } from "@tanstack/react-router";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";

async function authenticateBearerRequest(request: Request): Promise<string | null> {
  const authHeader = request.headers.get("authorization") || "";
  if (!authHeader.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7).trim();
  if (!token || token.split(".").length !== 3) return null;

  const url =
    process.env.SUPABASE_URL ||
    process.env.VITE_SUPABASE_URL ||
    "https://gqlzjoyjwqglzashfwps.supabase.co";
  const key =
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    process.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
    "sb_publishable_OqtbTeCAtGHsHlfLqSqt0g_CaA5CcSY";

  const client = createClient<Database>(url, key, {
    auth: { storage: undefined, persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await client.auth.getUser(token);
  if (error || !data?.user?.id) return null;
  return data.user.id;
}

export const Route = createFileRoute("/api/push-subscribe")({
  server: {
    handlers: {
      GET: async () => {
        const { VAPID_PUBLIC_KEY } = await import("@/lib/webpush.server");
        return Response.json({ publicKey: VAPID_PUBLIC_KEY });
      },
      POST: async ({ request }) => {
        try {
          const authUserId = await authenticateBearerRequest(request);
          if (!authUserId) {
            return Response.json({ ok: false, error: "Não autorizado." }, { status: 401 });
          }

          const body = (await request.json().catch(() => ({}))) as {
            action?: string;
            botId?: string;
            flowId?: string;
            simpleConfig?: unknown;
            subscription?: unknown;
            test?: boolean;
            notif_mode?: "full" | "compact";
            notif_emoji?: string;
            notif_generated?: boolean;
          };

          if (body.action === "save_notif_prefs") {
            const { saveNotifPrefsForUser } = await import("@/lib/webpush.server");
            await saveNotifPrefsForUser(authUserId, {
              notif_mode: body.notif_mode === "full" ? "full" : "compact",
              notif_emoji: typeof body.notif_emoji === "string" ? body.notif_emoji : "",
              notif_generated: body.notif_generated !== false,
            });
            return Response.json({ ok: true });
          }

          if (body.action === "invalidate_bot_cache") {
            if (!body.botId) {
              return Response.json({ ok: true });
            }
            const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
            const { data: ownedBot } = await supabaseAdmin
              .from("bots")
              .select("id")
              .eq("id", body.botId)
              .eq("user_id", authUserId)
              .maybeSingle();

            if (!ownedBot) {
              return Response.json({ ok: false, error: "Robô não autorizado." }, { status: 403 });
            }

            const [{ invalidateBotCache, setCachedBotConfig }, { normalizeAdvancedConfig }] =
              await Promise.all([
                import("@/lib/telegram.server"),
                import("@/lib/flow-advanced"),
              ]);
            invalidateBotCache(body.botId);
            if (body.simpleConfig) {
              const normalized = normalizeAdvancedConfig(body.simpleConfig);
              setCachedBotConfig(
                body.botId,
                { id: body.flowId || body.botId, is_active: true, simple_config: normalized },
                normalized,
              );
            }
            return Response.json({ ok: true });
          }

          if (!body.subscription) {
            return Response.json(
              { ok: false, error: "subscription é obrigatória." },
              { status: 400 },
            );
          }

          const { savePushSubscription, sendWebPushToUser } = await import("@/lib/webpush.server");
          const saved = await savePushSubscription(authUserId, body.subscription);

          if (saved && body.test) {
            await sendWebPushToUser(authUserId, {
              title: "🔔 Notificações CashX Ativadas!",
              body: "Você receberá alertas em tempo real de todos os pagamentos gerados e aprovados.",
              tag: "cashbot-push-test",
              url: "/app/payments",
            });
          }

          return Response.json({ ok: saved });
        } catch (err: any) {
          console.error("[push-subscribe-error]", err);
          return Response.json(
            { ok: false, error: "Falha ao registrar assinatura Web Push" },
            { status: 500 },
          );
        }
      },
    },
  },
});
