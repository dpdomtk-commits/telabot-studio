import { createFileRoute, Link, Outlet } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { TrendingUp } from "lucide-react";
import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { AppSidebar } from "@/components/app/AppSidebar";
import { NotificationBell } from "@/components/app/NotificationBell";
import { PwaInstallButton } from "@/components/pwa/PwaInstallButton";
import { supabase } from "@/integrations/supabase/client";
import { syncAllUserBotsWebhooks } from "@/lib/bot.functions";
import {
  claimSaleNotificationKey,
  playCashRegisterSound,
  subscribeDeviceToWebPush,
  triggerSaleNotification,
  unlockAudio,
} from "@/lib/sound";
import { toast } from "sonner";

export const Route = createFileRoute("/_authenticated/app")({
  component: AppLayout,
});

const ADMIN_EMAILS = ["dpz09@hotmail.com", "dpdomtk@gmail.com"];

export function useIsAdmin() {
  return useQuery({
    queryKey: ["is-admin"],
    queryFn: async () => {
      const { data: userData } = await supabase.auth.getUser();
      const email = (userData.user?.email || "").trim().toLowerCase();
      return ADMIN_EMAILS.includes(email);
    },
  });
}

function formatPaymentAmount(currRaw: unknown, amountCents: unknown): string {
  const curr = (typeof currRaw === "string" ? currRaw : "BRL").toUpperCase();
  const amountValue = (Number(amountCents) || 0) / 100;
  if (curr === "BRL") return `R$ ${amountValue.toFixed(2).replace(".", ",")}`;
  if (curr === "EUR") return `€ ${amountValue.toFixed(2).replace(".", ",")} EUR`;
  if (curr === "GBP") return `£ ${amountValue.toFixed(2)} GBP`;
  return `$ ${amountValue.toFixed(2)} ${curr}`;
}

function formatNetBrlFromPayment(rec: any): string {
  const rawNet = Number(rec?.net_cents || 0);
  const rawGross = Number(rec?.amount_cents || 0);
  const netCents = rawNet > 0 ? rawNet : Math.max(0, rawGross - Math.floor((rawGross * 9.9) / 100));
  return `R$ ${(netCents / 100).toFixed(2).replace(".", ",")}`;
}

