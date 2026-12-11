import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ChatStorage } from '../chat/chat-storage';
import { TZ, mesmoDiaAntes, rotuloMeses } from './dia';

// até onde olhar para trás (o namoro começou em 06/2025; folga para fotos antigas)
const MAIS_ANTIGO = '2024-01-01';
const MESES_MAX = 120;
const FOTOS_POR_DIA = 9;
const FOTOS_POR_MOMENTO = 6;
// amostra da conversa: 2 primeiras, 2 últimas e até 2 "carinhosas" de cada dia
const PONTAS = 2;
const CARINHO = 2;
const CARINHO_RE = '(te amo|amo voc|amo tu|saudade|meu amor|amorzinho|meu bem|minha vida|linda|lindo|princesa|💛|❤|🥰|😍|😘|💕|💖)';
const TRECHO_MAX = 280;
// a mesma data é pedida pelos dois e pelo push: guarda um pouquinho
const CACHE_MS = 60_000;

export type Grupo = {
  dia: string;
  meses: number;
  rotulo: string;
  momentos: any[];
  fotos: any[];
  conversa: { total: number; amostra: any[] } | null;
  livros: any[];
  lugares: any[];
};

const rows = (r: any) => (Array.isArray(r?.[0]) ? r[0] : r) as any[];

@Injectable()
export class NesteDiaService {
  private readonly cache = new Map<string, { at: number; v: Promise<any> }>();

  constructor(
    private readonly db: DataSource,
    private readonly storage: ChatStorage,
  ) {}

  limparCache() {
    this.cache.clear();
  }

  // as datas "mesmo dia, k meses antes" (k = 1..), até MAIS_ANTIGO
  alvos(dia: string) {
    const out: { dia: string; meses: number }[] = [];
    for (let k = 1; k <= MESES_MAX; k++) {
      const d = mesmoDiaAntes(dia, k);
      if (d && d < MAIS_ANTIGO) break;
      if (d) out.push({ dia: d, meses: k });
    }
    return out;
  }

  buscar(dia: string) {
    const hit = this.cache.get(dia);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.v;
    const v = this.calcular(dia);
    v.catch(() => this.cache.delete(dia));
    if (this.cache.size > 60) this.cache.clear();
    this.cache.set(dia, { at: Date.now(), v });
    return v;
  }

  private fotoUrl(id: string) {
    return `${this.storage.publicApiUrl()}/nos/photos/${id}?k=`;
  }

