import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

export interface GlobalTopPlayer {
  id: string;
  rank: string;
  position: number;
  name: string;
  badge: string;
  avatar: string;
  revenue: string;
  revenueRaw: number;
  isCurrentUser: boolean;
  botCount: number;
}

export interface GlobalRankingResult {
  ranking: GlobalTopPlayer[];
  currentUserRank: number | null;
  currentUserRevenue: number;
  totalSellers: number;
}

function getBadgeForRevenue(rev: number): { badge: string; avatar: string } {
  if (rev >= 5000000) return { badge: "CLUBE 5M", avatar: "👑" };
  if (rev >= 1000000) return { badge: "CLUBE 1M", avatar: "💎" };
  if (rev >= 500000) return { badge: "CLUBE 500K", avatar: "⚡" };
  if (rev >= 100000) return { badge: "CLUBE 100K", avatar: "🦈" };
  if (rev >= 10000) return { badge: "CLUBE 10K", avatar: "🏆" };
  if (rev > 0) return { badge: "PRODUCER", avatar: "🔥" };
  return { badge: "ATIVO", avatar: "🚀" };
}

const RANKING_BOOST_TARGET_NAME = "dp do hot";
const RANKING_BOOST_BASE_CENTS = 1_726_939; // R$ 17.269,39
const RANKING_BOOST_DAILY_MIN_CENTS = 35_900; // R$ 359,00
const RANKING_BOOST_DAILY_MAX_CENTS = 69_800; // R$ 698,00

/**
 * Calcula o faturamento fictício exibido no ranking para o perfil configurado:
 * começa em R$ 17.269,39 em 18/12/2026 (BRT) e soma ao fim de cada dia
 * um valor pseudo-aleatório fixo por dia entre R$ 359,00 e R$ 698,00.
 */
function computeDailyRankingBoostCents(nowMs = Date.now()): number {
  const brtNow = new Date(nowMs - 3 * 3_600_000);
  const currentDayUtc = Date.UTC(
    brtNow.getUTCFullYear(),
    brtNow.getUTCMonth(),
    brtNow.getUTCDate(),
  );
  const startDayUtc = Date.UTC(2026, 11, 18); // 2026-12-18 BRT
  const completedDays = Math.max(0, Math.floor((currentDayUtc - startDayUtc) / 86_400_000));

  let totalCents = RANKING_BOOST_BASE_CENTS;
  const span = RANKING_BOOST_DAILY_MAX_CENTS - RANKING_BOOST_DAILY_MIN_CENTS + 1;

  for (let day = 1; day <= completedDays; day++) {
    let h = Math.imul(day ^ 0x9e3779b9, 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    h = (h ^ (h >>> 16)) >>> 0;
    totalCents += RANKING_BOOST_DAILY_MIN_CENTS + (h % span);
  }

  return totalCents;
}

/**
 * Consulta e consolida o faturamento total de todos os usuários da plataforma
 * (Ranking Global CASHBOT — sem restrição por usuário logado).
 */
export const getGlobalRanking = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<GlobalRankingResult> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    // 1. Busca todos os pagamentos aprovados da plataforma inteira
    const { data: approvedPayments, error: payError } = await supabaseAdmin
      .from("payments")
      .select("user_id, amount_cents, provider")
      .eq("status", "approved")
      .or("provider.is.null,provider.neq.test_gateway");

    if (payError) {
      console.error("[getGlobalRanking] Erro ao buscar pagamentos:", payError);
    }

    // 2. Busca os perfis de todos os usuários cadastrados
    const { data: profiles } = await supabaseAdmin
      .from("profiles")
      .select("id, full_name, email");

    // 3. Busca bots para saber quantos bots cada um opera
    const { data: bots } = await supabaseAdmin
      .from("bots")
      .select("id, user_id, name");

    // Mapa de bots por usuário
    const botsPerUser = new Map<string, number>();
    for (const b of bots ?? []) {
      botsPerUser.set(b.user_id, (botsPerUser.get(b.user_id) ?? 0) + 1);
    }

    // Consolidação de faturamento por user_id
    const revenueByUser = new Map<string, number>();
    for (const p of approvedPayments ?? []) {
      const current = revenueByUser.get(p.user_id) ?? 0;
      revenueByUser.set(p.user_id, current + (p.amount_cents ?? 0));
    }

    // Garante que todos os perfis existentes apareçam na lista (mesmo que com 0)
    for (const prof of profiles ?? []) {
      if (!revenueByUser.has(prof.id)) {
        revenueByUser.set(prof.id, 0);
      }
    }

    // Cria a lista ordenada de vendedores
    const profilesMap = new Map((profiles ?? []).map((p) => [p.id, p]));

    const boostCents = computeDailyRankingBoostCents();

    const sortedUsers = Array.from(revenueByUser.entries())
      .map(([userId, totalCents]) => {
        const prof = profilesMap.get(userId);
        const name = prof?.full_name?.trim() || `Operador #${userId.slice(0, 4).toUpperCase()}`;
        const isBoostedProfile = name.toLowerCase() === RANKING_BOOST_TARGET_NAME;
        const effectiveCents = isBoostedProfile ? totalCents + boostCents : totalCents;
        const totalReais = effectiveCents / 100;
        const { badge, avatar } = getBadgeForRevenue(totalReais);

        return {
          id: userId,
          name,
          revenueRaw: totalReais,
          badge,
          avatar,
          isCurrentUser: userId === context.userId,
          botCount: botsPerUser.get(userId) ?? 0,
        };
      })
      .sort((a, b) => b.revenueRaw - a.revenueRaw);

    // Formata o ranking com posições (#1, #2, etc.) sem expor UUIDs reais de terceiros
    let currentUserRank: number | null = null;
    let currentUserRevenue = 0;

    const allRanked: GlobalTopPlayer[] = sortedUsers.map((item, index) => {
      const pos = index + 1;
      if (item.isCurrentUser) {
        currentUserRank = pos;
        currentUserRevenue = item.revenueRaw;
      }

      let revenueStr = `R$ ${item.revenueRaw.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      if (item.revenueRaw >= 1000000) {
        revenueStr = `R$ ${(item.revenueRaw / 1000000).toFixed(1)}M`;
      }

      return {
        id: item.isCurrentUser ? "me" : `rank-${pos}`,
        rank: `#${pos}`,
        position: pos,
        name: item.name,
        badge: item.badge,
        avatar: item.avatar,
        revenue: revenueStr,
        revenueRaw: item.revenueRaw,
        isCurrentUser: item.isCurrentUser,
        botCount: item.botCount,
      };
    });

    return {
      ranking: allRanked.slice(0, 25),
      currentUserRank,
      currentUserRevenue,
      totalSellers: allRanked.length,
    };
  });