function AppLayout() {
  const { data: isAdmin } = useIsAdmin();
  const qc = useQueryClient();
  const seenPaymentStatesRef = useRef<Map<string, string>>(new Map());
  const seededRef = useRef(false);
  const seenNotificationIdsRef = useRef<Set<string>>(new Set());
  const seededNotificationsRef = useRef(false);

  const { data: headerGoal } = useQuery({
    queryKey: ["header-revenue-goal"],
    staleTime: 30_000,
    refetchInterval: 30_000,
    queryFn: async () => {
      const { data: userData } = await supabase.auth.getUser();
      const uid = userData.user?.id;
      const { data: paidRows } = uid
        ? await supabase
            .from("payments")
            .select("amount_cents, provider")
            .eq("user_id", uid)
            .eq("status", "approved")
            .or("provider.is.null,provider.neq.test_gateway")
            .limit(1000)
        : { data: [] };
      const approvedCents = (paidRows ?? []).reduce((s, p) => s + (p.amount_cents || 0), 0);
      const userName =
        (userData.user?.user_metadata?.["full_name"] as string | undefined) ||
        (userData.user?.email ? userData.user.email.split("@")[0] : "") ||
        "Operador";
      return { approvedCents, userName };
    },
  });

  // Dispara o worker de downsells agendados a cada 30s enquanto o painel estiver aberto
  useEffect(() => {
    const pingDownsells = () => {
      void fetch("/api/public/cron/downsells", { method: "GET" }).catch(() => undefined);
    };
    pingDownsells();
    const timer = window.setInterval(pingDownsells, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // Sincroniza webhooks auto-contidos dos bots na inicialização e ativa listeners em tempo real
  const syncedWebhooksOnceRef = useRef(false);
  useEffect(() => {
    if (!syncedWebhooksOnceRef.current) {
      syncedWebhooksOnceRef.current = true;
      syncAllUserBotsWebhooks().catch(() => undefined);
    }

    const handleFirstInteraction = () => {
      unlockAudio();
      window.removeEventListener("pointerdown", handleFirstInteraction);
      window.removeEventListener("keydown", handleFirstInteraction);
    };
    window.addEventListener("pointerdown", handleFirstInteraction, { once: true });
    window.addEventListener("keydown", handleFirstInteraction, { once: true });

    if (typeof window !== "undefined" && "Notification" in window && Notification.permission === "granted") {
      subscribeDeviceToWebPush().catch(() => undefined);
    }

    const emitPaymentAlert = (rec: any) => {
      if (!rec?.id) return;
      const curr = (typeof rec.currency === "string" ? rec.currency : "BRL").toUpperCase();
      const amountFormatted = formatPaymentAmount(curr, rec.amount_cents);
      const netBrlFormatted = formatNetBrlFromPayment(rec);
      const prodName = rec.product_name || rec.description || "Plano";

      if (rec.status === "approved") {
        const displayApproved = `${netBrlFormatted} líquidos (-9,9%) · ${curr === "BRL" ? "PIX" : curr}`;
        const alerted = triggerSaleNotification({
          id: rec.id,
          type: "approved",
          amountFormatted: displayApproved,
          productName: prodName,
        });
        if (alerted) {
          toast.success(`💸 Venda Aprovada (${curr === "BRL" ? "PIX" : curr})! ${netBrlFormatted} líquidos (-9,9%) · ${prodName}`, { duration: 6000 });
          qc.invalidateQueries({ queryKey: ["notifications"] });
          qc.invalidateQueries({ queryKey: ["finance"] });
          qc.invalidateQueries({ queryKey: ["payments"] });
          qc.invalidateQueries({ queryKey: ["header-revenue-goal"] });
        }
        return;
      }

      if (rec.status === "pending") {
        const alerted = triggerSaleNotification({
          id: rec.id,
          type: "generated",
          amountFormatted,
          productName: prodName,
        });
        if (alerted) {
          toast.info(`⏳ Venda Gerada (${curr})! ${amountFormatted} aguardando pagamento`, { duration: 5000 });
          qc.invalidateQueries({ queryKey: ["notifications"] });
          qc.invalidateQueries({ queryKey: ["finance"] });
          qc.invalidateQueries({ queryKey: ["payments"] });
          qc.invalidateQueries({ queryKey: ["header-revenue-goal"] });
        }
      }
    };

    const emitNotificationAlert = (n: any) => {
      if (!n?.id) return;
      const isApproved = n.type === "success";
      const notifType: "approved" | "generated" = isApproved ? "approved" : "generated";
      const dedupId = n.entity === "payment" && n.entity_id ? n.entity_id : n.id;

      // Usa a mesma chave determinística de `payments` (`${paymentId}:generated|approved`) para garantir
      // alertas de PIX E Internacionais sem nunca duplicar!
      const alerted = triggerSaleNotification({
        id: dedupId,
        type: notifType,
        amountFormatted: n.title || (isApproved ? "💸 Venda Aprovada!" : "⏳ Nova venda gerada!"),
        productName: n.body || "",
      });
      if (alerted) {
        if (isApproved) {
          toast.success(n.body || n.title || "💸 Venda Aprovada!", { duration: 6000 });
        } else {
          toast.info(n.body || n.title || "⏳ Nova venda gerada!", { duration: 5000 });
        }
        qc.invalidateQueries({ queryKey: ["notifications"] });
        qc.invalidateQueries({ queryKey: ["finance"] });
        qc.invalidateQueries({ queryKey: ["payments"] });
        qc.invalidateQueries({ queryKey: ["header-revenue-goal"] });
      }
    };

    let currentUid: string | null = null;

    const syncRecentPayments = async () => {
      try {
        if (!currentUid) {
          const { data: u } = await supabase.auth.getUser();
          currentUid = u.user?.id ?? null;
        }
        if (!currentUid) return;

        const [{ data: rows }, { data: notifRows }] = await Promise.all([
          supabase
            .from("payments")
            .select("id,user_id,status,provider,amount_cents,net_cents,currency,product_name,description,created_at")
            .eq("user_id", currentUid)
            .or("provider.is.null,provider.neq.test_gateway")
            .order("created_at", { ascending: false })
            .limit(15),
          supabase
            .from("notifications")
            .select("id,user_id,type,title,body,entity,entity_id,created_at")
            .eq("user_id", currentUid)
            .order("created_at", { ascending: false })
            .limit(15),
        ]);

        if (rows) {
          const map = seenPaymentStatesRef.current;

          if (!seededRef.current) {
            for (const row of rows) {
              map.set(row.id, row.status);
            }
            seededRef.current = true;
          } else {
            for (const row of rows) {
              const prevStatus = map.get(row.id);
              if (prevStatus === undefined) {
                map.set(row.id, row.status);
                if (row.status === "pending" || row.status === "approved") {
                  emitPaymentAlert(row);
                }
              } else if (prevStatus !== row.status) {
                map.set(row.id, row.status);
                if (row.status === "approved") {
                  emitPaymentAlert(row);
                }
              }
            }
          }
        }

        if (notifRows) {
          const seenSet = seenNotificationIdsRef.current;
          if (!seededNotificationsRef.current) {
            for (const n of notifRows) {
              seenSet.add(n.id);
            }
            seededNotificationsRef.current = true;
          } else {
            let hasNewNotif = false;
            for (const n of notifRows) {
              if (seenSet.has(n.id)) continue;
              seenSet.add(n.id);
              hasNewNotif = true;
              emitNotificationAlert(n);
            }
            if (hasNewNotif) {
              qc.invalidateQueries({ queryKey: ["notifications"] });
            }
          }
        }
      } catch {
        // polling silencioso em caso de queda temporária de rede móvel
      }
    };

    syncRecentPayments();

    const intervalId = window.setInterval(syncRecentPayments, 3000);
    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === "visible") {
        syncRecentPayments();
        qc.invalidateQueries({ queryKey: ["notifications"] });
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityOrFocus);
    window.addEventListener("focus", handleVisibilityOrFocus);

    const handleSwMessage = (event: MessageEvent) => {
      if (event.data?.type === "PUSH_SALE_RECEIVED") {
        const p = event.data.payload as { title?: string; body?: string; tag?: string } | undefined;
        // Extrai chave determinística da tag (`cashbot-approved-<id>` ou `cashbot-generated-<id>`) para não duplicar com o listener `payments`
        const match = p?.tag?.match(/^cashbot-(approved|generated)-(.+)$/);
        const dedupKey = match ? `${match[2]}:${match[1]}` : p?.tag || "";
        if (!dedupKey || claimSaleNotificationKey(dedupKey)) {
          playCashRegisterSound().catch(() => undefined);
          if (p?.title || p?.body) {
            if (match?.[1] === "approved") {
              toast.success(p.body || p.title || "💸 Venda Aprovada!", { duration: 6000 });
            } else {
              toast.info(p.body || p.title || "⏳ Nova venda gerada!", { duration: 5000 });
            }
          }
        }
        qc.invalidateQueries({ queryKey: ["notifications"] });
        qc.invalidateQueries({ queryKey: ["finance"] });
        qc.invalidateQueries({ queryKey: ["payments"] });
        qc.invalidateQueries({ queryKey: ["header-revenue-goal"] });
      }
    };
    if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      navigator.serviceWorker.addEventListener("message", handleSwMessage);
    }

    const channel = supabase
      .channel("realtime-sales-notifications")
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "payments",
        },
        (payload: any) => {
          const rec = payload.new;
          if (!rec?.id) return;
          if (currentUid && rec.user_id && rec.user_id !== currentUid) return;
          const prevStatus = seenPaymentStatesRef.current.get(rec.id);
          seenPaymentStatesRef.current.set(rec.id, rec.status);

          if (rec.status === "approved" && prevStatus !== "approved") {
            emitPaymentAlert(rec);
          } else if (rec.status === "pending" && payload.eventType === "INSERT") {
            emitPaymentAlert(rec);
          }
        },
      )
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "notifications",
        },
        (payload: any) => {
          const rec = payload.new;
          if (!rec?.id) return;
          if (currentUid && rec.user_id && rec.user_id !== currentUid) return;
          seenNotificationIdsRef.current.add(rec.id);
          emitNotificationAlert(rec);
        },
      )
      .subscribe();

    // Heartbeat de 60s para disparar fila de Downsells e Upsells agendados com pontualidade
    const triggerQueue = () => {
      void fetch("/api/public/cron/downsells", { method: "POST" }).catch(() => undefined);
    };
    triggerQueue();
    const downsellTimerId = window.setInterval(triggerQueue, 60_000);

    return () => {
      window.clearInterval(intervalId);
      window.clearInterval(downsellTimerId);
      document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
      window.removeEventListener("focus", handleVisibilityOrFocus);
      if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
        navigator.serviceWorker.removeEventListener("message", handleSwMessage);
      }
      supabase.removeChannel(channel);
    };
  }, [qc]);

  const approvedCents = headerGoal?.approvedCents ?? 0;
  const tiers = [
    { targetCents: 1_000_000, label: "10k" },
    { targetCents: 10_000_000, label: "100k" },
    { targetCents: 50_000_000, label: "500k" },
    { targetCents: 100_000_000, label: "1M" },
    { targetCents: 500_000_000, label: "5M" },
  ] as const;
  const currentTier = tiers.find((t) => approvedCents < t.targetCents) ?? tiers[tiers.length - 1]!;
  const goalPercent = Math.min(100, Math.round((approvedCents / currentTier.targetCents) * 100));
  const approvedFormatted = (approvedCents / 100).toLocaleString("pt-BR", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const nowHour = new Date().getHours();
  const greeting = nowHour < 12 ? "Bom dia" : nowHour < 18 ? "Boa tarde" : "Boa noite";
  const currentDateLabel = new Date()
    .toLocaleDateString("pt-BR", { day: "2-digit", month: "long", year: "numeric" })
    .toUpperCase();

  return (
    <SidebarProvider>
      <div className="flex min-h-screen w-full bg-[#050508] text-white">
        <AppSidebar isAdmin={!!isAdmin} />
        <div className="flex min-w-0 flex-1 flex-col bg-[#050508]">
          <header className="sticky top-0 z-30 flex min-h-14 flex-wrap items-center gap-3 border-b border-white/5 bg-[#08080A]/90 backdrop-blur-md px-4 py-2">
            <SidebarTrigger />

            {/* Pill Meta de Faturamento (Estilo SharkBot) */}
            <Link
              to="/app/finance"
              className="hidden sm:flex items-center gap-3 rounded-xl border border-emerald-500/25 bg-emerald-950/20 hover:border-emerald-400/50 px-3 py-1.5 transition"
              title="Abrir carteira e metas de faturamento"
            >
              <TrendingUp className="size-3.5 text-emerald-400 shrink-0" />
              <div className="flex flex-col gap-1 min-w-[140px]">
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="font-bold text-emerald-300">{goalPercent}%</span>
                  <span className="text-zinc-300 font-mono text-[10px]">
                    R$ {approvedFormatted} / {currentTier.label}
                  </span>
                </div>
                <div className="h-1 w-full rounded-full bg-zinc-800 overflow-hidden">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-emerald-500 to-cyan-400 transition-all"
                    style={{ width: `${Math.max(3, goalPercent)}%` }}
                  />
                </div>
              </div>
            </Link>

            {/* Saudação Dinâmica & Data */}
            <div className="hidden md:flex flex-col ml-2">
              <span className="text-xs font-semibold text-white">
                {greeting}, <span className="text-cyan-400">{headerGoal?.userName ?? "Operador"}</span>
              </span>
              <span className="text-[10px] tracking-wider text-zinc-500 font-semibold">
                {currentDateLabel}
              </span>
            </div>

            <div className="ml-auto flex items-center gap-2.5">
              <PwaInstallButton />
              <NotificationBell />
            </div>
          </header>
          <main className="aurora-bg flex-1 p-6">
            <div className="mx-auto max-w-6xl">
              <Outlet />
            </div>
          </main>
        </div>
      </div>
    </SidebarProvider>
  );
}
