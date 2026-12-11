import { BadRequestException } from '@nestjs/common';
import { semNulo } from '../chat/texto';

export const TITULO_MAX = 120;
export const TEXTO_MAX = 4000;
export const FOTOS_POR_ITEM = 300;

export const bad = (m: string) => new BadRequestException(m);

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const uuidOk = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);

export const tem = (body: any, campo: string) => body != null && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, campo);

// texto limpo (sem \u0000, sem espaço nas pontas) ou null; passa do limite = 400
export function texto(v: unknown, campo: string, max: number, obrigatorio = false): string | null {
  if (v == null || v === '') {
    if (obrigatorio) throw bad(`${campo} é obrigatório`);
    return null;
  }
  if (typeof v !== 'string') throw bad(`${campo} precisa ser texto`);
  const s = semNulo(v).trim();
  if (!s) {
    if (obrigatorio) throw bad(`${campo} é obrigatório`);
    return null;
  }
  if (s.length > max) throw bad(`${campo} passa de ${max} caracteres`);
  return s;
}

export const emoji = (v: unknown) => texto(v, 'emoji', 16);

// lista de ids de foto: uuids, sem repetir, na ordem dada
export function idsDeFotos(v: unknown): string[] {
  if (v == null) return [];
  if (!Array.isArray(v)) throw bad('photoIds precisa ser uma lista');
  if (v.length > FOTOS_POR_ITEM) throw bad(`No máximo ${FOTOS_POR_ITEM} fotos`);
  const out: string[] = [];
  for (const id of v) {
    if (!uuidOk(id)) throw bad('photoIds tem id inválido');
    const low = id.toLowerCase();
    if (!out.includes(low)) out.push(low);
  }
  return out;
}

// data/hora ISO (opcional)
export function dataIso(v: unknown, campo: string): Date | null {
  if (v == null || v === '') return null;
  const d = new Date(String(v));
  const y = d.getUTCFullYear();
  if (Number.isNaN(d.getTime()) || y < 1900 || y > 2200) throw bad(`${campo} inválido (use data ISO)`);
  return d;
}

// "abre em": daqui a pelo menos 5 min (CARTAS_ABRE_MIN_S só para teste local) e no máximo 30 anos
const ABRE_MAX_MS = 30 * 365.25 * 864e5;
export function abreEm(v: unknown, agora = new Date()): Date | null {
  const d = dataIso(v, 'opensAt');
  if (!d) return null;
  const env = process.env.CARTAS_ABRE_MIN_S;
  const minS = env && Number(env) >= 0 ? Number(env) : 300;
  const ms = d.getTime() - agora.getTime();
  const n = Math.max(1, Math.round(minS / 60));
  if (ms < minS * 1000) throw bad(`A hora de abrir precisa ser daqui a pelo menos ${n} ${n === 1 ? 'minuto' : 'minutos'}`);
  if (ms > ABRE_MAX_MS) throw bad('A hora de abrir passa de 30 anos');
  return d;
}

const MES_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
export function mes(v: unknown): string {
  if (typeof v !== 'string' || !MES_RE.test(v)) throw bad("month inválido (use 'YYYY-MM')");
  const y = Number(v.slice(0, 4));
  if (y < 1900 || y > 2200) throw bad('month fora da faixa');
  return v;
}

const diasNoMes = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();

export function dia(v: unknown, month: string): number | null {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > diasNoMes(month)) throw bad('day inválido para esse mês');
  return n;
}

// 'YYYY-MM-DD' que existe no calendário
export function diaIso(v: unknown, campo = 'date'): string {
  const m = typeof v === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(v) : null;
  if (!m) throw bad(`${campo} inválida (use 'YYYY-MM-DD')`);
  const y = Number(m[1]);
  const month = `${m[1]}-${m[2]}`;
  if (y < 1900 || y > 2200 || !MES_RE.test(month) || Number(m[3]) < 1 || Number(m[3]) > diasNoMes(month)) throw bad(`${campo} inválida`);
  return v as string;
}

const fmtSP = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });
// mês e dia no horário de Brasília (o servidor roda em UTC)
export function mesDiaSP(d: Date) {
  const p = Object.fromEntries(fmtSP.formatToParts(d).map((x) => [x.type, x.value]));
  return { month: `${p.year}-${p.month}`, day: Number(p.day) };
}

export const isUniqueViolation = (e: any) => e?.code === '23505' || e?.driverError?.code === '23505';
