import { Injectable, Logger } from '@nestjs/common';

// Busca de filmes e séries em fontes ABERTAS, sem chave e sem custo:
//  - filmes: Wikipedia em português (busca + capa + descrição curta numa chamada só)
//  - séries: TVmaze (capa e ano) + Wikipedia em português (títulos brasileiros, novelas, minisséries)
// Feita aqui no servidor (sem depender de CORS), com cache em memória, timeout e pedidos iguais juntados.

export interface Achado {
  fonte: 'wiki' | 'tvmaze';
  fonteId: string;
  tipo: 'filme' | 'serie';
  titulo: string;
  ano: number | null;
  capa: string | null;
  sinopse: string | null;
}

const UA = 'NosApp/1.0 (app pessoal de casal; sem fins comerciais)';
const TIMEOUT_MS = 6000;
const CACHE_TTL = 24 * 3600_000;
const CACHE_MAX = 600;

// hosts de capa aceitos (o front só mostra estes; o resto vira null)
export const CAPA_HOSTS = ['upload.wikimedia.org', 'thumb.wikimedia.org', 'static.tvmaze.com'];
export function capaOk(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 500) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && CAPA_HOSTS.includes(u.hostname) ? u.toString() : null;
  } catch {
    return null;
  }
}

const semTags = (s: unknown) =>
  typeof s === 'string'
    ? s.replace(/<[^>]*>/g, '').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim()
    : '';
const corta = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);
const anoDe = (s: unknown) => {
  const m = typeof s === 'string' ? /\b(18[89]\d|19\d\d|20\d\d)\b/.exec(s) : null;
  return m ? Number(m[1]) : null;
};
// "Titanic (filme de 1997)" → "Titanic"
const limpaTitulo = (t: string) => t.replace(/\s*\((filme|série|minissérie|telenovela|desenho|animação)[^)]*\)\s*$/i, '').trim();

const FILME_RE = /\bfilme\b|\blonga-metragem\b|\bcurta-metragem\b/i;
const SERIE_RE = /\bs[ée]rie\b|\bminiss[ée]rie\b|\btelenovela\b|\bnovela\b|\bsitcom\b|\banime\b|\bprograma de televis/i;
const NAO_RE = /\blista\b|desambigua|\bpersonagem\b|\btrilha sonora\b|\bálbum\b|\bcanção\b|\bepis[óo]dio\b|\btemporada\b/i;

@Injectable()
export class ListasBuscaService {
  private readonly log = new Logger('ListasBusca');
  private readonly cache = new Map<string, { at: number; v: any }>();
  private readonly voando = new Map<string, Promise<any>>();

