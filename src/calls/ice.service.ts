import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CallUsage } from './call-usage.entity';

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

// STUN público do Google: resolve a maioria das chamadas na mesma rede / NAT simples
const STUN: IceServer[] = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];

const TTL_S = 2 * 3600; // credencial do TURN vale 2 h
const RENEW_BEFORE_MS = 15 * 60_000; // renova quando faltar 15 min
const FETCH_TIMEOUT_MS = 4000;

// ICE para o WebRTC. Com CF_TURN_KEY_ID + CF_TURN_API_TOKEN usa o TURN da Cloudflare
// (Realtime TURN): credenciais efêmeras geradas no servidor, em cache até perto de vencer.
// Sem as envs: só STUN (funciona na mesma rede; 4G/CGNAT costuma precisar de TURN).
// Teto de custo: soma o tempo das chamadas atendidas no mês (tabela call_usage); passou de
// CALLS_TURN_CAP_HOURS (padrão 300 h), devolve só STUN até virar o mês.
@Injectable()
export class IceService {
  private readonly log = new Logger('CallsIce');
  private cache: { servers: IceServer[]; until: number } | null = null;
  private inflight: Promise<IceServer[]> | null = null;
  // uso do mês em memória (fonte de verdade é o banco; isso evita ir nele a cada /calls/ice)
  private usage: { month: string; seconds: number; calls: number; loaded: boolean } = { month: '', seconds: 0, calls: 0, loaded: false };
  private loading: Promise<void> | null = null;

  constructor(@InjectRepository(CallUsage) private readonly repo: Repository<CallUsage>) {}

  private static month(d = new Date()) {
    return d.toISOString().slice(0, 7);
  }

  get capHours() {
    const raw = process.env.CALLS_TURN_CAP_HOURS;
    const n = Number(raw);
    return raw && Number.isFinite(n) && n >= 0 ? n : 300;
  }

  private async ensureUsage() {
    const month = IceService.month();
    if (this.usage.month === month && this.usage.loaded) return;
    if (this.usage.month !== month) this.usage = { month, seconds: 0, calls: 0, loaded: false };
    this.loading ??= (async () => {
      try {
        const row = await this.repo.findOneBy({ month });
        if (this.usage.month === month) {
          // o banco já inclui o que foi gravado; fica com o maior (memória pode estar à frente)
          this.usage.seconds = Math.max(this.usage.seconds, row?.seconds ?? 0);
          this.usage.calls = Math.max(this.usage.calls, row?.calls ?? 0);
          this.usage.loaded = true;
        }
      } catch (e) {
        this.log.warn(`não li o uso do mês: ${(e as Error).message}`);
      } finally {
        this.loading = null;
      }
    })();
    await this.loading;
  }

  /** soma uma chamada atendida ao uso do mês (memória na hora, banco em seguida; nunca lança) */
  async addUsage(seconds: number) {
    if (!(seconds > 0)) return;
    const month = IceService.month();
    if (this.usage.month !== month) this.usage = { month, seconds: 0, calls: 0, loaded: false };
    this.usage.seconds += Math.round(seconds);
    this.usage.calls += 1;
    try {
      await this.repo.query(
        `INSERT INTO call_usage (month, seconds, calls, updated_at) VALUES ($1, $2, 1, now())
         ON CONFLICT (month) DO UPDATE SET seconds = call_usage.seconds + EXCLUDED.seconds,
           calls = call_usage.calls + 1, updated_at = now()`,
        [month, Math.round(seconds)],
      );
    } catch (e) {
      this.log.warn(`não gravei o uso do mês: ${(e as Error).message}`);
    }
  }

  async usageInfo() {
    await this.ensureUsage();
    const hours = this.usage.seconds / 3600;
    return { month: this.usage.month, hours: Math.round(hours * 100) / 100, calls: this.usage.calls, capHours: this.capHours, capReached: hours >= this.capHours };
  }

  get turnConfigured() {
    return !!(process.env.CF_TURN_KEY_ID && process.env.CF_TURN_API_TOKEN);
  }

  async iceServers(): Promise<{ iceServers: IceServer[]; turn: boolean; ttl: number; capReached?: boolean }> {
    if (!this.turnConfigured) return { iceServers: STUN, turn: false, ttl: 0 };
    if ((await this.usageInfo()).capReached) {
      return { iceServers: STUN, turn: false, ttl: 0, capReached: true };
    }
    const now = Date.now();
    if (this.cache && this.cache.until - RENEW_BEFORE_MS > now) {
      return { iceServers: this.cache.servers, turn: true, ttl: Math.round((this.cache.until - now) / 1000) };
    }
    this.inflight ??= this.fetchCloudflare().finally(() => (this.inflight = null));
    try {
      const servers = await this.inflight;
      return { iceServers: servers, turn: true, ttl: TTL_S };
    } catch (e) {
      this.log.warn(`TURN da Cloudflare falhou (${(e as Error).message}); seguindo só com STUN`);
      // credencial antiga ainda válida é melhor que nada
      if (this.cache && this.cache.until > now) {
        return { iceServers: this.cache.servers, turn: true, ttl: Math.round((this.cache.until - now) / 1000) };
      }
      return { iceServers: STUN, turn: false, ttl: 0 };
    }
  }

  private async fetchCloudflare(): Promise<IceServer[]> {
    const keyId = process.env.CF_TURN_KEY_ID;
    const token = process.env.CF_TURN_API_TOKEN;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ttl: TTL_S }),
          signal: ctrl.signal,
        },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: any = await res.json();
      // generate-ice-servers devolve lista; o endpoint antigo (/generate) devolvia um objeto só
      const raw: IceServer[] = Array.isArray(data?.iceServers) ? data.iceServers : data?.iceServers ? [data.iceServers] : [];
      const servers = raw
        .map((s) => {
          const urls = (Array.isArray(s.urls) ? s.urls : [s.urls])
            // a Cloudflare recomenda tirar a porta 53 no navegador (alguns bloqueiam e o ICE demora)
            .filter((u) => typeof u === 'string' && !/:53(\?|$)/.test(u));
          return { ...s, urls };
        })
        .filter((s) => s.urls.length);
      if (!servers.length) throw new Error('resposta sem iceServers');
      // STUN do Google junto, por garantia
      const all = [...servers, ...STUN];
      this.cache = { servers: all, until: Date.now() + TTL_S * 1000 };
      return all;
    } finally {
      clearTimeout(timer);
    }
  }
}