  private async calcular(dia: string) {
    const alvos = this.alvos(dia);
    const dias = alvos.map((a) => a.dia);
    const grupos = new Map<string, Grupo>(
      alvos.map((a) => [a.dia, { dia: a.dia, meses: a.meses, rotulo: rotuloMeses(a.meses), momentos: [], fotos: [], conversa: null, livros: [], lugares: [] }]),
    );
    if (!dias.length) return { date: dia, grupos: [], aleatoria: await this.aleatoria(dia) };

    const diaDoMes = Number(dia.slice(8, 10));
    const meses = dias.map((d) => d.slice(0, 7));

    // uma consulta por fonte, todas em paralelo
    const [momentos, fotos, conversa, livros, lugares] = await Promise.all([
      this.db.query(
        `SELECT m.id, m.month, m.day, m.title, left(m.text, 600) AS text, m.created_by, m.place_id, ph.fotos
           FROM nos_moments m
           LEFT JOIN LATERAL (
             SELECT json_agg(json_build_object('id', p.id, 'thumb', p.thumb, 'width', p.width, 'height', p.height) ORDER BY u.o) AS fotos
               FROM unnest(m.photo_ids[1:${FOTOS_POR_MOMENTO}]) WITH ORDINALITY u(id, o) JOIN nos_photos p ON p.id = u.id
           ) ph ON true
          WHERE m.day = $1 AND m.month = ANY($2::text[])
          ORDER BY m.month DESC, m.created_at`,
        [diaDoMes, meses],
      ),
      this.db.query(
        `WITH dias AS (SELECT d AS dia, (d::timestamp AT TIME ZONE '${TZ}') AS ini FROM unnest($1::date[]) d)
         SELECT dia::text, id, thumb, width, height, created_by, quando FROM (
           SELECT dias.dia, p.id, p.thumb, p.width, p.height, p.created_by, COALESCE(p.taken_at, p.created_at) AS quando,
                  row_number() OVER (PARTITION BY dias.dia ORDER BY COALESCE(p.taken_at, p.created_at)) AS n
             FROM dias JOIN nos_photos p
               ON COALESCE(p.taken_at, p.created_at) >= dias.ini AND COALESCE(p.taken_at, p.created_at) < dias.ini + interval '1 day'
         ) x WHERE n <= ${FOTOS_POR_DIA} ORDER BY dia, quando`,
        [dias],
      ),
      // só texto (mídia do chat expira); created_at tem índice: uma janela por dia
      this.db.query(
        `WITH dias AS (SELECT d AS dia, (d::timestamp AT TIME ZONE '${TZ}') AS ini FROM unnest($1::date[]) d),
         m AS (
           SELECT dias.dia, c.id, c.author, c.text, c.created_at, (c.text ~* $2) AS carinho,
                  row_number() OVER (PARTITION BY dias.dia ORDER BY c.created_at) AS a,
                  row_number() OVER (PARTITION BY dias.dia ORDER BY c.created_at DESC) AS z,
                  row_number() OVER (PARTITION BY dias.dia ORDER BY (c.text ~* $2) DESC, length(c.text) DESC) AS k,
                  count(*) OVER (PARTITION BY dias.dia) AS total
             FROM dias JOIN chat_messages c ON c.created_at >= dias.ini AND c.created_at < dias.ini + interval '1 day'
            WHERE c.type = 'text' AND c.deleted_at IS NULL AND c.text IS NOT NULL AND btrim(c.text) <> ''
         )
         SELECT dia::text, id, author, left(text, ${TRECHO_MAX}) AS text, created_at, carinho, total::int AS total
           FROM m WHERE a <= ${PONTAS} OR z <= ${PONTAS} OR (carinho AND k <= ${CARINHO})
          ORDER BY dia, created_at`,
        [dias, CARINHO_RE],
      ),
      this.db.query(
        `SELECT b.id, b.title, b.authors, b.cover_url, e.user, e.rating,
                CASE WHEN e.status = 'lido' AND e.finished_at IS NOT NULL THEN (e.finished_at AT TIME ZONE '${TZ}')::date::text END AS fim,
                (SELECT array_agg(r->>'at') FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.read_dates) = 'array' THEN e.read_dates ELSE '[]'::jsonb END) r
                  WHERE r->>'at' = ANY($2::text[])) AS releituras
           FROM book_entries e JOIN books b ON b.id = e.book_id
          WHERE (e.status = 'lido' AND (e.finished_at AT TIME ZONE '${TZ}')::date = ANY($1::date[]))
             OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.read_dates) = 'array' THEN e.read_dates ELSE '[]'::jsonb END) r
                         WHERE r->>'at' = ANY($2::text[]))`,
        [dias, dias],
      ),
      this.db.query(
        `SELECT p.id, p.country, p.country_name, p.admin1_name, p.city, p.title, p.created_by,
                (p.created_at AT TIME ZONE '${TZ}')::date::text AS criado, (p.updated_at AT TIME ZONE '${TZ}')::date::text AS mexido,
                c.id AS capa_id, c.thumb AS capa_thumb
           FROM nos_places p LEFT JOIN nos_photos c ON c.id = COALESCE(p.cover_photo_id, p.photo_ids[1])
          WHERE (p.created_at AT TIME ZONE '${TZ}')::date = ANY($1::date[]) OR (p.updated_at AT TIME ZONE '${TZ}')::date = ANY($1::date[])`,
        [dias],
      ),
    ]);

    for (const m of rows(momentos)) {
      const g = grupos.get(`${m.month}-${String(m.day).padStart(2, '0')}`);
      if (!g) continue;
      g.momentos.push({
        id: m.id,
        title: m.title,
        text: m.text,
        createdBy: m.created_by,
        placeId: m.place_id,
        fotos: (m.fotos ?? []).map((f: any) => ({ ...f, url: this.fotoUrl(f.id) })),
      });
    }
    for (const f of rows(fotos)) {
      grupos.get(f.dia)?.fotos.push({
        id: f.id,
        thumb: f.thumb,
        width: f.width,
        height: f.height,
        createdBy: f.created_by,
        at: f.quando,
        url: this.fotoUrl(f.id),
      });
    }
    for (const c of rows(conversa)) {
      const g = grupos.get(c.dia);
      if (!g) continue;
      g.conversa ??= { total: c.total, amostra: [] };
      g.conversa.amostra.push({ id: c.id, author: c.author, text: c.text, at: c.created_at, carinho: !!c.carinho });
    }
    for (const b of rows(livros)) {
      const ds = new Set<string>([b.fim, ...(b.releituras ?? [])].filter((d) => d && grupos.has(d)));
      for (const d of ds) {
        grupos.get(d)!.livros.push({ id: b.id, title: b.title, authors: b.authors ?? [], coverUrl: b.cover_url, user: b.user, rating: b.rating });
      }
    }
    for (const p of rows(lugares)) {
      const nome = p.title || p.city || p.admin1_name || p.country_name;
      const base = { id: p.id, nome, country: p.country, createdBy: p.created_by, capa: p.capa_id ? { id: p.capa_id, thumb: p.capa_thumb, url: this.fotoUrl(p.capa_id) } : null };
      if (grupos.has(p.criado)) grupos.get(p.criado)!.lugares.push({ ...base, novo: true });
      if (p.mexido !== p.criado && grupos.has(p.mexido)) grupos.get(p.mexido)!.lugares.push({ ...base, novo: false });
    }

    const cheios = [...grupos.values()].filter(
      (g) => g.momentos.length || g.fotos.length || g.conversa || g.livros.length || g.lugares.length,
    );
    return { date: dia, grupos: cheios, aleatoria: cheios.length ? null : await this.aleatoria(dia) };
  }

