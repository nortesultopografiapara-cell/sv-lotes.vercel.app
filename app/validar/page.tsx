"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, FileText, Loader2, Upload, XCircle } from "lucide-react";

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
  fileRegistered?: boolean;
  financial?: {
    paymentStatus?: "pago" | "pendente" | null;
    alerts?: string[];
    dataComparison?: "verified" | "not_available";
  };
};

type FileCheckStatus =
  | "checking"
  | "identical"
  | "different"
  | "other_code"
  | "no_file_record"
  | "too_large"
  | "unreadable"
  | "unavailable";

const FILE_CHECK_MESSAGES: Record<Exclude<FileCheckStatus, "checking">, { text: string; tone: "ok" | "warn" | "error" }> = {
  identical: {
    text: "Arquivo idêntico ao registrado na emissão. Este PDF é exatamente o arquivo emitido pela empresa.",
    tone: "ok",
  },
  different: {
    text: "Arquivo diferente do registrado. Este PDF foi alterado depois da emissão ou não é o arquivo original.",
    tone: "error",
  },
  other_code: {
    text: "Arquivo diferente do registrado. O PDF selecionado traz outro código de validação.",
    tone: "error",
  },
  no_file_record: {
    text: "Este documento não tem impressão digital de arquivo registrada. Só é possível confirmar o registro de emissão.",
    tone: "warn",
  },
  too_large: { text: "Arquivo grande demais para conferência.", tone: "warn" },
  unreadable: { text: "Não foi possível ler o arquivo selecionado.", tone: "warn" },
  unavailable: { text: "Conferência indisponível agora. Tente novamente em alguns minutos.", tone: "warn" },
};

const MAX_FILE_BYTES = 50 * 1024 * 1024;

const FINANCIAL_ALERTS: Record<string, { title: string; text: string }> = {
  payment_reversed: {
    title: "Pagamento estornado",
    text: "O pagamento desta parcela foi estornado depois da emissão. Um recibo de quitação deste documento não comprova pagamento.",
  },
  financial_data_changed: {
    title: "Dados financeiros alterados após a emissão",
    text: "O valor ou o vencimento da parcela mudou depois que este documento foi emitido. Confirme os dados atuais com a empresa emissora.",
  },
};

