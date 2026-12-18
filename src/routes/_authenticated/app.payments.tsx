import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { Download } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { updatePaymentStatus } from "@/lib/bot.functions";
import { useIsAdmin } from "@/routes/_authenticated/app";
import { PageHeader, EmptyState } from "@/components/app/PageHeader";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { downloadCsv } from "@/lib/csv";
import { formatBRL, formatDate, paymentStatusLabels } from "@/lib/format";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export const Route = createFileRoute("/_authenticated/app/payments")({
  head: () => ({
    meta: [
      { title: "Pagamentos | CASH BOT" },
      { name: "description", content: "Acompanhe cobranças PIX, situação e receita gerada pelos seus bots." },
      { property: "og:title", content: "Pagamentos | CASH BOT" },
      { property: "og:description", content: "Acompanhe cobranças PIX e receita gerada pelos seus bots." },
    ],
  }),
  component: PaymentsPage,
});

type PaymentStatus = "pending" | "approved" | "failed" | "refunded";

type Payment = {
  id: string;
  amount_cents: number;
  net_cents: number | null;
  currency: string | null;
  method: string;
  status: PaymentStatus;
  description: string | null;
  created_at: string;
  paid_at: string | null;
  leads: { name: string | null; telegram_username: string | null } | null;
};

function formatCurrencyValue(cents: number, currencyRaw?: string | null): string {
  const curr = (currencyRaw || "BRL").toUpperCase();
  const v = (cents || 0) / 100;
  if (curr === "BRL") return `R$ ${v.toFixed(2).replace(".", ",")}`;
  if (curr === "EUR") return `€ ${v.toFixed(2).replace(".", ",")} EUR`;
  if (curr === "GBP") return `£ ${v.toFixed(2)} GBP`;
  return `$ ${v.toFixed(2)} ${curr}`;
}

const badgeVariant: Record<PaymentStatus, "default" | "secondary" | "destructive" | "outline"> = {
  approved: "default",
  pending: "secondary",
  failed: "destructive",
  refunded: "outline",
};

