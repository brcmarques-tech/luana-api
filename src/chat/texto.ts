// o Postgres recusa \u0000 em text/varchar/jsonb: tira antes de gravar
export const semNulo = (s: string) => s.replace(/\u0000/g, '');

// as únicas reações aceitas (chat e livros)
export const REACOES = ['❤️', '😂', '😮', '😢', '🙏', '👍', '🔥', '👏'];
export const reacaoValida = (e: unknown): e is string => typeof e === 'string' && REACOES.includes(e);

// inteiro dentro da faixa, senão null (coluna int estoura com valor absurdo)
export const intNaFaixa = (v: unknown, min: number, max: number) =>
  typeof v === 'number' && Number.isFinite(v) && Math.round(v) >= min && Math.round(v) <= max ? Math.round(v) : null;

export const numNaFaixa = (v: unknown, min: number, max: number) =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null;
