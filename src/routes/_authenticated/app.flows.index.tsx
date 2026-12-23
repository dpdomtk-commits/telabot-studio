import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";
import { toast } from "sonner";
import {
  Plus,
  Trash2,
  Copy,
  Archive,
  ArchiveRestore,
  Workflow,
  Users,
  Target,
  Wallet,
  Repeat,
  TrendingUp,
  PencilLine,
  Download,
  Upload,
  Share2,
  LayoutList,
  Clock,
  Sparkles,
} from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useBots } from "./app.bots";
import { duplicateFlow } from "@/lib/flow.functions";
import { exportFlow, importFlow, shareFlow } from "@/lib/flow-share.functions";
import { defaultAdvancedConfig, defaultSimplePixConfig, isSimplePixFlow } from "@/lib/flow-advanced";
import { PageHeader, EmptyState } from "@/components/app/PageHeader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { formatBRL, formatDate } from "@/lib/format";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export const Route = createFileRoute("/_authenticated/app/flows/")({
  head: () => ({
    meta: [
      { title: "Fluxos | CASH BOT" },
      {
        name: "description",
        content:
          "Crie e gerencie seus funis de vendas no Telegram com boas-vindas, planos, upsell, downsell e PIX.",
      },
      { property: "og:title", content: "Fluxos | CASH BOT" },
      { property: "og:description", content: "Fluxos simples e avançados para vendas no Telegram com PIX." },
    ],
  }),
  component: FlowsPage,
});

type FlowStatus = "draft" | "active" | "archived";
type FlowMode = "simple" | "advanced";

export type FlowRow = {
  id: string;
  name: string;
  description: string | null;
  bot_id: string;
  status: FlowStatus;
  mode: FlowMode;
  share_code: string | null;
  is_active: boolean;
  simple_config?: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
  bots: { name: string } | null;
};

const statusLabels: Record<FlowStatus, string> = {
  draft: "Rascunho",
  active: "Ativo",
  archived: "Arquivado",
};

const statusVariant: Record<FlowStatus, "default" | "secondary" | "outline"> = {
  active: "default",
  draft: "secondary",
  archived: "outline",
};

