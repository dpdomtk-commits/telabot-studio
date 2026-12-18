import { createFileRoute } from "@tanstack/react-router";
import { useState, useEffect, useMemo, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  Send,
  GitBranch,
  CheckCircle2,
  Sparkles,
  Plus,
  Trash2,
  Play,
  Upload,
  Loader2,
  Repeat,
  ChevronRight,
  ChevronLeft,
  ChevronDown,
  ChevronUp,
  Search,
  Megaphone,
  Users,
  DollarSign,
  Zap,
  Target,
  MessageSquare,
  Package,
  ClipboardCheck,
  Save,
  X,
  Calendar,
  Pencil,
  BarChart3,
} from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { sendRemarketingBroadcast } from "@/lib/telegram.functions";
import { normalizeAdvancedConfig } from "@/lib/flow-advanced";
import { uploadMedia, kindFromFile } from "@/lib/media";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent } from "@/components/ui/dialog";

export const Route = createFileRoute("/_authenticated/app/remarketing")({
  head: () => ({
    meta: [
      { title: "Remarketing | CASH BOT" },
      {
        name: "description",
        content: "Centro de comando de campanhas de remarketing.",
      },
    ],
  }),
  component: RemarketingPage,
});

export interface StandaloneCampaignPlan {
  id: string;
  name: string;
  price: number;
  period?: string | undefined;
  delivery?: string | undefined;
}

export type AudienceSegment =
  | "all"
  | "not_bought"
  | "bought"
  | "pix_generated"
  | "vip_expired"
  | "group_members";

export type AudiencePeriod = "total" | "today" | "yesterday" | "7d" | "30d";

export interface StandaloneCampaign {
  id: string;
  name: string;
  isActive: boolean;
  target: "pix_pending" | "abandoned" | "all_leads";
  segment?: AudienceSegment | undefined;
  period?: AudiencePeriod | undefined;
  delayLabel: string;
  delayHours: number;
  recurrenceHours?: number | undefined;
  recurrenceLabel?: string | undefined;
  message: string;
  variants?: string[] | undefined;
  offerName?: string | undefined;
  discountPrice?: number | undefined;
  plans?: StandaloneCampaignPlan[] | undefined;
  orderBumpEnabled?: boolean | undefined;
  orderBumpTitle?: string | undefined;
  orderBumpPrice?: number | undefined;
  mediaUrl?: string | undefined;
  mediaKind?: "image" | "video" | undefined;
  sentCount?: number | undefined;
  revenueCents?: number | undefined;
  lastSentAt?: string | undefined;
  flowIds: string[];
  createdAt: string;
}

const AUDIENCE_SEGMENTS: Array<{
  id: AudienceSegment;
  label: string;
  legacyTarget: "pix_pending" | "abandoned" | "all_leads";
}> = [
  { id: "all", label: "Todos os Leads", legacyTarget: "all_leads" },
  { id: "not_bought", label: "Não Compraram", legacyTarget: "abandoned" },
  { id: "bought", label: "Já Compraram", legacyTarget: "all_leads" },
  { id: "pix_generated", label: "PIX Gerado", legacyTarget: "pix_pending" },
  { id: "vip_expired", label: "VIP Expirado", legacyTarget: "all_leads" },
  { id: "group_members", label: "Membros de Grupo", legacyTarget: "all_leads" },
];

const AUDIENCE_PERIODS: Array<{ id: AudiencePeriod; label: string }> = [
  { id: "total", label: "Total" },
  { id: "today", label: "Hoje" },
  { id: "yesterday", label: "Ontem" },
  { id: "7d", label: "7 dias" },
  { id: "30d", label: "30 dias" },
];

const RECURRENCE_OPTIONS: Array<{ value: string; hours: number; label: string }> = [
  { value: "0", hours: 0, label: "Disparo único" },
  { value: "3", hours: 3, label: "A cada 3h" },
  { value: "6", hours: 6, label: "A cada 6h" },
  { value: "12", hours: 12, label: "A cada 12h" },
  { value: "24", hours: 24, label: "A cada 24h" },
];

const PERIOD_OPTIONS = ["Vitalício", "Mensal", "Trimestral", "Semanal", "Anual", "Acesso Único"];

const STORAGE_KEY = "cashbot_standalone_remarketing_campaigns";

