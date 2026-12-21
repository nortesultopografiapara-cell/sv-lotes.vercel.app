/**
 * Nova versão a partir do conteúdo congelado do contrato assinado.
 *
 * Usada quando o cadastro (cliente, quadra, empreendimento ou modelo) mudou
 * depois da assinatura: o motor atual é executado duas vezes, com o cronograma
 * antigo e com o novo. Os trechos que diferem entre as duas execuções são
 * exatamente os vencimentos do plano; só esses trechos são trocados no HTML do
 * contrato assinado. Nenhum dado cadastral novo entra na nova versão.
 */

import {
  buildSide,
  compareRevisionContractHtml,
  diffLines,
  maskAllowedDates,
} from '@/lib/saleContractRevision/compare';
import type { ContractRevisionComparison, ContractRevisionPlan } from '@/lib/saleContractRevision/types';

export type FrozenRevisionResult =
  | { ok: true; html: string; replacedSegments: number; comparison: ContractRevisionComparison }
  | { ok: false; reason: FrozenRevisionFailure; detail?: string };

export type FrozenRevisionFailure =
  | 'ENGINE_SHAPE_CHANGED'
  | 'ENGINE_NON_DATE_DIFFERENCE'
  | 'NO_DUE_DATE_SEGMENT'
  | 'SEGMENT_NOT_FOUND_IN_SIGNED'
  | 'RESULT_NOT_DUE_DATE_ONLY';

export const FROZEN_REVISION_FAILURE_MESSAGES: Record<FrozenRevisionFailure, string> = {
  ENGINE_SHAPE_CHANGED:
    'O modelo atual gera a cláusula de pagamento com estrutura diferente para o novo cronograma.',
  ENGINE_NON_DATE_DIFFERENCE:
    'O modelo atual altera, junto com os vencimentos, trechos que não são datas do plano.',
  NO_DUE_DATE_SEGMENT: 'O modelo atual não apresenta os vencimentos do plano no texto do contrato.',
  SEGMENT_NOT_FOUND_IN_SIGNED:
    'O trecho com os vencimentos não foi localizado de forma idêntica no contrato assinado.',
  RESULT_NOT_DUE_DATE_ONLY:
    'A versão derivada do contrato assinado não difere dele somente nas datas de vencimento.',
};

function splitHtml(html: string): string[] {
  return String(html || '').split(/(<[^>]*>)/);
}

export function deriveFrozenRevisionHtml(input: {
  sourceHtml: string;
  engineOldHtml: string;
  engineNewHtml: string;
  plan: Pick<ContractRevisionPlan, 'updates'>;
}): FrozenRevisionResult {
  const oldPieces = splitHtml(input.engineOldHtml);
  const newPieces = splitHtml(input.engineNewHtml);
  if (oldPieces.length !== newPieces.length) {
    return { ok: false, reason: 'ENGINE_SHAPE_CHANGED' };
  }

  const oldSide = buildSide(input.plan.updates.map((u) => u.old_due_date));
  const newSide = buildSide(input.plan.updates.map((u) => u.new_due_date));
  const changed: number[] = [];
  for (let i = 0; i < oldPieces.length; i += 1) {
    if (oldPieces[i] === newPieces[i]) continue;
    if (maskAllowedDates(oldPieces[i], oldSide) !== maskAllowedDates(newPieces[i], newSide)) {
      return {
        ok: false,
        reason: 'ENGINE_NON_DATE_DIFFERENCE',
        detail: `${oldPieces[i].slice(0, 160)} → ${newPieces[i].slice(0, 160)}`,
      };
    }
    changed.push(i);
  }
  if (changed.length === 0) return { ok: false, reason: 'NO_DUE_DATE_SEGMENT' };

  const sourcePieces = splitHtml(input.sourceHtml);
  const ops = diffLines(oldPieces, sourcePieces);
  const sourceIndexByOld = new Map<number, number>();
  let ia = 0;
  let is = 0;
  for (const op of ops) {
    if (op.type === 'same') {
      sourceIndexByOld.set(ia, is);
      ia += 1;
      is += 1;
    } else if (op.type === 'del') {
      ia += 1;
    } else {
      is += 1;
    }
  }

  const result = [...sourcePieces];
  for (const i of changed) {
    const target = sourceIndexByOld.get(i);
    if (target === undefined || sourcePieces[target] !== oldPieces[i]) {
      return {
        ok: false,
        reason: 'SEGMENT_NOT_FOUND_IN_SIGNED',
        detail: oldPieces[i].replace(/\s+/g, ' ').trim().slice(0, 200),
      };
    }
    result[target] = newPieces[i];
  }

  const html = result.join('');
  const comparison = compareRevisionContractHtml({
    sourceHtml: input.sourceHtml,
    candidateHtml: html,
    plan: input.plan,
  });
  if (!comparison.onlyDueDatesChanged || comparison.changedLines === 0) {
    return { ok: false, reason: 'RESULT_NOT_DUE_DATE_ONLY' };
  }
  return { ok: true, html, replacedSegments: changed.length, comparison };
}