function FlowsPage() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { data: bots } = useBots();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [botId, setBotId] = useState("");
  const [flowType, setFlowType] = useState<"simple_pix" | "international">("simple_pix");

  const [filter, setFilter] = useState<"live" | "archived">("live");

  const [importOpen, setImportOpen] = useState(false);
  const [importBotId, setImportBotId] = useState("");
  const [importCode, setImportCode] = useState("");
  const [importJson, setImportJson] = useState("");

  const [shareFlowRow, setShareFlowRow] = useState<FlowRow | null>(null);
  const [shareCode, setShareCode] = useState<string | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: ["flows-overview"],
    queryFn: async () => {
      const { data: userData } = await supabase.auth.getUser();
      const uid = userData.user?.id;
      if (!uid) return { flows: [] as FlowRow[], leads: [], payments: [], conversions: 0, revenue: 0, subscribers: 0 };
      const [flows, leads, payments, subscriptions] = await Promise.all([
        supabase
          .from("flows")
          .select(
            "id,name,description,bot_id,status,mode,share_code,is_active,simple_config,created_at,updated_at,bots(name)",
          )
          .eq("user_id", uid)
          .order("updated_at", { ascending: false }),
        supabase.from("leads").select("id,bot_id,status").eq("user_id", uid),
        supabase
          .from("payments")
          .select("bot_id,flow_id,amount_cents,net_cents,status,provider")
          .eq("user_id", uid)
          .or("provider.is.null,provider.neq.test_gateway"),
        supabase.from("subscriptions").select("id,amount_cents,interval_days,status").eq("user_id", uid),
      ]);
      const approved = (payments.data ?? []).filter((p) => p.status === "approved");
      const activeSubs = (subscriptions.data ?? []).filter((s) => s.status === "active");
      return {
        flows: (flows.data ?? []) as unknown as FlowRow[],
        leads: leads.data ?? [],
        payments: payments.data ?? [],
        conversions: (leads.data ?? []).filter((l) => l.status === "converted").length,
        revenue: approved.reduce((s, p) => s + (p.net_cents ?? p.amount_cents), 0),
        subscribers: activeSubs.length,
        mrr: activeSubs.reduce(
          (s, sub) => s + Math.round((sub.amount_cents * 30) / Math.max(sub.interval_days, 1)),
          0,
        ),
      };
    },
  });

  const create = useMutation({
    mutationFn: async () => {
      const parsed = z
        .object({
          name: z.string().trim().min(2, "Informe um nome").max(80),
          description: z.string().trim().max(280).optional(),
          botId: z.string().uuid("Escolha um bot"),
        })
        .parse({ name, description: description.trim() || undefined, botId });
      const { data: userData } = await supabase.auth.getUser();
      if (!userData.user) throw new Error("Sessão expirada");
      const targetMode: FlowMode = "simple";
      const baseCfg: any = flowType === "simple_pix" ? defaultSimplePixConfig() : defaultAdvancedConfig();
      baseCfg.bots.linkedBots = [parsed.botId];
      const { data: flow, error } = await supabase
        .from("flows")
        .insert({
          name: parsed.name,
          description: parsed.description ?? null,
          bot_id: parsed.botId,
          user_id: userData.user.id,
          status: "draft",
          mode: targetMode,
          simple_config: baseCfg as never,
        })
        .select("id")
        .maybeSingle();
      if (error) throw error;

      return { flowId: flow?.id ?? null };
    },
    onSuccess: (res) => {
      toast.success("Fluxo criado");
      setOpen(false);
      setName("");
      setDescription("");
      qc.invalidateQueries({ queryKey: ["flows-overview"] });
      if (!res?.flowId) return;
      navigate({ to: "/app/flows/$flowId/simple", params: { flowId: res.flowId } });
    },

    onError: (e: Error) => toast.error(e.message),
  });

  const setStatus = useMutation({
    mutationFn: async (vars: { id: string; status: FlowStatus }) => {
      const { error } = await supabase
        .from("flows")
        .update({ status: vars.status, is_active: vars.status === "active" })
        .eq("id", vars.id);
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("Fluxo atualizado");
      qc.invalidateQueries({ queryKey: ["flows-overview"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });




  const duplicate = useMutation({
    mutationFn: async (flowId: string) => {
      const result = await duplicateFlow({ data: { flowId } });
      if (!result.ok) throw new Error(result.message);
    },
    onSuccess: () => {
      toast.success("Fluxo duplicado");
      qc.invalidateQueries({ queryKey: ["flows-overview"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const exportOne = useMutation({
    mutationFn: async (flow: FlowRow) => {
      const result = await exportFlow({ data: { flowId: flow.id } });
      if (!result.ok || !result.payload) throw new Error(result.message);
      const blob = new Blob([JSON.stringify(result.payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${flow.name.replace(/[^\w-]+/g, "-").toLowerCase()}.cashx.json`;
      link.click();
      URL.revokeObjectURL(url);
    },
    onSuccess: () => toast.success("Fluxo exportado"),
    onError: (e: Error) => toast.error(e.message),
  });

  const share = useMutation({
    mutationFn: async (flowId: string) => {
      const result = await shareFlow({ data: { flowId } });
      if (!result.ok || !result.code) throw new Error(result.message);
      return result.code;
    },
    onSuccess: (code) => {
      setShareCode(code);
      qc.invalidateQueries({ queryKey: ["flows-overview"] });
      toast.success("Código de compartilhamento pronto");
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const runImport = useMutation({
    mutationFn: async () => {
      if (!importBotId) throw new Error("Escolha o bot de destino");
      const payload = importJson.trim() ? JSON.parse(importJson) : undefined;
      const result: { ok: boolean; message: string; flowId?: string } = await importFlow({
        data: {
          botId: importBotId,
          ...(importCode.trim() ? { code: importCode.trim().toUpperCase() } : {}),
          ...(payload ? { payload } : {}),
        },
      });
      if (!result.ok) throw new Error(result.message);
      return result.flowId ?? null;
    },
    onSuccess: (flowId) => {
      toast.success("Fluxo importado");
      setImportOpen(false);
      setImportCode("");
      setImportJson("");
      qc.invalidateQueries({ queryKey: ["flows-overview"] });
      if (flowId) navigate({ to: "/app/flows/$flowId", params: { flowId } });
    },
    onError: (e: Error) => toast.error(e instanceof SyntaxError ? "JSON inválido" : e.message),
  });

  const remove = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.from("flows").delete().eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("Fluxo excluído");
      qc.invalidateQueries({ queryKey: ["flows-overview"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const allFlows = data?.flows ?? [];
  const liveFlows = allFlows.filter((f) => f.status !== "archived");
  const linkedCount = liveFlows.filter((f) => Boolean(f.bot_id)).length;

  const flows = allFlows.filter((f) => {
    if (filter === "archived") return f.status === "archived";
    return f.status !== "archived";
  });

  const metrics = [
    { label: "Vinculados", value: String(linkedCount), icon: Workflow },
    { label: "Fluxos Ativos", value: String(liveFlows.length), icon: LayoutList },
    { label: "Total de Leads", value: String(data?.leads.length ?? 0), icon: Users },
    { label: "Conversões", value: String(data?.conversions ?? 0), icon: Target },
    { label: "Receita", value: formatBRL(data?.revenue ?? 0), icon: Wallet },
  ];

  return (
    <div>
      <PageHeader
        title="Meus Fluxos"
        description="Crie e gerencie seus funis de vendas no Telegram com boas-vindas, planos, upsell, downsell e PIX."
        action={
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => setImportOpen(true)} disabled={(bots?.length ?? 0) === 0}>
              <Upload /> Importar Fluxo
            </Button>
            <Button onClick={() => setOpen(true)} disabled={(bots?.length ?? 0) === 0}>
              <Plus /> Criar Fluxo ({liveFlows.length}/50)
            </Button>
          </div>
        }
      />

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
        {metrics.map((m) => (
          <div key={m.label} className="panel p-5">
            <div className="flex items-center justify-between">
              <span className="text-xs uppercase tracking-wide text-muted-foreground">{m.label}</span>
              <m.icon className="size-4 text-primary" />
            </div>
            {isLoading ? (
              <Skeleton className="mt-3 h-7 w-20" />
            ) : (
              <p className="mt-2 font-display text-xl font-bold">{m.value}</p>
            )}
          </div>
        ))}
      </div>

      <div className="mt-6 flex flex-wrap items-center gap-2">
        <Button variant={filter === "live" ? "default" : "secondary"} size="sm" onClick={() => setFilter("live")}>
          Todos ({liveFlows.length})
        </Button>
        <Button
          variant={filter === "archived" ? "default" : "secondary"}
          size="sm"
          onClick={() => setFilter("archived")}
        >
          Arquivados
        </Button>
      </div>

      <div className="mt-4">
        {isLoading ? (
          <Skeleton className="h-40 w-full" />
        ) : (bots?.length ?? 0) === 0 ? (
          <EmptyState
            title="Cadastre um bot primeiro"
            description="Todo fluxo roda dentro de um bot do Telegram."
          />
        ) : flows.length === 0 ? (
          <EmptyState
            title={filter === "archived" ? "Nenhum fluxo arquivado" : "Nenhum fluxo ainda"}
            description="Crie um fluxo simples por páginas ou abra o editor visual avançado."
          />
        ) : (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {flows.map((flow) => {
              const flowLeads = (data?.leads ?? []).filter((l) => l.bot_id === flow.bot_id);
              const flowPayments = (data?.payments ?? []).filter(
                (p) => p.flow_id === flow.id || (!p.flow_id && p.bot_id === flow.bot_id),
              );
              const flowPaid = flowPayments.filter((p) => p.status === "approved");
              const flowConversion =
                flowPayments.length > 0 ? ((flowPaid.length / flowPayments.length) * 100).toFixed(1) : "0.0";
              const flowRevenueCents = flowPaid.reduce((s, p) => s + (p.amount_cents || 0), 0);

              return (
                <div
                  key={flow.id}
                  className="panel flex flex-col justify-between p-5 border-white/10 bg-[#09090E]/90 hover:border-cyan-500/40 transition"
                >
                  <div>
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="truncate font-display text-lg font-bold text-white">{flow.name}</p>
                        <p className="text-xs text-cyan-400/90 font-medium">
                          {flow.bots?.name ?? "Sem bot vinculado"}
                        </p>
                      </div>
                      <div className="flex shrink-0 flex-col items-end gap-1">
                        <Badge variant={statusVariant[flow.status]}>{statusLabels[flow.status]}</Badge>
                        {isSimplePixFlow(flow.simple_config as any) ? (
                          <Badge variant="outline" className="border-emerald-500/40 bg-emerald-500/10 text-emerald-300 text-[10px]">
                            🇧🇷 PT-BR · PIX
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="border-cyan-500/30 bg-cyan-500/10 text-cyan-300 text-[10px]">
                            🌎 Internacional
                          </Badge>
                        )}
                      </div>
                    </div>

                    {/* Métricas do Fluxo (Estilo SharkBot) */}
                    <div className="mt-4 grid grid-cols-4 gap-1.5 rounded-xl border border-white/5 bg-black/50 p-2.5 text-center">
                      <div>
                        <p className="text-[10px] uppercase text-zinc-500">Starts</p>
                        <p className="font-bold text-xs text-white mt-0.5">{flowLeads.length}</p>
                      </div>
                      <div>
                        <p className="text-[10px] uppercase text-zinc-500">Pagos</p>
                        <p className="font-bold text-xs text-emerald-400 mt-0.5">{flowPaid.length}</p>
                      </div>
                      <div>
                        <p className="text-[10px] uppercase text-zinc-500">Conv.</p>
                        <p className="font-bold text-xs text-cyan-300 mt-0.5">{flowConversion}%</p>
                      </div>
                      <div>
                        <p className="text-[10px] uppercase text-zinc-500">Receita</p>
                        <p className="font-bold text-[11px] text-emerald-300 mt-0.5 truncate">
                          {formatBRL(flowRevenueCents)}
                        </p>
                      </div>
                    </div>

                    <p className="mt-3 line-clamp-2 text-xs text-muted-foreground">
                      {flow.description ?? "Funil completo com boas-vindas, planos, PIX e automações."}
                    </p>
                    <p className="mt-2 text-[11px] text-muted-foreground">
                      Editado em {formatDate(flow.updated_at)}
                      {flow.share_code ? ` · ${flow.share_code}` : ""}
                    </p>
                  </div>

                  <div className="mt-4 flex flex-wrap items-center gap-2 pt-3 border-t border-white/5">
                    <Button
                      asChild
                      size="sm"
                      className="bg-gradient-to-r from-[#1049B8] to-[#38BDF8] text-white font-bold"
                    >
                      <Link to="/app/flows/$flowId/simple" params={{ flowId: flow.id }}>
                        <LayoutList className="size-3.5 mr-1" /> Editar Fluxo
                      </Link>
                    </Button>
                    <Button asChild size="sm" variant="outline" className="border-white/10">
                      <Link to="/app/remarketing">
                        <Clock className="size-3.5 mr-1 text-amber-400" /> Remarketing
                      </Link>
                    </Button>

                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={duplicate.isPending}
                      onClick={() => duplicate.mutate(flow.id)}
                    >
                      <Copy /> Duplicar
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={exportOne.isPending}
                      onClick={() => exportOne.mutate(flow)}
                    >
                      <Download /> Exportar
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        setShareFlowRow(flow);
                        setShareCode(flow.share_code);
                      }}
                    >
                      <Share2 /> Compartilhar
                    </Button>
                    {flow.status === "archived" ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => setStatus.mutate({ id: flow.id, status: "draft" })}
                      >
                        <ArchiveRestore /> Restaurar
                      </Button>
                    ) : (
                      <>
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() =>
                            setStatus.mutate({
                              id: flow.id,
                              status: flow.status === "active" ? "draft" : "active",
                            })
                          }
                        >
                          {flow.status === "active" ? "Pausar" : "Ativar"}
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => setStatus.mutate({ id: flow.id, status: "archived" })}
                        >
                          <Archive /> Arquivar
                        </Button>
                      </>
                    )}
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={remove.isPending}
                      onClick={() => remove.mutate(flow.id)}
                      aria-label={`Excluir fluxo ${flow.name}`}
                    >
                      <Trash2 />
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-2xl bg-[#09090E] border-white/15 text-white">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Sparkles className="size-5 text-cyan-400" /> Criar Novo Fluxo
            </DialogTitle>
            <DialogDescription className="text-xs text-zinc-400">
              Escolha o nome, o bot conectado e o modo de construção do seu funil de vendas.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label htmlFor="flow-name">Nome do fluxo *</Label>
                <span className="text-[11px] font-mono text-zinc-500">{name.length}/30</span>
              </div>
              <Input
                id="flow-name"
                maxLength={30}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Ex: Funil VIP Mensal"
                className="bg-black/50 border-white/10"
              />
            </div>

            <div className="space-y-2">
              <Label>Bot conectado *</Label>
              <Select value={botId} onValueChange={setBotId}>
                <SelectTrigger className="bg-black/50 border-white/10">
                  <SelectValue placeholder="Selecione um bot" />
                </SelectTrigger>
                <SelectContent>
                  {(bots ?? []).map((b) => (
                    <SelectItem key={b.id} value={b.id}>
                      {b.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label>Tipo de fluxo *</Label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => setFlowType("simple_pix")}
                  className={`rounded-xl border p-3.5 text-left transition ${
                    flowType === "simple_pix"
                      ? "border-emerald-400 bg-emerald-500/15 shadow-sm shadow-emerald-500/20"
                      : "border-white/10 bg-black/40 hover:border-white/25"
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-bold text-white">🇧🇷 Fluxo Simples (PIX)</span>
                    {flowType === "simple_pix" && (
                      <Badge className="bg-emerald-500/20 text-emerald-300 border-emerald-400/40 text-[10px]">
                        Selecionado
                      </Badge>
                    )}
                  </div>
                  <p className="mt-1.5 text-[11px] text-zinc-400 leading-relaxed">
                    Sem escolha de idioma. Somente em Português, vai direto para a oferta e pagamentos via PIX.
                  </p>
                </button>

                <button
                  type="button"
                  onClick={() => setFlowType("international")}
                  className={`rounded-xl border p-3.5 text-left transition ${
                    flowType === "international"
                      ? "border-cyan-400 bg-cyan-500/15 shadow-sm shadow-cyan-500/20"
                      : "border-white/10 bg-black/40 hover:border-white/25"
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-bold text-white">🌎 Fluxo Internacional</span>
                    {flowType === "international" && (
                      <Badge className="bg-cyan-500/20 text-cyan-300 border-cyan-400/40 text-[10px]">
                        Selecionado
                      </Badge>
                    )}
                  </div>
                  <p className="mt-1.5 text-[11px] text-zinc-400 leading-relaxed">
                    Com escolha de idioma (Português / English) e moedas internacionais (BRL, USD, EUR, GBP).
                  </p>
                </button>
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="flow-desc">Descrição (opcional)</Label>
              <Textarea
                id="flow-desc"
                rows={2}
                maxLength={280}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Boas-vindas, oferta dos planos e liberação automática no grupo VIP."
                className="bg-black/50 border-white/10"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setOpen(false)}>
              Cancelar
            </Button>
            <Button
              disabled={create.isPending}
              onClick={() => create.mutate()}
              className="bg-gradient-to-r from-[#1049B8] to-[#38BDF8] text-white font-bold"
            >
              Criar fluxo
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={importOpen} onOpenChange={setImportOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Importar fluxo</DialogTitle>
            <DialogDescription>
              Use um código FLOW-XXXXXX ou cole o JSON exportado. Tokens, chaves PIX, dados financeiros e leads não
              são importados.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label>Bot de destino</Label>
              <Select value={importBotId} onValueChange={setImportBotId}>
                <SelectTrigger>
                  <SelectValue placeholder="Selecione um bot" />
                </SelectTrigger>
                <SelectContent>
                  {(bots ?? []).map((b) => (
                    <SelectItem key={b.id} value={b.id}>
                      {b.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="flow-code">Código do fluxo</Label>
              <Input
                id="flow-code"
                value={importCode}
                maxLength={20}
                onChange={(e) => setImportCode(e.target.value.toUpperCase())}
                placeholder="FLOW-A1B2C3"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="flow-json">Ou arquivo JSON</Label>
              <Input
                id="flow-json"
                type="file"
                accept="application/json,.json"
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  if (file) setImportJson(await file.text());
                }}
              />
              <Textarea
                rows={4}
                value={importJson}
                onChange={(e) => setImportJson(e.target.value)}
                placeholder='{"version":1,...}'
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setImportOpen(false)}>
              Cancelar
            </Button>
            <Button disabled={runImport.isPending} onClick={() => runImport.mutate()}>
              Importar fluxo
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(shareFlowRow)} onOpenChange={(o) => !o && setShareFlowRow(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Compartilhar fluxo</DialogTitle>
            <DialogDescription>
              Gere um código único para que qualquer usuário importe este fluxo — sem seus dados sensíveis.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-5">
            <div className="rounded-xl border border-border bg-surface/60 p-4">
              <p className="text-xs uppercase tracking-wide text-muted-foreground">Código de compartilhamento</p>
              <p className="mt-2 font-display text-2xl font-bold text-gradient-neon">{shareCode ?? "—"}</p>
              <div className="mt-3 flex gap-2">
                <Button
                  size="sm"
                  disabled={share.isPending || !shareFlowRow}
                  onClick={() => shareFlowRow && share.mutate(shareFlowRow.id)}
                >
                  {shareCode ? "Atualizar código" : "Gerar código"}
                </Button>
                {shareCode ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      navigator.clipboard.writeText(shareCode);
                      toast.success("Código copiado");
                    }}
                  >
                    <Copy /> Copiar
                  </Button>
                ) : null}
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setShareFlowRow(null)}>
              Fechar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