export function RemarketingPage() {
  const [campaigns, setCampaigns] = useState<StandaloneCampaign[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) return JSON.parse(saved);
    } catch {}
    return [];
  });

  // Filtros da listagem (Idênticos à SharkBot)
  const [searchTerm, setSearchTerm] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "paused">("all");
  const [sortBy, setSortBy] = useState<"recent" | "oldest" | "sent">("recent");
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});

  // Wizard 5 Etapas (Idêntico à SharkBot)
  const [isWizardOpen, setIsWizardOpen] = useState(false);
  const [editingCampaignId, setEditingCampaignId] = useState<string | null>(null);
  const [wizardStep, setWizardStep] = useState<1 | 2 | 3 | 4 | 5>(1);

  const [formName, setFormName] = useState("");
  const [formFlowId, setFormFlowId] = useState("");
  const [formTarget, setFormTarget] = useState<"pix_pending" | "abandoned" | "all_leads">("all_leads");
  const [formSegment, setFormSegment] = useState<AudienceSegment>("all");
  const [formPeriod, setFormPeriod] = useState<AudiencePeriod>("total");
  const [formRecurrenceHours, setFormRecurrenceHours] = useState("3");
  const [formRecurrenceLabel, setFormRecurrenceLabel] = useState("A cada 3h");
  const [formMessage, setFormMessage] = useState("");
  const [formVariants, setFormVariants] = useState<string[]>([]);
  const [formPlans, setFormPlans] = useState<StandaloneCampaignPlan[]>([]);
  const [formOrderBumpEnabled, setFormOrderBumpEnabled] = useState(false);
  const [formOrderBumpTitle, setFormOrderBumpTitle] = useState("");
  const [formOrderBumpPrice, setFormOrderBumpPrice] = useState("");
  const [formMediaUrl, setFormMediaUrl] = useState("");
  const [formMediaKind, setFormMediaKind] = useState<"image" | "video">("image");
  const [uploadingFormMedia, setUploadingFormMedia] = useState(false);
  const formMediaInputRef = useRef<HTMLInputElement>(null);
  const [dispatchingCampaignId, setDispatchingCampaignId] = useState<string | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(campaigns));
    } catch {}
  }, [campaigns]);

  // Busca fluxos do usuário
  const { data: flows = [], isLoading: loadingFlows } = useQuery({
    queryKey: ["remarketing-flows"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("flows")
        .select("id,name,bot_id,status,mode,simple_config,updated_at,bots(name,telegram_username)")
        .neq("status", "archived")
        .order("name", { ascending: true });
      if (!error && data) return data;

      const fallback = await supabase
        .from("flows")
        .select("id,name,bot_id,status,mode,simple_config,updated_at")
        .order("name", { ascending: true });
      if (fallback.error) throw fallback.error;
      return (fallback.data ?? []).map((f) => ({ ...f, bots: null }));
    },
  });

  // Estatísticas reais de leads e receita
  const { data: liveStats } = useQuery({
    queryKey: ["remarketing-live-stats"],
    refetchInterval: 25_000,
    queryFn: async () => {
      const [leadsRes, paymentsRes] = await Promise.all([
        supabase
          .from("leads")
          .select("id,status,bot_id,created_at")
          .order("created_at", { ascending: false })
          .limit(1000),
        supabase
          .from("payments")
          .select("id,status,amount_cents,lead_id,flow_id,bot_id,created_at")
          .order("created_at", { ascending: false })
          .limit(1000),
      ]);
      return {
        leads: leadsRes.data ?? [],
        payments: paymentsRes.data ?? [],
      };
    },
  });

  const allLeads = liveStats?.leads ?? [];
  const allPayments = liveStats?.payments ?? [];
  const paidPayments = allPayments.filter((p) => p.status === "approved");
  const paidLeadIds = new Set(paidPayments.map((p) => p.lead_id).filter(Boolean));
  const pendingRecoveryPix = allPayments.filter(
    (p) => p.status === "pending" && (!p.lead_id || !paidLeadIds.has(p.lead_id)),
  );

  // Planos existentes do fluxo selecionado (para clicar e adicionar na Etapa 4)
  const selectedFlowPlans = useMemo(() => {
    const scopeFlows = formFlowId ? flows.filter((f) => f.id === formFlowId) : flows;
    const list: Array<{ id: string; name: string; price: number; duration: string }> = [];
    for (const f of scopeFlows) {
      if (!f.simple_config) continue;
      try {
        const cfg = normalizeAdvancedConfig(f.simple_config as Record<string, unknown>);
        for (const p of cfg.plans?.items ?? []) {
          list.push({
            id: `${f.id}-${p.id}`,
            name: p.name,
            price: Number(p.price) || 0,
            duration: p.duration || "Vitalício",
          });
        }
      } catch {}
    }
    return list;
  }, [flows, formFlowId]);

  const estimatedReach = useMemo(() => {
    const selectedFlow = flows.find((f) => f.id === formFlowId);
    const scopedLeads = selectedFlow?.bot_id
      ? allLeads.filter((l) => l.bot_id === selectedFlow.bot_id)
      : allLeads;
    const scopedPayments = selectedFlow
      ? allPayments.filter((p) => p.flow_id === selectedFlow.id || p.bot_id === selectedFlow.bot_id)
      : allPayments;
    const scopedPaidIds = new Set(
      scopedPayments.filter((p) => p.status === "approved").map((p) => p.lead_id).filter(Boolean),
    );
    if (formSegment === "pix_generated") {
      return scopedPayments.filter((p) => p.status === "pending" && (!p.lead_id || !scopedPaidIds.has(p.lead_id))).length;
    }
    if (formSegment === "bought") {
      return scopedPaidIds.size;
    }
    if (formSegment === "not_bought") {
      return scopedLeads.filter((l) => !scopedPaidIds.has(l.id)).length;
    }
    return scopedLeads.length;
  }, [allLeads, allPayments, flows, formFlowId, formSegment]);

  async function handlePcMediaUpload(file: File | undefined) {
    if (!file) return;
    const rawKind = kindFromFile(file);
    const resolvedKind: "image" | "video" = rawKind === "video" ? "video" : "image";
    setUploadingFormMedia(true);
    try {
      const asset = await uploadMedia(file, resolvedKind);
      setFormMediaUrl(asset.telegram_file_id);
      setFormMediaKind(resolvedKind);
      toast.success("Mídia carregada com sucesso!");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Erro ao carregar mídia");
    } finally {
      setUploadingFormMedia(false);
      if (formMediaInputRef.current) formMediaInputRef.current.value = "";
    }
  }

  function handleOpenCreateWizard() {
    setEditingCampaignId(null);
    setWizardStep(1);
    setFormName("");
    setFormFlowId(flows[0]?.id ?? "");
    setFormTarget("all_leads");
    setFormSegment("all");
    setFormPeriod("total");
    setFormRecurrenceHours("3");
    setFormRecurrenceLabel("A cada 3h");
    setFormMessage("");
    setFormVariants([]);
    setFormPlans([]);
    setFormOrderBumpEnabled(false);
    setFormOrderBumpTitle("");
    setFormOrderBumpPrice("");
    setFormMediaUrl("");
    setFormMediaKind("image");
    setIsWizardOpen(true);
  }

  function handleOpenEditWizard(c: StandaloneCampaign) {
    setEditingCampaignId(c.id);
    setWizardStep(1);
    setFormName(c.name);
    setFormFlowId(c.flowIds?.[0] ?? flows[0]?.id ?? "");
    setFormTarget(c.target);
    setFormSegment(
      c.segment ||
        (c.target === "pix_pending" ? "pix_generated" : c.target === "abandoned" ? "not_bought" : "all"),
    );
    setFormPeriod(c.period || "total");
    const recHours = c.recurrenceHours ?? 3;
    const recOpt = RECURRENCE_OPTIONS.find((r) => r.hours === recHours);
    setFormRecurrenceHours(String(recHours));
    setFormRecurrenceLabel(c.recurrenceLabel || recOpt?.label || `A cada ${recHours}h`);
    setFormMessage(c.message);
    setFormVariants(c.variants || []);
    setFormPlans(
      c.plans && c.plans.length > 0
        ? c.plans
        : c.offerName && c.discountPrice
        ? [{ id: `legacy-${c.id}`, name: c.offerName, price: c.discountPrice, period: "Vitalício", delivery: "default" }]
        : [],
    );
    setFormOrderBumpEnabled(Boolean(c.orderBumpEnabled));
    setFormOrderBumpTitle(c.orderBumpTitle || "");
    setFormOrderBumpPrice(c.orderBumpPrice ? String(c.orderBumpPrice) : "");
    setFormMediaUrl(c.mediaUrl || "");
    setFormMediaKind(c.mediaKind || "image");
    setIsWizardOpen(true);
  }

  function handleSaveCampaign() {
    if (!formName.trim()) {
      toast.error("Informe o nome da campanha");
      setWizardStep(1);
      return;
    }
    if (!formMessage.trim()) {
      toast.error("Escreva o conteúdo da mensagem");
      setWizardStep(3);
      return;
    }

    const cleanedPlans = formPlans.filter((p) => p.name.trim().length > 0);
    const cleanedVariants = formVariants.map((v) => v.trim()).filter(Boolean);
    const media = formMediaUrl.trim();
    const recHours = Number(formRecurrenceHours) || 0;
    const recOpt = RECURRENCE_OPTIONS.find((r) => r.value === formRecurrenceHours);
    const recLabel = recOpt?.label ?? (recHours > 0 ? `A cada ${recHours}h` : "Disparo único");
    const parsedObPrice = formOrderBumpPrice ? Number(formOrderBumpPrice) : 0;
    const flowIds = formFlowId ? [formFlowId] : [];

    if (editingCampaignId) {
      setCampaigns((prev) =>
        prev.map((c) =>
          c.id === editingCampaignId
            ? {
                ...c,
                name: formName.trim(),
                target: formTarget,
                segment: formSegment,
                period: formPeriod,
                recurrenceHours: recHours,
                recurrenceLabel: recLabel,
                message: formMessage.trim(),
                variants: cleanedVariants.length > 0 ? cleanedVariants : undefined,
                plans: cleanedPlans.length > 0 ? cleanedPlans : undefined,
                orderBumpEnabled: formOrderBumpEnabled,
                orderBumpTitle: formOrderBumpEnabled ? formOrderBumpTitle.trim() || undefined : undefined,
                orderBumpPrice: formOrderBumpEnabled && parsedObPrice > 0 ? parsedObPrice : undefined,
                mediaUrl: media || undefined,
                mediaKind: media ? formMediaKind : undefined,
                flowIds,
              }
            : c,
        ),
      );
      toast.success("Campanha salva com sucesso!");
    } else {
      const newCamp: StandaloneCampaign = {
        id: `camp-${Date.now()}`,
        name: formName.trim(),
        isActive: true,
        target: formTarget,
        segment: formSegment,
        period: formPeriod,
        delayLabel: recLabel,
        delayHours: recHours,
        recurrenceHours: recHours,
        recurrenceLabel: recLabel,
        message: formMessage.trim(),
        ...(cleanedVariants.length > 0 ? { variants: cleanedVariants } : {}),
        ...(cleanedPlans.length > 0 ? { plans: cleanedPlans } : {}),
        ...(formOrderBumpEnabled
          ? {
              orderBumpEnabled: true,
              orderBumpTitle: formOrderBumpTitle.trim() || undefined,
              orderBumpPrice: parsedObPrice > 0 ? parsedObPrice : undefined,
            }
          : {}),
        ...(media ? { mediaUrl: media, mediaKind: formMediaKind } : {}),
        flowIds,
        createdAt: new Date().toISOString(),
      };
      setCampaigns((prev) => [newCamp, ...prev]);
      toast.success("Campanha criada com sucesso!");
    }

    setIsWizardOpen(false);
  }

  async function handleDispatchCampaignNow(c: StandaloneCampaign) {
    setDispatchingCampaignId(c.id);
    try {
      const validPlans = (c.plans ?? [])
        .filter((p) => p.name.trim().length > 0)
        .map((p) => ({ id: p.id, name: p.name, price: p.price }));
      const res = await sendRemarketingBroadcast({
        data: {
          target: c.target,
          segment: c.segment,
          period: c.period,
          flowIds: c.flowIds,
          message: c.message,
          ...(c.mediaUrl ? { mediaUrl: c.mediaUrl, mediaKind: c.mediaKind ?? "image" } : {}),
          ...(c.offerName ? { offerName: c.offerName } : {}),
          ...(c.discountPrice && c.discountPrice > 0 ? { discountPrice: c.discountPrice } : {}),
          ...(validPlans.length > 0 ? { plans: validPlans } : {}),
        },
      });
      if (!res.ok) {
        toast.error(res.message);
        return;
      }
      if (res.sent > 0) {
        setCampaigns((prev) =>
          prev.map((item) =>
            item.id === c.id
              ? {
                  ...item,
                  sentCount: (item.sentCount ?? 0) + res.sent,
                  lastSentAt: new Date().toISOString(),
                }
              : item,
          ),
        );
        toast.success(res.message);
      } else {
        toast.info(res.message);
      }
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : "Erro ao disparar campanha no Telegram");
    } finally {
      setDispatchingCampaignId(null);
    }
  }

  function handleToggleActive(id: string, active: boolean) {
    setCampaigns((prev) => prev.map((c) => (c.id === id ? { ...c, isActive: active } : c)));
    toast.success(active ? "Campanha agendada/ativa!" : "Campanha pausada.");
  }

  function handleDeleteCampaign(id: string) {
    setCampaigns((prev) => prev.filter((c) => c.id !== id));
    toast.success("Campanha excluída.");
  }

  // Filtragem e ordenação
  const filteredCampaigns = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return campaigns
      .filter((c) => {
        if (statusFilter === "active" && !c.isActive) return false;
        if (statusFilter === "paused" && c.isActive) return false;
        if (q && !c.name.toLowerCase().includes(q) && !c.message.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => {
        if (sortBy === "oldest") return a.createdAt.localeCompare(b.createdAt);
        if (sortBy === "sent") return (b.sentCount ?? 0) - (a.sentCount ?? 0);
        return b.createdAt.localeCompare(a.createdAt);
      });
  }, [campaigns, searchTerm, statusFilter, sortBy]);

  // Agrupamento por fluxo (Idêntico à SharkBot)
  const groupedByFlow = useMemo(() => {
    const map = new Map<
      string,
      { flowId: string; flowName: string; items: StandaloneCampaign[]; totalSent: number; totalRevenueCents: number }
    >();

    for (const c of filteredCampaigns) {
      const fId = c.flowIds?.[0] || "__none__";
      const flowObj = flows.find((f) => f.id === fId);
      const fName = flowObj?.name || "Sem Fluxo Vinculado";
      const entry = map.get(fId) ?? {
        flowId: fId,
        flowName: fName,
        items: [],
        totalSent: 0,
        totalRevenueCents: 0,
      };
      entry.items.push(c);
      entry.totalSent += c.sentCount ?? 0;
      entry.totalRevenueCents += c.revenueCents ?? 0;
      map.set(fId, entry);
    }
    return Array.from(map.values());
  }, [filteredCampaigns, flows]);

  const activeCount = campaigns.filter((c) => c.isActive).length;
  const totalSentMessages = campaigns.reduce((sum, c) => sum + (c.sentCount ?? 0), 0);
  const totalRevenueCents = paidPayments.reduce((sum, p) => sum + (p.amount_cents || 0), 0);
  const formatBRL = (cents: number) =>
    `R$ ${(cents / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  const selectedFlowObj = flows.find((f) => f.id === formFlowId);
  const currentSegmentLabel = AUDIENCE_SEGMENTS.find((s) => s.id === formSegment)?.label ?? "Todos os Leads";
  const nextStepLabels: Record<1 | 2 | 3 | 4 | 5, string> = {
    1: "Revisar público",
    2: "Revisar mensagem",
    3: "Revisar oferta",
    4: "Revisar e salvar",
    5: editingCampaignId ? "Salvar alterações" : "Criar campanha",
  };
  const stepFootnotes: Record<1 | 2 | 3 | 4 | 5, string> = {
    1: "Dê um nome claro e escolha em qual fluxo a campanha será executada.",
    2: "Defina quem deve receber a campanha e confira o alcance estimado.",
    3: "Monte o conteúdo, as mídias e as variantes da comunicação.",
    4: "Configure preços, destino da entrega e order bump.",
    5: "Confira a campanha completa antes de criar ou salvar as alterações.",
  };

  return (
    <div className="space-y-5">
      {/* Cabeçalho — Idêntico à SharkBot */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight text-white">Remarketing</h1>
          <p className="text-xs text-zinc-400 mt-0.5">Centro de comando de campanhas</p>
        </div>
        <Button
          onClick={handleOpenCreateWizard}
          className="h-9 rounded-lg border border-white/10 bg-[#121218] hover:bg-[#1a1a24] text-white text-xs font-semibold px-4"
        >
          <Plus className="size-3.5 mr-1.5" /> Nova Campanha
        </Button>
      </div>

      {/* Pill única Remarketing (Sem N8N / Sem abas extras) */}
      <div className="inline-flex items-center rounded-xl border border-white/[0.08] bg-[#0B0B0F] p-1">
        <div className="inline-flex items-center gap-2 rounded-lg bg-blue-600/20 border border-blue-500/35 px-3.5 py-1.5 text-xs font-semibold text-blue-400">
          <Megaphone className="size-3.5" />
          <span>Remarketing</span>
          <span className="rounded-full bg-blue-500/25 px-1.5 py-0.5 text-[10px] font-bold text-blue-300">
            {campaigns.length}
          </span>
        </div>
      </div>

      {/* 4 KPIs — Idênticos à SharkBot */}
      <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-white/[0.08] bg-[#0B0B0F] p-5">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500 flex items-center gap-1.5">
            <Target className="size-3" /> TOTAL CAMPANHAS
          </p>
          <p className="mt-2.5 text-2xl font-extrabold text-white">{campaigns.length}</p>
        </div>

        <div className="rounded-xl border border-white/[0.08] bg-[#0B0B0F] p-5">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500 flex items-center gap-1.5">
            <Zap className="size-3" /> ATIVAS AGORA
          </p>
          <p className="mt-2.5 text-2xl font-extrabold text-white">{activeCount}</p>
        </div>

        <div className="rounded-xl border border-white/[0.08] bg-[#0B0B0F] p-5">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500 flex items-center gap-1.5">
            <Send className="size-3" /> MENSAGENS ENVIADAS
          </p>
          <p className="mt-2.5 text-2xl font-extrabold text-white">
            {totalSentMessages.toLocaleString("pt-BR")}
          </p>
        </div>

        <div className="rounded-xl border border-white/[0.08] bg-[#0B0B0F] p-5">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500 flex items-center gap-1.5">
            <DollarSign className="size-3" /> RECEITA TOTAL
          </p>
          <p className="mt-2.5 text-2xl font-extrabold text-white">{formatBRL(totalRevenueCents)}</p>
        </div>
      </div>

      {/* Barra de Busca e Filtros — Idêntica à SharkBot */}
      <div className="rounded-xl border border-white/[0.08] bg-[#0B0B0F] p-3 flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 size-3.5 text-zinc-500" />
          <Input
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Buscar campanhas..."
            className="h-9 pl-9 text-xs bg-black/50 border-white/[0.08] text-white placeholder:text-zinc-500"
          />
        </div>
        <Select value={statusFilter} onValueChange={(v: "all" | "active" | "paused") => setStatusFilter(v)}>
          <SelectTrigger className="h-9 w-full sm:w-[155px] text-xs bg-black/50 border-white/[0.08] text-zinc-200">
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="bg-[#121218] border-white/10 text-white">
            <SelectItem value="all">Todos Status</SelectItem>
            <SelectItem value="active">Agendadas / Ativas</SelectItem>
            <SelectItem value="paused">Pausadas</SelectItem>
          </SelectContent>
        </Select>
        <Select value={sortBy} onValueChange={(v: "recent" | "oldest" | "sent") => setSortBy(v)}>
          <SelectTrigger className="h-9 w-full sm:w-[155px] text-xs bg-black/50 border-white/[0.08] text-zinc-200">
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="bg-[#121218] border-white/10 text-white">
            <SelectItem value="recent">Mais Recentes</SelectItem>
            <SelectItem value="oldest">Mais Antigas</SelectItem>
            <SelectItem value="sent">Mais Enviadas</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {/* Campanhas Agrupadas por Fluxo — Idênticas à SharkBot */}
      {groupedByFlow.length === 0 ? (
        <div className="rounded-xl border border-white/[0.08] bg-[#0B0B0F] p-12 text-center space-y-3">
          <div className="size-11 rounded-xl bg-blue-500/15 border border-blue-500/30 flex items-center justify-center text-blue-400 mx-auto">
            <Megaphone className="size-5" />
          </div>
          <h3 className="text-sm font-bold text-white">Nenhuma campanha encontrada</h3>
          <p className="text-xs text-zinc-400 max-w-sm mx-auto">
            Crie sua primeira campanha de remarketing para disparar mensagens segmentadas para os leads dos seus fluxos.
          </p>
          <Button
            onClick={handleOpenCreateWizard}
            className="bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold"
          >
            <Plus className="size-3.5 mr-1.5" /> Nova Campanha
          </Button>
        </div>
      ) : (
        <div className="space-y-4">
          {groupedByFlow.map((group) => {
            const isGroupCollapsed = Boolean(collapsedGroups[group.flowId]);
            return (
              <div
                key={group.flowId}
                className="rounded-xl border border-white/[0.08] bg-[#0B0B0F] overflow-hidden"
              >
                {/* Cabeçalho do Grupo de Fluxo */}
                <button
                  type="button"
                  onClick={() =>
                    setCollapsedGroups((prev) => ({ ...prev, [group.flowId]: !prev[group.flowId] }))
                  }
                  className="w-full flex items-center justify-between px-4 py-3.5 hover:bg-white/[0.02] transition"
                >
                  <div className="flex items-center gap-3 text-left">
                    <div className="size-9 rounded-lg bg-blue-600/15 border border-blue-500/30 flex items-center justify-center text-blue-400">
                      <GitBranch className="size-4" />
                    </div>
                    <div>
                      <p className="text-sm font-bold text-white">{group.flowName}</p>
                      <p className="text-[11px] text-zinc-400">
                        {group.items.length} campanha{group.items.length === 1 ? "" : "s"} ·{" "}
                        {group.totalSent} enviadas ·{" "}
                        <span className="text-blue-400 font-semibold">{formatBRL(group.totalRevenueCents)}</span>
                      </p>
                    </div>
                  </div>
                  {isGroupCollapsed ? (
                    <ChevronDown className="size-4 text-zinc-500" />
                  ) : (
                    <ChevronUp className="size-4 text-zinc-500" />
                  )}
                </button>

                {/* Grid de Cards de Campanha */}
                {!isGroupCollapsed && (
                  <div className="border-t border-white/[0.06] p-4 grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                    {group.items.map((c) => {
                      const isDispatching = dispatchingCampaignId === c.id;
                      const cardTotal =
                        c.segment === "pix_generated" ? pendingRecoveryPix.length : allLeads.length;
                      return (
                        <div
                          key={c.id}
                          className="rounded-xl border border-white/[0.08] bg-[#101015] p-4 flex flex-col justify-between space-y-4"
                        >
                          <div className="space-y-4">
                            {/* Título + Status */}
                            <div className="flex items-start justify-between gap-2">
                              <div className="flex items-center gap-2.5 min-w-0">
                                <div className="size-8 rounded-lg bg-white/[0.05] border border-white/[0.08] flex items-center justify-center text-zinc-400 shrink-0">
                                  <Megaphone className="size-3.5" />
                                </div>
                                <div className="min-w-0">
                                  <p className="text-sm font-bold text-white truncate">{c.name}</p>
                                  <Badge
                                    variant="outline"
                                    className={
                                      c.isActive
                                        ? "mt-1 border-blue-500/35 bg-blue-500/15 text-blue-300 text-[10px] font-semibold"
                                        : "mt-1 border-zinc-700 bg-zinc-800/50 text-zinc-400 text-[10px]"
                                    }
                                  >
                                    {c.isActive ? "Agendada" : "Pausada"}
                                  </Badge>
                                </div>
                              </div>
                              <Switch
                                checked={c.isActive}
                                onCheckedChange={(checked) => handleToggleActive(c.id, checked)}
                              />
                            </div>

                            {/* Métricas 3 colunas (TOTAL | ENVIADAS | RECEITA) */}
                            <div className="grid grid-cols-3 gap-2">
                              <div>
                                <p className="text-[10px] uppercase text-zinc-500 flex items-center gap-1">
                                  <Users className="size-2.5" /> TOTAL
                                </p>
                                <p className="text-base font-extrabold text-white mt-0.5">{cardTotal}</p>
                              </div>
                              <div>
                                <p className="text-[10px] uppercase text-zinc-500 flex items-center gap-1">
                                  <Send className="size-2.5" /> ENVIADAS
                                </p>
                                <p className="text-base font-extrabold text-emerald-400 mt-0.5">
                                  {c.sentCount ?? 0}
                                </p>
                              </div>
                              <div>
                                <p className="text-[10px] uppercase text-zinc-500 flex items-center gap-1">
                                  <DollarSign className="size-2.5" /> RECEITA
                                </p>
                                <p className="text-sm font-extrabold text-white mt-1">
                                  {formatBRL(c.revenueCents ?? 0)}
                                </p>
                              </div>
                            </div>

                            {/* Box Recorrência (Idêntico à SharkBot) */}
                            <div className="rounded-lg border border-blue-500/20 bg-blue-950/15 p-3 space-y-1">
                              <p className="text-[10px] font-bold uppercase tracking-wider text-blue-400 flex items-center gap-1.5">
                                <Repeat className="size-3" />
                                {(c.recurrenceHours ?? 0) > 0 ? "RECORRENTE" : "DISPARO ÚNICO"}
                              </p>
                              <p className="text-xs font-semibold text-white">
                                {c.recurrenceLabel || "A cada 3h"}
                              </p>
                              {c.lastSentAt ? (
                                <p className="text-[10px] text-zinc-400">
                                  Último envio: {new Date(c.lastSentAt).toLocaleString("pt-BR")}
                                </p>
                              ) : (
                                <p className="text-[10px] text-zinc-500">Aguardando próximo disparo</p>
                              )}
                            </div>
                          </div>

                          {/* Rodapé de Ações */}
                          <div className="flex items-center justify-between gap-2 pt-2 border-t border-white/[0.06]">
                            <Button
                              size="sm"
                              disabled={isDispatching}
                              onClick={() => void handleDispatchCampaignNow(c)}
                              className="h-8 bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold flex-1"
                            >
                              <Play className="size-3 mr-1" />
                              {isDispatching ? "Disparando..." : "Disparar"}
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => handleOpenEditWizard(c)}
                              className="h-8 border-white/10 bg-black/40 text-zinc-200 hover:text-white text-xs"
                            >
                              <Pencil className="size-3 mr-1" /> Editar
                            </Button>
                            <Button
                              size="icon"
                              variant="ghost"
                              onClick={() => handleDeleteCampaign(c.id)}
                              className="size-8 text-red-400 hover:text-red-300 hover:bg-red-500/10"
                              aria-label="Excluir campanha"
                            >
                              <Trash2 className="size-3.5" />
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* WIZARD 5 ETAPAS — IDÊNTICO À SHARKBOT (Mapa da Campanha + 5 Etapas) */}
      <Dialog open={isWizardOpen} onOpenChange={setIsWizardOpen}>
        <DialogContent className="max-w-5xl w-[96vw] bg-[#07070A] border-white/10 text-white p-0 overflow-hidden gap-0">
          {/* Top Bar do Wizard */}
          <div className="flex items-center justify-between gap-3 border-b border-white/[0.08] bg-[#0B0B0F] px-5 py-3.5">
            <div className="flex items-center gap-3 min-w-0">
              <Button
                type="button"
                size="icon"
                variant="outline"
                onClick={() => setIsWizardOpen(false)}
                className="size-8 border-white/10 bg-black/40 text-zinc-300 hover:text-white shrink-0"
              >
                <ChevronLeft className="size-4" />
              </Button>
              <div className="min-w-0">
                <p className="text-[10px] font-bold uppercase tracking-wider text-blue-400">
                  REMARKETING BÁSICO · {wizardStep}/5
                </p>
                <p className="text-sm font-bold text-white truncate">
                  {formName.trim() || "Nova Campanha"}
                </p>
                <p className="text-[11px] text-zinc-500 truncate">
                  Revise as configurações da campanha sem perder o contexto.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <Button
                type="button"
                onClick={handleSaveCampaign}
                className="h-9 bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold px-4"
              >
                <Save className="size-3.5 mr-1.5" /> Salvar
              </Button>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                onClick={() => setIsWizardOpen(false)}
                className="size-8 text-zinc-400 hover:text-white"
              >
                <X className="size-4" />
              </Button>
            </div>
          </div>

          {/* Corpo 2 colunas: MAPA DA CAMPANHA (Esquerda) + Etapa Ativa (Direita) */}
          <div className="grid md:grid-cols-[260px_1fr] min-h-[560px] max-h-[78vh]">
            {/* Sidebar MAPA DA CAMPANHA */}
            <aside className="border-b md:border-b-0 md:border-r border-white/[0.08] bg-[#09090D] p-4 flex flex-col justify-between gap-4 overflow-y-auto">
              <div className="space-y-3">
                <div>
                  <p className="text-[10px] font-bold uppercase tracking-widest text-zinc-500">
                    MAPA DA CAMPANHA
                  </p>
                  <p className="text-[11px] text-zinc-400 mt-0.5">
                    Revise cada etapa e salve quando tudo estiver pronto.
                  </p>
                </div>

                <div className="space-y-2">
                  {(
                    [
                      {
                        step: 1 as const,
                        title: "Campanha e fluxo",
                        icon: Megaphone,
                        desc: "Dê um nome claro e escolha em qual fluxo a campanha será executada.",
                        summary: `${formName.trim() || "Sem nome"} · ${selectedFlowObj?.name || "Sem fluxo"}`,
                        bullets: ["Confirme o nome da campanha", "Confira o fluxo vinculado"],
                      },
                      {
                        step: 2 as const,
                        title: "Público",
                        icon: Users,
                        desc: "Defina quem deve receber a campanha e confira o alcance estimado.",
                        summary: `${currentSegmentLabel} · ${estimatedReach} leads`,
                        bullets: ["Revise a segmentação", "Confira o alcance estimado"],
                      },
                      {
                        step: 3 as const,
                        title: "Mensagem",
                        icon: MessageSquare,
                        desc: "Monte o conteúdo, as mídias e as variantes da comunicação.",
                        summary: `${1 + formVariants.filter((v) => v.trim()).length} mensagem(ns)`,
                        bullets: ["Revise o texto e as variantes", "Confira mídias anexadas"],
                      },
                      {
                        step: 4 as const,
                        title: "Oferta e entrega",
                        icon: Package,
                        desc: "Configure preços, destino da entrega e order bump.",
                        summary: `${formPlans.length} plano(s)`,
                        bullets: ["Revise valores e formas de entrega", "Confira order bump"],
                      },
                      {
                        step: 5 as const,
                        title: "Revisar e salvar",
                        icon: ClipboardCheck,
                        desc: "Confira a campanha completa antes de criar ou salvar as alterações.",
                        summary: "Pronto para salvar",
                        bullets: ["Confira o resumo completo", "Salve quando estiver pronto"],
                      },
                    ]
                  ).map((item) => {
                    const isActive = wizardStep === item.step;
                    const isDone = wizardStep > item.step;
                    const StepIcon = item.icon;
                    return (
                      <button
                        key={item.step}
                        type="button"
                        onClick={() => setWizardStep(item.step)}
                        className={`w-full rounded-xl border p-3 text-left transition ${
                          isActive
                            ? "border-blue-500/45 bg-blue-950/20"
                            : "border-white/[0.06] bg-[#0D0D12] hover:border-white/15"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2.5 min-w-0">
                            <div
                              className={`size-6 rounded-md flex items-center justify-center shrink-0 ${
                                isActive
                                  ? "bg-blue-600/25 text-blue-400"
                                  : isDone
                                  ? "bg-emerald-500/15 text-emerald-400"
                                  : "bg-white/[0.05] text-zinc-500"
                              }`}
                            >
                              {isDone ? <CheckCircle2 className="size-3.5" /> : <StepIcon className="size-3.5" />}
                            </div>
                            <span className="text-xs font-bold text-white truncate">{item.title}</span>
                          </div>
                          <ChevronRight className={`size-3.5 shrink-0 ${isActive ? "text-blue-400" : "text-zinc-600"}`} />
                        </div>

                        {isActive ? (
                          <div className="mt-2 space-y-2">
                            <p className="text-[11px] text-zinc-400 leading-relaxed">{item.desc}</p>
                            <ul className="space-y-1 text-[10px] text-zinc-400">
                              {item.bullets.map((b) => (
                                <li key={b} className="flex items-center gap-1.5">
                                  <span className="size-1 rounded-full bg-blue-400" />
                                  {b}
                                </li>
                              ))}
                            </ul>
                          </div>
                        ) : (
                          <p
                            className={`mt-1.5 text-[10px] truncate pl-8 ${
                              isDone ? "text-emerald-400/90" : "text-zinc-500"
                            }`}
                          >
                            {item.summary}
                          </p>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Barra de Progresso 20% -> 100% */}
              <div className="rounded-xl border border-white/[0.08] bg-[#0D0D12] p-3 space-y-2">
                <div className="flex items-center justify-between text-[10px] font-bold uppercase tracking-wider">
                  <span className="text-zinc-500">PROGRESSO</span>
                  <span className="text-white">{wizardStep * 20}%</span>
                </div>
                <div className="h-1.5 w-full rounded-full bg-white/10 overflow-hidden">
                  <div
                    className="h-full bg-blue-500 transition-all duration-300"
                    style={{ width: `${wizardStep * 20}%` }}
                  />
                </div>
              </div>
            </aside>

            {/* Conteúdo da Etapa Ativa */}
            <div className="flex flex-col justify-between overflow-y-auto bg-[#07070A]">
              <div className="p-6 space-y-5">
                {/* ETAPA 1/5: CAMPANHA E FLUXO */}
                {wizardStep === 1 && (
                  <div className="rounded-xl border border-white/[0.08] bg-[#0B0B0F] p-5 space-y-4">
                    <h3 className="text-sm font-bold text-white flex items-center gap-2">
                      <Sparkles className="size-4 text-blue-400" /> Campanha e fluxo
                    </h3>

                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <Label className="text-xs text-zinc-300">
                          Nome da Campanha <span className="text-red-400">*</span>
                        </Label>
                        <span className="text-[11px] font-mono text-zinc-500">{formName.length}/50</span>
                      </div>
                      <Input
                        maxLength={50}
                        value={formName}
                        onChange={(e) => setFormName(e.target.value)}
                        placeholder="Ex: Recuperação PIX 15m"
                        className="h-10 bg-black/50 border-white/10 text-sm text-white"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <Label className="text-xs text-zinc-300">
                        Fluxo <span className="text-red-400">*</span>
                      </Label>
                      {loadingFlows ? (
                        <Skeleton className="h-10 w-full bg-zinc-900" />
                      ) : (
                        <Select value={formFlowId} onValueChange={setFormFlowId}>
                          <SelectTrigger className="h-10 bg-black/50 border-white/10 text-sm text-white">
                            <SelectValue placeholder="Selecione o fluxo" />
                          </SelectTrigger>
                          <SelectContent className="bg-[#121218] border-white/10 text-white">
                            {flows.map((f) => (
                              <SelectItem key={f.id} value={f.id}>
                                {f.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </div>

                    <div className="space-y-1.5">
                      <Label className="text-xs text-zinc-300">Recorrência</Label>
                      <Select
                        value={formRecurrenceHours}
                        onValueChange={(val) => {
                          setFormRecurrenceHours(val);
                          const found = RECURRENCE_OPTIONS.find((r) => r.value === val);
                          setFormRecurrenceLabel(found?.label || `A cada ${val}h`);
                        }}
                      >
                        <SelectTrigger className="h-10 bg-black/50 border-white/10 text-sm text-white">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent className="bg-[#121218] border-white/10 text-white">
                          {RECURRENCE_OPTIONS.map((opt) => (
                            <SelectItem key={opt.value} value={opt.value}>
                              {opt.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                )}

                {/* ETAPA 2/5: PÚBLICO DA CAMPANHA */}
                {wizardStep === 2 && (
                  <div className="rounded-xl border border-white/[0.08] bg-[#0B0B0F] p-5 space-y-5">
                    <h3 className="text-sm font-bold text-white flex items-center gap-2">
                      <Users className="size-4 text-blue-400" /> Público da campanha
                    </h3>

                    {/* Card Alcance Estimado */}
                    <div className="rounded-xl border border-white/[0.08] bg-black/40 p-4 flex items-center gap-3.5">
                      <div className="size-10 rounded-full bg-blue-600/20 border border-blue-500/30 flex items-center justify-center text-blue-400">
                        <Users className="size-5" />
                      </div>
                      <div>
                        <p className="text-[11px] text-zinc-400">Alcance Estimado</p>
                        <p className="text-xl font-extrabold text-white">
                          {estimatedReach.toLocaleString("pt-BR")}{" "}
                          <span className="text-xs font-normal text-zinc-400">leads</span>
                        </p>
                      </div>
                    </div>

                    {/* Público-Alvo * */}
                    <div className="space-y-3">
                      <Label className="text-xs font-semibold text-zinc-200">
                        Público-Alvo <span className="text-red-400">*</span>
                      </Label>

                      {/* Período · data de entrada do lead */}
                      <div className="rounded-xl border border-white/[0.08] bg-black/40 p-3.5 space-y-2.5">
                        <p className="text-xs text-zinc-300 flex items-center gap-1.5">
                          <Calendar className="size-3.5 text-zinc-400" />
                          <span className="font-semibold">Período</span>
                          <span className="text-zinc-500">· data de entrada do lead</span>
                        </p>
                        <div className="flex flex-wrap gap-2">
                          {AUDIENCE_PERIODS.map((p) => (
                            <button
                              key={p.id}
                              type="button"
                              onClick={() => setFormPeriod(p.id)}
                              className={`rounded-lg px-3 py-1.5 text-xs font-semibold border transition ${
                                formPeriod === p.id
                                  ? "border-blue-500/50 bg-blue-600/20 text-blue-300"
                                  : "border-white/[0.08] bg-[#121218] text-zinc-400 hover:text-white"
                              }`}
                            >
                              {p.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      {/* 6 Cards de Segmentação (3x2 grid — Idêntico à SharkBot) */}
                      <div className="grid gap-2.5 sm:grid-cols-3">
                        {AUDIENCE_SEGMENTS.map((seg) => {
                          const active = formSegment === seg.id;
                          return (
                            <button
                              key={seg.id}
                              type="button"
                              onClick={() => {
                                setFormSegment(seg.id);
                                setFormTarget(seg.legacyTarget);
                              }}
                              className={`rounded-xl border px-4 py-3.5 text-left text-xs font-semibold transition flex items-center gap-2.5 ${
                                active
                                  ? "border-blue-500 bg-blue-950/30 text-blue-300"
                                  : "border-white/[0.08] bg-black/40 text-zinc-300 hover:border-white/20 hover:text-white"
                              }`}
                            >
                              <Users className={`size-4 shrink-0 ${active ? "text-blue-400" : "text-zinc-500"}`} />
                              <span>{seg.label}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                )}

                {/* ETAPA 3/5: CONTEÚDO DA MENSAGEM */}
                {wizardStep === 3 && (
                  <div className="rounded-xl border border-white/[0.08] bg-[#0B0B0F] p-5 space-y-5">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-sm font-bold text-white flex items-center gap-2">
                        <MessageSquare className="size-4 text-blue-400" /> Conteúdo da Mensagem
                      </h3>
                      <button
                        type="button"
                        onClick={() => setFormVariants((prev) => [...prev, ""])}
                        className="text-xs font-semibold text-blue-400 hover:text-blue-300 inline-flex items-center gap-1"
                      >
                        <Plus className="size-3.5" /> Adicionar Variante
                      </button>
                    </div>

                    <div className="space-y-1.5">
                      <Label className="text-xs text-zinc-300">
                        Mensagem <span className="text-red-400">*</span>
                      </Label>
                      <Textarea
                        rows={7}
                        maxLength={4096}
                        value={formMessage}
                        onChange={(e) => setFormMessage(e.target.value)}
                        placeholder="Digite o conteúdo da mensagem de remarketing..."
                        className="bg-black/50 border-white/10 text-xs text-white leading-relaxed"
                      />
                      <p className="text-[11px] text-zinc-500">{formMessage.length}/4096 caracteres</p>
                    </div>

                    {/* Variantes A/B */}
                    {formVariants.length > 0 && (
                      <div className="space-y-3">
                        {formVariants.map((variant, idx) => (
                          <div key={idx} className="space-y-1.5 rounded-lg border border-white/[0.08] bg-black/40 p-3">
                            <div className="flex items-center justify-between">
                              <Label className="text-xs text-blue-300 font-semibold">Variante #{idx + 2}</Label>
                              <button
                                type="button"
                                onClick={() => setFormVariants((prev) => prev.filter((_, i) => i !== idx))}
                                className="text-[11px] text-red-400 hover:text-red-300"
                              >
                                Remover
                              </button>
                            </div>
                            <Textarea
                              rows={3}
                              maxLength={4096}
                              value={variant}
                              onChange={(e) =>
                                setFormVariants((prev) =>
                                  prev.map((v, i) => (i === idx ? e.target.value : v)),
                                )
                              }
                              placeholder="Texto alternativo para teste A/B..."
                              className="bg-black/50 border-white/10 text-xs text-white"
                            />
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Mídia (opcional) */}
                    <div className="space-y-2">
                      <Label className="text-xs text-zinc-300">Mídia (opcional)</Label>
                      <input
                        ref={formMediaInputRef}
                        type="file"
                        accept="image/*,video/*"
                        className="hidden"
                        onChange={(e) => void handlePcMediaUpload(e.target.files?.[0])}
                      />
                      {formMediaUrl ? (
                        <div className="relative inline-block rounded-xl overflow-hidden border border-white/10 bg-black">
                          {formMediaKind === "video" ? (
                            <video src={formMediaUrl} controls className="max-h-48 rounded-xl bg-black" />
                          ) : (
                            <img src={formMediaUrl} alt="Prévia" className="max-h-48 rounded-xl object-contain" />
                          )}
                          <button
                            type="button"
                            onClick={() => setFormMediaUrl("")}
                            className="absolute top-2 right-2 size-6 rounded-full bg-red-600 hover:bg-red-500 text-white flex items-center justify-center shadow"
                            aria-label="Remover mídia"
                          >
                            <X className="size-3.5" />
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={uploadingFormMedia}
                          onClick={() => formMediaInputRef.current?.click()}
                          className="w-full max-w-sm rounded-xl border border-dashed border-white/15 bg-black/40 hover:border-blue-500/50 py-8 flex flex-col items-center justify-center gap-2 text-xs text-zinc-400 hover:text-white transition"
                        >
                          {uploadingFormMedia ? (
                            <Loader2 className="size-5 animate-spin text-blue-400" />
                          ) : (
                            <Upload className="size-5 text-zinc-500" />
                          )}
                          <span>{uploadingFormMedia ? "Carregando..." : "Clique para adicionar foto ou vídeo"}</span>
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {/* ETAPA 4/5: PLANOS DE PAGAMENTO (OFERTA E ENTREGA — SEM REDIRECT) */}
                {wizardStep === 4 && (
                  <div className="space-y-5">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-sm font-bold text-white flex items-center gap-2">
                        <Package className="size-4 text-blue-400" /> Planos de Pagamento
                      </h3>
                      <Button
                        type="button"
                        size="sm"
                        onClick={() =>
                          setFormPlans((prev) => [
                            ...prev,
                            {
                              id: `rmk-p-${Date.now()}`,
                              name: "VITALÍCIO VIP",
                              price: 19.9,
                              period: "Vitalício",
                              delivery: "default",
                            },
                          ])
                        }
                        className="h-8 bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold"
                      >
                        <Plus className="size-3.5 mr-1" /> Criar Novo Plano
                      </Button>
                    </div>

                    {/* Clique para adicionar um plano existente */}
                    {selectedFlowPlans.length > 0 && (
                      <div className="space-y-2">
                        <p className="text-xs text-zinc-400">Clique para adicionar um plano existente:</p>
                        <div className="grid gap-2.5 sm:grid-cols-2">
                          {selectedFlowPlans.map((fp) => (
                            <button
                              key={fp.id}
                              type="button"
                              onClick={() =>
                                setFormPlans((prev) => [
                                  ...prev,
                                  {
                                    id: `rmk-fp-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
                                    name: fp.name,
                                    price: fp.price,
                                    period: fp.duration || "Vitalício",
                                    delivery: "default",
                                  },
                                ])
                              }
                              className="flex items-center justify-between rounded-xl border border-white/[0.08] bg-[#0B0B0F] hover:border-blue-500/40 px-4 py-3 text-left transition"
                            >
                              <div>
                                <p className="text-xs font-bold text-white">{fp.name}</p>
                                <p className="text-[11px] text-zinc-400 mt-0.5">
                                  R$ {fp.price.toFixed(2).replace(".", ",")}
                                </p>
                              </div>
                              <Plus className="size-4 text-zinc-400" />
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Cards de Planos Editáveis (Idênticos à SharkBot) */}
                    <div className="space-y-3">
                      {formPlans.map((plan) => (
                        <div
                          key={plan.id}
                          className="rounded-xl border border-white/[0.08] bg-[#0B0B0F] p-4 space-y-3"
                        >
                          <div className="grid gap-3 sm:grid-cols-[1.5fr_140px_170px_32px] items-end">
                            <div className="space-y-1">
                              <Label className="text-[10px] text-zinc-400">Nome</Label>
                              <Input
                                value={plan.name}
                                onChange={(e) =>
                                  setFormPlans((prev) =>
                                    prev.map((p) => (p.id === plan.id ? { ...p, name: e.target.value } : p)),
                                  )
                                }
                                className="h-9 text-xs bg-black/50 border-white/10 text-white"
                              />
                            </div>
                            <div className="space-y-1">
                              <Label className="text-[10px] text-zinc-400">Preço (R$)</Label>
                              <Input
                                type="number"
                                step="0.01"
                                min="1"
                                value={plan.price}
                                onChange={(e) =>
                                  setFormPlans((prev) =>
                                    prev.map((p) =>
                                      p.id === plan.id ? { ...p, price: Number(e.target.value) } : p,
                                    ),
                                  )
                                }
                                className="h-9 text-xs bg-black/50 border-white/10 text-white"
                              />
                            </div>
                            <div className="space-y-1">
                              <Label className="text-[10px] text-zinc-400">Período</Label>
                              <Select
                                value={plan.period || "Vitalício"}
                                onValueChange={(val) =>
                                  setFormPlans((prev) =>
                                    prev.map((p) => (p.id === plan.id ? { ...p, period: val } : p)),
                                  )
                                }
                              >
                                <SelectTrigger className="h-9 text-xs bg-black/50 border-white/10 text-white">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent className="bg-[#121218] border-white/10 text-white">
                                  {PERIOD_OPTIONS.map((opt) => (
                                    <SelectItem key={opt} value={opt}>
                                      {opt}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                            <Button
                              type="button"
                              size="icon"
                              variant="ghost"
                              onClick={() => setFormPlans((prev) => prev.filter((p) => p.id !== plan.id))}
                              className="size-9 text-zinc-500 hover:text-red-400"
                            >
                              <Trash2 className="size-4" />
                            </Button>
                          </div>

                          <div className="space-y-1 max-w-xs">
                            <Label className="text-[10px] text-zinc-400">Entrega</Label>
                            <Input
                              value={plan.delivery === "default" ? "" : plan.delivery || ""}
                              onChange={(e) =>
                                setFormPlans((prev) =>
                                  prev.map((p) =>
                                    p.id === plan.id
                                      ? { ...p, delivery: e.target.value || "default" }
                                      : p,
                                  ),
                                )
                              }
                              placeholder="Usar padrão"
                              className="h-9 text-xs bg-black/50 border-white/10 text-white"
                            />
                          </div>
                        </div>
                      ))}
                    </div>

                    {/* Order Bump do Remarketing (Sem Redirect) */}
                    <div className="rounded-xl border border-white/[0.08] bg-[#0B0B0F] p-4 space-y-3">
                      <div className="flex items-center justify-between">
                        <div>
                          <p className="text-xs font-bold text-white">Order Bump do Remarketing</p>
                          <p className="text-[11px] text-zinc-400">
                            Substitui o order bump padrão do fluxo especificamente nesta campanha.
                          </p>
                        </div>
                        <Switch checked={formOrderBumpEnabled} onCheckedChange={setFormOrderBumpEnabled} />
                      </div>
                      {formOrderBumpEnabled && (
                        <div className="grid gap-3 sm:grid-cols-2 pt-1">
                          <div className="space-y-1">
                            <Label className="text-[11px] text-zinc-400">Nome do Order Bump</Label>
                            <Input
                              value={formOrderBumpTitle}
                              onChange={(e) => setFormOrderBumpTitle(e.target.value)}
                              placeholder="Ex: Pack Bônus VIP"
                              className="h-9 text-xs bg-black/50 border-white/10 text-white"
                            />
                          </div>
                          <div className="space-y-1">
                            <Label className="text-[11px] text-zinc-400">Preço (R$)</Label>
                            <Input
                              type="number"
                              step="0.01"
                              value={formOrderBumpPrice}
                              onChange={(e) => setFormOrderBumpPrice(e.target.value)}
                              placeholder="9.90"
                              className="h-9 text-xs bg-black/50 border-white/10 text-white"
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* ETAPA 5/5: REVISÃO FINAL — CONFIRA ANTES DE SALVAR */}
                {wizardStep === 5 && (
                  <div className="space-y-4">
                    <div>
                      <p className="text-[10px] font-bold uppercase tracking-wider text-blue-400">
                        REVISÃO FINAL
                      </p>
                      <h3 className="text-lg font-extrabold text-white mt-0.5">Confira antes de salvar</h3>
                      <p className="text-xs text-zinc-400">
                        As alterações só serão aplicadas quando você salvar a campanha.
                      </p>
                    </div>

                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="rounded-xl border border-white/[0.08] bg-[#0B0B0F] p-4 flex items-start justify-between gap-3">
                        <div className="flex items-start gap-3">
                          <div className="size-9 rounded-lg bg-blue-600/15 border border-blue-500/25 flex items-center justify-center text-blue-400 shrink-0">
                            <GitBranch className="size-4" />
                          </div>
                          <div>
                            <p className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                              CAMPANHA E FLUXO
                            </p>
                            <p className="text-sm font-bold text-white mt-0.5">
                              {formName.trim() || "(Sem nome)"}
                            </p>
                            <p className="text-xs text-zinc-400">{selectedFlowObj?.name || "Sem fluxo"}</p>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setWizardStep(1)}
                          className="text-xs font-semibold text-blue-400 hover:text-blue-300"
                        >
                          Editar
                        </button>
                      </div>

                      <div className="rounded-xl border border-white/[0.08] bg-[#0B0B0F] p-4 flex items-start justify-between gap-3">
                        <div className="flex items-start gap-3">
                          <div className="size-9 rounded-lg bg-blue-600/15 border border-blue-500/25 flex items-center justify-center text-blue-400 shrink-0">
                            <Users className="size-4" />
                          </div>
                          <div>
                            <p className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                              PÚBLICO
                            </p>
                            <p className="text-sm font-bold text-white mt-0.5">{currentSegmentLabel}</p>
                            <p className="text-xs text-zinc-400">
                              {estimatedReach.toLocaleString("pt-BR")} leads estimados
                            </p>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setWizardStep(2)}
                          className="text-xs font-semibold text-blue-400 hover:text-blue-300"
                        >
                          Editar
                        </button>
                      </div>

                      <div className="rounded-xl border border-white/[0.08] bg-[#0B0B0F] p-4 flex items-start justify-between gap-3">
                        <div className="flex items-start gap-3">
                          <div className="size-9 rounded-lg bg-blue-600/15 border border-blue-500/25 flex items-center justify-center text-blue-400 shrink-0">
                            <MessageSquare className="size-4" />
                          </div>
                          <div>
                            <p className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                              MENSAGEM
                            </p>
                            <p className="text-sm font-bold text-white mt-0.5">
                              {1 + formVariants.filter((v) => v.trim()).length} mensagem(ns)
                            </p>
                            <p className="text-xs text-zinc-400">
                              {formMessage.length} caracteres na variante atual
                            </p>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setWizardStep(3)}
                          className="text-xs font-semibold text-blue-400 hover:text-blue-300"
                        >
                          Editar
                        </button>
                      </div>

                      <div className="rounded-xl border border-white/[0.08] bg-[#0B0B0F] p-4 flex items-start justify-between gap-3">
                        <div className="flex items-start gap-3">
                          <div className="size-9 rounded-lg bg-blue-600/15 border border-blue-500/25 flex items-center justify-center text-blue-400 shrink-0">
                            <Package className="size-4" />
                          </div>
                          <div>
                            <p className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                              OFERTA E ENTREGA
                            </p>
                            <p className="text-sm font-bold text-white mt-0.5">{formPlans.length} planos</p>
                            <p className="text-xs text-zinc-400">
                              {formOrderBumpEnabled ? "Com Order Bump" : "Entrega por plano"}
                            </p>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setWizardStep(4)}
                          className="text-xs font-semibold text-blue-400 hover:text-blue-300"
                        >
                          Editar
                        </button>
                      </div>
                    </div>

                    <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/20 px-4 py-3 text-xs font-semibold text-emerald-300">
                      Tudo certo. A campanha está pronta para ser salva.
                    </div>

                    {editingCampaignId && (
                      <div className="rounded-xl border border-white/[0.08] bg-[#0B0B0F] p-4 flex items-center justify-between">
                        <div className="flex items-center gap-3">
                          <div className="size-9 rounded-lg bg-blue-600/15 border border-blue-500/25 flex items-center justify-center text-blue-400">
                            <BarChart3 className="size-4" />
                          </div>
                          <div>
                            <p className="text-xs font-bold text-white">Estatísticas da Campanha</p>
                            <p className="text-[11px] text-zinc-400">
                              {campaigns.find((c) => c.id === editingCampaignId)?.sentCount ?? 0} enviados ·{" "}
                              {formatBRL(campaigns.find((c) => c.id === editingCampaignId)?.revenueCents ?? 0)} receita
                            </p>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Barra Inferior do Wizard (Idêntica à SharkBot) */}
              <div className="border-t border-white/[0.08] bg-[#0B0B0F] px-6 py-3.5 flex items-center justify-between gap-3">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() =>
                    wizardStep > 1
                      ? setWizardStep((s) => (s - 1) as 1 | 2 | 3 | 4 | 5)
                      : setIsWizardOpen(false)
                  }
                  className="h-9 border-white/10 bg-black/40 text-xs text-zinc-300 hover:text-white"
                >
                  <ChevronLeft className="size-3.5 mr-1" />
                  {wizardStep === 1 ? "Sair" : "Voltar"}
                </Button>

                <p className="hidden lg:block text-[11px] text-zinc-500 truncate">
                  {stepFootnotes[wizardStep]}
                </p>

                {wizardStep < 5 ? (
                  <Button
                    type="button"
                    onClick={() => setWizardStep((s) => (s + 1) as 1 | 2 | 3 | 4 | 5)}
                    className="h-9 bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold px-4"
                  >
                    {nextStepLabels[wizardStep]} <ChevronRight className="size-3.5 ml-1" />
                  </Button>
                ) : (
                  <Button
                    type="button"
                    onClick={handleSaveCampaign}
                    className="h-9 bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold px-5"
                  >
                    {nextStepLabels[5]} <ChevronRight className="size-3.5 ml-1" />
                  </Button>
                )}
              </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
