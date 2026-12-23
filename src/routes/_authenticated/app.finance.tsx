import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import QRCode from "qrcode";
import { Copy, Wallet, Clock, ArrowDownToLine, TrendingUp, Flame, Search, Percent, CheckCircle2, Receipt, FlaskConical } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { normalizeAdvancedConfig } from "@/lib/flow-advanced";
import { syncFlowConfig } from "@/lib/flow.functions";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { supabase } from "@/integrations/supabase/client";
import { getFinanceFees, requestWithdrawal } from "@/lib/finance.functions";
import { PageHeader, EmptyState } from "@/components/app/PageHeader";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { validatePixCode } from "@/lib/payments/pix";
import {
  formatBRL,

  formatDate,
  formatDay,
  ledgerTypeLabels,
  paymentStatusLabels,
  pixKeyTypeLabels,
  withdrawalStatusLabels,
} from "@/lib/format";

export const Route = createFileRoute("/_authenticated/app/finance")({
  head: () => ({
    meta: [
      { title: "Financeiro | CASH BOT" },
      {
        name: "description",
        content: "Carteira interna, cobranças PIX, extrato financeiro e saques dos seus bots.",
      },
      { property: "og:title", content: "Financeiro | CASH BOT" },
      { property: "og:description", content: "Carteira, extrato e saques da sua conta CashX." },
    ],
  }),
  component: FinancePage,
});

type Wallet = {
  available_cents: number;
  pending_cents: number;
  blocked_cents: number;
  total_received_cents: number;
  total_withdrawn_cents: number;
  total_fees_cents: number;
};

function toCents(value: string) {
  return Math.round(Number(value.replace(",", ".")) * 100);
}

