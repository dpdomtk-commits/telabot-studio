import { createFileRoute } from "@tanstack/react-router";
import { ExternalLink, Link2, RefreshCw } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";

const CASHLINKS_URL = "https://gerador-links-slugs.vercel.app/painel";

export const Route = createFileRoute("/_authenticated/app/redirects")({
  head: () => ({
    meta: [
      { title: "CashLinks — Ferramentas | CASH BOT" },
      {
        name: "description",
        content: "Gerador profissional de links e slugs integrado ao painel CASH BOT.",
      },
    ],
  }),
  component: CashLinksToolPage,
});

function CashLinksToolPage() {
  const [reloadKey, setReloadKey] = useState(0);

  return (
    <div className="flex flex-col h-[calc(100vh-5.5rem)] min-h-[640px] gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-cyan-500/20 bg-gradient-to-r from-[#0a0f1d] via-[#0b1325] to-[#080a10] px-5 py-3.5 shadow-lg">
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-cyan-500/15 border border-cyan-500/30 text-cyan-400">
            <Link2 className="size-5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-base font-extrabold tracking-tight text-white">CashLinks</h1>
              <Badge className="bg-cyan-500/15 text-cyan-300 border border-cyan-500/30 text-[10px]">
                Ferramenta CashX
              </Badge>
            </div>
            <p className="text-xs text-zinc-400 truncate">
              Crie, gerencie e acompanhe seus links e slugs com proteção anti-bot direto pelo painel.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setReloadKey((k) => k + 1)}
            className="border-white/10 bg-black/40 text-zinc-200 hover:bg-white/10 text-xs h-8"
          >
            <RefreshCw className="size-3.5 mr-1.5" />
            Recarregar
          </Button>
          <Button
            asChild
            size="sm"
            className="bg-cyan-500 hover:bg-cyan-400 text-black font-bold text-xs h-8"
          >
            <a href={CASHLINKS_URL} target="_blank" rel="noopener noreferrer">
              <ExternalLink className="size-3.5 mr-1.5" />
              Abrir em nova aba
            </a>
          </Button>
        </div>
      </div>

      <div className="relative flex-1 overflow-hidden rounded-2xl border border-white/10 bg-[#0b0e14] shadow-2xl">
        <iframe
          key={reloadKey}
          src={CASHLINKS_URL}
          title="CashLinks — Painel de Links"
          className="h-full w-full border-0"
          allow="clipboard-read; clipboard-write"
        />
      </div>
    </div>
  );
}
