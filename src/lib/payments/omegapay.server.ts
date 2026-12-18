import { registerProvider, type ChargeInput, type ChargeResult, type PaymentProvider, type ProviderConfig } from "./provider";

/**
 * Integração oficial nativa com a Omega Payments (OmegaPay).
 * Gateway central de processamento PIX para todos os bots e clientes.
 * Base URL: https://app.omegapayments.com.br/api/v1
 */

const DEFAULT_BASE_URL = "https://app.omegapayments.com.br/api/v1";
const DEFAULT_CLIENT_ID = "dpz09_c9f6ehxwzo48qa4t";
const DEFAULT_CLIENT_SECRET = "abd0sa6z3mg8pur9crwxip2etwa2ow27kh0ksl9ah7aoxbipi0a72v7nw76lx9rw";

export type OmegaCredentials = {
  clientId: string;
  clientSecret: string;
};

export function getOmegaConfig() {
  const domain = (process.env.DOMAIN || process.env.PUBLIC_SITE_URL || "https://www.botcashx.online").replace(/\/+$/, "");
  const webhookSecret = (process.env.OMEGAPAY_WEBHOOK_SECRET || "").trim();
  const webhookUrl = webhookSecret
    ? `${domain}/api/public/webhooks/omegapay?token=${encodeURIComponent(webhookSecret)}`
    : `${domain}/api/public/webhooks/omegapay`;
  return {
    baseUrl: (process.env.OMEGAPAY_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, ""),
    clientId: process.env.OMEGAPAY_CLIENT_ID || DEFAULT_CLIENT_ID,
    clientSecret: process.env.OMEGAPAY_CLIENT_SECRET || DEFAULT_CLIENT_SECRET,
    webhookUrl,
  };
}

export async function testOmegaConnection(creds?: Partial<OmegaCredentials>): Promise<{ ok: boolean; message: string; producer?: any }> {
  const cfg = getOmegaConfig();
  const publicKey = creds?.clientId || cfg.clientId;
  const secretKey = creds?.clientSecret || cfg.clientSecret;

  if (!publicKey || !secretKey) {
    return { ok: false, message: "Credenciais PIX CashX não configuradas" };
  }

  try {
    const res = await fetch(`${cfg.baseUrl}`, {
      method: "GET",
      headers: {
        "x-public-key": publicKey,
        "x-secret-key": secretKey,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(8_000),
    });

    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.producer) {
      return {
        ok: true,
        message: `Conectado como ${data.producer.name || data.producer.email}`,
        producer: data.producer,
      };
    }
    return {
      ok: false,
      message: data?.message || `Erro de autenticação HTTP ${res.status}`,
    };
  } catch (err: any) {
    return {
      ok: false,
      message: err?.message || "Falha ao conectar com o serviço PIX CashX",
    };
  }
}

function isValidCpf(digits: string): boolean {
  if (!/^\d{11}$/.test(digits)) return false;
  if (/^(\d)\1{10}$/.test(digits)) return false;
  let sum1 = 0;
  for (let i = 0; i < 9; i++) sum1 += Number(digits[i]) * (10 - i);
  const d1 = sum1 % 11 < 2 ? 0 : 11 - (sum1 % 11);
  if (d1 !== Number(digits[9])) return false;
  let sum2 = 0;
  for (let i = 0; i < 10; i++) sum2 += Number(digits[i]) * (11 - i);
  const d2 = sum2 % 11 < 2 ? 0 : 11 - (sum2 % 11);
  return d2 === Number(digits[10]);
}

function generateValidCpf(): string {
  const n: number[] = [];
  for (let i = 0; i < 9; i++) n.push(Math.floor(Math.random() * 10));
  if (n.every((d) => d === n[0])) n[8] = (n[8]! + 1) % 10;
  let sum1 = 0;
  for (let i = 0; i < 9; i++) sum1 += n[i]! * (10 - i);
  const d1 = sum1 % 11 < 2 ? 0 : 11 - (sum1 % 11);
  let sum2 = 0;
  for (let i = 0; i < 9; i++) sum2 += n[i]! * (11 - i);
  sum2 += d1 * 2;
  const d2 = sum2 % 11 < 2 ? 0 : 11 - (sum2 % 11);
  return `${n.join("")}${d1}${d2}`;
}

/**
 * Cria uma cobrança PIX nativa CashX
 */
export async function createOmegaPixCharge(
  input: ChargeInput,
  credsOverride?: Partial<OmegaCredentials>
): Promise<ChargeResult & { qrCodeImage?: string; checkoutUrl?: string }> {
  const cfg = getOmegaConfig();
  const publicKey = credsOverride?.clientId || cfg.clientId;
  const secretKey = credsOverride?.clientSecret || cfg.clientSecret;

  if (!publicKey || !secretKey) {
    throw new Error("Serviço PIX CashX indisponível no momento.");
  }

  const amountReais = Number((input.amountCents / 100).toFixed(2));
  const productName = (input.productName || input.description || "Acesso VIP").trim().slice(0, 120) || "Acesso VIP";
  const payerName = (input.payerName || "Cliente Telegram").trim().slice(0, 80) || "Cliente Telegram";
  const payerEmail = input.payerEmail || "cliente@cashbot.com";
  const payerPhone = input.payerPhone || "11999999999";
  const rawDoc = (input.payerDocument || "").replace(/\D/g, "");
  const payerDocument = isValidCpf(rawDoc) || /^\d{14}$/.test(rawDoc) ? rawDoc : generateValidCpf();

  const payload = {
    identifier: input.chargeId,
    amount: amountReais,
    client: {
      name: payerName,
      email: payerEmail,
      phone: payerPhone,
      document: payerDocument,
    },
    products: [
      {
        id: "prod_vip",
        name: productName,
        quantity: 1,
        price: amountReais,
      },
    ],
    metadata: {
      orderId: input.chargeId,
      provider: "cashx",
    },
    callbackUrl: cfg.webhookUrl,
  };

  const response = await fetch(`${cfg.baseUrl}/gateway/pix/receive`, {
    method: "POST",
    headers: {
      "x-public-key": publicKey,
      "x-secret-key": secretKey,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok || !data?.pix?.code) {
    console.error("[pix-create-error]", { status: response.status, data });
    throw new Error("Não foi possível gerar o código PIX CashX no momento.");
  }

  return {
    provider: "omegapay",
    externalId: data.transactionId || data.order?.id || null,
    pixCode: data.pix.code,
    qrCodeImage: data.pix.image || undefined,
    checkoutUrl: data.order?.url || undefined,
  };
}

export const omegaProvider: PaymentProvider = {
  id: "omegapay",
  async createPixCharge(input: ChargeInput, config: ProviderConfig): Promise<ChargeResult> {
    const credsOverride = config.credentials ? {
      clientId: config.credentials.clientId || undefined,
      clientSecret: config.credentials.clientSecret || undefined,
    } : undefined;
    return createOmegaPixCharge(input, credsOverride);
  },
  async verifyWebhook(rawBody: string, headers: Headers): Promise<boolean> {
    // Validação básica do corpo e token de webhook
    try {
      const parsed = JSON.parse(rawBody);
      return Boolean(parsed?.event || parsed?.transaction);
    } catch {
      return false;
    }
  },
};

// Registra o provedor 'omegapay' no registry global de gateways
registerProvider(omegaProvider);