async function sha256OfFile(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function codesInFile(buffer: ArrayBuffer): string[] {
  const text = new TextDecoder("latin1").decode(buffer);
  return Array.from(new Set(text.match(/SVD-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}/g) || []));
}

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
  const [fileCheck, setFileCheck] = useState<FileCheckStatus | null>(null);
  const fileCheckSeq = useRef(0);

  const conferirArquivo = async (file: File | undefined) => {
    if (!file) return;
    const seq = ++fileCheckSeq.current;
    const show = (status: FileCheckStatus) => {
      if (seq === fileCheckSeq.current) setFileCheck(status);
    };
    if (file.size > MAX_FILE_BYTES) {
      show("too_large");
      return;
    }
    show("checking");
    let buffer: ArrayBuffer;
    let sha256: string;
    try {
      buffer = await file.arrayBuffer();
      sha256 = await sha256OfFile(buffer);
    } catch {
      show("unreadable");
      return;
    }
    const codes = codesInFile(buffer);
    if (codes.length > 0 && !codes.includes(codigo.toUpperCase())) {
      show("other_code");
      return;
    }
    try {
      const res = await fetch("/api/validar/arquivo", {
        method: "POST",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ codigo, sha256 }),
      });
      const json = (await res.json().catch(() => null)) as { status?: string } | null;
      const status = json?.status;
      show(status === "identical" || status === "different" || status === "no_file_record" ? status : "unavailable");
    } catch {
      show("unavailable");
    }
  };

  useEffect(() => {
    let active = true;
    setResult(null);
    fileCheckSeq.current++;
    setFileCheck(null);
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

  const financialAlerts = (result.financial?.alerts || []).filter((alert) => alert in FINANCIAL_ALERTS);
  const baseMessage = MESSAGES[result.status];
  const message =
    result.status === "valid" && financialAlerts.length > 0
      ? {
          title: "Registro confirmado, com alerta financeiro",
          text: "O código foi registrado pela empresa emissora, mas a parcela mudou depois da emissão.",
          tone: "warn" as const,
        }
      : baseMessage;
  const hasRecord =
    result.status === "valid" || result.status === "revoked" || result.status === "cancelled";
  const Icon = message.tone === "ok" ? CheckCircle2 : message.tone === "warn" ? AlertTriangle : XCircle;
  const paymentLabel =
    result.financial?.paymentStatus === "pago"
      ? "Paga"
      : result.financial?.paymentStatus === "pendente"
        ? "Em aberto"
        : null;
  const fileMessage = fileCheck && fileCheck !== "checking" ? FILE_CHECK_MESSAGES[fileCheck] : null;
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
            {result.status === "valid" && paymentLabel ? (
              <div>
                <span className="text-gray-500 text-xs block">Situação atual da parcela</span>
                <span>{paymentLabel}</span>
              </div>
            ) : null}
          </>
        ) : null}
      </div>

      {result.status === "valid" && financialAlerts.length > 0 ? (
        <div className="mt-4 space-y-2 text-left">
          {financialAlerts.map((alert) => (
            <div
              key={alert}
              className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-300"
            >
              <span className="block font-semibold">{FINANCIAL_ALERTS[alert].title}</span>
              {FINANCIAL_ALERTS[alert].text}
            </div>
          ))}
        </div>
      ) : null}

      {result.status === "valid" && result.financial?.dataComparison === "not_available" ? (
        <p className="mt-3 text-left text-xs text-gray-500">
          Valor e vencimento não puderam ser comparados com os da emissão para este documento.
        </p>
      ) : null}

      {hasRecord ? (
        <div className="mt-4 text-left rounded-lg border border-[#2d3340] bg-[#1a1e27] p-4">
          <span className="block text-sm font-semibold text-white">Conferir arquivo</span>
          {result.fileRegistered ? (
            <>
              <p className="mt-1 text-xs text-gray-400 leading-relaxed">
                Selecione o PDF recebido para confirmar se é o mesmo arquivo emitido. A conferência é feita
                no seu navegador; o arquivo não é enviado.
              </p>
              <label className="mt-3 inline-flex cursor-pointer items-center gap-2 rounded-md bg-[#2980b9] px-3 py-2 text-xs font-medium text-white hover:bg-[#2471a3]">
                <Upload className="h-4 w-4" />
                Selecionar PDF
                <input
                  type="file"
                  accept="application/pdf,.pdf"
                  className="sr-only"
                  data-testid="conferir-arquivo"
                  onChange={(event) => {
                    void conferirArquivo(event.target.files?.[0]);
                    event.target.value = "";
                  }}
                />
              </label>
              {fileCheck === "checking" ? (
                <p className="mt-3 flex items-center gap-2 text-xs text-gray-400">
                  <Loader2 className="h-4 w-4 animate-spin" /> Conferindo…
                </p>
              ) : null}
              {fileMessage ? (
                <p
                  data-testid="resultado-arquivo"
                  className={`mt-3 text-xs leading-relaxed ${
                    fileMessage.tone === "ok"
                      ? "text-emerald-400"
                      : fileMessage.tone === "warn"
                        ? "text-amber-300"
                        : "text-red-400"
                  }`}
                >
                  {fileMessage.text}
                </p>
              ) : null}
              <p className="mt-3 text-[11px] text-gray-500 leading-relaxed">
                Cópias impressas, digitalizadas ou salvas de novo por outro programa não podem ser conferidas
                por este meio.
              </p>
            </>
          ) : (
            <p className="mt-1 text-xs text-gray-400 leading-relaxed">
              Este documento não tem impressão digital de arquivo registrada. Só é possível confirmar o
              registro de emissão.
            </p>
          )}
        </div>
      ) : null}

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
