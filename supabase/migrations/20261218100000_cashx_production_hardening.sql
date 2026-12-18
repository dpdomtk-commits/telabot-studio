-- CashX Production Hardening Migration (2026-12-18)
-- 1. Unifica taxa oficial CashX: 9,9% por venda aprovada (PIX e Internacional), 0% saque padrão, 10% antecipação 7 dias.
-- 2. Bloqueia alteração de profiles.is_blocked por usuários comuns.
-- 3. Remove INSERT/UPDATE/DELETE direto em public.payments pelo browser (somente server/service_role escreve).
-- 4. Índice otimizado na fila de Downsells/Upsells para alto tráfego.

UPDATE public.finance_settings
   SET charge_fixed_fee_cents = 0,
       charge_percent_fee = 9.9,
       withdrawal_fee_cents = 0;

CREATE OR REPLACE FUNCTION public.credit_payment(_payment_id uuid, _ip text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  p public.payments%ROWTYPE;
  s public.finance_settings%ROWTYPE;
  v_percent numeric;
  v_fee bigint;
  v_net bigint;
BEGIN
  SELECT * INTO p FROM public.payments WHERE id = _payment_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'message', 'Cobrança não encontrada'); END IF;
  IF p.credited_at IS NOT NULL OR p.status = 'approved' THEN
    RETURN jsonb_build_object('ok', true, 'message', 'Já creditado', 'duplicate', true);
  END IF;

  SELECT * INTO s FROM public.finance_settings LIMIT 1;
  v_percent := COALESCE(NULLIF(s.charge_percent_fee, 0), 9.9);
  v_fee := COALESCE(s.charge_fixed_fee_cents, 0) + FLOOR(p.amount_cents * v_percent / 100.0);
  IF v_fee > p.amount_cents THEN v_fee := p.amount_cents; END IF;
  v_net := p.amount_cents - v_fee;

  UPDATE public.payments
     SET status = 'approved',
         paid_at = COALESCE(paid_at, now()),
         fee_cents = v_fee,
         net_cents = v_net,
         credited_at = now()
   WHERE id = p.id;

  INSERT INTO public.wallets (user_id) VALUES (p.user_id) ON CONFLICT (user_id) DO NOTHING;
  UPDATE public.wallets
     SET available_cents = available_cents + v_net,
         total_received_cents = total_received_cents + p.amount_cents,
         total_fees_cents = total_fees_cents + v_fee
   WHERE user_id = p.user_id;

  INSERT INTO public.ledger_entries (user_id, type, status, amount_cents, fee_cents, net_cents, description, payment_id, ip_address)
  VALUES (p.user_id, 'payment_in', 'completed', p.amount_cents, v_fee, v_net,
          COALESCE(p.product_name, p.description, 'Recebimento CashX'), p.id, _ip)
  ON CONFLICT DO NOTHING;

  INSERT INTO public.commissions (payment_id, user_id, gross_amount_cents, platform_fee_cents, seller_amount_cents, percent)
  VALUES (p.id, p.user_id, p.amount_cents, v_fee, v_net, v_percent)
  ON CONFLICT (payment_id) DO NOTHING;

  RETURN jsonb_build_object('ok', true, 'fee_cents', v_fee, 'net_cents', v_net);
END; $function$;

REVOKE ALL ON FUNCTION public.credit_payment(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.credit_payment(uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.request_withdrawal(
  _user_id uuid,
  _amount_cents bigint,
  _pix_key text,
  _pix_key_type text,
  _ip text DEFAULT NULL,
  _anticipate boolean DEFAULT false
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  w public.wallets%ROWTYPE;
  s public.finance_settings%ROWTYPE;
  v_fee bigint;
  v_net bigint;
  v_id uuid;
BEGIN
  SELECT * INTO s FROM public.finance_settings LIMIT 1;
  IF _amount_cents < COALESCE(s.min_withdrawal_cents, 1000) THEN
    RETURN jsonb_build_object('ok', false, 'message', 'Valor abaixo do mínimo permitido');
  END IF;

  IF _anticipate THEN
    v_fee := FLOOR(_amount_cents * 10.0 / 100.0);
  ELSE
    v_fee := COALESCE(s.withdrawal_fee_cents, 0);
  END IF;

  IF _amount_cents <= v_fee THEN
    RETURN jsonb_build_object('ok', false, 'message', 'Valor precisa ser maior que a taxa de saque');
  END IF;

  SELECT * INTO w FROM public.wallets WHERE user_id = _user_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'message', 'Carteira não encontrada'); END IF;
  IF w.available_cents < _amount_cents THEN
    RETURN jsonb_build_object('ok', false, 'message', 'Saldo insuficiente');
  END IF;

  v_net := _amount_cents - v_fee;

  UPDATE public.wallets
     SET available_cents = available_cents - _amount_cents,
         blocked_cents = blocked_cents + _amount_cents
   WHERE user_id = _user_id;

  INSERT INTO public.withdrawals (user_id, pix_key, pix_key_type, amount_cents, fee_cents, net_cents, ip_address)
  VALUES (_user_id, _pix_key, _pix_key_type, _amount_cents, v_fee, v_net, _ip)
  RETURNING id INTO v_id;

  INSERT INTO public.ledger_entries (user_id, type, status, amount_cents, fee_cents, net_cents, description, withdrawal_id, ip_address)
  VALUES (
    _user_id,
    'withdrawal',
    'pending',
    _amount_cents,
    v_fee,
    v_net,
    CASE WHEN _anticipate THEN 'Solicitação de saque (Antecipação 7 dias · 10%)' ELSE 'Solicitação de saque padrão' END,
    v_id,
    _ip
  );

  RETURN jsonb_build_object('ok', true, 'withdrawal_id', v_id, 'fee_cents', v_fee, 'net_cents', v_net);
END; $function$;

REVOKE ALL ON FUNCTION public.request_withdrawal(uuid, bigint, text, text, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_withdrawal(uuid, bigint, text, text, text, boolean) TO service_role;

-- Bloqueia auto-desbloqueio em public.profiles por usuários autenticados comuns
CREATE OR REPLACE FUNCTION public.prevent_self_unblock()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
BEGIN
  IF NEW.is_blocked IS DISTINCT FROM OLD.is_blocked THEN
    IF current_setting('role', true) <> 'service_role' AND NOT public.has_role(auth.uid(), 'admin') THEN
      RAISE EXCEPTION 'Sem permissão para alterar status de bloqueio';
    END IF;
  END IF;
  RETURN NEW;
END; $$;

DROP TRIGGER IF EXISTS trg_prevent_self_unblock ON public.profiles;
CREATE TRIGGER trg_prevent_self_unblock
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.prevent_self_unblock();

-- Impede INSERT/UPDATE/DELETE direto em public.payments via client Supabase (somente server/service_role escreve)
DROP POLICY IF EXISTS "payments_insert" ON public.payments;
DROP POLICY IF EXISTS "payments_update" ON public.payments;
DROP POLICY IF EXISTS "payments_delete" ON public.payments;

-- Índice de alta performance para fila de Downsells e Upsells
CREATE INDEX IF NOT EXISTS idx_activity_logs_scheduled_queue
  ON public.activity_logs (entity, action, ((metadata->>'scheduled_for')))
  WHERE entity IN ('scheduled_downsell', 'scheduled_upsell') AND action IN ('pending', 'processing');
