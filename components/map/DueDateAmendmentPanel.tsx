'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  CalendarClock,
  Copy,
  Download,
  FileText,
  Loader2,
  PenLine,
  RefreshCw,
  X,
} from 'lucide-react';
import { SaleContractVendorSignModal } from '@/components/contracts/SaleContractVendorSignModal';
import type { SaleSignaturePartyPublicView } from '@/lib/saleContractSignaturePartyTypes';
import type { DueDateAmendmentPlan } from '@/lib/saleDueDateAmendment/types';

type Summary = {
  id: string;
  status: string;
  statusLabel: string;
  documentNumber: string | null;
  reason: string;
  oldFirstDueDate: string;
  newFirstDueDate: string;
  oldLastDueDate: string | null;
  newLastDueDate: string | null;
  installmentsCount: number;
  createdAt: string;
  sentAt: string | null;
  signedAt: string | null;
  appliedAt: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  applyError: string | null;
  applyAttempts: number;
  plan: DueDateAmendmentPlan;
  signature: {
    id: string;
    status: string;
    statusLabel: string;
    expiresAt: string | null;
    validationUrl: string | null;
    parties: SaleSignaturePartyPublicView[];
  } | null;
  documents: { originalAvailable: boolean; signedAvailable: boolean };
  integrity: { ok: boolean; code: string | null; message: string | null } | null;
  canGenerate: boolean;
  canSend: boolean;
  canCancel: boolean;
  canRetryApply: boolean;
};

type View = {
  featureEnabled: boolean;
  canWrite?: boolean;
  contract: { id: string; number: string; signed: boolean } | null;
  current: Summary | null;
  history: Summary[];
  canRequest: boolean;
  requestBlock: { code: string; message: string } | null;
  currentSchedule: {
    firstDueDate: string;
    lastDueDate: string;
    installmentsCount: number;
    installmentAmount: number;
    residualLastAmount: number | null;
  } | null;
};

const money = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });

function brDate(iso: string | null | undefined): string {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '—';
}

function brDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
}

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function pdfHref(saleId: string, amendmentId: string, variant: 'original' | 'signed'): string {
  return `/api/sales/${encodeURIComponent(saleId)}/due-date-amendment/${encodeURIComponent(amendmentId)}/pdf?variant=${variant}`;
}

function isInternalPendingParty(p: SaleSignaturePartyPublicView): boolean {
  const role = String(p.role).toUpperCase();
  return (
    (role === 'VENDOR' || role === 'INTERVENIENT') &&
    String(p.status).toUpperCase() !== 'SIGNED' &&
    !p.signatureUrl &&
    !p.signature_url
  );
}

async function postAction(saleId: string, body: Record<string, unknown>): Promise<View & { message?: string | null; plan?: DueDateAmendmentPlan }> {
  const res = await fetch(`/api/sales/${encodeURIComponent(saleId)}/due-date-amendment`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || json.success === false) {
    throw new Error(String(json.error || 'Não foi possível concluir a operação.'));
  }
  return json as unknown as View & { message?: string | null; plan?: DueDateAmendmentPlan };
}

