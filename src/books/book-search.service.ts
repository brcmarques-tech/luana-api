import { Injectable, Logger } from '@nestjs/common';

// livro como vem da busca (ainda sem id no catálogo)
export interface FoundBook {
  title: string;
  subtitle: string | null;
  authors: string[];
  coverUrl: string | null;
  pages: number | null;
  isbn13: string | null;
  publisher: string | null;
  year: number | null;
  description: string | null;
  language: string | null;
  openLibraryKey: string | null;
  googleId: string | null;
}

const TIMEOUT_MS = 4000;
const CACHE_TTL = 60 * 60 * 1000;
const CACHE_TTL_PARCIAL = 5 * 60 * 1000; // uma das fontes falhou: guarda pouco
const CACHE_MAX = 300;

// ===== normalização =====

export const fold = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

// as APIs às vezes repetem o autor ("Itamar Vieira Junior" duas vezes)
const uniqAuthors = (list: string[]) => {
  const seen = new Set<string>();
  return list.filter((a) => {
    const k = fold(a);
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
};

// título só em japonês/cirílico/emoji some no fold: aí o match_key não serve pra juntar
// (senão "ノルウェイの森" e "Мастер и Маргарита" do mesmo autor-vazio viram o mesmo livro)
export const hasTitleKey = (title: string) => fold(title ?? '') !== '';

// sinopse do Google vem com HTML (<p>, <br>, <b>...): vira texto puro
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
export const plainText = (s: string) =>
  s
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*(p|div|li|h[1-6])\s*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z]+|#39);/gi, (m, e: string) => {
      const low = e.toLowerCase();
      if (ENTITIES[low] !== undefined) return ENTITIES[low];
      const code = low.startsWith('#x') ? parseInt(low.slice(2), 16) : low.startsWith('#') ? parseInt(low.slice(1), 10) : NaN;
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    })
    .replace(/\u0000/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

// título + sobrenome do 1º autor: "dom casmurro|assis"
export const matchKeyOf = (title: string, authors: string[]) => {
  const author = fold(authors?.[0] ?? '').split(' ').pop() ?? '';
  return `${fold(title).slice(0, 300)}|${author.slice(0, 38)}`;
};

const isbn10to13 = (isbn10: string) => {
  const core = `978${isbn10.slice(0, 9)}`;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(core[i]) * (i % 2 ? 3 : 1);
  return core + ((10 - (sum % 10)) % 10);
};

// ISBN puro (com ou sem traço) → 13 dígitos; senão null
export const asIsbn13 = (raw: string): string | null => {
  const s = String(raw ?? '').replace(/[\s-]/g, '').toUpperCase();
  if (/^97[89]\d{10}$/.test(s)) return s;
  if (/^\d{9}[\dX]$/.test(s)) return isbn10to13(s);
  return null;
};

const LANGS: Record<string, string> = { por: 'pt', eng: 'en', spa: 'es', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', ita: 'it', jpn: 'ja', rus: 'ru' };
const normLang = (l: string | undefined | null) => {
  if (!l) return null;
  const s = l.toLowerCase();
  return LANGS[s] ?? s.split('-')[0].slice(0, 10);
};

const cut = (s: unknown, max: number): string | null => {
  if (typeof s !== 'string') return null;
  const t = s.replace(/\u0000/g, '').trim();
  return t ? t.slice(0, max) : null;
};

// ISBN brasileiro (978-85 / 978-65) primeiro, depois qualquer 13
const pickIsbn = (list: string[] | undefined) => {
  const all = (list ?? []).map(asIsbn13).filter(Boolean) as string[];
  return all.find((i) => /^978(85|65)/.test(i)) ?? all[0] ?? null;
};

async function fetchJson(url: string): Promise<any> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'nos-app/1.0 (livros do casal)' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

@Injectable()
export class BookSearchService {
  private readonly log = new Logger('BookSearch');
  private readonly cache = new Map<string, { at: number; ttl: number; results: FoundBook[] }>();
  // mesma busca chegando junto = uma ida só às APIs
  private readonly inflight = new Map<string, Promise<FoundBook[]>>();
  private googlePausedUntil = 0;

  async search(q: string, limit: number): Promise<{ results: FoundBook[]; cached: boolean }> {
    const key = `${fold(q)}|${limit}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < hit.ttl) return { results: hit.results, cached: true };

    let p = this.inflight.get(key);
    if (!p) {
      p = this.fetchAll(q, limit, key).finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    return { results: await p, cached: false };
  }

  private async fetchAll(q: string, limit: number, key: string) {
    const isbn = asIsbn13(q);
    const [g, ol] = await Promise.allSettled([this.google(q, isbn, limit), this.openLibrary(q, isbn, limit)]);
    if (g.status === 'rejected') this.log.warn(`Google Books falhou: ${g.reason?.message ?? g.reason}`);
    if (ol.status === 'rejected') this.log.warn(`Open Library falhou: ${ol.reason?.message ?? ol.reason}`);
    if (g.status === 'rejected' && ol.status === 'rejected') {
      throw new Error('Não consegui buscar livros agora (Open Library e Google Books não responderam). Tente de novo.');
    }

    const results = this.merge(g.status === 'fulfilled' ? g.value : [], ol.status === 'fulfilled' ? ol.value : [], isbn).slice(0, limit);
    const ttl = g.status === 'fulfilled' && ol.status === 'fulfilled' ? CACHE_TTL : CACHE_TTL_PARCIAL;
    if (this.cache.size >= CACHE_MAX) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(key, { at: Date.now(), ttl, results });
    return results;
  }

  // ===== fontes =====

  private async google(q: string, isbn: string | null, limit: number): Promise<FoundBook[]> {
    const params = new URLSearchParams({
      q: isbn ? `isbn:${isbn}` : q,
      maxResults: String(Math.min(limit, 40)),
      printType: 'books',
      // só os campos usados: resposta bem menor
      fields: 'items(id,volumeInfo(title,subtitle,authors,publisher,publishedDate,description,industryIdentifiers,pageCount,imageLinks/thumbnail,language))',
    });
    if (process.env.GOOGLE_BOOKS_KEY) params.set('key', process.env.GOOGLE_BOOKS_KEY);
    // estourou a cota (sem chave acontece fácil): nem tenta por 10 min
    if (Date.now() < this.googlePausedUntil) throw new Error('em pausa por cota (429)');
    let data: any;
    try {
      data = await fetchJson(`https://www.googleapis.com/books/v1/volumes?${params}`);
    } catch (e) {
      if (/HTTP 429/.test((e as Error).message)) this.googlePausedUntil = Date.now() + 10 * 60_000;
      throw e;
    }
    return (data?.items ?? [])
      .map((it: any): FoundBook | null => {
        const v = it.volumeInfo ?? {};
        const title = cut(v.title, 300);
        if (!title) return null;
        const ids: any[] = v.industryIdentifiers ?? [];
        const isbn13 =
          asIsbn13(ids.find((x) => x.type === 'ISBN_13')?.identifier ?? '') ?? asIsbn13(ids.find((x) => x.type === 'ISBN_10')?.identifier ?? '');
        let cover: string | null = v.imageLinks?.thumbnail ?? null;
        if (cover) cover = cover.replace(/^http:/, 'https:').replace('zoom=1', 'zoom=2').replace('&edge=curl', '');
        const year = parseInt(String(v.publishedDate ?? '').slice(0, 4), 10);
        return {
          title,
          subtitle: cut(v.subtitle, 300),
          authors: uniqAuthors((v.authors ?? []).map((a: string) => cut(a, 120))).slice(0, 10),
          coverUrl: cover && cover.length <= 500 ? cover : null,
          pages: v.pageCount > 0 ? v.pageCount : null,
          isbn13,
          publisher: cut(v.publisher, 200),
          year: Number.isFinite(year) ? year : null,
          description: typeof v.description === 'string' ? cut(plainText(v.description), 5000) : null,
          language: normLang(v.language),
          openLibraryKey: null,
          googleId: cut(it.id, 40),
        };
      })
      .filter(Boolean);
  }

  private async openLibrary(q: string, isbn: string | null, limit: number): Promise<FoundBook[]> {
    const params = new URLSearchParams({
      limit: String(Math.min(limit, 40)),
      // editions = a edição que melhor casa com a busca (com lang=pt, a em português)
      fields:
        'key,title,subtitle,author_name,cover_i,number_of_pages_median,isbn,publisher,first_publish_year,language,' +
        'editions,editions.title,editions.language,editions.cover_i,editions.isbn,editions.publisher',
      lang: 'pt',
    });
    if (isbn) params.set('isbn', isbn);
    else params.set('q', q);
    const data = await fetchJson(`https://openlibrary.org/search.json?${params}`);
    return (data?.docs ?? [])
      .map((d: any): FoundBook | null => {
        const title = cut(d.title, 300);
        if (!title) return null;
        // o language da obra lista todas as edições: o idioma certo é o da edição achada
        const ed = d.editions?.docs?.[0];
        const edLangs: string[] = ed?.language ?? [];
        const langs: string[] = d.language ?? [];
        const pt = edLangs.includes('por');
        const cover = ed?.cover_i ?? d.cover_i;
        return {
          title: (pt && cut(ed.title, 300)) || title,
          subtitle: pt ? null : cut(d.subtitle, 300),
          authors: uniqAuthors((d.author_name ?? []).map((a: string) => cut(a, 120))).slice(0, 10),
          coverUrl: cover ? `https://covers.openlibrary.org/b/id/${cover}-L.jpg` : null,
          pages: d.number_of_pages_median > 0 ? d.number_of_pages_median : null,
          // busca por ISBN: o que foi pedido é o certo
          isbn13: isbn ?? pickIsbn(ed?.isbn) ?? pickIsbn(d.isbn),
          publisher: cut(ed?.publisher?.[0] ?? d.publisher?.[0], 200),
          year: Number.isFinite(d.first_publish_year) ? d.first_publish_year : null,
          description: null,
          language: edLangs.length ? normLang(edLangs[0]) : langs.length === 1 ? normLang(langs[0]) : null,
          openLibraryKey: cut(d.key, 40),
          googleId: null,
        };
      })
      .filter(Boolean);
  }

  // ===== junta, tira duplicado e ordena =====

  private merge(google: FoundBook[], ol: FoundBook[], isbn: string | null): FoundBook[] {
    // intercala as duas fontes para não esconder nenhuma
    const mixed: FoundBook[] = [];
    for (let i = 0; i < Math.max(google.length, ol.length); i++) {
      if (google[i]) mixed.push(google[i]);
      if (ol[i]) mixed.push(ol[i]);
    }

    const out: { b: FoundBook; rank: number }[] = [];
    const byIsbn = new Map<string, FoundBook>();
    const byKey = new Map<string, FoundBook>();
    mixed.forEach((b, i) => {
      const mk = hasTitleKey(b.title) ? matchKeyOf(b.title, b.authors) : null;
      const dup = (b.isbn13 && byIsbn.get(b.isbn13)) || (mk && byKey.get(mk));
      if (dup) {
        // completa o que faltava no primeiro com o duplicado
        for (const f of Object.keys(b) as (keyof FoundBook)[]) {
          const cur = dup[f];
          if (cur == null || (Array.isArray(cur) && !cur.length)) (dup as any)[f] = b[f];
        }
        if (b.isbn13 && !byIsbn.has(b.isbn13)) byIsbn.set(b.isbn13, dup);
        return;
      }
      if (b.isbn13) byIsbn.set(b.isbn13, b);
      if (mk) byKey.set(mk, b);
      out.push({ b, rank: i });
    });

    // português e com capa sobem um pouco, sem atropelar a relevância
    const score = ({ b, rank }: { b: FoundBook; rank: number }) =>
      rank + (b.language === 'pt' ? 0 : 6) + (b.coverUrl ? 0 : 4) + (isbn && b.isbn13 === isbn ? -100 : 0);
    return out.sort((a, b) => score(a) - score(b)).map((x) => x.b);
  }
}
