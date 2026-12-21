"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, FileClock, RefreshCw } from "lucide-react";

type RevisionSummary = {
  id: string;
  status: string;
  statusLabel: string;
  sourceContractId: string;
  newContractId: string | null;
  contractNumber: string;
  oldFirstDueDate: string;
  newFirstDueDate: string;
  oldLastDueDate: string | null;
  newLastDueDate: string | null;
  installmentsCount: number;
  applyError: string | null;
  signature: { status: string; signedParties: number; totalParties: number } | null;
  canGenerate: boolean;
  canCancel: boolean;
  canRetryApply: boolean;
};

type RevisionView = {
  success?: boolean;
  error?: string;
  installed?: boolean;
  canWrite?: boolean;
  current?: RevisionSummary | null;
  newContractId?: string | null;
  message?: string | null;
};

export type ContractRevisionBannerState = {
  /** Contrato aberto é uma nova versão ainda não efetivada (não regenerar/cancelar como contrato comum). */
  isUneffectiveRevisionVersion: boolean;
};

function br(iso: string | null | undefined): string {
  const raw = String(iso || "").slice(0, 10);
  const [y, m, d] = raw.split("-");
  return y && m && d ? `${d}/${m}/${y}` : "—";
}

export default function ContractRevisionBanner({
  contract,
  onOpenContract,
  onChanged,
  onStateChange,
}: {
  contract: { id?: string | null; sale_id?: string | null; version?: number | null } | null;
  onOpenContract: (contractId: string) => void | Promise<void>;
  onChanged?: () => void;
  onStateChange?: (state: ContractRevisionBannerState) => void;
}) {
  const saleId = String(contract?.sale_id || "");
  const contractId = String(contract?.id || "");
  const [view, setView] = useState<RevisionView | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!saleId) {
      setView(null);
      return;
    }
    try {
      const res = await fetch(`/api/sales/${saleId}/contract-revision`, { credentials: "include" });
      const json = (await res.json().catch(() => ({}))) as RevisionView;
      setView(res.ok ? json : null);
    } catch {
      setView(null);
    }
  }, [saleId]);

  useEffect(() => {
    setMessage(null);
    void load();
  }, [load, contractId]);

  const current = view?.current || null;
  const isNewVersion = Boolean(current && current.newContractId && current.newContractId === contractId);
  const isSource = Boolean(current && current.sourceContractId === contractId);

  useEffect(() => {
    onStateChange?.({ isUneffectiveRevisionVersion: isNewVersion });
  }, [isNewVersion, onStateChange]);

  const post = async (body: Record<string, unknown>) => {
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch(`/api/sales/${saleId}/contract-revision`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = (await res.json().catch(() => ({}))) as RevisionView;
      if (!res.ok || json.success === false) {
        setMessage(json.error || "Não foi possível concluir a operação.");
        return null;
      }
      setView(json);
      if (json.message) setMessage(json.message);
      onChanged?.();
      return json;
    } finally {
      setBusy(false);
    }
  };

  if (!current || (!isNewVersion && !isSource)) return null;
  const canWrite = view?.canWrite === true;
  const schedule = `1ª parcela ${br(current.oldFirstDueDate)} → ${br(current.newFirstDueDate)} · última ${br(
    current.oldLastDueDate,
  )} → ${br(current.newLastDueDate)} · ${current.installmentsCount} parcelas`;
  const progress = current.signature
    ? ` (${current.signature.signedParties}/${current.signature.totalParties} assinaturas)`
    : "";

  const handleGenerate = async () => {
    const json = await post({ action: "generate", revisionId: current.id });
    if (json?.newContractId) await onOpenContract(json.newContractId);
  };
  const handleCancel = async () => {
    const blocked = current.status === "APPLY_BLOCKED";
    const reason = window.prompt(
      blocked
        ? "A nova versão já foi assinada, mas não foi efetivada. Informe a justificativa (mínimo de 10 caracteres) para encerrar sem efetivar. O contrato assinado anterior continua vigente."
        : "Cancelar a alteração de vencimentos? O contrato assinado continua vigente e as parcelas não mudam. Motivo (opcional):",
      "",
    );
    if (reason === null) return;
    const json = await post({ action: "cancel", revisionId: current.id, cancelReason: reason });
    if (json && isNewVersion) await onOpenContract(current.sourceContractId);
  };
  const handleRetry = async () => {
    await post({ action: "retry-apply", revisionId: current.id });
  };

  const tone =
    current.status === "APPLY_BLOCKED"
      ? "border-red-500/40 bg-red-500/10"
      : "border-amber-500/40 bg-amber-500/10";

  return (
    <div className={`mx-4 sm:mx-5 mt-3 rounded-lg border px-3 py-2 text-sm ${tone}`} data-testid="contract-revision-banner">
      <div className="flex flex-wrap items-center gap-2">
        {current.status === "APPLY_BLOCKED" ? (
          <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
        ) : (
          <FileClock className="w-4 h-4 text-amber-400 shrink-0" />
        )}
        <span className="font-semibold text-[var(--text-primary)]">
          {isNewVersion
            ? `Nova versão do contrato ${current.contractNumber} — ${current.statusLabel.toLowerCase()}${progress}`
            : current.status === "PENDING"
              ? "Alteração de vencimentos salva — o contrato assinado continua vigente"
              : `${current.statusLabel}${progress}`}
        </span>
        <span className="text-xs text-[var(--text-secondary)]">{schedule}</span>
      </div>
      <p className="mt-1 text-xs text-[var(--text-secondary)]">
        {isNewVersion
          ? "Contrato integral regenerado com os novos vencimentos. Envie para assinatura de todas as partes; o contrato assinado anterior continua vigente até a conclusão e o financeiro só muda depois."
          : current.status === "PENDING"
            ? "Regenere o contrato para gerar a nova versão integral com os novos vencimentos. As cobranças desta venda ficam bloqueadas até a conclusão ou o cancelamento."
            : "A nova versão integral está em andamento. O contrato assinado e as parcelas atuais permanecem até todas as partes assinarem a nova versão."}
      </p>
      {current.status === "APPLY_BLOCKED" && current.applyError && (
        <p className="mt-1 text-xs text-red-300">{current.applyError}</p>
      )}
      {message && <p className="mt-1 text-xs text-[var(--text-primary)]">{message}</p>}
      <div className="mt-2 flex flex-wrap gap-2">
        {isSource && current.newContractId && (
          <button
            type="button"
            onClick={() => void onOpenContract(String(current.newContractId))}
            className="px-3 py-1 rounded-md bg-amber-600 text-white text-xs font-medium hover:bg-amber-500"
          >
            Abrir nova versão
          </button>
        )}
        {isNewVersion && (
          <button
            type="button"
            onClick={() => void onOpenContract(current.sourceContractId)}
            className="px-3 py-1 rounded-md border border-[var(--border-color)] text-xs text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
          >
            Ver contrato assinado vigente
          </button>
        )}
        {canWrite && isSource && current.canGenerate && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleGenerate()}
            className="px-3 py-1 rounded-md bg-amber-600 text-white text-xs font-medium hover:bg-amber-500 disabled:opacity-60"
          >
            {busy ? "Gerando…" : "Regenerar contrato (nova versão)"}
          </button>
        )}
        {canWrite && current.canRetryApply && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleRetry()}
            className="flex items-center gap-1 px-3 py-1 rounded-md border border-[var(--border-color)] text-xs text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] disabled:opacity-60"
          >
            <RefreshCw className="w-3 h-3" /> Reprocessar efetivação
          </button>
        )}
        {canWrite && current.canCancel && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleCancel()}
            className="px-3 py-1 rounded-md border border-red-500/40 text-xs text-red-300 hover:bg-red-500/10 disabled:opacity-60"
          >
            {current.status === "APPLY_BLOCKED" ? "Encerrar sem efetivar" : "Cancelar alteração"}
          </button>
        )}
      </div>
    </div>
  );
}
