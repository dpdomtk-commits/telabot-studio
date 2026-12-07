import { useRef, useState } from "react";
import { Plus, Trash2, Video, Image as ImageIcon, Music, Sparkles, Loader2, ChevronLeft, ChevronRight, Columns3 } from "lucide-react";
import { toast } from "sonner";
import { uploadMedia, kindFromFile } from "@/lib/media";

export type MediaDisplayMode = "separated" | "grouped" | "showcase";

export type FlowMediaItem = {
  id: string;
  url?: string;
  fileId: string;
  kind: "image" | "video" | "audio";
  name?: string;
  caption?: string;
  isDynamic?: boolean;
};

interface FlowMediaUploaderProps {
  media: FlowMediaItem[];
  onChange: (items: FlowMediaItem[]) => void;
  maxItems?: number;
  mode?: MediaDisplayMode;
  onModeChange?: (mode: MediaDisplayMode) => void;
}

type PendingUpload = {
  tempId: string;
  previewUrl: string;
  kind: "image" | "video" | "audio";
  name: string;
};

export function FlowMediaUploader({
  media = [],
  onChange,
  maxItems = 3,
  mode = "separated",
  onModeChange,
}: FlowMediaUploaderProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const carouselRef = useRef<HTMLDivElement>(null);
  const [pendingUploads, setPendingUploads] = useState<PendingUpload[]>([]);
  const mediaRef = useRef(media);
  mediaRef.current = media;
  const effectiveMaxItems = mode === "showcase" ? Math.max(maxItems, 10) : maxItems;

  async function handleFileSelect(event: React.ChangeEvent<HTMLInputElement>) {
    const fileList = event.target.files;
    if (!fileList || fileList.length === 0) return;

    const availableSlots = effectiveMaxItems - (mediaRef.current.length + pendingUploads.length);
    if (availableSlots <= 0) {
      toast.error(`Limite máximo de ${effectiveMaxItems} mídias atingido`);
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }

    const filesToUpload = Array.from(fileList).slice(0, availableSlots);
    if (fileInputRef.current) fileInputRef.current.value = "";

    // Prévia instantânea (0ms) sem FileReader/base64 bloqueando a tela
    const placeholders: Array<{ file: File; pending: PendingUpload }> = filesToUpload.map((file) => {
      const rawKind = kindFromFile(file);
      const kind: "image" | "video" | "audio" =
        rawKind === "audio" ? "audio" : rawKind === "video" ? "video" : "image";
      return {
        file,
        pending: {
          tempId: `up-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          previewUrl: URL.createObjectURL(file),
          kind,
          name: file.name,
        },
      };
    });

    setPendingUploads((prev) => [...prev, ...placeholders.map((p) => p.pending)]);

    // Envia todos os arquivos selecionados EM PARALELO direto para o Storage (São Paulo)
    const results = await Promise.allSettled(
      placeholders.map(async ({ file, pending }) => {
        try {
          const asset = await uploadMedia(file, pending.kind);
          const finalUrl = asset.telegram_file_id;
          return {
            tempId: pending.tempId,
            previewUrl: pending.previewUrl,
            item: {
              id: Math.random().toString(36).slice(2, 9),
              url: finalUrl,
              fileId: finalUrl,
              kind: pending.kind,
              name: file.name,
              caption: "",
              isDynamic: false,
            } as FlowMediaItem,
          };
        } finally {
          setPendingUploads((prev) => prev.filter((p) => p.tempId !== pending.tempId));
        }
      }),
    );

    const addedItems: FlowMediaItem[] = [];
    let failedCount = 0;

    for (const res of results) {
      if (res.status === "fulfilled") {
        URL.revokeObjectURL(res.value.previewUrl);
        addedItems.push(res.value.item);
      } else {
        failedCount++;
      }
    }

    for (const { pending } of placeholders) {
      if (!addedItems.some((a) => a.name === pending.name)) {
        URL.revokeObjectURL(pending.previewUrl);
      }
    }

    if (addedItems.length > 0) {
      onChange([...mediaRef.current, ...addedItems]);
      toast.success(
        addedItems.length === 1
          ? "Mídia enviada!"
          : `${addedItems.length} mídias enviadas!`,
      );
    }
    if (failedCount > 0) {
      toast.error(
        failedCount === 1
          ? "Falha ao enviar 1 mídia. Tente novamente."
          : `Falha ao enviar ${failedCount} mídias. Tente novamente.`,
      );
    }
  }

  function handleRemove(id: string) {
    onChange(media.filter((m) => m.id !== id));
  }

  function handleToggleDynamic(id: string) {
    onChange(media.map((m) => (m.id === id ? { ...m, isDynamic: !m.isDynamic } : m)));
  }

  const totalCount = media.length + pendingUploads.length;
  const isShowcase = mode === "showcase";

  function scrollShowcase(dir: -1 | 1) {
    if (!carouselRef.current) return;
    carouselRef.current.scrollBy({ left: dir * 280, behavior: "smooth" });
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <label className="text-sm font-medium text-foreground flex items-center gap-1.5">
            <ImageIcon className="size-4 text-primary" /> Mídias
          </label>
          <span className="text-xs text-muted-foreground">
            Adicione até {effectiveMaxItems} mídias
          </span>
        </div>

        {onModeChange && (
          <div className="flex items-center gap-1 rounded-lg bg-surface/80 p-0.5 border border-border text-xs">
            <span className="text-muted-foreground px-1.5 text-[11px]">Envio:</span>
            <button
              type="button"
              onClick={() => onModeChange("separated")}
              className={`rounded px-2 py-0.5 transition ${
                mode === "separated"
                  ? "bg-primary/20 text-primary font-medium"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Separadas
            </button>
            <button
              type="button"
              onClick={() => onModeChange("grouped")}
              className={`rounded px-2 py-0.5 transition ${
                mode === "grouped"
                  ? "bg-primary/20 text-primary font-medium"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Agrupadas
            </button>
            <button
              type="button"
              onClick={() => onModeChange("showcase")}
              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 transition ${
                mode === "showcase"
                  ? "bg-cyan-500/20 text-cyan-300 font-semibold border border-cyan-500/35"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Columns3 className="size-3" />
              Vitrine
            </button>
          </div>
        )}
      </div>

      {isShowcase && (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-cyan-500/25 bg-cyan-950/20 px-3 py-2 text-[11px] text-cyan-200">
          <span>
            ✨ <strong>Modo Vitrine:</strong> as mídias ficam lado a lado em carrossel interativo (<strong>◀️ / ▶️</strong>) no Telegram para passar para o lado.
          </span>
          {totalCount > 1 && (
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => scrollShowcase(-1)}
                className="rounded-md border border-cyan-500/30 bg-black/50 p-1 text-cyan-300 hover:bg-cyan-500/20"
                title="Rolar para a esquerda"
              >
                <ChevronLeft className="size-3.5" />
              </button>
              <button
                type="button"
                onClick={() => scrollShowcase(1)}
                className="rounded-md border border-cyan-500/30 bg-black/50 p-1 text-cyan-300 hover:bg-cyan-500/20"
                title="Rolar para a direita"
              >
                <ChevronRight className="size-3.5" />
              </button>
            </div>
          )}
        </div>
      )}

      {media.some((m) => m.url?.startsWith("blob:") || m.fileId?.startsWith("local_")) && (
        <div className="rounded-lg bg-amber-500/10 border border-amber-500/30 p-2 text-xs text-amber-300">
          ⚠️ Algumas mídias estavam em formato local temporário. Recomendamos remover e adicionar novamente para garantir o envio direto no Telegram.
        </div>
      )}

      <div
        ref={carouselRef}
        className={
          isShowcase
            ? "flex flex-nowrap gap-3 overflow-x-auto pb-2 snap-x snap-mandatory scroll-smooth"
            : "flex flex-wrap gap-3"
        }
      >
        {media.map((item, idx) => (
          <div
            key={item.id}
            className={`group relative flex flex-col justify-between overflow-hidden rounded-xl border border-border/80 bg-surface/50 p-1 w-32 h-44 transition hover:border-primary/50 shadow-sm ${
              isShowcase ? "shrink-0 snap-start border-cyan-500/30" : ""
            }`}
          >
            <div className="relative w-full h-32 rounded-lg overflow-hidden bg-black/40 flex items-center justify-center">
              {isShowcase && (
                <span className="absolute left-1.5 top-1.5 z-10 rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-bold text-cyan-300">
                  {idx + 1}/{totalCount}
                </span>
              )}
              {item.kind === "video" ? (
                <div className="relative w-full h-full flex items-center justify-center bg-black/60">
                  {item.url ? (
                    <video src={item.url} preload="metadata" className="w-full h-full object-cover" />
                  ) : (
                    <Video className="size-8 text-primary" />
                  )}
                  <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                    <span className="rounded-full bg-black/70 p-2 text-white shadow-md">
                      <Video className="size-4" />
                    </span>
                  </div>
                </div>
              ) : item.kind === "audio" ? (
                <div className="flex flex-col items-center justify-center text-muted-foreground">
                  <Music className="size-8 text-primary mb-1" />
                  <span className="text-[10px] text-center px-1 truncate w-28">{item.name}</span>
                </div>
              ) : (
                <img
                  src={item.url || "/placeholder.svg"}
                  alt={item.name || "Preview"}
                  loading="lazy"
                  className="w-full h-full object-cover"
                />
              )}

              <button
                type="button"
                onClick={() => handleRemove(item.id)}
                className="absolute right-1.5 top-1.5 rounded-full bg-black/70 p-1 text-red-400 opacity-90 transition hover:bg-red-500 hover:text-white"
                title="Remover mídia"
              >
                <Trash2 className="size-3.5" />
              </button>
            </div>

            <div className="mt-1 flex items-center justify-between px-1">
              <button
                type="button"
                onClick={() => handleToggleDynamic(item.id)}
                className={`flex items-center gap-1 text-[11px] rounded px-1.5 py-0.5 transition ${
                  item.isDynamic
                    ? "bg-primary/20 text-primary font-medium"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Sparkles className="size-3 text-cyan-400" />
                Mídia Dinâmica
              </button>
            </div>
          </div>
        ))}

        {/* Cards com prévia instantânea enquanto envia em paralelo */}
        {pendingUploads.map((p) => (
          <div
            key={p.tempId}
            className={`relative flex flex-col justify-between overflow-hidden rounded-xl border border-blue-500/40 bg-surface/50 p-1 w-32 h-44 shadow-sm ${
              isShowcase ? "shrink-0 snap-start" : ""
            }`}
          >
            <div className="relative w-full h-32 rounded-lg overflow-hidden bg-black/60 flex items-center justify-center">
              {p.kind === "image" ? (
                <img src={p.previewUrl} alt={p.name} className="w-full h-full object-cover opacity-60" />
              ) : p.kind === "video" ? (
                <video src={p.previewUrl} preload="metadata" className="w-full h-full object-cover opacity-50" />
              ) : (
                <Music className="size-8 text-blue-400 opacity-60" />
              )}
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/45 text-white gap-1">
                <Loader2 className="size-5 animate-spin text-cyan-400" />
                <span className="text-[10px] font-semibold">Enviando...</span>
              </div>
            </div>
            <p className="px-1.5 pb-1 text-[10px] text-zinc-400 truncate">{p.name}</p>
          </div>
        ))}

        {totalCount < effectiveMaxItems && (
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className={`flex flex-col items-center justify-center rounded-xl border-2 border-dashed border-border/80 bg-surface/30 w-32 h-44 text-muted-foreground transition hover:border-primary/60 hover:text-primary hover:bg-primary/5 cursor-pointer ${
              isShowcase ? "shrink-0 snap-start" : ""
            }`}
          >
            <div className="rounded-full bg-surface-hover p-2 mb-2 border border-border">
              <Plus className="size-5" />
            </div>
            <span className="text-xs font-medium text-foreground">Adicionar mídia</span>
            <span className="text-[10px] text-muted-foreground">({totalCount}/{effectiveMaxItems})</span>
          </button>
        )}
      </div>

      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="image/*,video/*,audio/*"
        className="hidden"
        onChange={handleFileSelect}
      />
    </div>
  );
}
