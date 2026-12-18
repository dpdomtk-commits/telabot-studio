import crypto from "node:crypto";

const WHOP_API_BASE = "https://api.whop.com/api/v1";

export type WhopCredentials = {
  apiKey: string;
  companyId: string;
  productId?: string;
  defaultPlanId?: string;
  webhookSecret?: string;
};

export function isValidWhopApiKey(val?: string | null): val is string {
  return (
    typeof val === "string" &&
    val.trim().length >= 16 &&
    !val.toLowerCase().includes("placeholder")
  );
}

export function whopWebhookUrl(): string {
  const domain = (process.env.DOMAIN || process.env.PUBLIC_SITE_URL || "https://www.botcashx.online").replace(/\/+$/, "");
  return `${domain}/api/public/webhooks/whop`;
}

function unwrapStoredWhopSecret(raw: string): {
  apiKey: string;
  webhookSecret?: string;
  productId?: string;
  defaultPlanId?: string;
} {
  const trimmed = (raw || "").trim();
  if (!trimmed) return { apiKey: "" };

  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && parsed.apiKey) {
      return {
        apiKey: String(parsed.apiKey).trim(),
        webhookSecret: parsed.webhookSecret ? String(parsed.webhookSecret).trim() : undefined,
        productId: parsed.productId ? String(parsed.productId).trim() : undefined,
        defaultPlanId: parsed.defaultPlanId ? String(parsed.defaultPlanId).trim() : undefined,
      };
    }
  } catch {}

  if (trimmed.includes(":::")) {
    const [apiKey, webhookSecret, productId, defaultPlanId] = trimmed.split(":::");
    return {
      apiKey: (apiKey || "").trim(),
      webhookSecret: webhookSecret?.trim() || undefined,
      productId: productId?.trim() || undefined,
      defaultPlanId: defaultPlanId?.trim() || undefined,
    };
  }

  return { apiKey: trimmed };
}

export function packWhopSecret(creds: {
  apiKey: string;
  webhookSecret?: string;
  productId?: string;
  defaultPlanId?: string;
}): string {
  return JSON.stringify({
    apiKey: creds.apiKey.trim(),
    ...(creds.webhookSecret?.trim() ? { webhookSecret: creds.webhookSecret.trim() } : {}),
    ...(creds.productId?.trim() ? { productId: creds.productId.trim() } : {}),
    ...(creds.defaultPlanId?.trim() ? { defaultPlanId: creds.defaultPlanId.trim() } : {}),
  });
}

/**
 * Resolve as credenciais da Whop.
 * MODELO RECEBEDORA CENTRAL DA PLATAFORMA:
 * Todas as vendas internacionais (do admin e de todos os clientes cadastrados)
 * caem diretamente na conta Whop central da plataforma (`WHOP_API_KEY` / `WHOP_COMPANY_ID`).
 * O saldo líquido de cada vendedor (após taxa de 9,9%) é creditado visualmente na carteira
 * interna (`wallets`) para distribuição sob demanda pelo administrador.
 */
