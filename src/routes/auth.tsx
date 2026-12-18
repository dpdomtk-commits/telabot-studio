import { createFileRoute, Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { z } from "zod";
import { toast } from "sonner";
import { ArrowLeft, CheckCircle2, KeyRound, Loader2, MailCheck, RefreshCw } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

const searchSchema = z.object({
  redirect: z.string().optional(),
  verified: z.string().optional(),
  mode: z.string().optional(),
});

export const Route = createFileRoute("/auth")({
  validateSearch: searchSchema,
  head: () => ({
    meta: [
      { title: "Entrar no CASH BOT" },
      { name: "description", content: "Acesse sua conta CASH BOT para gerenciar bots, fluxos e vendas." },
      { property: "og:title", content: "Entrar no CASH BOT" },
      { property: "og:description", content: "Acesse sua conta CASH BOT para gerenciar bots, fluxos e vendas." },
    ],
  }),
  component: AuthPage,
});

const emailSchema = z.string().trim().email("E-mail inválido").max(255);
const passwordSchema = z.string().min(8, "A senha precisa de pelo menos 8 caracteres").max(72);
const nameSchema = z.string().trim().min(2, "Informe seu nome").max(100);

function GoogleIcon({ className = "size-4" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M23.745 12.27c0-.79-.07-1.54-.19-2.27h-11.3v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"
      />
      <path
        fill="#34A853"
        d="M12.255 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96h-3.98v3.09C3.515 21.3 7.565 24 12.255 24z"
      />
      <path
        fill="#FBBC05"
        d="M5.525 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62h-3.98a11.86 11.86 0 0 0 0 10.76l3.98-3.09z"
      />
      <path
        fill="#EA4335"
        d="M12.255 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C18.205 1.19 15.495 0 12.255 0c-4.69 0-8.74 2.7-10.71 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z"
      />
    </svg>
  );
}

function getSiteOrigin(): string {
  if (typeof window !== "undefined" && window.location.origin) {
    return window.location.origin;
  }
  return "https://www.botcashx.online";
}

type AuthView = "tabs" | "confirm_email" | "forgot_password" | "forgot_sent" | "reset_password";

function AuthPage() {
  const navigate = useNavigate();
  const search = useSearch({ from: "/auth" });
  const rawRedirect = search.redirect ?? "/app/dashboard";
  const dest = rawRedirect.startsWith("/") && !rawRedirect.startsWith("//") ? rawRedirect : "/app/dashboard";

  const [view, setView] = useState<AuthView>(() => {
    if (search.mode === "reset") return "reset_password";
    if (typeof window !== "undefined" && window.location.hash.includes("type=recovery")) {
      return "reset_password";
    }
    return "tabs";
  });
  const [activeTab, setActiveTab] = useState<"signin" | "signup">("signin");
  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [resendingEmail, setResendingEmail] = useState(false);

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [pendingEmail, setPendingEmail] = useState("");

  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");

  useEffect(() => {
    const hash = typeof window !== "undefined" ? window.location.hash : "";
    const urlSearch = typeof window !== "undefined" ? window.location.search : "";
    const isRecoveryFlow =
      search.mode === "reset" ||
      hash.includes("type=recovery") ||
      urlSearch.includes("type=recovery");

    const hasVerifiedFlag =
      Boolean(search.verified) ||
      hash.includes("type=signup");

    if (isRecoveryFlow) {
      setView("reset_password");
    }

    supabase.auth.getSession().then(({ data }) => {
      if (isRecoveryFlow) return;
      if (data.session) {
        if (hasVerifiedFlag) {
          toast.success("E-mail confirmado com sucesso! Bem-vindo ao CASH BOT.");
        }
        navigate({ to: dest, replace: true });
      } else if (search.verified) {
        toast.success("E-mail confirmado com sucesso! Faça login para acessar seu painel.");
      }
    });

    const { data: authListener } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === "PASSWORD_RECOVERY") {
        setView("reset_password");
        return;
      }
      if (isRecoveryFlow) return;
      if (session && event === "SIGNED_IN") {
        if (hasVerifiedFlag) {
          toast.success("E-mail confirmado com sucesso! Bem-vindo ao CASH BOT.");
        }
        navigate({ to: dest, replace: true });
      }
    });

    return () => {
      authListener.subscription.unsubscribe();
    };
  }, [navigate, dest, search.verified, search.mode]);

  async function handleGoogleAuth() {
    setGoogleLoading(true);
    try {
      const redirectTo = `${getSiteOrigin()}/auth`;
      const { error } = await supabase.auth.signInWithOAuth({
        provider: "google",
        options: {
          redirectTo,
          queryParams: {
            access_type: "offline",
            prompt: "select_account",
          },
        },
      });
      if (error) {
        toast.error(error.message || "Não foi possível conectar com o Google.");
        setGoogleLoading(false);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Erro ao autenticar com o Google.");
      setGoogleLoading(false);
    }
  }

  async function handleSignIn(e: React.FormEvent) {
    e.preventDefault();
    try {
      emailSchema.parse(email);
      passwordSchema.parse(password);
    } catch (err) {
      if (err instanceof z.ZodError) {
        toast.error(err.errors[0]?.message);
        return;
      }
    }

    setLoading(true);
    const { error } = await supabase.auth.signInWithPassword({
      email: email.trim(),
      password,
    });
    setLoading(false);

    if (error) {
      const msg = error.message.toLowerCase();
      if (msg.includes("email not confirmed")) {
        setPendingEmail(email.trim());
        setView("confirm_email");
        toast.info("Confirme seu e-mail antes de entrar. Você pode reenviar o link abaixo.");
        return;
      }
      toast.error(
        msg.includes("invalid login credentials") ? "E-mail ou senha incorretos" : error.message,
      );
      return;
    }

    toast.success("Login realizado com sucesso!");
    navigate({ to: dest, replace: true });
  }

  async function handleSignUp(e: React.FormEvent) {
    e.preventDefault();
    try {
      nameSchema.parse(name);
      emailSchema.parse(email);
      passwordSchema.parse(password);
    } catch (err) {
      if (err instanceof z.ZodError) {
        toast.error(err.errors[0]?.message);
        return;
      }
    }

    setLoading(true);
    try {
      const redirectUrl = `${getSiteOrigin()}/auth?verified=1`;
      const { data: signUpData, error } = await supabase.auth.signUp({
        email: email.trim(),
        password,
        options: {
          emailRedirectTo: redirectUrl,
          data: {
            name: name.trim(),
            full_name: name.trim(),
          },
        },
      });

      if (error) {
        const msg = error.message.toLowerCase();
        if (msg.includes("already registered")) {
          toast.error("Este e-mail já está cadastrado. Faça login ou recupere sua senha.");
        } else {
          toast.error(error.message);
        }
        return;
      }

      if (signUpData?.user && Array.isArray(signUpData.user.identities) && signUpData.user.identities.length === 0) {
        toast.error("Este e-mail já possui uma conta. Faça login ou recupere sua senha.");
        setActiveTab("signin");
        return;
      }

      if (signUpData?.session) {
        toast.success("Conta CASH BOT criada com sucesso!");
        navigate({ to: dest, replace: true });
        return;
      }

      setPendingEmail(email.trim());
      setView("confirm_email");
      toast.success("Enviamos um link de confirmação para o seu e-mail!");
    } finally {
      setLoading(false);
    }
  }

  async function handleConfirmCheck() {
    setLoading(true);
    try {
      if (pendingEmail && password) {
        const { data, error } = await supabase.auth.signInWithPassword({
          email: pendingEmail,
          password,
        });
        if (!error && data?.session) {
          toast.success("Conta confirmada! Bem-vindo ao CASH BOT.");
          navigate({ to: dest, replace: true });
          return;
        }
      }
      const { data } = await supabase.auth.getSession();
      if (data.session) {
        toast.success("Conta confirmada! Bem-vindo ao CASH BOT.");
        navigate({ to: dest, replace: true });
      } else {
        toast.info("Ainda não confirmado. Clique no link enviado ao seu e-mail (verifique também o Spam).");
      }
    } finally {
      setLoading(false);
    }
  }

  async function handleResendConfirmation() {
    if (!pendingEmail) return;
    setResendingEmail(true);
    try {
      const redirectUrl = `${getSiteOrigin()}/auth?verified=1`;
      const { error } = await supabase.auth.resend({
        type: "signup",
        email: pendingEmail,
        options: { emailRedirectTo: redirectUrl },
      });
      if (error) {
        toast.error(error.message);
      } else {
        toast.success("Novo e-mail de confirmação enviado!");
      }
    } finally {
      setResendingEmail(false);
    }
  }

  async function handleSendRecoveryEmail(e: React.FormEvent) {
    e.preventDefault();
    try {
      emailSchema.parse(email);
    } catch (err) {
      if (err instanceof z.ZodError) {
        toast.error(err.errors[0]?.message);
        return;
      }
    }

    setLoading(true);
    try {
      const redirectTo = `${getSiteOrigin()}/auth?mode=reset`;
      const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), {
        redirectTo,
      });
      if (error) {
        toast.error(error.message);
        return;
      }
      setPendingEmail(email.trim());
      setView("forgot_sent");
      toast.success("Link de recuperação enviado para o seu e-mail!");
    } finally {
      setLoading(false);
    }
  }

  async function handleUpdatePassword(e: React.FormEvent) {
    e.preventDefault();
    try {
      passwordSchema.parse(newPassword);
    } catch (err) {
      if (err instanceof z.ZodError) {
        toast.error(err.errors[0]?.message);
        return;
      }
    }
    if (newPassword !== confirmNewPassword) {
      toast.error("As senhas não conferem.");
      return;
    }

    setLoading(true);
    try {
      const { error } = await supabase.auth.updateUser({ password: newPassword });
      if (error) {
        toast.error(error.message || "Link expirado ou inválido. Solicite uma nova recuperação.");
        return;
      }
      toast.success("Senha atualizada com sucesso! Entrando no painel...");
      navigate({ to: dest, replace: true });
    } finally {
      setLoading(false);
    }
  }

  const googleButton = (label: string) => (
    <Button
      type="button"
      variant="outline"
      disabled={googleLoading || loading}
      onClick={() => void handleGoogleAuth()}
      className="w-full h-10 bg-white hover:bg-zinc-100 text-zinc-900 border-white/20 font-semibold text-xs rounded-xl shadow transition flex items-center justify-center gap-2.5"
    >
      {googleLoading ? <Loader2 className="size-4 animate-spin text-zinc-700" /> : <GoogleIcon className="size-4" />}
      <span>{googleLoading ? "Conectando com Google..." : label}</span>
    </Button>
  );

  const orDivider = (
    <div className="relative my-4">
      <div className="absolute inset-0 flex items-center">
        <span className="w-full border-t border-white/10" />
      </div>
      <div className="relative flex justify-center text-[11px] uppercase tracking-wider">
        <span className="bg-[#0c0d14] px-2.5 text-zinc-500">ou continue com e-mail</span>
      </div>
    </div>
  );

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden bg-[#050508] px-4 py-12 text-white selection:bg-cyan-500 selection:text-black">
      <div className="pointer-events-none absolute inset-0 -z-10 bg-[radial-gradient(circle_at_50%_20%,rgba(6,182,212,0.18),transparent_70%)]" />

      <div className="w-full max-w-sm animate-in fade-in zoom-in-95 duration-300">
        <Link to="/" className="mb-8 flex flex-col items-center gap-3">
          <img
            src="/cashbot-emblem.png?v=6"
            alt="Logo CASH BOT"
            className="size-20 rounded-full object-cover drop-shadow-[0_0_20px_rgba(6,182,212,0.35)]"
          />
          <span className="font-serif text-2xl font-black tracking-tight text-white flex items-center gap-1">
            CASH<span className="text-transparent bg-clip-text bg-gradient-to-r from-cyan-400 to-blue-500">BOT</span>
          </span>
          <p className="text-xs text-zinc-400">Entre para gerenciar seu império de vendas</p>
        </Link>

        <div className="rounded-2xl border border-white/10 bg-[#0c0d14]/90 p-6 shadow-2xl backdrop-blur">
          {/* TELA 1: CONFIRMAÇÃO DE E-MAIL APÓS CADASTRO */}
          {view === "confirm_email" && (
            <div className="space-y-4 text-center">
              <div className="flex flex-col items-center gap-2">
                <div className="size-12 rounded-2xl bg-cyan-500/15 border border-cyan-500/30 flex items-center justify-center text-cyan-300">
                  <MailCheck className="size-6" />
                </div>
                <span className="inline-flex items-center gap-1.5 rounded-full bg-cyan-500/15 border border-cyan-500/30 px-3 py-0.5 text-[10px] font-bold text-cyan-300 uppercase tracking-wider">
                  Confirmação de E-mail
                </span>
              </div>

              <div className="space-y-1.5">
                <h2 className="text-lg font-extrabold text-white">Confirme seu e-mail</h2>
                <p className="text-xs text-zinc-300 leading-relaxed">
                  Enviamos um link de ativação para <strong className="text-white">{pendingEmail}</strong>. Clique no
                  link recebido para liberar sua conta.
                </p>
                <p className="text-[11px] text-zinc-500">
                  Não encontrou? Verifique também a pasta de Spam ou Promoções.
                </p>
              </div>

              <div className="space-y-2 pt-1">
                <Button
                  type="button"
                  disabled={loading}
                  onClick={() => void handleConfirmCheck()}
                  className="w-full bg-gradient-to-r from-cyan-500 to-blue-600 hover:from-cyan-600 hover:to-blue-700 text-white font-bold py-2.5 rounded-xl shadow-lg shadow-cyan-900/40 transition"
                >
                  <CheckCircle2 className="size-4 mr-1.5" />
                  {loading ? "Verificando..." : "Já confirmei — Entrar no Painel"}
                </Button>

                <Button
                  type="button"
                  variant="outline"
                  disabled={resendingEmail}
                  onClick={() => void handleResendConfirmation()}
                  className="w-full border-white/15 bg-white/5 hover:bg-white/10 text-zinc-200 text-xs font-semibold rounded-xl"
                >
                  <RefreshCw className={`size-3.5 mr-1.5 ${resendingEmail ? "animate-spin" : ""}`} />
                  {resendingEmail ? "Reenviando..." : "Reenviar e-mail de confirmação"}
                </Button>

                <button
                  type="button"
                  onClick={() => {
                    setView("tabs");
                    setActiveTab("signin");
                  }}
                  className="text-xs text-zinc-400 hover:text-white transition pt-1 inline-flex items-center gap-1"
                >
                  <ArrowLeft className="size-3" /> Voltar para o login
                </button>
              </div>
            </div>
          )}

          {/* TELA 2: ESQUECI MINHA SENHA (SOLICITAR LINK) */}
          {view === "forgot_password" && (
            <form onSubmit={handleSendRecoveryEmail} className="space-y-4">
              <div className="space-y-1 text-center">
                <div className="mx-auto mb-2 size-11 rounded-2xl bg-blue-500/15 border border-blue-500/30 flex items-center justify-center text-blue-400">
                  <KeyRound className="size-5" />
                </div>
                <h2 className="text-lg font-extrabold text-white">Recuperar conta</h2>
                <p className="text-xs text-zinc-400">
                  Informe seu e-mail cadastrado para receber o link de redefinição de senha.
                </p>
              </div>

              <div className="space-y-2">
                <Label className="text-xs text-zinc-300">E-mail da conta</Label>
                <Input
                  type="email"
                  placeholder="seu@email.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                  className="bg-black/50 border-white/10 text-white placeholder:text-zinc-600 focus:border-cyan-500"
                />
              </div>

              <Button
                type="submit"
                disabled={loading}
                className="w-full bg-gradient-to-r from-cyan-500 to-blue-600 hover:from-cyan-600 hover:to-blue-700 text-white font-bold py-2.5 rounded-xl shadow-lg shadow-cyan-900/40 transition"
              >
                {loading ? "Enviando link..." : "Enviar link de recuperação"}
              </Button>

              <div className="text-center">
                <button
                  type="button"
                  onClick={() => {
                    setView("tabs");
                    setActiveTab("signin");
                  }}
                  className="text-xs text-zinc-400 hover:text-white transition inline-flex items-center gap-1"
                >
                  <ArrowLeft className="size-3" /> Voltar para o login
                </button>
              </div>
            </form>
          )}

          {/* TELA 3: E-MAIL DE RECUPERAÇÃO ENVIADO */}
          {view === "forgot_sent" && (
            <div className="space-y-4 text-center">
              <div className="mx-auto size-12 rounded-2xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
                <MailCheck className="size-6" />
              </div>
              <div className="space-y-1.5">
                <h2 className="text-lg font-extrabold text-white">Link enviado!</h2>
                <p className="text-xs text-zinc-300 leading-relaxed">
                  Se <strong className="text-white">{pendingEmail}</strong> estiver cadastrado, você receberá um link
                  para criar uma nova senha.
                </p>
                <p className="text-[11px] text-zinc-500">Verifique sua caixa de entrada e a pasta de Spam.</p>
              </div>
              <Button
                type="button"
                variant="outline"
                onClick={() => setView("forgot_password")}
                className="w-full border-white/15 bg-white/5 hover:bg-white/10 text-zinc-200 text-xs font-semibold rounded-xl"
              >
                Tentar outro e-mail ou reenviar
              </Button>
              <button
                type="button"
                onClick={() => {
                  setView("tabs");
                  setActiveTab("signin");
                }}
                className="text-xs text-zinc-400 hover:text-white transition inline-flex items-center gap-1"
              >
                <ArrowLeft className="size-3" /> Voltar para o login
              </button>
            </div>
          )}

          {/* TELA 4: REDEFINIR NOVA SENHA (APÓS CLICAR NO LINK DO E-MAIL) */}
          {view === "reset_password" && (
            <form onSubmit={handleUpdatePassword} className="space-y-4">
              <div className="space-y-1 text-center">
                <div className="mx-auto mb-2 size-11 rounded-2xl bg-cyan-500/15 border border-cyan-500/30 flex items-center justify-center text-cyan-300">
                  <KeyRound className="size-5" />
                </div>
                <h2 className="text-lg font-extrabold text-white">Definir nova senha</h2>
                <p className="text-xs text-zinc-400">
                  Escolha uma nova senha segura (mínimo 8 caracteres) para sua conta.
                </p>
              </div>

              <div className="space-y-2">
                <Label className="text-xs text-zinc-300">Nova senha</Label>
                <Input
                  type="password"
                  placeholder="••••••••"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  required
                  className="bg-black/50 border-white/10 text-white placeholder:text-zinc-600 focus:border-cyan-500"
                />
              </div>

              <div className="space-y-2">
                <Label className="text-xs text-zinc-300">Confirmar nova senha</Label>
                <Input
                  type="password"
                  placeholder="••••••••"
                  value={confirmNewPassword}
                  onChange={(e) => setConfirmNewPassword(e.target.value)}
                  required
                  className="bg-black/50 border-white/10 text-white placeholder:text-zinc-600 focus:border-cyan-500"
                />
              </div>

              <Button
                type="submit"
                disabled={loading}
                className="w-full bg-gradient-to-r from-cyan-500 to-blue-600 hover:from-cyan-600 hover:to-blue-700 text-white font-bold py-2.5 rounded-xl shadow-lg shadow-cyan-900/40 transition"
              >
                {loading ? "Salvando nova senha..." : "Salvar Nova Senha"}
              </Button>
            </form>
          )}

          {/* TELA PRINCIPAL: ENTRAR & CADASTRAR (E-MAIL + GOOGLE) */}
          {view === "tabs" && (
            <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as "signin" | "signup")} className="w-full">
              <TabsList className="grid w-full grid-cols-2 bg-zinc-900 border border-white/5 mb-5">
                <TabsTrigger
                  value="signin"
                  className="data-[state=active]:bg-gradient-to-r data-[state=active]:from-cyan-500/30 data-[state=active]:to-blue-500/30 data-[state=active]:text-cyan-300 data-[state=active]:border data-[state=active]:border-cyan-500/40"
                >
                  Entrar
                </TabsTrigger>
                <TabsTrigger
                  value="signup"
                  className="data-[state=active]:bg-gradient-to-r data-[state=active]:from-cyan-500/30 data-[state=active]:to-blue-500/30 data-[state=active]:text-cyan-300 data-[state=active]:border data-[state=active]:border-cyan-500/40"
                >
                  Cadastrar
                </TabsTrigger>
              </TabsList>

              <TabsContent value="signin" className="space-y-4">
                {googleButton("Entrar com Google")}
                {orDivider}
                <form onSubmit={handleSignIn} className="space-y-4">
                  <div className="space-y-2">
                    <Label className="text-xs text-zinc-300">E-mail</Label>
                    <Input
                      type="email"
                      placeholder="seu@email.com"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      required
                      className="bg-black/50 border-white/10 text-white placeholder:text-zinc-600 focus:border-cyan-500"
                    />
                  </div>
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <Label className="text-xs text-zinc-300">Senha</Label>
                      <button
                        type="button"
                        onClick={() => setView("forgot_password")}
                        className="text-[11px] font-medium text-cyan-400 hover:text-cyan-300 transition"
                      >
                        Esqueci minha senha
                      </button>
                    </div>
                    <Input
                      type="password"
                      placeholder="••••••••"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      required
                      className="bg-black/50 border-white/10 text-white placeholder:text-zinc-600 focus:border-cyan-500"
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={loading || googleLoading}
                    className="w-full bg-gradient-to-r from-cyan-500 to-blue-600 hover:from-cyan-600 hover:to-blue-700 text-white font-bold py-2.5 rounded-xl shadow-lg shadow-cyan-900/40 transition"
                  >
                    {loading ? "Entrando..." : "Acessar Painel"}
                  </Button>
                </form>
              </TabsContent>

              <TabsContent value="signup" className="space-y-4">
                {googleButton("Criar conta com Google")}
                {orDivider}
                <form onSubmit={handleSignUp} className="space-y-4">
                  <div className="space-y-2">
                    <Label className="text-xs text-zinc-300">Seu Nome</Label>
                    <Input
                      type="text"
                      placeholder="Seu nome completo"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      required
                      className="bg-black/50 border-white/10 text-white placeholder:text-zinc-600 focus:border-cyan-500"
                    />
                  </div>
                  <div className="space-y-2">
                    <Label className="text-xs text-zinc-300">E-mail</Label>
                    <Input
                      type="email"
                      placeholder="seu@email.com"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      required
                      className="bg-black/50 border-white/10 text-white placeholder:text-zinc-600 focus:border-cyan-500"
                    />
                  </div>
                  <div className="space-y-2">
                    <Label className="text-xs text-zinc-300">Senha (mínimo 8 dígitos)</Label>
                    <Input
                      type="password"
                      placeholder="••••••••"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      required
                      className="bg-black/50 border-white/10 text-white placeholder:text-zinc-600 focus:border-cyan-500"
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={loading || googleLoading}
                    className="w-full bg-gradient-to-r from-cyan-500 to-blue-600 hover:from-cyan-600 hover:to-blue-700 text-white font-bold py-2.5 rounded-xl shadow-lg shadow-cyan-900/40 transition"
                  >
                    {loading ? "Criando conta..." : "Criar Minha Conta"}
                  </Button>
                </form>
              </TabsContent>
            </Tabs>
          )}
        </div>

        <div className="mt-8 text-center text-xs text-zinc-500">
          © {new Date().getFullYear()} CASH BOT — Sistema de Automação Telegram
        </div>
      </div>
    </div>
  );
}
