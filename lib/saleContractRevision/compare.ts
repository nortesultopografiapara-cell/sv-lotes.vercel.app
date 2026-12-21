/**
 * Comparação textual entre o contrato assinado e a nova versão regenerada.
 * A nova versão só é aceita quando todas as diferenças são datas de vencimento
 * do plano autorizado (datas antigas de um lado, novas do outro).
 */

import type { ContractRevisionComparison, ContractRevisionPlan } from '@/lib/saleContractRevision/types';

const MONTHS = [
  'janeiro',
  'fevereiro',
  'março',
  'abril',
  'maio',
  'junho',
  'julho',
  'agosto',
  'setembro',
  'outubro',
  'novembro',
  'dezembro',
];

const ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  ordm: 'º',
  ordf: 'ª',
  deg: '°',
  sect: '§',
  ccedil: 'ç',
  Ccedil: 'Ç',
  atilde: 'ã',
  otilde: 'õ',
  aacute: 'á',
  eacute: 'é',
  iacute: 'í',
  oacute: 'ó',
  uacute: 'ú',
  acirc: 'â',
  ecirc: 'ê',
  ocirc: 'ô',
  agrave: 'à',
  Atilde: 'Ã',
  Aacute: 'Á',
  Eacute: 'É',
  Iacute: 'Í',
  Oacute: 'Ó',
  Uacute: 'Ú',
  Acirc: 'Â',
  Ecirc: 'Ê',
  Ocirc: 'Ô',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : match;
    }
    return ENTITIES[code] ?? match;
  });
}

/** Texto visível do contrato, uma linha por bloco, com espaços normalizados. */
export function htmlToComparableLines(html: string): string[] {
  const text = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|table|section|article|header|footer|ul|ol|blockquote)>/gi, '\n')
    .replace(/<\/t[dh]>/gi, ' | ')
    .replace(/<[^>]+>/g, ' ');
  return decodeEntities(text)
    .split('\n')
    .map((line) => line.replace(/[\s\u00a0]+/g, ' ').replace(/(\s*\|\s*)+$/, '').trim())
    .filter((line) => line.length > 0 && !/^[|\s]+$/.test(line));
}

type DiffOp = { type: 'same' | 'del' | 'add'; line: string };

/** Diff por linha (LCS). Contratos têm poucas centenas de linhas. */
export function diffLines(a: string[], b: string[]): DiffOp[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const n = midA.length;
  const m = midB.length;
  const width = m + 1;
  const table = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        midA[i] === midB[j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  const ops: DiffOp[] = a.slice(0, start).map((line) => ({ type: 'same', line }));
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (midA[i] === midB[j]) {
      ops.push({ type: 'same', line: midA[i] });
      i += 1;
      j += 1;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      ops.push({ type: 'del', line: midA[i] });
      i += 1;
    } else {
      ops.push({ type: 'add', line: midB[j] });
      j += 1;
    }
  }
  for (; i < n; i += 1) ops.push({ type: 'del', line: midA[i] });
  for (; j < m; j += 1) ops.push({ type: 'add', line: midB[j] });
  for (const line of a.slice(endA)) ops.push({ type: 'same', line });
  return ops;
}

function dateForms(iso: string): string[] {
  const [y, mo, d] = iso.split('-');
  const month = MONTHS[Number(mo) - 1];
  const day = String(Number(d));
  return [
    `${d}/${mo}/${y}`,
    iso,
    `${d} de ${month} de ${y}`,
    `${day} de ${month} de ${y}`,
    `${d}º de ${month} de ${y}`,
    `${day}º de ${month} de ${y}`,
    `${month} de ${y}`,
    `${month}/${y}`,
    `${mo}/${y}`,
  ];
}

const MONTH_ALT = MONTHS.join('|');
const DATE_TOKEN = new RegExp(
  [
    '\\b\\d{1,2}º? de (?:' + MONTH_ALT + ') de \\d{4}\\b',
    '\\b(?:' + MONTH_ALT + ')(?: de |/)\\d{4}\\b',
    '\\b\\d{2}/\\d{2}/\\d{4}\\b',
    '\\b\\d{4}-\\d{2}-\\d{2}\\b',
    '\\b\\d{2}/\\d{4}\\b',
    '\\bdias? \\d{1,2}\\b',
  ].join('|'),
  'gi',
);

export type DateSide = { forms: Set<string>; days: Set<string> };

export function buildSide(dates: string[]): DateSide {
  const forms = new Set<string>();
  const days = new Set<string>();
  for (const iso of dates) {
    for (const form of dateForms(iso)) forms.add(form.toLowerCase());
    days.add(String(Number(iso.slice(8, 10))));
  }
  return { forms, days };
}

/**
 * Mascara datas de vencimento do plano. Datas fora do plano (entrada, data da
 * venda, etc.) ficam literais e precisam ser idênticas nos dois lados.
 */
export function maskAllowedDates(line: string, side: DateSide): string {
  return line.replace(DATE_TOKEN, (token) => {
    const lower = token.toLowerCase();
    const dayMatch = /^dias? (\d{1,2})$/.exec(lower);
    if (dayMatch) return side.days.has(String(Number(dayMatch[1]))) ? '⟨dia⟩' : token;
    return side.forms.has(lower) ? '⟨data⟩' : token;
  });
}

/**
 * Compara o texto do contrato assinado com o da nova versão.
 * Diferenças só são aceitas quando, removidas as datas antigas (de um lado) e
 * novas (do outro) do plano, as linhas ficam idênticas.
 */
export function compareRevisionContractHtml(input: {
  sourceHtml: string;
  candidateHtml: string;
  plan: Pick<ContractRevisionPlan, 'updates'>;
}): ContractRevisionComparison {
  const before = htmlToComparableLines(input.sourceHtml);
  const after = htmlToComparableLines(input.candidateHtml);
  const ops = diffLines(before, after);
  const oldSide = buildSide(input.plan.updates.map((u) => u.old_due_date));
  const newSide = buildSide(input.plan.updates.map((u) => u.new_due_date));

  const samples: ContractRevisionComparison['samples'] = [];
  let changedLines = 0;
  let onlyDueDatesChanged = true;
  let k = 0;
  while (k < ops.length) {
    if (ops[k].type === 'same') {
      k += 1;
      continue;
    }
    const dels: string[] = [];
    const adds: string[] = [];
    while (k < ops.length && ops[k].type !== 'same') {
      if (ops[k].type === 'del') dels.push(ops[k].line);
      else adds.push(ops[k].line);
      k += 1;
    }
    changedLines += Math.max(dels.length, adds.length);
    let hunkOk = dels.length === adds.length;
    if (hunkOk) {
      for (let x = 0; x < dels.length; x += 1) {
        if (maskAllowedDates(dels[x], oldSide) !== maskAllowedDates(adds[x], newSide)) {
          hunkOk = false;
          break;
        }
      }
    }
    if (!hunkOk) {
      onlyDueDatesChanged = false;
      if (samples.length < 8) {
        samples.push({
          before: dels.slice(0, 3).join('\n').slice(0, 400),
          after: adds.slice(0, 3).join('\n').slice(0, 400),
        });
      }
    }
  }

  return { changedLines, onlyDueDatesChanged, samples };
}