export async function resolveWhopCredentials(userId?: string): Promise<WhopCredentials | null> {
  // 1. Prioridade absoluta: conta Whop central da plataforma (recebedora global de todos os clientes)
  const envApiKey = (process.env.WHOP_API_KEY || "").trim();
  const envCompanyId = (process.env.WHOP_COMPANY_ID || "").trim();
  if (isValidWhopApiKey(envApiKey) && envCompanyId) {
    return {
      apiKey: envApiKey,
      companyId: envCompanyId,
      productId: (process.env.WHOP_PRODUCT_ID || "").trim() || undefined,
      defaultPlanId: (process.env.WHOP_PLAN_ID || "").trim() || undefined,
      webhookSecret: (process.env.WHOP_WEBHOOK_SECRET || "").trim() || undefined,
    };
  }

  // 2. Fallback para credenciais salvas no banco (ex.: ambiente local sem env vars)
  if (userId) {
    try {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      const { data } = await supabaseAdmin
        .from("user_gateway_credentials")
        .select("client_id, client_secret")
        .eq("user_id", userId)
        .eq("provider", "whop")
        .maybeSingle();

      if (data?.client_secret) {
        const unpacked = unwrapStoredWhopSecret(data.client_secret);
        if (isValidWhopApiKey(unpacked.apiKey)) {
          return {
            apiKey: unpacked.apiKey,
            companyId: (data.client_id || "").trim(),
            productId: unpacked.productId,
            defaultPlanId: unpacked.defaultPlanId,
            webhookSecret: unpacked.webhookSecret,
          };
        }
      }

      const { data: gw } = await supabaseAdmin
        .from("payment_gateways")
        .select("credentials")
        .eq("user_id", userId)
        .eq("name", "Whop")
        .maybeSingle();

      if (gw?.credentials && typeof gw.credentials === "object") {
        const c = gw.credentials as Record<string, any>;
        const apiKey = typeof c.apiKey === "string" ? c.apiKey.trim() : "";
        if (isValidWhopApiKey(apiKey)) {
          return {
            apiKey,
            companyId: typeof c.companyId === "string" ? c.companyId.trim() : "",
            productId: typeof c.productId === "string" ? c.productId.trim() : undefined,
            defaultPlanId: typeof c.defaultPlanId === "string" ? c.defaultPlanId.trim() : undefined,
            webhookSecret: typeof c.webhookSecret === "string" ? c.webhookSecret.trim() : undefined,
          };
        }
      }
    } catch (e) {
      console.warn("[resolveWhopCredentials-err]", e);
    }
  }

  return null;
}

/**
 * Valida a API Key e o Company ID na API oficial da Whop.
 */
export async function testWhopConnection(creds: {
  apiKey: string;
  companyId?: string;
}): Promise<{ ok: boolean; message: string; companyTitle?: string }> {
  const apiKey = creds.apiKey.trim();
  const companyId = (creds.companyId || "").trim();

  if (!isValidWhopApiKey(apiKey)) {
    return { ok: false, message: "API Key da Whop inválida ou muito curta." };
  }

  try {
    // 1. Se tiver companyId (biz_...), valida direto na empresa
    if (companyId) {
      const res = await fetch(`${WHOP_API_BASE}/companies/${encodeURIComponent(companyId)}`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json",
        },
      });

      const data = (await res.json().catch(() => ({}))) as any;
      if (res.ok && (data?.id || data?.title)) {
        return {
          ok: true,
          message: `Whop conectada com sucesso (${data.title || companyId})!`,
          companyTitle: data.title,
        };
      }

      // Fallback: tenta listar produtos da empresa (algumas chaves têm escopo de produtos/checkout)
      const prodRes = await fetch(
        `${WHOP_API_BASE}/products?company_id=${encodeURIComponent(companyId)}&first=1`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: "application/json",
          },
        },
      );
      if (prodRes.ok) {
        return { ok: true, message: `Whop conectada e validada (${companyId})!` };
      }

      const errMsg =
        data?.error?.message ||
        data?.message ||
        `HTTP ${res.status} ao validar empresa ${companyId} na Whop`;
      return { ok: false, message: errMsg };
    }

    // 2. Sem companyId, valida a chave no endpoint /companies ou /v2/me
    const res = await fetch(`${WHOP_API_BASE}/companies?first=1`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
    });
    if (res.ok) {
      return { ok: true, message: "Chave API da Whop validada com sucesso!" };
    }

    const data = (await res.json().catch(() => ({}))) as any;
    return {
      ok: false,
      message: data?.error?.message || data?.message || `HTTP ${res.status} na API Whop`,
    };
  } catch (err: any) {
    return { ok: false, message: err?.message || "Falha de rede ao comunicar com a Whop." };
  }
}

const whopProductIdCache = new Map<string, { productId: string; expiresAt: number }>();

