// datas no horário de Brasília (o servidor roda em UTC)
export const TZ = 'America/Sao_Paulo';

const fmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  hourCycle: 'h23',
});

export function agoraSP(d = new Date()) {
  const p = Object.fromEntries(fmt.formatToParts(d).map((x) => [x.type, x.value]));
  return { dia: `${p.year}-${p.month}-${p.day}`, hora: Number(p.hour) };
}

export const hojeSP = (d = new Date()) => agoraSP(d).dia;

export const diasNoMes = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

const DIA_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
// 'YYYY-MM-DD' que existe no calendário, ou null
export function diaValido(v: unknown): string | null {
  const m = typeof v === 'string' ? DIA_RE.exec(v) : null;
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 2000 || y > 2200 || mo < 1 || mo > 12 || d < 1 || d > diasNoMes(y, mo)) return null;
  return v as string;
}

const p2 = (n: number) => String(n).padStart(2, '0');

// soma dias numa data 'YYYY-MM-DD'
export function somaDias(dia: string, n: number) {
  const [y, m, d] = dia.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${p2(t.getUTCMonth() + 1)}-${p2(t.getUTCDate())}`;
}

// o mesmo dia k meses antes (null se o mês não tem esse dia: 31/04 não existe)
export function mesmoDiaAntes(dia: string, k: number) {
  const [y, m, d] = dia.split('-').map(Number);
  const idx = y * 12 + (m - 1) - k;
  const yy = Math.floor(idx / 12);
  const mm = (idx % 12) + 1;
  if (d > diasNoMes(yy, mm)) return null;
  return `${yy}-${p2(mm)}-${p2(d)}`;
}

// "há 1 mês", "há 6 meses", "há 1 ano", "há 1 ano e 2 meses"
export function rotuloMeses(k: number) {
  const anos = Math.floor(k / 12);
  const meses = k % 12;
  const a = anos ? `${anos} ${anos === 1 ? 'ano' : 'anos'}` : '';
  const m = meses ? `${meses} ${meses === 1 ? 'mês' : 'meses'}` : '';
  return 'há ' + [a, m].filter(Boolean).join(' e ');
}