function PaymentsPage() {
  const qc = useQueryClient();
  const [status, setStatus] = useState("all");
  const { data: isAdmin } = useIsAdmin();

  const { data: payments, isLoading } = useQuery({
    queryKey: ["payments", status],
    queryFn: async () => {
      const { data: userData } = await supabase.auth.getUser();
      const uid = userData.user?.id;
      if (!uid) return [] as Payment[];
      let q = supabase
        .from("payments")
        .select("id,amount_cents,net_cents,currency,method,status,description,created_at,paid_at,leads(name,telegram_username)")
        .eq("user_id", uid)
        .order("created_at", { ascending: false })
        .limit(200);
      if (status !== "all") q = q.eq("status", status as PaymentStatus);
      const { data, error } = await q;
      if (error) throw error;
      return (data ?? []) as unknown as Payment[];
    },
  });

  const changeStatus = useMutation({
    mutationFn: async (vars: { paymentId: string; status: PaymentStatus }) => {
      const result = await updatePaymentStatus({ data: vars });
      if (!result.ok) throw new Error(result.message);
      return vars.status;
    },
    onSuccess: (next) => {
      toast.success(
        next === "approved"
          ? "Pagamento confirmado — entrega automática disparada"
          : "Situação atualizada",
      );
      qc.invalidateQueries({ queryKey: ["payments"] });
      qc.invalidateQueries({ queryKey: ["notifications"] });
      qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
    onError: (e: Error) => toast.error(e.message || "Não foi possível atualizar"),
  });

  const total = (payments ?? []).filter((p) => p.status === "approved").reduce((s, p) => s + p.amount_cents, 0);

  return (
    <div>
      <PageHeader
        title="Pagamentos"
        description="Acompanhe em tempo real todas as vendas PIX e internacionais processadas pela CashX."
        action={
          <Button
            variant="secondary"
            disabled={(payments?.length ?? 0) === 0}
            onClick={() =>
              downloadCsv(
                `pagamentos-${new Date().toISOString().slice(0, 10)}.csv`,
                ["Cliente", "Descrição", "Método", "Valor (R$)", "Situação", "Criado em", "Pago em"],
                (payments ?? []).map((p) => [
                  p.leads?.name ?? p.leads?.telegram_username ?? "",
                  p.description ?? "",
                  p.method,
                  (p.amount_cents / 100).toFixed(2).replace(".", ","),
                  paymentStatusLabels[p.status] ?? p.status,
                  formatDate(p.created_at),
                  p.paid_at ? formatDate(p.paid_at) : "",
                ]),
              )
            }
          >
            <Download /> Exportar CSV
          </Button>
        }
      />

      <div className="panel mb-4 flex flex-wrap items-end justify-between gap-4 p-4">
        <div className="w-56 space-y-2">
          <Label>Situação</Label>
          <Select value={status} onValueChange={setStatus}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todas</SelectItem>
              {Object.entries(paymentStatusLabels).map(([v, l]) => (
                <SelectItem key={v} value={v}>
                  {l}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="text-right">
          <p className="text-xs uppercase tracking-wide text-muted-foreground">Total aprovado</p>
          <p className="font-display text-xl font-bold">{formatBRL(total)}</p>
        </div>
      </div>

      {isLoading ? (
        <Skeleton className="h-40 w-full" />
      ) : (payments?.length ?? 0) === 0 ? (
        <EmptyState
          title="Nenhum pagamento registrado"
          description="Cobranças criadas pelas etapas de pagamento aparecem aqui."
        />
      ) : (
        <div className="panel overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Cliente</TableHead>
                <TableHead>Descrição</TableHead>
                <TableHead>Método</TableHead>
                <TableHead>Valor</TableHead>
                <TableHead>Situação</TableHead>
                <TableHead>Criado em</TableHead>
                <TableHead>Pago em</TableHead>
                <TableHead className="text-right">Alterar</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {payments?.map((p) => (
                <TableRow key={p.id}>
                  <TableCell className="font-medium">
                    {p.leads?.name ??
                      (p.leads?.telegram_username ? `@${p.leads.telegram_username}` : "—")}
                  </TableCell>
                  <TableCell className="text-muted-foreground">{p.description ?? "—"}</TableCell>
                  <TableCell className="uppercase">
                    {p.method} {p.currency && p.currency !== "BRL" ? `(${p.currency})` : ""}
                  </TableCell>
                  <TableCell>
                    {p.status === "approved" ? (
                      <div className="leading-tight">
                        <span className="font-semibold text-emerald-400">
                          {formatBRL(
                            p.net_cents && p.net_cents > 0
                              ? p.net_cents
                              : Math.max(0, p.amount_cents - Math.floor((p.amount_cents * 9.9) / 100)),
                          )}
                        </span>
                        <span className="block text-[10px] text-zinc-400">
                          Líq. (-9,9%) · Bruto {formatBRL(p.amount_cents)}
                        </span>
                      </div>
                    ) : (
                      formatCurrencyValue(p.amount_cents, p.currency)
                    )}
                  </TableCell>
                  <TableCell>
                    <Badge
                      variant="outline"
                      className={
                        p.status === "approved"
                          ? "border-emerald-500/30 bg-emerald-950/25 text-emerald-400 font-semibold"
                          : p.status === "pending"
                          ? "border-amber-500/30 bg-amber-950/25 text-amber-400 font-semibold"
                          : p.status === "failed"
                          ? "border-rose-500/30 bg-rose-950/25 text-rose-400 font-semibold"
                          : "border-zinc-700 bg-zinc-900/60 text-zinc-400 font-medium"
                      }
                    >
                      {paymentStatusLabels[p.status]}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-muted-foreground">{formatDate(p.created_at)}</TableCell>
                  <TableCell className="text-muted-foreground">{formatDate(p.paid_at)}</TableCell>
                  <TableCell className="text-right">
                    {isAdmin ? (
                      <Select
                        value={p.status}
                        onValueChange={(v) =>
                          changeStatus.mutate({ paymentId: p.id, status: v as PaymentStatus })
                        }
                        disabled={changeStatus.isPending}
                      >
                        <SelectTrigger className="ml-auto w-36">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {Object.entries(paymentStatusLabels).map(([v, l]) => (
                            <SelectItem key={v} value={v}>
                              {l}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : (
                      <span className="text-xs text-zinc-500">
                        {p.status === "approved" ? "Confirmado CashX" : "Automático"}
                      </span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}

