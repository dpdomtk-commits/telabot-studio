import { createFileRoute, Navigate } from "@tanstack/react-router";

export const Route = createFileRoute("/_authenticated/app/media")({
  component: () => <Navigate to="/app/dashboard" replace />,
});