  // nada nesse dia: um momento ou foto do passado, do dia do ano mais perto (sorteio no empate)
  private async aleatoria(dia: string) {
    const r = rows(
      await this.db.query(
        `WITH x AS (
           SELECT 'momento' AS tipo, m.id, m.title AS titulo, ((m.month || '-01')::date + (m.day - 1)) AS dia,
                  (SELECT p.thumb FROM nos_photos p WHERE p.id = m.photo_ids[1]) AS thumb, m.photo_ids[1] AS foto_id
             FROM nos_moments m WHERE m.day IS NOT NULL
           UNION ALL
           SELECT 'foto', p.id, NULL, (COALESCE(p.taken_at, p.created_at) AT TIME ZONE '${TZ}')::date, p.thumb, p.id
             FROM nos_photos p
         )
         SELECT tipo, id, titulo, dia::text AS dia, thumb, foto_id FROM x
          WHERE dia < $1::date
          ORDER BY LEAST(abs(extract(doy FROM dia) - extract(doy FROM $1::date)), 366 - abs(extract(doy FROM dia) - extract(doy FROM $1::date))), random()
          LIMIT 1`,
        [dia],
      ),
    )[0];
    if (!r) return null;
    return { tipo: r.tipo, id: r.id, titulo: r.titulo, dia: r.dia, foto: r.foto_id ? { id: r.foto_id, thumb: r.thumb, url: this.fotoUrl(r.foto_id) } : null };
  }

  // a frase do push: a lembrança mais marcante do dia (null = nada)
  resumoPush(res: { grupos: Grupo[] }, nomes: Record<string, string>): string | null {
    // mais antigo primeiro ("há 1 ano" ganha de "há 1 mês")
    const gs = [...res.grupos].sort((a, b) => b.meses - a.meses);
    const corta = (s: string, n = 90) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);
    for (const g of gs) if (g.momentos.length) return `${g.rotulo}: ${corta(g.momentos[0].title)} 💛`;
    for (const g of gs) if (g.livros.length) return `${g.rotulo}: ${nomes[g.livros[0].user] ?? 'vocês'} terminou “${corta(g.livros[0].title, 70)}” 📚`;
    for (const g of gs) if (g.lugares.some((l) => l.novo)) return `${g.rotulo}: ${corta(g.lugares.find((l) => l.novo).nome, 70)} entrou no nosso mapa 📍`;
    for (const g of gs) if (g.fotos.length) return `${g.rotulo}: ${g.fotos.length === 1 ? '1 foto nossa' : `${g.fotos.length} fotos nossas`} desse dia 📷`;
    for (const g of gs) {
      if (!g.conversa) continue;
      const doce = g.conversa.amostra.find((m) => m.carinho);
      if (doce) return `${g.rotulo}, ${nomes[doce.author] ?? ''} disse: “${corta(doce.text, 80)}” 💬`;
      return `${g.rotulo}: vocês trocaram ${g.conversa.total} ${g.conversa.total === 1 ? 'mensagem' : 'mensagens'} 💬`;
    }
    return null;
  }
}
