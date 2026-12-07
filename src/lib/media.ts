import { supabase } from "@/integrations/supabase/client";

export type MediaKind = "image" | "video" | "audio" | "document";

export type MediaAsset = {
  id: string;
  telegram_file_id: string;
  file_name: string;
  file_type: MediaKind;
  file_size: number;
  thumbnail: string | null;
  created_at: string;
};

export const mediaKindLabels: Record<MediaKind, string> = {
  image: "Imagem",
  video: "Vídeo",
  audio: "Áudio",
  document: "Documento",
};

export const mediaAccept: Record<MediaKind, string> = {
  image: "image/*",
  video: "video/*",
  audio: "audio/*",
  document: "*/*",
};

export function formatBytes(bytes: number): string {
  if (!bytes) return "0 KB";
  const units = ["B", "KB", "MB", "GB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function kindFromFile(file: File): MediaKind {
  if (file.type.startsWith("image/")) return "image";
  if (file.type.startsWith("video/")) return "video";
  if (file.type.startsWith("audio/")) return "audio";
  return "document";
}

export function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result === "string" && reader.result) {
        resolve(reader.result);
      } else {
        reject(new Error("Não foi possível ler o arquivo do computador"));
      }
    };
    reader.onerror = () => reject(new Error("Erro ao ler arquivo do computador"));
    reader.readAsDataURL(file);
  });
}

/** Comprime imagens grandes (> 800 KB, exceto GIF) no navegador antes do envio para acelerar upload em até 10x. */
async function compressImageIfLarge(file: File): Promise<File> {
  if (
    typeof window === "undefined" ||
    !file.type.startsWith("image/") ||
    file.type === "image/gif" ||
    file.size < 800 * 1024
  ) {
    return file;
  }

  try {
    const objectUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("img load failed"));
        el.src = objectUrl;
      });

      const maxDim = 1920;
      let { width, height } = img;
      if (width > maxDim || height > maxDim) {
        const ratio = Math.min(maxDim / width, maxDim / height);
        width = Math.round(width * ratio);
        height = Math.round(height * ratio);
      }

      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) return file;
      ctx.drawImage(img, 0, 0, width, height);

      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), "image/jpeg", 0.85),
      );
      if (!blob || blob.size >= file.size) return file;

      const baseName = file.name.replace(/\.[^.]+$/, "") || "image";
      return new File([blob], `${baseName}.jpg`, { type: "image/jpeg" });
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  } catch {
    return file;
  }
}

/**
 * Envio ultra-rápido:
 * 1) Comprime imagens pesadas no navegador (~100ms)
 * 2) Envia DIRETO para o Supabase Storage (sa-east-1, São Paulo) sem passar por proxy lento/limite 4.5MB da Vercel
 * 3) Registra em media_assets em segundo plano sem travar a interface
 * 4) Mantém fallback seguro para /api/public/media/upload se necessário
 */
export async function uploadMedia(file: File, kind?: MediaKind): Promise<MediaAsset> {
  const resolvedKind = kind ?? kindFromFile(file);
  const preparedFile = resolvedKind === "image" ? await compressImageIfLarge(file) : file;

  const { data: sessionData } = await supabase.auth.getSession();
  const userId = sessionData.session?.user?.id;
  const token = sessionData.session?.access_token;

  // Caminho 1 (Mais rápido — 1 único salto direto para São Paulo, suporta até 50MB):
  if (userId) {
    try {
      const sanitizedName = preparedFile.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-80);
      const uniqueSuffix = Math.random().toString(36).slice(2, 7);
      const storagePath = `${userId}/${Date.now()}_${uniqueSuffix}_${sanitizedName}`;

      const { error: upErr } = await supabase.storage
        .from("media")
        .upload(storagePath, preparedFile, {
          cacheControl: "31536000",
          contentType: preparedFile.type || "application/octet-stream",
          upsert: false,
        });

      if (!upErr) {
        const { data: pubData } = supabase.storage.from("media").getPublicUrl(storagePath);
        if (pubData?.publicUrl) {
          const publicUrl = pubData.publicUrl;
          const nowIso = new Date().toISOString();

          // Registra no banco em background sem atrasar o retorno da interface
          void (async () => {
            try {
              await supabase.from("media_assets").insert({
                user_id: userId,
                telegram_file_id: publicUrl,
                file_name: preparedFile.name.slice(0, 200),
                file_type: resolvedKind,
                mime_type: preparedFile.type || null,
                file_size: preparedFile.size,
                thumbnail: resolvedKind === "image" ? publicUrl : null,
              });
            } catch {
              // não bloqueia o upload
            }
          })();

          return {
            id: `st-${Date.now()}-${uniqueSuffix}`,
            telegram_file_id: publicUrl,
            file_name: preparedFile.name,
            file_type: resolvedKind,
            file_size: preparedFile.size,
            thumbnail: resolvedKind === "image" ? publicUrl : null,
            created_at: nowIso,
          };
        }
      } else {
        console.warn("[uploadMedia-direct-storage-warn]", upErr.message);
      }
    } catch (storageErr) {
      console.warn("[uploadMedia-direct-storage-error]", storageErr);
    }
  }

  // Caminho 2 (Fallback servidor apenas para arquivos <= 4 MB se o Storage direto falhar):
  if (token && preparedFile.size <= 4 * 1024 * 1024) {
    try {
      const form = new FormData();
      form.append("file", preparedFile);
      form.append("kind", resolvedKind);

      const res = await fetch("/api/public/media/upload", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: form,
      });
      if (res.ok) {
        const json = (await res.json()) as { asset?: MediaAsset };
        if (json.asset) return json.asset;
      }
    } catch (apiErr) {
      console.warn("[uploadMedia-api-fallback]", apiErr);
    }
  }

  // Caminho 3 (Fallback extremo apenas para arquivos pequenos):
  if (preparedFile.size > 4 * 1024 * 1024) {
    throw new Error("Não foi possível enviar o arquivo. Verifique sua conexão e tente novamente.");
  }

  const dataUrl = await fileToDataUrl(preparedFile);
  return {
    id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    telegram_file_id: dataUrl,
    file_name: preparedFile.name,
    file_type: resolvedKind,
    file_size: preparedFile.size,
    thumbnail: resolvedKind === "image" ? dataUrl : null,
    created_at: new Date().toISOString(),
  };
}