  // GET com timeout, cache (inclusive de "não achou") e pedidos iguais juntados
  private async pegar(url: string): Promise<any> {
    const hit = this.cache.get(url);
    if (hit && Date.now() - hit.at < CACHE_TTL) return hit.v;
    const ja = this.voando.get(url);
    if (ja) return ja;
    const p = (async () => {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
      try {
        const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: ctl.signal });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const v = await r.json();
        if (this.cache.size >= CACHE_MAX) this.cache.delete(this.cache.keys().next().value);
        this.cache.set(url, { at: Date.now(), v });
        return v;
      } finally {
        clearTimeout(t);
      }
    })();
    this.voando.set(url, p);
    try {
      return await p;
    } finally {
      this.voando.delete(url);
    }
  }

  private async wiki(q: string, tipo: 'filme' | 'serie'): Promise<Achado[]> {
    const termo = tipo === 'filme' ? `${q} filme` : `${q} série`;
    const url =
      'https://pt.wikipedia.org/w/api.php?action=query&format=json&formatversion=2&generator=search&gsrlimit=15' +
      '&prop=pageimages|description|extracts&piprop=thumbnail&pithumbsize=342&exintro=1&explaintext=1&exsentences=2&exlimit=15' +
      '&gsrsearch=' + encodeURIComponent(termo);
    const j = await this.pegar(url);
    const pages: any[] = (j?.query?.pages ?? []).slice().sort((a: any, b: any) => (a.index ?? 0) - (b.index ?? 0));
    const re = tipo === 'filme' ? FILME_RE : SERIE_RE;
    const out: Achado[] = [];
    for (const p of pages) {
      const desc = semTags(p.description);
      const titulo = String(p.title ?? '');
      const pareceTitulo = tipo === 'filme' ? /\(filme/i.test(titulo) : /\((s[ée]rie|miniss[ée]rie|telenovela)/i.test(titulo);
      if (!(re.test(desc) || pareceTitulo) || NAO_RE.test(desc) || /^lista d/i.test(titulo)) continue;
      out.push({
        fonte: 'wiki',
        fonteId: String(p.pageid),
        tipo,
        titulo: corta(limpaTitulo(titulo), 120),
        ano: anoDe(desc) ?? anoDe(titulo),
        capa: capaOk(p.thumbnail?.source?.replace(/\?.*$/, '')),
        sinopse: corta(semTags(p.extract) || desc, 600) || null,
      });
    }
    return out;
  }

  private async tvmaze(q: string): Promise<Achado[]> {
    const j = await this.pegar('https://api.tvmaze.com/search/shows?q=' + encodeURIComponent(q));
    return (Array.isArray(j) ? j : []).slice(0, 10).map((x: any) => {
      const s = x.show ?? {};
      return {
        fonte: 'tvmaze' as const,
        fonteId: String(s.id),
        tipo: 'serie' as const,
        titulo: corta(String(s.name ?? ''), 120),
        ano: anoDe(s.premiered),
        capa: capaOk(s.image?.medium?.replace(/^http:/, 'https:')),
        sinopse: corta(semTags(s.summary), 600) || null,
      };
    });
  }

  /** filmes: Wikipedia · séries: TVmaze primeiro, depois Wikipedia (sem repetir título+ano). Fonte que falhar é pulada. */
  async buscar(q: string, tipo: 'filme' | 'serie'): Promise<{ resultados: Achado[]; falhou: boolean }> {
    const fontes = tipo === 'filme' ? [this.wiki(q, 'filme')] : [this.tvmaze(q), this.wiki(q, 'serie')];
    const rs = await Promise.allSettled(fontes);
    const vistos = new Set<string>();
    const resultados: Achado[] = [];
    let falhas = 0;
    for (const r of rs) {
      if (r.status === 'rejected') {
        falhas++;
        this.log.warn(`fonte falhou: ${(r.reason as Error)?.message}`);
        continue;
      }
      for (const a of r.value) {
        const k = `${a.titulo.toLowerCase()}|${a.ano ?? ''}`;
        if (!a.titulo || vistos.has(k)) continue;
        vistos.add(k);
        resultados.push(a);
      }
    }
    // quem tem a busca inteira no título vem primeiro (ex.: "round 6" acha Squid Game pela Wikipedia antes de um título aleatório do TVmaze)
    const norm = (x: string) => x.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const nq = norm(q);
    const ordem = (a: Achado) => (norm(a.titulo).includes(nq) ? 0 : a.fonte === 'wiki' ? 1 : 2);
    resultados.sort((a, b) => ordem(a) - ordem(b));
    return { resultados: resultados.slice(0, 12), falhou: falhas === rs.length };
  }

  /** temporadas de uma série do TVmaze: [{ numero, episodios }] */
  async temporadas(tvmazeId: number): Promise<{ numero: number; episodios: number | null }[]> {
    const j = await this.pegar(`https://api.tvmaze.com/shows/${tvmazeId}/seasons`);
    return (Array.isArray(j) ? j : [])
      .filter((s: any) => Number.isInteger(s?.number) && s.number > 0)
      .map((s: any) => ({ numero: s.number, episodios: Number.isInteger(s.episodeOrder) ? s.episodeOrder : null }));
  }
}