async function resolveOrCreateWhopProductId(
  apiKey: string,
  companyId: string,
  productName: string,
): Promise<string | undefined> {
  if (!companyId) return undefined;
  const cached = whopProductIdCache.get(companyId);
  if (cached && cached.expiresAt > Date.now()) return cached.productId;
  try {
    const listRes = await fetch(
      `${WHOP_API_BASE}/products?company_id=${encodeURIComponent(companyId)}&first=1`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
        signal: AbortSignal.timeout(8_000),
      },
    );
    if (listRes.ok) {
      const listData = (await listRes.json().catch(() => ({}))) as any;
      const firstProd = listData?.data?.[0];
      if (firstProd?.id) {
        const pid = String(firstProd.id);
        whopProductIdCache.set(companyId, { productId: pid, expiresAt: Date.now() + 30 * 60_000 });
        return pid;
      }
    }

    const createRes = await fetch(`${WHOP_API_BASE}/products`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        company_id: companyId,
        title: (productName || "VIP Access").slice(0, 80),
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (createRes.ok) {
      const created = (await createRes.json().catch(() => ({}))) as any;
      if (created?.id) {
        const pid = String(created.id);
        whopProductIdCache.set(companyId, { productId: pid, expiresAt: Date.now() + 30 * 60_000 });
        return pid;
      }
    }
  } catch (err) {
    console.warn("[whop-resolve-product-warning]", err);
  }
  return undefined;
}

/**
 * Cria uma Checkout Configuration hospedada na Whop (https://whop.com/checkout/...)
 * para pagamentos internacionais (USD, EUR, GBP) com preço dinâmico ou plan_id fixo.
 */
