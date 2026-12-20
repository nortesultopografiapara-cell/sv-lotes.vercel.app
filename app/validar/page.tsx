"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, FileText, Loader2, XCircle } from "lucide-react";

type ValidationResult = {
  status:
    | "valid"
    | "revoked"
    | "cancelled"
    | "not_found"
    | "legacy_unverifiable"
    | "invalid_format"
    | "unavailable"
    | "rate_limited";
  documentType?: string;
  companyName?: string;
  issuedAt?: string;
};

const MESSAGES: Record<
  ValidationResult["status"],
  { title: string; text: string; tone: "ok" | "warn" | "error" }
> = {
  valid: {
    title: "Registro de emissão confirmado",
    text: "Este código foi registrado pela empresa emissora no SV LOTES quando o documento foi emitido.",
    tone: "ok",
  },
  revoked: {
    title: "Documento revogado",
    text: "Este código foi registrado, mas o documento foi revogado pela empresa emissora.",
    tone: "warn",
  },
  cancelled: {
    title: "Documento cancelado ou substituído",
    text: "A parcela vinculada a este documento foi cancelada, excluída ou substituída depois da emissão.",
    tone: "warn",
  },
  not_found: {
    title: "Código não encontrado",
    text: "Não existe documento registrado com este código. Confira o código impresso no documento.",
    tone: "error",
  },
  legacy_unverifiable: {
    title: "Documento do sistema anterior de validação",
    text: "Documento emitido pelo sistema anterior de validação. Não foi possível verificar automaticamente sua autenticidade. Para confirmação, entre em contato com a empresa emissora. Esta mensagem não significa que o documento esteja cancelado ou seja inválido.",
    tone: "warn",
  },
  invalid_format: {
    title: "Código inválido",
    text: "O código informado não está no formato usado pelo SV LOTES.",
    tone: "error",
  },
  unavailable: {
    title: "Validação indisponível",
    text: "Não foi possível consultar o registro agora. Tente novamente em alguns minutos.",
    tone: "warn",
  },
  rate_limited: {
    title: "Muitas consultas",
    text: "Aguarde um minuto antes de consultar novamente.",
    tone: "warn",
  },
};

function formatIssuedAt(value?: string): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
}

function ValidarContent() {
  const searchParams = useSearchParams();
  const codigo = (searchParams.get("codigo") || "").trim();
  const [result, setResult] = useState<ValidationResult | null>(null);

  useEffect(() => {
    let active = true;
    setResult(null);
    if (!codigo) {
      setResult({ status: "invalid_format" });
      return;
    }
    (async () => {
      try {
        const res = await fetch(`/api/validar?codigo=${encodeURIComponent(codigo)}`, {
          cache: "no-store",
        });
        const json = (await res.json().catch(() => null)) as ValidationResult | null;
        const status = json?.status && json.status in MESSAGES ? json.status : "unavailable";
        if (active) setResult({ ...(json || {}), status });
      } catch {
        if (active) setResult({ status: "unavailable" });
      }
    })();
    return () => {
      active = false;
    };
  }, [codigo]);

  if (!result) {
    return (
      <Shell>
        <div className="flex flex-col items-center gap-3 text-gray-400 py-8">
          <Loader2 className="w-8 h-8 animate-spin text-[#2980b9]" />
          <span className="text-sm">Validando documento…</span>
        </div>
      </Shell>
    );
  }

  const message = MESSAGES[result.status];
  const hasRecord =
    result.status === "valid" || result.status === "revoked" || result.status === "cancelled";
  const Icon = message.tone === "ok" ? CheckCircle2 : message.tone === "warn" ? AlertTriangle : XCircle;
  const toneClass =
    message.tone === "ok"
      ? "bg-emerald-500/10 text-emerald-500"
      : message.tone === "warn"
        ? "bg-amber-500/10 text-amber-400"
        : "bg-red-500/10 text-red-400";

  return (
    <Shell>
      <div className={`w-16 h-16 rounded-full flex items-center justify-center mx-auto mb-4 ${toneClass}`}>
        <Icon className="w-8 h-8" />
      </div>
      <h1 className="text-xl font-bold text-white mb-2 flex items-center justify-center gap-2">
        <FileText className="w-5 h-5 text-[#2980b9]" />
        {message.title}
      </h1>
      <p className="text-gray-400 text-sm mb-6">{message.text}</p>

      <div className="text-left space-y-3 text-sm text-gray-300 bg-[#1a1e27] rounded-lg p-4 border border-[#2d3340]">
        <div>
          <span className="text-gray-500 text-xs block">Código</span>
          <span className="font-mono text-white break-all">{codigo || "—"}</span>
        </div>
        {hasRecord ? (
          <>
            <div>
              <span className="text-gray-500 text-xs block">Empresa emissora</span>
              <span>{result.companyName || "—"}</span>
            </div>
            <div>
              <span className="text-gray-500 text-xs block">Tipo de documento</span>
              <span>{result.documentType || "—"}</span>
            </div>
            <div>
              <span className="text-gray-500 text-xs block">Data de emissão</span>
              <span>{formatIssuedAt(result.issuedAt)}</span>
            </div>
          </>
        ) : null}
      </div>

      {hasRecord ? (
        <p className="mt-4 text-left text-xs text-gray-500 leading-relaxed">
          Esta consulta confirma apenas o registro de emissão: empresa, tipo de documento e data. Ela não
          confirma o conteúdo impresso, como nomes, valores, vencimentos ou situação de pagamento. Em caso
          de dúvida sobre o conteúdo, confirme com a empresa emissora.
        </p>
      ) : null}
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-[#0b0e14] flex items-center justify-center p-6">
      <div className="max-w-md w-full bg-[#13161c] border border-[#2d3340] rounded-xl p-8 text-center shadow-xl">
        {children}
      </div>
    </div>
  );
}

export default function ValidarPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-[#0b0e14] flex items-center justify-center text-gray-400">
          Carregando…
        </div>
      }
    >
      <ValidarContent />
    </Suspense>
  );
}
