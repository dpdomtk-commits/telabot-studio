import { createFileRoute, Navigate } from "@tanstack/react-router";

export const Route = createFileRoute("/_authenticated/app/gateways")({
  head: () => ({
    meta: [
      { title: "Pagamentos CashX | CASH BOT" },
      {
        name: "description",
        content: "Recebimentos PIX e internacionais processados nativamente pela CashX.",
      },
    ],
  }),
  component: () => <Navigate to="/app/finance" replace />,
});