export async function createWhopCheckoutSession(params: {
  userId?: string;
  mode?: "payment" | "subscription";
  currency: string;
  unitAmountCents: number;
  productName: string;
  productDescription?: string;
  whopPlanId?: string;
  redirectUrl: string;
  metadata?: Record<string, string>;
}): Promise<{ id: string; url: string }> {
  const creds = await resolveWhopCredentials(params.userId);
  if (!creds || !isValidWhopApiKey(creds.apiKey)) {
    throw new Error("Credenciais da Whop não configuradas.");
  }

  const currency = (params.currency || "usd").toLowerCase();
  const amountMajor =
    Number.isFinite(params.unitAmountCents) && params.unitAmountCents > 0
      ? Number((params.unitAmountCents / 100).toFixed(2))
      : 29.9;

  const cleanMeta: Record<string, string> = {};
  if (params.metadata) {
    for (const [k, v] of Object.entries(params.metadata)) {
      if (v !== undefined && v !== null && v !== "") {
        cleanMeta[k] = String(v);
      }
    }
  }

  const postConfig = async (payload: Record<string, any>) => {
    const res = await fetch(`${WHOP_API_BASE}/checkout_configurations`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${creds.apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json().catch(() => ({}))) as any;
    const purchaseUrl = data?.purchase_url || data?.url || data?.checkout_url;
    return { ok: res.ok && Boolean(purchaseUrl), status: res.status, data, purchaseUrl };
  };

  // 1. Se houver um plan_id / variant_id fixo da Whop informado no plano, usa direto
  const explicitPlanId = (params.whopPlanId || "").trim();
  if (explicitPlanId && explicitPlanId.startsWith("plan_")) {
    const attempt = await postConfig({
      mode: "payment",
      account_id: creds.companyId || undefined,
      variant_id: explicitPlanId,
      redirect_url: params.redirectUrl,
      metadata: cleanMeta,
    });
    if (attempt.ok && attempt.purchaseUrl) {
      return { id: String(attempt.data.id || explicitPlanId), url: String(attempt.purchaseUrl) };
    }
    console.warn("[whop-explicit-variant-failed]", attempt.status, attempt.data);
  }

  // 2. Checkout dinâmico inline (Whop API v1: account_id + variant) com preço, moeda e título do plano
  if (!creds.companyId) {
    if (creds.defaultPlanId) {
      const attempt = await postConfig({
        mode: "payment",
        variant_id: creds.defaultPlanId,
        redirect_url: params.redirectUrl,
        metadata: cleanMeta,
      });
      if (attempt.ok && attempt.purchaseUrl) {
        return {
          id: String(attempt.data.id || creds.defaultPlanId),
          url: String(attempt.purchaseUrl),
        };
      }
    }
    throw new Error(
      "Company ID (biz_...) da Whop não configurado. Informe o Company ID em Gateways -> Whop.",
    );
  }

  const productId =
    creds.productId ||
    (await resolveOrCreateWhopProductId(creds.apiKey, creds.companyId, params.productName));

  const isSub = params.mode === "subscription";
  const variantBody: Record<string, any> = {
    account_id: creds.companyId,
    ...(productId ? { product_id: productId } : {}),
    title: (params.productName || "VIP Access").slice(0, 80),
    currency,
    billing_type: isSub ? "renewal" : "one_time",
    initial_price: amountMajor,
    visibility: "hidden",
    ...(isSub ? { renewal_price: amountMajor, billing_period: 30 } : { billing_period: null }),
  };

  let attempt = await postConfig({
    account_id: creds.companyId,
    mode: "payment",
    redirect_url: params.redirectUrl,
    metadata: cleanMeta,
    variant: variantBody,
  });

  // Fallback 1: cria a variant em POST /variants e depois cria o checkout_configuration com variant_id
  if (!attempt.ok) {
    try {
      const varRes = await fetch(`${WHOP_API_BASE}/variants`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${creds.apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(variantBody),
        signal: AbortSignal.timeout(10_000),
      });
      const varData = (await varRes.json().catch(() => ({}))) as any;
      if (varRes.ok && varData?.id) {
        attempt = await postConfig({
          mode: "payment",
          account_id: creds.companyId,
          variant_id: String(varData.id),
          redirect_url: params.redirectUrl,
          metadata: cleanMeta,
        });
      }
    } catch (varErr) {
      console.warn("[whop-create-variant-fallback-err]", varErr);
    }
  }

  // Fallback 2: se o usuário configurou um defaultPlanId
  if (!attempt.ok && creds.defaultPlanId) {
    attempt = await postConfig({
      mode: "payment",
      account_id: creds.companyId,
      variant_id: creds.defaultPlanId,
      redirect_url: params.redirectUrl,
      metadata: cleanMeta,
    });
  }

  if (!attempt.ok || !attempt.purchaseUrl) {
    const msg =
      attempt.data?.error?.message ||
      attempt.data?.message ||
      `Erro na API Whop (HTTP ${attempt.status})`;
    throw new Error(msg);
  }

  return {
    id: String(attempt.data.id || `whop_${Date.now()}`),
    url: String(attempt.purchaseUrl),
  };
}

/**
 * Verifica assinatura Standard Webhooks da Whop (HMAC-SHA256 sobre webhook-id.webhook-timestamp.rawBody).
 * Observação oficial da Whop: o segredo `ws_...` é usado em texto puro (sem base64 decode).
 */
export function verifyWhopWebhookSignature(
  rawBody: string,
  headers: Headers,
  secret: string,
): boolean {
  const cleanSecret = (secret || "").trim();
  if (!cleanSecret) return false;

  const webhookId = headers.get("webhook-id") || "";
  const webhookTimestamp = headers.get("webhook-timestamp") || "";
  const webhookSignature = headers.get("webhook-signature") || "";

  if (!webhookId || !webhookTimestamp || !webhookSignature) {
    return false;
  }

  const signedContent = `${webhookId}.${webhookTimestamp}.${rawBody}`;
  const expectedB64 = crypto
    .createHmac("sha256", cleanSecret)
    .update(signedContent, "utf8")
    .digest("base64");

  const expectedBuf = Buffer.from(expectedB64, "utf8");
  const candidates = webhookSignature.split(/\s+/).filter(Boolean);

  for (const part of candidates) {
    const [version, sig] = part.split(",", 2);
    if (version !== "v1" || !sig) continue;
    const sigBuf = Buffer.from(sig, "utf8");
    if (sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return true;
    }
  }

  return false;
}
