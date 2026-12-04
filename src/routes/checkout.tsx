import { createFileRoute } from "@tanstack/react-router";
import { StripeEmbeddedForm } from "@/components/checkout/StripeEmbeddedForm";

export const Route = createFileRoute("/checkout")({
  head: () => ({
    meta: [
      { title: "Checkout Seguro Internacional — Whop | CASH BOT" },
      { name: "description", content: "Finalize seu pagamento internacional com cartão, Apple Pay ou Google Pay via Whop." },
    ],
  }),
  component: CheckoutPage,
});

function CheckoutPage() {
  const searchParams = new URLSearchParams(
    typeof window !== "undefined" ? window.location.search : ""
  );
  const planName = searchParams.get("plan_name") || "Acesso VIP Internacional";
  const currency = (searchParams.get("currency") || "USD").toUpperCase();
  const symbol = currency === "EUR" ? "€" : currency === "GBP" ? "£" : "$";
  const price = searchParams.get("price") || "29.90";
  const priceFormatted = `${symbol} ${price}`;
  const leadId = searchParams.get("lead_id") || undefined;
  const botId = searchParams.get("bot_id") || undefined;
  const planId = searchParams.get("plan_id") || undefined;
  const whopPlanId = searchParams.get("whop_plan_id") || undefined;
  const priceId = searchParams.get("price_id") || undefined;
  const paymentId = searchParams.get("payment_id") || undefined;
  const botUser = searchParams.get("bot_user") || undefined;
  const provider = (searchParams.get("provider") || "whop").toLowerCase();
  const mode = (searchParams.get("mode") as "payment" | "subscription") || "payment";
  const customPublishableKey = searchParams.get("pk") || undefined;
  const providerBadge = provider === "stripe" ? "STRIPE" : "WHOP";

  return (
    <div className="min-h-screen bg-[#050508] text-white flex flex-col justify-center items-center p-4">
      <div className="w-full max-w-xl mb-4 text-center">
        <h1 className="text-2xl font-black tracking-tight text-white flex items-center justify-center gap-2.5">
          <img src="/cashbot-emblem.png?v=5" alt="CASH BOT" className="size-9 rounded-full object-cover" />
          <span>CASH BOT</span>
          <span className="text-xs px-2 py-0.5 rounded-full bg-orange-950 text-orange-400 border border-orange-800">
            {providerBadge}
          </span>
        </h1>
        <p className="text-xs text-zinc-400 mt-1">
          Pagamento internacional criptografado de ponta a ponta
        </p>
      </div>

      <StripeEmbeddedForm
        planName={planName}
        price={price}
        priceFormatted={priceFormatted}
        currency={currency}
        mode={mode}
        leadId={leadId}
        botId={botId}
        planId={planId}
        whopPlanId={whopPlanId}
        priceId={priceId}
        paymentId={paymentId}
        botUser={botUser}
        provider={provider}
        customPublishableKey={customPublishableKey}
      />

      <div className="mt-6 text-center text-xs text-zinc-600">
        Ambiente seguro com certificação PCI-DSS fornecido via {provider === "stripe" ? "Stripe" : "Whop"}.
      </div>
    </div>
  );
}