function FinancePage() {
  const qc = useQueryClient();
  const [periodFilter, setPeriodFilter] = useState<"today" | "7d" | "30d" | "all">("30d");
  const [testFlowId, setTestFlowId] = useState<string>("");
  const [savingTestGw, setSavingTestGw] = useState(false);

  const { data: userFlows = [] } = useQuery({
    queryKey: ["finance-user-flows"],
    queryFn: async () => {
      const { data: userData } = await supabase.auth.getUser();
      const uid = userData.user?.id;
      if (!uid) return [];
      const { data: rows } = await supabase
        .from("flows")
        .select("id,name,bot_id,simple_config")
        .eq("user_id", uid)
        .neq("status", "archived")
        .order("updated_at", { ascending: false });
      return rows ?? [];
    },
  });

  useEffect(() => {
    if (!testFlowId && userFlows.length > 0 && userFlows[0]?.id) {
      setTestFlowId(userFlows[0].id);
    }
  }, [testFlowId, userFlows]);

  const selectedTestFlow = userFlows.find((f) => f.id === testFlowId) ?? null;
  const isTestGatewayActive = Boolean((selectedTestFlow?.simple_config as any)?.payments?.testGatewayEnabled);

  async function toggleTestGateway(enabled: boolean) {
    if (!selectedTestFlow) {
      toast.error("Selecione um fluxo primeiro");
      return;
    }
    setSavingTestGw(true);
    try {
      const normalized = normalizeAdvancedConfig(selectedTestFlow.simple_config);
      normalized.payments = { ...normalized.payments, testGatewayEnabled: enabled };
      const { error } = await supabase
        .from("flows")
        .update({ simple_config: normalized as never, updated_at: new Date().toISOString() })
        .eq("id", selectedTestFlow.id);
      if (error) throw error;

      const botIds = Array.from(
        new Set([...(normalized.bots?.linkedBots || []), ...(selectedTestFlow.bot_id ? [selectedTestFlow.bot_id] : [])].filter(Boolean)),
      );
      void syncFlowConfig({
        data: { flowId: selectedTestFlow.id, botIds, simpleConfig: normalized },
      }).catch(() => undefined);

      await qc.invalidateQueries({ queryKey: ["finance-user-flows"] });
      toast.success(
        enabled
          ? `Gateway Teste ATIVADO no fluxo "${selectedTestFlow.name}" — pedidos serão aprovados automaticamente!`
          : `Gateway Teste desativado no fluxo "${selectedTestFlow.name}".`,
      );
    } catch (e: any) {
      toast.error(e?.message || "Erro ao atualizar Gateway Teste");
    } finally {
      setSavingTestGw(false);
    }
  }

  const { data, isLoading } = useQuery({
    queryKey: ["finance"],
    queryFn: async () => {
      const { data: userData } = await supabase.auth.getUser();
      const uid = userData.user?.id;
      const since = new Date(Date.now() - 29 * 86400000);
      since.setHours(0, 0, 0, 0);
      if (!uid) {
        return {
          wallet: {
            available_cents: 0,
            pending_cents: 0,
            blocked_cents: 0,
            total_received_cents: 0,
            total_withdrawn_cents: 0,
            total_fees_cents: 0,
          } as Wallet,
          ledger: [],
          charges: [],
          withdrawals: [],
          settings: await getFinanceFees(),
          since: since.toISOString(),
        };
      }
      const [wallet, ledger, charges, withdrawals, settings] = await Promise.all([
        supabase.from("wallets").select("*").eq("user_id", uid).maybeSingle(),
        supabase
          .from("ledger_entries")
          .select("id,type,status,amount_cents,fee_cents,net_cents,description,created_at")
          .eq("user_id", uid)
          .order("created_at", { ascending: false })
          .limit(200),
        supabase
          .from("payments")
          .select("id,amount_cents,fee_cents,net_cents,currency,status,provider,description,product_name,pix_code,expires_at,created_at,paid_at")
          .eq("user_id", uid)
          .or("provider.is.null,provider.neq.test_gateway")
          .order("created_at", { ascending: false })
          .limit(400),
        supabase
          .from("withdrawals")
          .select("id,amount_cents,fee_cents,net_cents,status,pix_key,pix_key_type,rejection_reason,created_at")
          .eq("user_id", uid)
          .order("created_at", { ascending: false })
          .limit(50),
        getFinanceFees(),
      ]);
      return {
        wallet: (wallet.data ?? {
          available_cents: 0,
          pending_cents: 0,
          blocked_cents: 0,
          total_received_cents: 0,
          total_withdrawn_cents: 0,
          total_fees_cents: 0,
        }) as Wallet,
        ledger: ledger.data ?? [],
        charges: charges.data ?? [],
        withdrawals: withdrawals.data ?? [],
        settings,
        since: since.toISOString(),
      };
    },
  });

  const wallet = data?.wallet;
  const received = (data?.ledger ?? []).filter((l) => l.type === "payment_in" && l.status === "completed");
  const todayKey = new Date().toISOString().slice(0, 10);
  const monthKey = todayKey.slice(0, 7);
  const todayTotal = received
    .filter((l) => l.created_at.slice(0, 10) === todayKey)
    .reduce((s, l) => s + l.net_cents, 0);
  const monthTotal = received
    .filter((l) => l.created_at.slice(0, 7) === monthKey)
    .reduce((s, l) => s + l.net_cents, 0);

  const daily: { day: string; valor: number }[] = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000);
    const key = d.toISOString().slice(0, 10);
    daily.push({
      day: formatDay(d.toISOString()),
      valor:
        received.filter((l) => l.created_at.slice(0, 10) === key).reduce((s, l) => s + l.net_cents, 0) /
        100,
    });
  }

  const monthly: { key: string; label: string; total: number }[] = [];
  const now = new Date();
  for (let i = 5; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    monthly.push({
      key,
      label: d.toLocaleDateString("pt-BR", { month: "short", year: "2-digit" }),
      total: received.filter((l) => l.created_at.slice(0, 7) === key).reduce((s, l) => s + l.net_cents, 0),
    });
  }

  const cards = [
    { label: "Saldo disponível", value: formatBRL(wallet?.available_cents ?? 0), icon: Wallet },
    { label: "Saldo pendente", value: formatBRL(wallet?.pending_cents ?? 0), icon: Clock },
    { label: "Recebido hoje", value: formatBRL(todayTotal), icon: TrendingUp },
    { label: "Recebido no mês", value: formatBRL(monthTotal), icon: TrendingUp },
  ];

  // Engrenagem de Conversão PIX (Métricas SharkBot)
  const chargesList = data?.charges ?? [];
  const periodCutoffMs =
    periodFilter === "today"
      ? new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
      : periodFilter === "7d"
      ? Date.now() - 7 * 86400000
      : periodFilter === "30d"
      ? Date.now() - 30 * 86400000
      : 0;
  const periodCharges =
    periodFilter === "all"
      ? chargesList
      : chargesList.filter((c) => new Date(c.created_at).getTime() >= periodCutoffMs);
  const generatedCount = periodCharges.length;
  const generatedGrossCents = periodCharges.reduce((s, c) => s + (c.amount_cents || 0), 0);
  const paidCharges = periodCharges.filter((c) => c.status === "approved");
  const paidCount = paidCharges.length;
  const paidGrossCents = paidCharges.reduce((s, c) => s + (c.amount_cents || 0), 0);
  const paidNetCents = paidCharges.reduce((s, c) => s + (c.net_cents ?? c.amount_cents ?? 0), 0);
  const pendingCharges = periodCharges.filter((c) => c.status === "pending");
  const pendingCount = pendingCharges.length;
  const pendingGrossCents = pendingCharges.reduce((s, c) => s + (c.amount_cents || 0), 0);
  const pixConversionRate = generatedCount > 0 ? (paidCount / generatedCount) * 100 : 0;
  const averageTicketCents = paidCount > 0 ? Math.round(paidGrossCents / paidCount) : 0;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Financeiro"
        description="Sua carteira interna, saldo, recebimentos PIX e solicitação de saques."
      />

      {/* Gateway Teste — Aprovação Automática por Fluxo */}
      <div className="rounded-2xl border border-amber-500/30 bg-gradient-to-r from-amber-950/30 via-black/70 to-black p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4 shadow-lg">
        <div className="flex items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-amber-500/20 text-amber-400 border border-amber-500/40">
            <FlaskConical className="size-5" />
          </span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-bold text-white text-sm">Gateway Teste (Aprovação Automática)</h3>
              {isTestGatewayActive ? (
                <Badge className="bg-amber-500/20 text-amber-300 border border-amber-500/40 text-[10px]">
                  ATIVO — Aprovando pedidos automaticamente
                </Badge>
              ) : (
                <Badge variant="outline" className="border-white/15 text-zinc-400 text-[10px]">
                  Desativado
                </Badge>
              )}
            </div>
            <p className="text-xs text-zinc-400 mt-0.5">
              Selecione um fluxo e ative para aprovar automaticamente todos os pedidos de venda (ideal para testar entregas, Order Bump e Upsells sem pagar PIX real).
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <Select value={testFlowId} onValueChange={setTestFlowId}>
            <SelectTrigger className="w-56 bg-black/60 border-white/15 text-xs text-white h-9">
              <SelectValue placeholder="Selecione um fluxo" />
            </SelectTrigger>
            <SelectContent>
              {userFlows.map((f) => (
                <SelectItem key={f.id} value={f.id}>
                  {f.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <div className="flex items-center gap-2 rounded-xl border border-white/10 bg-black/50 px-3 py-1.5">
            <span className="text-xs font-medium text-zinc-300">
              {isTestGatewayActive ? "Ativo" : "Ativar"}
            </span>
            <Switch
              disabled={savingTestGw || !selectedTestFlow}
              checked={isTestGatewayActive}
              onCheckedChange={(checked) => void toggleTestGateway(checked)}
            />
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-9 border-amber-500/30 text-amber-300 hover:bg-amber-500/15 text-xs"
            onClick={async () => {
              const { data: userData } = await supabase.auth.getUser();
              const uid = userData.user?.id;
              if (!uid) return;
              const { error } = await supabase
                .from("payments")
                .delete()
                .eq("user_id", uid)
                .eq("provider", "test_gateway");
              if (error) {
                toast.error(error.message);
                return;
              }
              await Promise.all([
                qc.invalidateQueries({ queryKey: ["finance"] }),
                qc.invalidateQueries({ queryKey: ["dashboard"] }),
                qc.invalidateQueries({ queryKey: ["flows-overview"] }),
              ]);
              toast.success("Pedidos do Gateway Teste removidos!");
            }}
          >
            Limpar testes
          </Button>
        </div>
      </div>

      {/* Banner CashX Pay Ativo */}
      <div className="rounded-2xl border border-cyan-500/30 bg-gradient-to-r from-cyan-950/40 via-blue-950/30 to-black p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-lg">
        <div className="flex items-center gap-3">
          <span className="flex size-10 items-center justify-center rounded-xl bg-cyan-500/20 text-cyan-400 border border-cyan-500/40">
            <Wallet className="size-5" />
          </span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-bold text-white text-sm">CashX Pay — PIX & Pagamentos Internacionais</h3>
              <Badge className="bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 text-[10px]">
                Ativa e Conectada
              </Badge>
            </div>
            <p className="text-xs text-zinc-400">
              9,9% na venda aprovada (PIX e Internacional) e 10% para antecipar o saque em 7 dias.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <Badge variant="outline" className="border-cyan-500/40 bg-cyan-500/10 text-cyan-300 text-xs font-semibold px-3 py-1">
            Taxa na Venda: 9,9%
          </Badge>
          <Badge variant="outline" className="border-amber-500/40 bg-amber-500/10 text-amber-300 text-xs font-semibold px-3 py-1">
            Antecipação (7 dias): 10%
          </Badge>
        </div>
      </div>

      {/* Cards de Saldo */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {cards.map((c) => (
          <div key={c.label} className="panel p-5 border-white/10 bg-[#0e0e11]/80 backdrop-blur">
            <div className="flex items-center justify-between">
              <span className="text-xs uppercase tracking-wide text-zinc-400">{c.label}</span>
              <c.icon className="size-4 text-cyan-400" />
            </div>
            {isLoading ? (
              <Skeleton className="mt-3 h-8 w-24" />
            ) : (
              <p className="mt-2 font-display text-2xl font-black text-white">{c.value}</p>
            )}
          </div>
        ))}
      </div>

      {/* Engrenagem de Conversão PIX (Métricas SharkBot) */}
      <div className="rounded-2xl border border-[#1049B8]/35 bg-[#09090E]/90 p-5 backdrop-blur space-y-4 shadow-xl">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <Flame className="size-4 text-amber-400" />
              Engrenagem de Conversão PIX & Recuperação
            </h3>
            <p className="text-xs text-zinc-400">
              Acompanhe em tempo real PIX gerados, taxa de aprovação, ticket médio e saldo recuperável.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: "today", label: "Hoje" },
                { id: "7d", label: "7 dias" },
                { id: "30d", label: "30 dias" },
                { id: "all", label: "Tudo" },
              ] as const
            ).map((opt) => (
              <Button
                key={opt.id}
                type="button"
                size="sm"
                variant={periodFilter === opt.id ? "default" : "outline"}
                onClick={() => setPeriodFilter(opt.id)}
                className={
                  periodFilter === opt.id
                    ? "bg-gradient-to-r from-[#1049B8] to-[#38BDF8] text-white text-xs h-7 px-3"
                    : "border-white/10 text-zinc-400 hover:text-white text-xs h-7 px-3"
                }
              >
                {opt.label}
              </Button>
            ))}
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-xl border border-white/10 bg-black/50 p-4 space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] uppercase tracking-wider text-zinc-400">PIX Gerados vs. Pagos</span>
              <Receipt className="size-4 text-[#38BDF8]" />
            </div>
            <p className="font-display text-xl font-black text-white">
              {paidCount}{" "}
              <span className="text-xs font-normal text-zinc-400">pagos / {generatedCount} gerados</span>
            </p>
            <p className="text-[11px] text-zinc-400">Volume gerado: {formatBRL(generatedGrossCents)}</p>
          </div>

          <div className="rounded-xl border border-white/10 bg-black/50 p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] uppercase tracking-wider text-zinc-400">Taxa de Conversão PIX</span>
              <Percent className="size-4 text-emerald-400" />
            </div>
            <p className="font-display text-xl font-black text-emerald-400">{pixConversionRate.toFixed(1)}%</p>
            <div className="h-1.5 w-full rounded-full bg-zinc-800 overflow-hidden">
              <div
                className="h-full rounded-full bg-gradient-to-r from-[#1049B8] to-emerald-400 transition-all"
                style={{ width: `${Math.min(100, Math.max(0, pixConversionRate))}%` }}
              />
            </div>
          </div>

          <div className="rounded-xl border border-white/10 bg-black/50 p-4 space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] uppercase tracking-wider text-zinc-400">Ticket Médio Aprovado</span>
              <CheckCircle2 className="size-4 text-emerald-400" />
            </div>
            <p className="font-display text-xl font-black text-white">{formatBRL(averageTicketCents)}</p>
            <p className="text-[11px] text-zinc-400">
              Bruto {formatBRL(paidGrossCents)} · Líq. {formatBRL(paidNetCents)}
            </p>
          </div>

          <div className="rounded-xl border border-amber-500/25 bg-amber-500/5 p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] uppercase tracking-wider text-amber-300">PIX Pendente Recuperável</span>
              <Clock className="size-4 text-amber-400" />
            </div>
            <p className="font-display text-xl font-black text-amber-400">
              {formatBRL(pendingGrossCents)}
            </p>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-zinc-400">{pendingCount} aguardando</span>
              <Link
                to="/app/remarketing"
                className="text-[11px] font-bold text-[#38BDF8] hover:underline whitespace-nowrap"
              >
                Recuperar no Remarketing →
              </Link>
            </div>
          </div>
        </div>
      </div>

      {/* PEDIR SAQUE VIA PIX NA MESMA TELA */}
      <div className="rounded-2xl border border-white/10 bg-[#0e0e11]/80 p-6 backdrop-blur shadow-xl">
        <WithdrawalForm
          available={wallet?.available_cents ?? 0}
          feeCents={data?.settings?.withdrawal_fee_cents ?? 500}
          minCents={data?.settings?.min_withdrawal_cents ?? 1000}
          onDone={() => {
            qc.invalidateQueries({ queryKey: ["finance"] });
            qc.invalidateQueries({ queryKey: ["notifications"] });
          }}
        />
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        {[
          { label: "Total recebido", value: wallet?.total_received_cents ?? 0 },
          { label: "Total sacado", value: wallet?.total_withdrawn_cents ?? 0 },
          { label: "Total de taxas", value: wallet?.total_fees_cents ?? 0 },
        ].map((s) => (
          <div key={s.label} className="rounded-xl border border-white/5 bg-[#0e0e11]/60 p-4">
            <p className="text-xs uppercase tracking-wide text-zinc-400">{s.label}</p>
            <p className="mt-1 font-display text-lg font-bold text-white">{formatBRL(s.value)}</p>
          </div>
        ))}
      </div>

      <div className="panel p-5 border-white/10 bg-[#0e0e11]/80 backdrop-blur">
        <p className="text-sm font-semibold text-white">Recebimentos dos últimos 30 dias</p>
        <div className="mt-4 h-56">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={daily}>
              <defs>
                <linearGradient id="gFin" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#00d2ff" stopOpacity={0.5} />
                  <stop offset="100%" stopColor="#8b5cf6" stopOpacity={0.0} />
                </linearGradient>
              </defs>
              <CartesianGrid stroke="rgba(255,255,255,0.05)" vertical={false} />
              <XAxis dataKey="day" stroke="#71717a" fontSize={11} tickLine={false} axisLine={false} />
              <YAxis stroke="#71717a" fontSize={11} tickLine={false} axisLine={false} />
              <Tooltip
                contentStyle={{
                  background: "#0d0e14",
                  border: "1px solid rgba(6,182,212,0.3)",
                  borderRadius: "8px",
                  fontSize: "12px",
                  color: "#fff",
                }}
              />
              <Area type="monotone" dataKey="valor" stroke="#00d2ff" fill="url(#gFin)" strokeWidth={2} />
            </AreaChart>
          </ResponsiveContainer>
        </div>
        <div className="mt-4 grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
          {monthly.map((m) => (
            <div key={m.key} className="rounded-lg border border-white/5 bg-black/40 p-3">
              <p className="text-xs capitalize text-zinc-400">{m.label}</p>
              <p className="mt-1 font-display text-base font-bold text-white">{formatBRL(m.total)}</p>
            </div>
          ))}
        </div>
      </div>

      <Tabs defaultValue="charges" className="mt-6">
        <TabsList className="bg-zinc-900 border border-white/5">
          <TabsTrigger value="charges" className="data-[state=active]:bg-cyan-600 data-[state=active]:text-white">
            Cobranças & Vendas
          </TabsTrigger>
          <TabsTrigger value="withdrawals" className="data-[state=active]:bg-cyan-600 data-[state=active]:text-white">
            Histórico de Saques PIX
          </TabsTrigger>
          <TabsTrigger value="ledger" className="data-[state=active]:bg-cyan-600 data-[state=active]:text-white">
            Extrato Detalhado
          </TabsTrigger>
        </TabsList>

        <TabsContent value="charges" className="mt-4">
          <ChargesTable charges={data?.charges ?? []} />
        </TabsContent>

        <TabsContent value="ledger" className="mt-4">
          {(data?.ledger.length ?? 0) === 0 ? (
            <EmptyState title="Extrato vazio" description="Movimentações financeiras aparecem aqui." />
          ) : (
            <div className="panel overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Data</TableHead>
                    <TableHead>Tipo</TableHead>
                    <TableHead>Descrição</TableHead>
                    <TableHead>Valor</TableHead>
                    <TableHead>Taxa</TableHead>
                    <TableHead>Líquido</TableHead>
                    <TableHead>Situação</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data?.ledger.map((l) => (
                    <TableRow key={l.id}>
                      <TableCell className="text-muted-foreground">{formatDate(l.created_at)}</TableCell>
                      <TableCell>{ledgerTypeLabels[l.type] ?? l.type}</TableCell>
                      <TableCell className="text-muted-foreground">{l.description ?? "—"}</TableCell>
                      <TableCell>{formatBRL(l.amount_cents)}</TableCell>
                      <TableCell>{formatBRL(l.fee_cents)}</TableCell>
                      <TableCell className={l.net_cents < 0 ? "text-destructive" : ""}>
                        {formatBRL(l.net_cents)}
                      </TableCell>
                      <TableCell>
                        <Badge variant={l.status === "completed" ? "default" : "secondary"}>
                          {l.status === "completed" ? "Concluído" : l.status === "pending" ? "Pendente" : "Estornado"}
                        </Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </TabsContent>

        <TabsContent value="withdrawals" className="mt-4 space-y-4">
          <WithdrawalForm
            available={wallet?.available_cents ?? 0}
            feeCents={data?.settings?.withdrawal_fee_cents ?? 500}
            minCents={data?.settings?.min_withdrawal_cents ?? 1000}
            onDone={() => {
              qc.invalidateQueries({ queryKey: ["finance"] });
              qc.invalidateQueries({ queryKey: ["notifications"] });
            }}
          />
          {(data?.withdrawals.length ?? 0) === 0 ? (
            <EmptyState title="Nenhum saque" description="Suas solicitações de saque aparecem aqui." />
          ) : (
            <div className="panel overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Data</TableHead>
                    <TableHead>Chave PIX</TableHead>
                    <TableHead>Valor</TableHead>
                    <TableHead>Taxa</TableHead>
                    <TableHead>Líquido</TableHead>
                    <TableHead>Situação</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data?.withdrawals.map((w) => (
                    <TableRow key={w.id}>
                      <TableCell className="text-muted-foreground">{formatDate(w.created_at)}</TableCell>
                      <TableCell>
                        {w.pix_key}
                        <span className="ml-2 text-xs text-muted-foreground">
                          {pixKeyTypeLabels[w.pix_key_type] ?? w.pix_key_type}
                        </span>
                      </TableCell>
                      <TableCell>{formatBRL(w.amount_cents)}</TableCell>
                      <TableCell>{formatBRL(w.fee_cents)}</TableCell>
                      <TableCell>{formatBRL(w.net_cents)}</TableCell>
                      <TableCell>
                        <Badge
                          variant={
                            w.status === "paid" ? "default" : w.status === "rejected" ? "destructive" : "secondary"
                          }
                          title={w.rejection_reason ?? undefined}
                        >
                          {withdrawalStatusLabels[w.status] ?? w.status}
                        </Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}

type Charge = {
  id: string;
  amount_cents: number;
  fee_cents: number;
  net_cents: number;
  currency?: string | null;
  status: string;
  description: string | null;
  product_name: string | null;
  pix_code: string | null;
  expires_at: string | null;
  created_at: string;
  paid_at: string | null;
};

function ChargesTable({ charges }: { charges: Charge[] }) {
  const [selected, setSelected] = useState<Charge | null>(null);
  const [statusFilter, setStatusFilter] = useState<"all" | "approved" | "pending">("all");
  const [searchQuery, setSearchQuery] = useState("");

  if (charges.length === 0) {
    return <EmptyState title="Nenhuma cobrança" description="Cobranças PIX geradas pelos fluxos aparecem aqui." />;
  }

  const paidTotal = charges.filter((c) => c.status === "approved").length;
  const pendingTotal = charges.filter((c) => c.status === "pending").length;
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const visibleCharges = charges.filter((c) => {
    if (statusFilter !== "all" && c.status !== statusFilter) return false;
    if (!normalizedQuery) return true;
    const text = `${c.product_name ?? ""} ${c.description ?? ""} ${c.id}`.toLowerCase();
    return text.includes(normalizedQuery);
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: "all", label: `Todas (${charges.length})` },
              { id: "approved", label: `Pagas (${paidTotal})` },
              { id: "pending", label: `Pendentes (${pendingTotal})` },
            ] as const
          ).map((pill) => (
            <Button
              key={pill.id}
              type="button"
              size="sm"
              variant={statusFilter === pill.id ? "default" : "outline"}
              onClick={() => setStatusFilter(pill.id)}
              className="text-xs h-8"
            >
              {pill.label}
            </Button>
          ))}
        </div>

        <div className="relative w-full sm:w-72">
          <Search className="size-3.5 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <Input
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Buscar produto, descrição ou ID..."
            className="pl-8 h-8 text-xs"
          />
        </div>
      </div>

      <div className="panel overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Produto</TableHead>
              <TableHead>Valor</TableHead>
              <TableHead>Taxa</TableHead>
              <TableHead>Líquido</TableHead>
              <TableHead>Situação</TableHead>
              <TableHead>Criada em</TableHead>
              <TableHead className="text-right">PIX</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visibleCharges.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7} className="text-center text-xs text-muted-foreground py-8">
                  Nenhuma cobrança encontrada com este filtro.
                </TableCell>
              </TableRow>
            ) : (
              visibleCharges.map((c) => (
                <TableRow key={c.id}>
                  <TableCell className="font-medium">{c.product_name ?? c.description ?? "—"}</TableCell>
                  <TableCell>
                    {c.status !== "approved" && c.currency && c.currency.toUpperCase() !== "BRL"
                      ? `${c.currency.toUpperCase() === "EUR" ? "€" : c.currency.toUpperCase() === "GBP" ? "£" : "$"} ${(c.amount_cents / 100).toFixed(2)} ${c.currency.toUpperCase()}`
                      : formatBRL(c.amount_cents)}
                  </TableCell>
                  <TableCell>{formatBRL(c.fee_cents ?? 0)}</TableCell>
                  <TableCell>{formatBRL(c.net_cents ?? 0)}</TableCell>
                  <TableCell>
                    <Badge
                      variant={
                        c.status === "approved" ? "default" : c.status === "pending" ? "secondary" : "outline"
                      }
                    >
                      {paymentStatusLabels[c.status] ?? c.status}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-muted-foreground">{formatDate(c.created_at)}</TableCell>
                  <TableCell className="text-right">
                    <div className="inline-flex items-center justify-end gap-1.5">
                      {c.pix_code ? (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            void navigator.clipboard.writeText(c.pix_code ?? "");
                            toast.success("Código PIX copiado!");
                          }}
                        >
                          <Copy className="size-3.5 mr-1" /> Copiar PIX
                        </Button>
                      ) : null}
                      <Button size="sm" variant="secondary" disabled={!c.pix_code} onClick={() => setSelected(c)}>
                        Ver QR Code
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      {selected?.pix_code ? <PixCard charge={selected} /> : null}
    </div>
  );
}

function PixCard({ charge }: { charge: Charge }) {
  const [qr, setQr] = useState<string>("");
  const code = charge.pix_code ?? "";
  // QR Code e copia e cola saem exatamente do mesmo BR Code validado.
  const check = validatePixCode(code);

  useEffect(() => {
    let active = true;
    if (!check.valid) {
      setQr("");
      return;
    }
    QRCode.toDataURL(code, { margin: 1, width: 220 })
      .then((url) => {
        if (active) setQr(url);
      })
      .catch(() => setQr(""));
    return () => {
      active = false;
    };
  }, [code, check.valid]);

  if (!check.valid) {
    return (
      <div className="panel space-y-2 border-destructive/40 p-5">
        <p className="font-display text-lg font-bold text-destructive">BR Code inválido</p>
        <p className="text-sm text-muted-foreground">
          Esta cobrança não gerou um código PIX válido e seria recusada pelo banco. Tente gerar a cobrança novamente.
        </p>
        <ul className="list-inside list-disc text-xs text-destructive">
          {check.errors.map((e: string) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      </div>
    );
  }

  return (
    <div className="panel flex flex-col items-start gap-4 p-5 sm:flex-row">
      {qr ? (
        <img src={qr} alt={`QR Code PIX de ${charge.product_name ?? "cobrança"}`} className="rounded-md" />
      ) : (
        <Skeleton className="size-[220px]" />
      )}
      <div className="min-w-0 flex-1">
        <p className="font-display text-lg font-bold">{charge.product_name ?? charge.description}</p>
        <p className="text-sm text-muted-foreground">{formatBRL(charge.amount_cents)}</p>
        {charge.expires_at ? (
          <p className="mt-1 text-xs text-muted-foreground">Expira em {formatDate(charge.expires_at)}</p>
        ) : null}
        <p className="mt-3 break-all rounded-md border border-border p-3 font-mono text-xs">{code}</p>
        <Button
          size="sm"
          className="mt-3"
          onClick={() => {
            void navigator.clipboard.writeText(code);
            toast.success("Código PIX copiado");
          }}
        >
          <Copy /> Copiar código
        </Button>
      </div>
    </div>
  );
}


function WithdrawalForm({
  available,
  feeCents,
  minCents,
  onDone,
}: {
  available: number;
  feeCents: number;
  minCents: number;
  onDone: () => void;
}) {
  const [amount, setAmount] = useState("");
  const [pixKey, setPixKey] = useState("");
  const [pixKeyType, setPixKeyType] = useState("cpf");
  const [anticipate, setAnticipate] = useState(false);

  const submit = useMutation({
    mutationFn: async () => {
      const cents = toCents(amount);
      if (!Number.isFinite(cents) || cents < minCents) {
        throw new Error(`Valor mínimo de saque: ${formatBRL(minCents)}`);
      }
      if (cents > available) throw new Error("Saldo disponível insuficiente");
      const result = await requestWithdrawal({
        data: {
          amountCents: cents,
          pixKey: pixKey.trim(),
          pixKeyType: pixKeyType as "cpf" | "cnpj" | "email" | "phone" | "random",
          anticipate,
        },
      });
      if (!result.ok) throw new Error(result.message);
    },
    onSuccess: () => {
      toast.success(
        anticipate
          ? "Saque antecipado (7 dias) solicitado — aguardando repasse"
          : "Saque padrão solicitado — aguardando repasse",
      );
      setAmount("");
      setPixKey("");
      onDone();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const cents = amount ? toCents(amount) : 0;
  const appliedFeeCents = anticipate ? Math.round(cents * 0.1) : feeCents;

  return (
    <div className="panel p-5">
      <p className="text-sm font-medium">Solicitar saque</p>
      <div className="mt-2 rounded-xl border border-cyan-500/25 bg-cyan-500/5 px-3.5 py-2.5 text-xs text-zinc-200 flex flex-wrap items-center justify-between gap-2">
        <span>
          <strong className="text-cyan-300">Taxas CASH BOT:</strong> 9,9% na venda aprovada (PIX e Internacional) ·{" "}
          <strong className="text-amber-300">Antecipação para 7 dias: 10%</strong> · Saque padrão: 0% extra.
        </span>
        <span className="text-[11px] text-zinc-400">
          Disponível: {formatBRL(available)} · Mínimo: {formatBRL(minCents)}
        </span>
      </div>
      <div className="mt-4 grid gap-4 sm:grid-cols-5">
        <div className="space-y-2">
          <Label htmlFor="wd-amount">Valor (R$)</Label>
          <Input
            id="wd-amount"
            inputMode="decimal"
            maxLength={12}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="100,00"
          />
        </div>
        <div className="space-y-2">
          <Label>Modalidade</Label>
          <Select value={anticipate ? "7d" : "standard"} onValueChange={(v) => setAnticipate(v === "7d")}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="standard">Padrão (0% extra)</SelectItem>
              <SelectItem value="7d">Antecipar 7 dias (10%)</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-2">
          <Label>Tipo de chave</Label>
          <Select value={pixKeyType} onValueChange={setPixKeyType}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(pixKeyTypeLabels).map(([v, l]) => (
                <SelectItem key={v} value={v}>
                  {l}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-2">
          <Label htmlFor="wd-key">Chave PIX</Label>
          <Input
            id="wd-key"
            maxLength={140}
            value={pixKey}
            onChange={(e) => setPixKey(e.target.value)}
            placeholder="sua chave PIX"
          />
        </div>
        <div className="flex items-end">
          <Button
            className="w-full"
            disabled={submit.isPending || !amount || pixKey.trim().length < 4}
            onClick={() => submit.mutate()}
          >
            <ArrowDownToLine /> Solicitar
          </Button>
        </div>
      </div>
      {cents > 0 ? (
        <p className="mt-3 text-xs text-muted-foreground">
          {anticipate
            ? `Antecipação 7 dias (10%): taxa de ${formatBRL(appliedFeeCents)} · Você receberá ${formatBRL(Math.max(cents - appliedFeeCents, 0))}.`
            : `Saque padrão: você receberá ${formatBRL(Math.max(cents - appliedFeeCents, 0))} (taxa: ${formatBRL(appliedFeeCents)}).`}
        </p>
      ) : null}
    </div>
  );
}