export function DueDateAmendmentPanel({
  saleId,
  companyName,
  disabled = false,
  onApplied,
}: {
  saleId: string;
  companyName?: string | null;
  disabled?: boolean;
  onApplied?: () => void;
}) {
  const [view, setView] = useState<View | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [requestOpen, setRequestOpen] = useState(false);
  const [signTarget, setSignTarget] = useState<SaleSignaturePartyPublicView | null>(null);
  const lastAppliedId = useRef<string | null>(null);

  const load = useCallback(async () => {
    setError('');
    try {
      const res = await fetch(`/api/sales/${encodeURIComponent(saleId)}/due-date-amendment`, {
        credentials: 'include',
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok || json.success === false) {
        throw new Error(String(json.error || 'Não foi possível carregar o aditivo de vencimentos.'));
      }
      setView(json as unknown as View);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao carregar o aditivo.');
    } finally {
      setLoading(false);
    }
  }, [saleId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const applied = view?.history.find((h) => h.status === 'APPLIED');
    if (applied && lastAppliedId.current && lastAppliedId.current !== applied.id) onApplied?.();
    if (applied) lastAppliedId.current = applied.id;
    else if (lastAppliedId.current === null) lastAppliedId.current = '';
  }, [view, onApplied]);

  const run = async (key: string, body: Record<string, unknown>, success?: string) => {
    setBusy(key);
    setError('');
    setNotice('');
    try {
      const next = await postAction(saleId, body);
      setView(next);
      setNotice(next.message || success || '');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Falha na operação.');
      void load();
    } finally {
      setBusy(null);
    }
  };

  const cancelCurrent = (current: Summary) => {
    const reason = window.prompt(
      'Motivo do cancelamento do aditivo (obrigatório). O cronograma original permanece inalterado.',
    );
    if (reason == null) return;
    void run('cancel', { action: 'cancel', amendmentId: current.id, cancelReason: reason }, 'Aditivo cancelado. O cronograma original foi mantido.');
  };

  const handleInternalSign = async (input: {
    vendorName: string;
    vendorDocument: string;
    vendorEmail: string;
    vendorRole: string;
    partyId?: string | null;
    password?: string;
  }) => {
    const current = view?.current;
    if (!current?.signature || !view?.contract) throw new Error('Aditivo sem processo de assinatura.');
    const res = await fetch(`/api/contracts/${encodeURIComponent(view.contract.id)}/signature/sign-vendor`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        signatureId: current.signature.id,
        vendorName: input.vendorName,
        vendorDocument: input.vendorDocument,
        vendorEmail: input.vendorEmail,
        vendorRole: input.vendorRole,
        partyId: input.partyId || signTarget?.id || null,
        password: input.password || '',
      }),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || json.ok === false) {
      throw new Error(String(json.error || 'Falha ao registrar a assinatura.'));
    }
    setNotice('Assinatura registrada no aditivo.');
    await load();
  };

  if (loading) {
    return (
      <p className="mb-4 inline-flex items-center gap-2 text-xs text-slate-600">
        <Loader2 className="w-3.5 h-3.5 animate-spin" />
        Verificando aditivos de vencimentos…
      </p>
    );
  }
  if (!view) {
    return error ? <p className="mb-4 text-xs text-red-700">{error}</p> : null;
  }
  const hasAny = view.history.length > 0;
  if (!view.contract?.signed && !hasAny) return null;
  if (!view.featureEnabled && !hasAny) return null;

  const current = view.current;
  const canWrite = view.canWrite !== false;
  const internalPending = current?.status === 'AWAITING_SIGNATURE'
    ? (current.signature?.parties || []).filter(isInternalPendingParty)
    : [];

  return (
    <div className="mb-4 rounded-lg border border-indigo-200 bg-indigo-50/60 p-3 text-sm text-slate-800" data-testid="due-date-amendment-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="inline-flex items-center gap-2 font-semibold text-indigo-900">
          <CalendarClock className="w-4 h-4" />
          Aditivo de vencimentos
          {view.contract ? (
            <span className="font-normal text-xs text-slate-600">· contrato {view.contract.number}</span>
          ) : null}
        </p>
        <div className="flex flex-wrap gap-2">
          {view.contract ? (
            <a
              href={`/contracts?highlight=${encodeURIComponent(view.contract.id)}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <FileText className="w-3.5 h-3.5" />
              Contrato original
            </a>
          ) : null}
          {!current && canWrite && view.featureEnabled ? (
            <button
              type="button"
              disabled={disabled || !view.canRequest}
              onClick={() => setRequestOpen(true)}
              title={view.requestBlock?.message || 'Solicitar aditivo de vencimentos'}
              className="inline-flex items-center gap-1 rounded-md bg-indigo-700 px-3 py-1 text-xs font-semibold text-white hover:bg-indigo-800 disabled:bg-slate-300 disabled:cursor-not-allowed"
              data-testid="due-date-amendment-request"
            >
              <CalendarClock className="w-3.5 h-3.5" />
              Solicitar aditivo de vencimentos
            </button>
          ) : null}
        </div>
      </div>

      {!current && view.contract?.signed ? (
        <p className="mt-2 text-xs text-slate-700">
          O contrato desta venda está assinado. Alterações de vencimento das parcelas do lote são feitas por termo aditivo,
          assinado eletronicamente pelas mesmas partes; o cronograma só muda depois de todas as assinaturas.
        </p>
      ) : null}
      {!current && view.featureEnabled && view.requestBlock ? (
        <p className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-2 py-1.5 text-xs text-amber-900">
          {view.requestBlock.message}
        </p>
      ) : null}

      {current ? (
        <div className="mt-3 rounded-md border border-indigo-200 bg-white p-3 space-y-2" data-testid="due-date-amendment-current">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="rounded-full bg-indigo-100 px-2 py-0.5 font-semibold text-indigo-900">{current.statusLabel}</span>
            {current.documentNumber ? <span className="font-semibold">Aditivo {current.documentNumber}</span> : null}
            <span className="text-slate-600">
              1ª parcela {brDate(current.oldFirstDueDate)} → <strong>{brDate(current.newFirstDueDate)}</strong> · última{' '}
              {brDate(current.oldLastDueDate)} → <strong>{brDate(current.newLastDueDate)}</strong> · {current.installmentsCount} parcelas
            </span>
          </div>
          <p className="text-xs text-slate-700"><span className="font-semibold">Justificativa:</span> {current.reason}</p>
          <p className="text-xs text-slate-600">
            Enquanto o aditivo estiver em tramitação, o cronograma original continua valendo e a emissão de cobranças desta venda fica bloqueada.
          </p>

          {current.integrity && !current.integrity.ok ? (
            <p className="flex items-start gap-1 rounded-md border border-red-200 bg-red-50 px-2 py-1.5 text-xs text-red-800">
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>
                A situação financeira da venda mudou desde a geração do aditivo ({current.integrity.message || current.integrity.code}).
                Novas assinaturas estão bloqueadas. Cancele este aditivo e, se necessário, gere outro.
              </span>
            </p>
          ) : null}
          {current.status === 'APPLY_BLOCKED' || current.status === 'SIGNED_PENDING_APPLY' ? (
            <p className="flex items-start gap-1 rounded-md border border-amber-300 bg-amber-50 px-2 py-1.5 text-xs text-amber-900">
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>
                O aditivo foi assinado por todas as partes, mas o novo cronograma ainda não foi aplicado
                {current.applyError ? `: ${current.applyError}` : '.'} Resolva a pendência e use “Reprocessar aplicação”.
                O documento assinado permanece preservado e não pode ser cancelado unilateralmente.
              </span>
            </p>
          ) : null}

          {current.signature ? (
            <div className="space-y-1">
              <p className="text-xs font-semibold text-slate-700">
                Assinaturas — {current.signature.statusLabel}
                {current.signature.expiresAt ? ` · prazo ${brDateTime(current.signature.expiresAt)}` : ''}
              </p>
              <ul className="space-y-1">
                {current.signature.parties.map((p) => {
                  const url = p.signatureUrl || p.signature_url || null;
                  return (
                    <li key={p.id} className="flex flex-wrap items-center gap-2 rounded border border-slate-200 px-2 py-1 text-xs">
                      <span className="font-semibold">{p.roleLabel}</span>
                      <span>{p.signer_name || p.name || '—'}</span>
                      <span className={String(p.status).toUpperCase() === 'SIGNED' ? 'text-emerald-700 font-semibold' : 'text-slate-600'}>
                        {p.statusLabel}{p.signed_at ? ` em ${brDateTime(p.signed_at)}` : ''}
                      </span>
                      {url && String(p.status).toUpperCase() !== 'SIGNED' ? (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              void navigator.clipboard?.writeText(url);
                              setNotice(`Link de ${p.roleLabel.toLowerCase()} copiado.`);
                            }}
                            className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-1.5 py-0.5 hover:bg-slate-50"
                          >
                            <Copy className="w-3 h-3" /> Copiar link
                          </button>
                          {p.signer_phone || p.phone ? (
                            <a
                              href={`https://wa.me/55${String(p.signer_phone || p.phone).replace(/\D/g, '').replace(/^55/, '')}?text=${encodeURIComponent(`Olá! Segue o link para assinatura eletrônica do Termo Aditivo de Alteração de Vencimentos${current.documentNumber ? ` nº ${current.documentNumber}` : ''}: ${url}`)}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="rounded border border-emerald-300 bg-white px-1.5 py-0.5 text-emerald-800 hover:bg-emerald-50"
                            >
                              WhatsApp
                            </a>
                          ) : null}
                        </>
                      ) : null}
                      {canWrite && isInternalPendingParty(p) && current.status === 'AWAITING_SIGNATURE' ? (
                        <button
                          type="button"
                          disabled={disabled || Boolean(busy) || (current.integrity ? !current.integrity.ok : false)}
                          onClick={() => setSignTarget(p)}
                          className="inline-flex items-center gap-1 rounded bg-slate-900 px-1.5 py-0.5 text-white hover:bg-slate-800 disabled:bg-slate-300"
                        >
                          <PenLine className="w-3 h-3" /> Assinar pelo painel
                        </button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          <div className="flex flex-wrap gap-2 pt-1">
            {current.documents.originalAvailable ? (
              <a href={pdfHref(saleId, current.id, 'original')} target="_blank" rel="noopener noreferrer"
                className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50">
                <Download className="w-3.5 h-3.5" /> Aditivo (PDF)
              </a>
            ) : null}
            {current.documents.signedAvailable ? (
              <a href={pdfHref(saleId, current.id, 'signed')} target="_blank" rel="noopener noreferrer"
                className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-2 py-1 text-xs font-semibold text-white hover:bg-slate-800">
                <Download className="w-3.5 h-3.5" /> Aditivo assinado
              </a>
            ) : null}
            {canWrite && current.canGenerate ? (
              <button type="button" disabled={disabled || Boolean(busy)}
                onClick={() => void run('generate', { action: 'generate', amendmentId: current.id }, 'Documento do aditivo gerado.')}
                className="inline-flex items-center gap-1 rounded-md bg-indigo-700 px-2 py-1 text-xs font-semibold text-white hover:bg-indigo-800 disabled:bg-slate-300">
                {busy === 'generate' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileText className="w-3.5 h-3.5" />} Gerar documento
              </button>
            ) : null}
            {canWrite && current.canSend ? (
              <button type="button" disabled={disabled || Boolean(busy)}
                onClick={() => void run('send', { action: 'send', amendmentId: current.id }, 'Aditivo enviado para assinatura eletrônica.')}
                className="inline-flex items-center gap-1 rounded-md bg-emerald-800 px-2 py-1 text-xs font-semibold text-white hover:bg-emerald-900 disabled:bg-slate-300"
                data-testid="due-date-amendment-send">
                {busy === 'send' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <PenLine className="w-3.5 h-3.5" />}
                {current.status === 'EXPIRED' ? 'Reenviar para assinatura' : 'Enviar para assinatura'}
              </button>
            ) : null}
            {canWrite && current.canRetryApply ? (
              <button type="button" disabled={disabled || Boolean(busy)}
                onClick={() => void run('retry', { action: 'retry-apply', amendmentId: current.id })}
                className="inline-flex items-center gap-1 rounded-md bg-amber-600 px-2 py-1 text-xs font-semibold text-white hover:bg-amber-700 disabled:bg-slate-300">
                {busy === 'retry' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />} Reprocessar aplicação
              </button>
            ) : null}
            <button type="button" disabled={Boolean(busy)} onClick={() => { setLoading(false); void load(); }}
              className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50">
              <RefreshCw className="w-3.5 h-3.5" /> Atualizar
            </button>
            {canWrite && current.canCancel ? (
              <button type="button" disabled={disabled || Boolean(busy)} onClick={() => cancelCurrent(current)}
                className="inline-flex items-center gap-1 rounded-md border border-red-300 bg-white px-2 py-1 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50">
                {busy === 'cancel' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <X className="w-3.5 h-3.5" />} Cancelar aditivo
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {view.history.filter((h) => h.id !== current?.id).length > 0 ? (
        <details className="mt-3 text-xs" open={!current && view.history[0]?.status === 'APPLIED'}>
          <summary className="cursor-pointer font-semibold text-slate-700">Histórico de aditivos</summary>
          <ul className="mt-2 space-y-1">
            {view.history.filter((h) => h.id !== current?.id).map((h) => (
              <li key={h.id} className="flex flex-wrap items-center gap-2 rounded border border-slate-200 bg-white px-2 py-1">
                <span className="font-semibold">{h.documentNumber || 'Sem número'}</span>
                <span>{h.statusLabel}</span>
                <span className="text-slate-600">
                  {brDate(h.oldFirstDueDate)} → {brDate(h.newFirstDueDate)}
                  {h.appliedAt ? ` · aplicado em ${brDateTime(h.appliedAt)}` : ''}
                  {h.cancelledAt ? ` · cancelado em ${brDateTime(h.cancelledAt)}${h.cancelReason ? ` (${h.cancelReason})` : ''}` : ''}
                </span>
                {h.documents.originalAvailable ? (
                  <a className="text-indigo-700 underline" href={pdfHref(saleId, h.id, 'original')} target="_blank" rel="noopener noreferrer">PDF</a>
                ) : null}
                {h.documents.signedAvailable ? (
                  <a className="text-indigo-700 underline" href={pdfHref(saleId, h.id, 'signed')} target="_blank" rel="noopener noreferrer">Assinado</a>
                ) : null}
                {h.signature?.validationUrl ? (
                  <a className="text-indigo-700 underline" href={h.signature.validationUrl} target="_blank" rel="noopener noreferrer">Validação</a>
                ) : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      {notice ? <p className="mt-2 text-xs text-emerald-800">{notice}</p> : null}
      {error ? <p className="mt-2 text-xs text-red-700">{error}</p> : null}

      {requestOpen ? (
        <DueDateAmendmentRequestModal
          saleId={saleId}
          view={view}
          onClose={() => setRequestOpen(false)}
          onCreated={(next) => {
            setView(next);
            setRequestOpen(false);
            setNotice('Aditivo gerado. Confira o PDF e envie para assinatura.');
          }}
        />
      ) : null}

      {signTarget && current?.signature && view.contract ? (
        <SaleContractVendorSignModal
          isOpen
          onClose={() => setSignTarget(null)}
          companyName={companyName || signTarget.signer_name || ''}
          contractNumber={current.documentNumber || view.contract.number}
          contractId={view.contract.id}
          signatureId={current.signature.id}
          partyId={signTarget.id}
          defaultName={signTarget.signer_name || ''}
          defaultDocument={signTarget.signer_cpf || ''}
          defaultEmail={signTarget.signer_email || ''}
          documentLabel={String(signTarget.role).toUpperCase() === 'INTERVENIENT' ? 'CNPJ' : 'CPF'}
          signKind={String(signTarget.role).toUpperCase() === 'INTERVENIENT' ? 'intervenient' : 'vendor'}
          vendorTargets={
            String(signTarget.role).toUpperCase() === 'VENDOR'
              ? internalPending
                  .filter((p) => String(p.role).toUpperCase() === 'VENDOR')
                  .map((p) => ({
                    partyId: p.id,
                    name: p.signer_name || '',
                    document: p.signer_cpf || '',
                    email: p.signer_email || '',
                  }))
              : undefined
          }
          onSign={handleInternalSign}
        />
      ) : null}
    </div>
  );
}

function DueDateAmendmentRequestModal({
  saleId,
  view,
  onClose,
  onCreated,
}: {
  saleId: string;
  view: View;
  onClose: () => void;
  onCreated: (next: View) => void;
}) {
  const [newFirstDueDate, setNewFirstDueDate] = useState('');
  const [reason, setReason] = useState('');
  const [plan, setPlan] = useState<DueDateAmendmentPlan | null>(null);
  const [busy, setBusy] = useState<'preview' | 'create' | null>(null);
  const [error, setError] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const idempotencyKey = useMemo(() => newIdempotencyKey(), []);

  useEffect(() => {
    setPlan(null);
    setConfirmed(false);
  }, [newFirstDueDate, reason]);

  const preview = async () => {
    setBusy('preview');
    setError('');
    try {
      const res = await postAction(saleId, { action: 'preview', newFirstDueDate, reason });
      setPlan(res.plan || null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Falha na pré-visualização.');
    } finally {
      setBusy(null);
    }
  };

  const create = async () => {
    setBusy('create');
    setError('');
    try {
      const next = await postAction(saleId, { action: 'create', newFirstDueDate, reason, idempotencyKey });
      onCreated(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Falha ao gerar o aditivo.');
    } finally {
      setBusy(null);
    }
  };

  const reasonOk = reason.trim().length >= 10;
  const schedule = view.currentSchedule;

  const content = (
    <div className="sv-modal-overlay z-[1100] pointer-events-auto font-sans" role="dialog" aria-modal="true">
      <div className="mx-auto my-8 w-full max-w-3xl rounded-xl bg-white text-slate-800 [color-scheme:light] shadow-2xl max-h-[90vh] overflow-y-auto" data-testid="due-date-amendment-modal">
        <div className="flex items-center justify-between border-b px-5 py-3">
          <h3 className="text-base font-bold text-slate-900">Solicitar aditivo de vencimentos</h3>
          <button type="button" onClick={onClose} className="rounded p-1 hover:bg-slate-100" aria-label="Fechar">
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="space-y-4 px-5 py-4 text-sm">
          <p className="text-xs text-slate-600">
            O aditivo altera somente as datas das parcelas do lote em aberto. Quantidade, valores, entrada e saldo permanecem.
            O novo cronograma só passa a valer depois da assinatura eletrônica de todas as partes do contrato original.
          </p>
          {schedule ? (
            <div className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
              Cronograma atual: {schedule.installmentsCount} parcelas de {money.format(schedule.installmentAmount)}
              {schedule.residualLastAmount != null ? ` (última de ${money.format(schedule.residualLastAmount)})` : ''} · 1ª em{' '}
              {brDate(schedule.firstDueDate)} · última em {brDate(schedule.lastDueDate)}
            </div>
          ) : null}
          <div className="grid gap-3 md:grid-cols-2">
            <label className="block">
              <span className="block text-xs font-semibold text-slate-700 mb-1">Nova data da 1ª parcela *</span>
              <input
                type="date"
                value={newFirstDueDate}
                onChange={(e) => setNewFirstDueDate(e.target.value)}
                className="w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-slate-900"
                data-testid="due-date-amendment-new-date"
              />
            </label>
          </div>
          <label className="block">
            <span className="block text-xs font-semibold text-slate-700 mb-1">Justificativa * (mínimo 10 caracteres)</span>
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={3}
              maxLength={2000}
              className="w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-slate-900"
              data-testid="due-date-amendment-reason"
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={!newFirstDueDate || !reasonOk || Boolean(busy)}
              onClick={() => void preview()}
              className="inline-flex items-center gap-1 rounded-md bg-slate-800 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-900 disabled:bg-slate-300"
              data-testid="due-date-amendment-preview"
            >
              {busy === 'preview' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
              Pré-visualizar novo cronograma
            </button>
          </div>

          {plan ? (
            <div className="space-y-3" data-testid="due-date-amendment-plan">
              <div className="grid gap-2 md:grid-cols-4 text-xs">
                <div className="rounded border border-slate-200 p-2"><p className="text-slate-500">Valor da venda</p><p className="font-semibold">{money.format(plan.totals.saleValue)}</p></div>
                <div className="rounded border border-slate-200 p-2"><p className="text-slate-500">Entrada</p><p className="font-semibold">{money.format(plan.totals.entryAmount)} {plan.totals.entryPaid ? '(paga)' : '(em aberto)'}</p></div>
                <div className="rounded border border-slate-200 p-2"><p className="text-slate-500">Parcelas</p><p className="font-semibold">{plan.installmentsCount} × {money.format(plan.installmentAmount)}{plan.residualLastAmount != null ? ` (última ${money.format(plan.residualLastAmount)})` : ''}</p></div>
                <div className="rounded border border-slate-200 p-2"><p className="text-slate-500">Saldo</p><p className="font-semibold">{money.format(plan.totals.balanceDue)}</p></div>
              </div>
              <p className="rounded-md border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs text-indigo-900">
                1ª parcela: {brDate(plan.oldFirstDueDate)} → <strong>{brDate(plan.newFirstDueDate)}</strong> · Última parcela:{' '}
                {brDate(plan.oldLastDueDate)} → <strong>{brDate(plan.newLastDueDate)}</strong>
              </p>
              {plan.preserved.length > 0 ? (
                <p className="text-xs text-slate-700">
                  Preservados sem alteração:{' '}
                  {plan.preserved.map((p) => `${p.kind === 'ENTRY' ? 'entrada' : p.kind === 'SIGNAL' ? 'sinal' : 'lançamento'} de ${money.format(p.amount)} (venc. ${brDate(p.due_date)}${p.paid ? ', paga' : ''})`).join('; ')}.
                </p>
              ) : null}
              <div className="max-h-64 overflow-y-auto rounded border border-slate-200">
                <table className="w-full text-xs">
                  <thead className="sticky top-0 bg-slate-100">
                    <tr><th className="px-2 py-1 text-left">Parcela</th><th className="px-2 py-1 text-right">Valor</th><th className="px-2 py-1 text-left">Vencimento anterior</th><th className="px-2 py-1 text-left">Novo vencimento</th></tr>
                  </thead>
                  <tbody>
                    {plan.updates.map((u) => (
                      <tr key={u.id} className="border-t border-slate-100">
                        <td className="px-2 py-0.5">{u.installment_number}</td>
                        <td className="px-2 py-0.5 text-right">{money.format(u.amount)}</td>
                        <td className="px-2 py-0.5">{brDate(u.old_due_date)}</td>
                        <td className="px-2 py-0.5 font-semibold">{brDate(u.new_due_date)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="text-xs text-slate-600">
                Signatários: {plan.signers.map((s) => s.name).join(', ')}.
              </p>
              <label className="flex items-start gap-2 text-xs">
                <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} className="mt-0.5" />
                <span>Conferi o novo cronograma. Entendo que nada muda no financeiro antes de todas as assinaturas.</span>
              </label>
            </div>
          ) : null}

          {error ? <p className="rounded-md border border-red-200 bg-red-50 px-2 py-1.5 text-xs text-red-800">{error}</p> : null}
        </div>
        <div className="flex justify-end gap-2 border-t px-5 py-3">
          <button type="button" onClick={onClose} className="rounded-md border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50">
            Fechar
          </button>
          <button
            type="button"
            disabled={!plan || !confirmed || Boolean(busy)}
            onClick={() => void create()}
            className="inline-flex items-center gap-1 rounded-md bg-indigo-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-800 disabled:bg-slate-300"
            data-testid="due-date-amendment-create"
          >
            {busy === 'create' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileText className="w-3.5 h-3.5" />}
            Gerar termo aditivo
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document === 'undefined') return content;
  return createPortal(content, document.body);
}
