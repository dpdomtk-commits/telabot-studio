import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { toast } from "sonner";
import { Copy, ExternalLink, Globe, Link2Off, RefreshCw, Save } from "lucide-react";
import {
  disconnectMyWhop,
  getMyWhop,
  saveMyWhop,
  testMyWhop,
} from "@/lib/user-gateway.functions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { formatDate } from "@/lib/format";

/** Gateways > Whop Payments (Gateway Internacional Principal: USD, EUR, GBP). PIX continua na gateway atual. */
export function UserWhopCard() {
  const qc = useQueryClient();
  const fetchStatus = useServerFn(getMyWhop);
  const save = useServerFn(saveMyWhop);
  const test = useServerFn(testMyWhop);
  const disconnect = useServerFn(disconnectMyWhop);

  const [apiKey, setApiKey] = useState("");
  const [companyId, setCompanyId] = useState("");
  const [productId, setProductId] = useState("");
  const [webhookSecret, setWebhookSecret] = useState("");

  const { data, isLoading } = useQuery({
    queryKey: ["my-whop"],
    queryFn: () => fetchStatus(),
  });

  const refresh = () => qc.invalidateQueries({ queryKey: ["my-whop"] });

  const saveMutation = useMutation({
    mutationFn: () =>
      save({
        data: {
          apiKey: apiKey.trim(),
          companyId: companyId.trim(),
          productId: productId.trim(),
          webhookSecret: webhookSecret.trim(),
        },
      }),
    onSuccess: (r) => {
      if (r.ok) {
        toast.success(r.message);
        setApiKey("");
        setCompanyId("");
        setProductId("");
        setWebhookSecret("");
      } else {
        toast.error(r.message);
      }
      refresh();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const testMutation = useMutation({
    mutationFn: () => test(),
    onSuccess: (r) => {
      if (r.ok) toast.success(r.message);
      else toast.error(r.message);
      refresh();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const removeMutation = useMutation({
    mutationFn: () => disconnect(),
    onSuccess: (r) => {
      toast.success(r.message);
      refresh();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  if (isLoading) return <Skeleton className="h-72 w-full" />;
  if (!data) return null;

  return (
    <div className="panel space-y-5 p-5 border border-orange-500/30">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="flex size-10 items-center justify-center rounded-xl bg-orange-500/15 text-orange-400 border border-orange-500/30">
            <Globe className="size-5" />
          </div>
          <div>
            <p className="font-display text-lg font-semibold flex items-center gap-2 flex-wrap">
              Whop Payments (whop.com)
              <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-orange-500/20 text-orange-300 border border-orange-500/40">
                Gateway Internacional Principal (USD / EUR / GBP)
              </span>
            </p>
            <p className="text-sm text-muted-foreground">
              Receba pagamentos internacionais via Cartão, Apple Pay e Google Pay pela Whop. O PIX continua operando normalmente na gateway PIX atual.
            </p>
          </div>
        </div>
        <Badge
          variant={
            data.status === "connected" ? "default" : data.status === "error" ? "destructive" : "secondary"
          }
        >
          {data.status === "connected" ? "Conectada" : data.status === "error" ? "Erro" : "Não conectada"}
        </Badge>
      </div>

      {data.configured && (
        <div className="grid gap-4 sm:grid-cols-3">
          <div className="space-y-2">
            <Label>Company ID</Label>
            <Input readOnly value={data.companyId || "—"} className="font-mono text-xs" />
          </div>
          <div className="space-y-2">
            <Label>API Key</Label>
            <Input readOnly value={data.apiKeyMasked} className="font-mono text-xs" />
          </div>
          <div className="space-y-2">
            <Label>Última validação</Label>
            <Input readOnly value={data.lastCheckedAt ? formatDate(data.lastCheckedAt) : "—"} />
          </div>
        </div>
      )}

      {data.lastError && (
        <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive">
          <strong>Último erro:</strong> {data.lastError}
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="whop-company">
            Company ID <span className="text-xs text-muted-foreground font-mono">(biz_...)</span>
          </Label>
          <Input
            id="whop-company"
            placeholder={data.companyId || "biz_xxxxxxxxxxxxxx"}
            value={companyId}
            onChange={(e) => setCompanyId(e.target.value)}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="whop-apikey">
            Whop API Key <span className="text-xs text-muted-foreground font-mono">(apik_... / Company API Key)</span>
          </Label>
          <Input
            id="whop-apikey"
            type="password"
            placeholder={data.configured ? "Substituir API Key..." : "apik_..."}
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
          />
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="whop-product">
            Product ID (Opcional) <span className="text-xs text-muted-foreground font-mono">(prod_...)</span>
          </Label>
          <Input
            id="whop-product"
            placeholder={data.productId || "prod_... (se vazio, cria/usa automaticamente)"}
            value={productId}
            onChange={(e) => setProductId(e.target.value)}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="whop-whsec">
            Webhook Secret (Opcional) <span className="text-xs text-muted-foreground font-mono">(ws_...)</span>
          </Label>
          <Input
            id="whop-whsec"
            type="password"
            placeholder={data.webhookSecretMasked ? `Atual: ${data.webhookSecretMasked}` : "ws_..."}
            value={webhookSecret}
            onChange={(e) => setWebhookSecret(e.target.value)}
          />
        </div>
      </div>

      <div className="rounded-xl border border-white/5 bg-black/40 p-4 space-y-2">
        <Label className="text-xs text-muted-foreground flex items-center justify-between gap-2">
          <span>URL do Webhook Whop (para entrega automática no Telegram)</span>
          <a
            href="https://whop.com/dashboard/developer/"
            target="_blank"
            rel="noreferrer"
            className="text-[11px] text-orange-400 hover:underline flex items-center gap-1"
          >
            Abrir Whop Developer <ExternalLink className="size-3" />
          </a>
        </Label>
        <div className="flex gap-2">
          <Input readOnly value={data.webhookUrl} className="font-mono text-xs select-all bg-black/60" />
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              navigator.clipboard.writeText(data.webhookUrl);
              toast.success("URL do Webhook Whop copiada!");
            }}
          >
            <Copy className="size-4" />
          </Button>
        </div>
        <p className="text-[11px] text-muted-foreground">
          Na Whop (Developer → Webhooks), adicione esta URL e ative o evento{" "}
          <code className="text-orange-400 font-mono">payment.succeeded</code> (e opcionalmente{" "}
          <code className="text-orange-400 font-mono">membership.went_valid</code>) para liberação instantânea no Telegram.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-2">
        <Button
          onClick={() => saveMutation.mutate()}
          disabled={!apiKey.trim() || !companyId.trim() || saveMutation.isPending}
          className="bg-orange-600 hover:bg-orange-500 text-white"
        >
          <Save className="mr-2 size-4" />
          {saveMutation.isPending ? "Validando na Whop..." : "Salvar e conectar Whop"}
        </Button>

        {data.configured && (
          <>
            <Button
              type="button"
              variant="outline"
              onClick={() => testMutation.mutate()}
              disabled={testMutation.isPending}
            >
              <RefreshCw className={`mr-2 size-4 ${testMutation.isPending ? "animate-spin" : ""}`} />
              Testar conexão
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="text-destructive hover:text-destructive"
              onClick={() => removeMutation.mutate()}
              disabled={removeMutation.isPending}
            >
              <Link2Off className="mr-2 size-4" />
              Desconectar
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
