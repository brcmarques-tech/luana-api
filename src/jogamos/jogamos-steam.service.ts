import { Injectable, Logger } from '@nestjs/common';

// Busca de jogos na loja da Steam (API pública, sem chave e sem custo), feita aqui no servidor
// (sem CORS), com cache em memória, timeout e pedidos iguais juntados.
// Capa: vertical 600x900; se não existir, a larga (header.jpg); se nem essa, a miniatura da busca.

export interface JogoAchado {
  steamId: number;
  titulo: string;
  capa: string | null; // a melhor que existe (vertical ou larga)
  capaLarga: string | null;
  vertical: boolean;
}

const UA = 'NosApp/1.0 (app pessoal de casal; sem fins comerciais)';
const TIMEOUT_MS = 6000;
const HEAD_TIMEOUT_MS = 4000;
const CACHE_TTL = 24 * 3600_000;
const CACHE_MAX = 600;
const CDN = 'https://cdn.cloudflare.steamstatic.com/steam/apps';

// capa aceita só destes hosts (https)
export function capaOk(v: unknown): string | null {
  if (typeof v !== 'string' || !v || v.length > 500) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && (u.hostname === 'steamstatic.com' || u.hostname.endsWith('.steamstatic.com')) ? u.toString() : null;
  } catch {
    return null;
  }
}

// trilha sonora, artbook, demo… não são "o jogo"
const NAO_JOGO_RE = /\b(soundtrack|ost|artbook|art book|wallpapers?|dedicated server|playtest|demo)\b/i;

@Injectable()
export class JogamosSteamService {
  private readonly log = new Logger('JogamosSteam');
  private readonly cache = new Map<string, { at: number; v: any }>();
  private readonly voando = new Map<string, Promise<any>>();
  private readonly capas = new Map<number, { capa: string | null; capaLarga: string | null; vertical: boolean }>();

  private guardar(k: string, v: any) {
    if (this.cache.size >= CACHE_MAX) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(k, { at: Date.now(), v });
  }

  // um pedido só por chave ao mesmo tempo; resultado em cache por 24 h
  private async juntar<T>(k: string, f: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(k);
    if (hit && Date.now() - hit.at < CACHE_TTL) return hit.v;
    const ja = this.voando.get(k);
    if (ja) return ja;
    const p = f().then((v) => {
      this.guardar(k, v);
      return v;
    });
    this.voando.set(k, p);
    try {
      return await p;
    } finally {
      this.voando.delete(k);
    }
  }

  private async getJson(url: string) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: ctl.signal });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } finally {
      clearTimeout(t);
    }
  }

  // a imagem existe? (HEAD com timeout; erro de rede = "não sei" → null)
  private async existe(url: string): Promise<boolean | null> {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), HEAD_TIMEOUT_MS);
    try {
      const r = await fetch(url, { method: 'HEAD', headers: { 'User-Agent': UA }, signal: ctl.signal, redirect: 'manual' });
      return r.status === 200;
    } catch {
      return null;
    } finally {
      clearTimeout(t);
    }
  }

  private async capaDe(id: number, miniatura: string | null) {
    const hit = this.capas.get(id);
    if (hit) return hit;
    const vertical = `${CDN}/${id}/library_600x900.jpg`;
    const larga = `${CDN}/${id}/header.jpg`;
    const [v, l] = await Promise.all([this.existe(vertical), this.existe(larga)]);
    const capaLarga = l === false ? miniatura : larga;
    const out =
      v === false
        ? { capa: capaLarga, capaLarga, vertical: false }
        : { capa: vertical, capaLarga, vertical: true };
    // só guarda resposta certa (rede caída não "decide" a capa)
    if (v !== null && l !== null) {
      if (this.capas.size >= 2000) this.capas.delete(this.capas.keys().next().value);
      this.capas.set(id, out);
    }
    return out;
  }

  /** até 10 jogos da loja (pt-BR), cada um com a melhor capa que existe. Steam fora do ar → falhou: true. */
  async buscar(q: string): Promise<{ resultados: JogoAchado[]; falhou: boolean }> {
    try {
      const resultados = await this.juntar(`busca:${q}`, async () => {
        const j = await this.getJson(
          'https://store.steampowered.com/api/storesearch/?l=brazilian&cc=BR&term=' + encodeURIComponent(q),
        );
        const itens: any[] = (Array.isArray(j?.items) ? j.items : [])
          .filter((x: any) => x?.type === 'app' && Number.isInteger(x?.id) && typeof x?.name === 'string')
          .filter((x: any) => !NAO_JOGO_RE.test(x.name))
          .slice(0, 10);
        return Promise.all(
          itens.map(async (x: any): Promise<JogoAchado> => {
            const c = await this.capaDe(x.id, capaOk(x.tiny_image));
            return { steamId: x.id, titulo: String(x.name).slice(0, 120), ...c };
          }),
        );
      });
      return { resultados, falhou: false };
    } catch (e) {
      this.log.warn(`busca na Steam falhou: ${(e as Error).message}`);
      return { resultados: [], falhou: true };
    }
  }
}
