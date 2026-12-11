import { Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import { promises as fs } from 'fs';
import { join, relative, sep } from 'path';
import { ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { ChatStorage } from '../chat/chat-storage';
import { ChatPushService } from '../chat/chat-push.service';
import { hojeSP } from '../lembrancas/dia';

const GB = 1024 ** 3;
const HOUR = 3600_000;
// R2 grátis: 10 GB guardados, 1 mi de operações classe A e 10 mi classe B por mês
export const LIMITE_GRATIS = 10 * GB;
export const OPS_GRATIS = { classeA: 1_000_000, classeB: 10_000_000 };
// os mesmos tetos de src/chat/chat-uploads.service.ts (mesma env, mesmo padrão)
const TRAVA = () => (Number(process.env.CHAT_STORAGE_CAP_GB) || 8) * GB;
const LIMITE_DIARIO = () => (Number(process.env.CHAT_UPLOAD_DAILY_GB) || 3) * GB;
// listar o bucket é operação classe A: no máximo uma vez a cada 15 min
const CACHE_MS = 15 * 60_000;
// listagem falhou: tenta de novo mais cedo
const CACHE_FALHA_MS = 2 * 60_000;
const ALERTA_FRACAO = 0.7;

export const GRUPOS = ['chat', 'nos_fotos', 'nos_medias', 'nos_musicas', 'nos_capsulas', 'books', 'avatar', 'outros'] as const;
type Grupo = (typeof GRUPOS)[number];
type PorPrefixo = Record<Grupo, { bytes: number; arquivos: number }>;

interface Foto {
  total: number;
  arquivos: number;
  porPrefixo: PorPrefixo;
  atualizadoEm: string;
  fonte: 'bucket' | 'banco';
}

const vazio = (): PorPrefixo =>
  Object.fromEntries(GRUPOS.map((g) => [g, { bytes: 0, arquivos: 0 }])) as PorPrefixo;

const mesSP = (d = new Date()) => hojeSP(d).slice(0, 7);

// "5,8 GB"
export const gbTexto = (b: number) =>
  b < 0.1 * GB ? `${Math.round(b / 1024 ** 2)} MB` : `${(b / GB).toFixed(1).replace('.', ',').replace(/,0$/, '')} GB`;

// painel de uso do armazenamento (só o Bruno vê)
@Injectable()
export class UsoService implements OnModuleInit, OnApplicationShutdown {
  private readonly log = new Logger('Uso');
  private foto: Foto | null = null;
  private fotoAte = 0;
  private emVoo: Promise<Foto> | null = null;
  // operações contadas e ainda não gravadas, por mês
  private delta = new Map<string, { a: number; b: number }>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: DataSource,
    private readonly storage: ChatStorage,
    private readonly push: ChatPushService,
  ) {}

  // ===== estimativa de operações =====
  // todo link de envio (PUT) é classe A; link de leitura (GET) e HEAD são classe B.
  // Embrulha os métodos do ChatStorage (instância única), sem mexer no chat.
  onModuleInit() {
    const s = this.storage as any;
    const embrulha = (nome: string, classe: 'a' | 'b') => {
      const orig = s[nome].bind(s);
      s[nome] = (...args: unknown[]) => {
        this.conta(classe);
        return orig(...args);
      };
    };
    embrulha('uploadUrl', 'a');
    embrulha('downloadUrl', 'b');
    embrulha('size', 'b');
    this.timer = setInterval(() => void this.gravarOps(), 60_000);
    this.timer.unref();
  }

  async onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
    await this.gravarOps();
  }

  conta(classe: 'a' | 'b', n = 1) {
    const mes = mesSP();
    const d = this.delta.get(mes) ?? { a: 0, b: 0 };
    d[classe] += n;
    this.delta.set(mes, d);
  }

  private async gravarOps() {
    if (!this.delta.size) return;
    const lote = this.delta;
    this.delta = new Map();
    for (const [mes, d] of lote) {
      try {
        await this.db.query(
          `INSERT INTO uso_mes (mes, classe_a, classe_b) VALUES ($1, $2, $3)
           ON CONFLICT (mes) DO UPDATE SET classe_a = uso_mes.classe_a + EXCLUDED.classe_a,
                                           classe_b = uso_mes.classe_b + EXCLUDED.classe_b`,
          [mes, d.a, d.b],
        );
      } catch (e) {
        // devolve pro próximo ciclo
        const cur = this.delta.get(mes) ?? { a: 0, b: 0 };
        this.delta.set(mes, { a: cur.a + d.a, b: cur.b + d.b });
        this.log.warn(`não gravei as operações do mês: ${(e as Error).message}`);
      }
    }
  }

  private async opsDoMes() {
    const mes = mesSP();
    const r = await this.db.query(`SELECT classe_a, classe_b FROM uso_mes WHERE mes = $1`, [mes]);
    const d = this.delta.get(mes) ?? { a: 0, b: 0 };
    return {
      mes,
      classeA: Number(r[0]?.classe_a ?? 0) + d.a,
      classeB: Number(r[0]?.classe_b ?? 0) + d.b,
      gratisA: OPS_GRATIS.classeA,
      gratisB: OPS_GRATIS.classeB,
      estimativa: true,
      nota: 'estimativa: o servidor conta os links de envio (A), os de leitura e as conferências de tamanho (B); o painel da Cloudflare é o número oficial',
    };
  }

  // ===== quanto está guardado =====

  // foto do armazenamento (cache de 15 min; pedidos juntos esperam a mesma listagem)
  async armazenamento(): Promise<Foto> {
    if (this.foto && Date.now() < this.fotoAte) return this.foto;
    if (!this.emVoo) {
      this.emVoo = this.medir()
        .then((f) => {
          this.foto = f;
          this.fotoAte = Date.now() + (f.fonte === 'bucket' ? CACHE_MS : CACHE_FALHA_MS);
          void this.talvezAlertar(f.total);
          return f;
        })
        .finally(() => {
          this.emVoo = null;
        });
    }
    return this.emVoo;
  }

  private async medir(): Promise<Foto> {
    try {
      const medias = new Set<string>(
        (await this.db.query(`SELECT medium_key FROM nos_photos WHERE medium_key IS NOT NULL`)).map((r) => r.medium_key),
      );
      const por = vazio();
      let total = 0;
      let arquivos = 0;
      const soma = (key: string, bytes: number) => {
        const g = this.grupo(key, medias);
        por[g].bytes += bytes;
        por[g].arquivos += 1;
        total += bytes;
        arquivos += 1;
      };
      if (this.storage.driver === 'r2') await this.listarBucket(soma);
      else await this.somarPasta(soma);
      return { total, arquivos, porPrefixo: por, atualizadoEm: new Date().toISOString(), fonte: 'bucket' };
    } catch (e) {
      this.log.warn(`listagem do armazenamento falhou, usando o banco: ${(e as Error).message}`);
      return this.peloBanco();
    }
  }

  private grupo(key: string, medias: Set<string>): Grupo {
    const [pre, , arq = ''] = key.split('/');
    if (pre === 'chat') return 'chat';
    if (pre === 'avatar') return 'avatar';
    if (pre === 'books') return 'books';
    if (pre === 'nos') {
      if (arq.startsWith('cap_')) return 'nos_capsulas';
      if (arq.endsWith('.mp3')) return 'nos_musicas';
      if (medias.has(key)) return 'nos_medias';
      return 'nos_fotos';
    }
    return 'outros';
  }

  // ListObjectsV2 paginado (1000 por página), com o mesmo cliente S3 do chat
  private async listarBucket(soma: (key: string, bytes: number) => void) {
    const s3 = (this.storage as any).s3 as S3Client;
    const Bucket = (this.storage as any).bucket as string;
    let token: string | undefined;
    let paginas = 0;
    do {
      this.conta('a');
      const r = await s3.send(new ListObjectsV2Command({ Bucket, ContinuationToken: token, MaxKeys: 1000 }));
      for (const o of r.Contents ?? []) if (o.Key) soma(o.Key, Number(o.Size ?? 0));
      token = r.IsTruncated ? r.NextContinuationToken : undefined;
      if (++paginas > 200) throw new Error('bucket grande demais para listar (200 mil arquivos)');
    } while (token);
  }

  // STORAGE_DRIVER=local: soma a pasta de uploads
  private async somarPasta(soma: (key: string, bytes: number) => void) {
    const raiz = (this.storage as any).localDir as string;
    const anda = async (dir: string) => {
      let itens: import('fs').Dirent[];
      try {
        itens = await fs.readdir(dir, { withFileTypes: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw e;
      }
      for (const it of itens) {
        const p = join(dir, it.name);
        if (it.isDirectory()) await anda(p);
        else if (it.isFile()) soma(relative(raiz, p).split(sep).join('/'), (await fs.stat(p)).size);
      }
    };
    await anda(raiz);
  }

  // plano B: o que o banco sabe (mídia do chat e fotos do Nós têm tamanho gravado; o resto fica de fora)
  private async peloBanco(): Promise<Foto> {
    const por = vazio();
    try {
      const r = await this.db.query(
        `SELECT (SELECT COALESCE(SUM(media_size), 0) FROM chat_messages WHERE media_key IS NOT NULL AND media_expired = false) AS chat_b,
                (SELECT count(*) FROM chat_messages WHERE media_key IS NOT NULL AND media_expired = false) AS chat_n,
                (SELECT COALESCE(SUM(size), 0) FROM nos_photos) AS fotos_b,
                (SELECT count(*) FROM nos_photos) AS fotos_n,
                (SELECT COALESCE(SUM(medium_size), 0) FROM nos_photos) AS medias_b,
                (SELECT count(medium_key) FROM nos_photos) AS medias_n`,
      );
      const x = r[0] ?? {};
      por.chat = { bytes: Number(x.chat_b), arquivos: Number(x.chat_n) };
      por.nos_fotos = { bytes: Number(x.fotos_b), arquivos: Number(x.fotos_n) };
      por.nos_medias = { bytes: Number(x.medias_b), arquivos: Number(x.medias_n) };
    } catch (e) {
      this.log.warn(`soma do banco falhou: ${(e as Error).message}`);
    }
    const total = GRUPOS.reduce((t, g) => t + por[g].bytes, 0);
    const arquivos = GRUPOS.reduce((t, g) => t + por[g].arquivos, 0);
    return { total, arquivos, porPrefixo: por, atualizadoEm: new Date().toISOString(), fonte: 'banco' };
  }

  // ===== alerta: passou de 70% da trava → 1 push por dia pro Bruno =====
  private async talvezAlertar(total: number) {
    const trava = TRAVA();
    if (total < trava * ALERTA_FRACAO) return;
    const hoje = hojeSP();
    try {
      // marca o dia antes de mandar: dois processos/refreshes não mandam dois pushes
      const r = await this.db.query(
        `INSERT INTO uso_mes (mes, alerta_em) VALUES ($1, $2)
         ON CONFLICT (mes) DO UPDATE SET alerta_em = EXCLUDED.alerta_em WHERE uso_mes.alerta_em IS DISTINCT FROM EXCLUDED.alerta_em
         RETURNING mes`,
        [mesSP(), hoje],
      );
      if (!r.length) return;
      await this.push.notifyText('bruno', {
        title: 'Armazenamento do app',
        body: `☁️ o app está usando ${gbTexto(total)} de ${gbTexto(trava)}`,
        tag: 'uso-armazenamento',
        url: '/chat/mais/',
      });
      this.log.log(`alerta de espaço mandado (${gbTexto(total)} de ${gbTexto(trava)})`);
    } catch (e) {
      this.log.warn(`alerta de espaço falhou: ${(e as Error).message}`);
    }
  }

  // de 6 em 6 h confere sozinho (o alerta sai mesmo se o Bruno não abrir o painel)
  @Cron('0 15 */6 * * *')
  async conferir() {
    await this.armazenamento().catch(() => undefined);
  }

  // ===== resposta do GET /nos/uso =====
  async painel() {
    // depois da listagem: a própria listagem já entra na conta de operações
    const f = await this.armazenamento();
    const [ops, hoje] = await Promise.all([
      this.opsDoMes(),
      this.db
        .query(`SELECT "user", COALESCE(SUM(size), 0) AS n FROM pending_uploads WHERE created_at > $1 GROUP BY "user"`, [
          new Date(Date.now() - 24 * HOUR),
        ])
        .then((rs: { user: string; n: string }[]) => Object.fromEntries(rs.map((x) => [x.user, Number(x.n)]))),
    ]);
    return {
      total: f.total,
      arquivos: f.arquivos,
      limiteGratis: LIMITE_GRATIS,
      trava: TRAVA(),
      porPrefixo: f.porPrefixo,
      // o limite diário é por pessoa, nas últimas 24 h
      hojeEnviado: hoje.bruno ?? 0,
      hojeEnviadoLuana: hoje.luana ?? 0,
      limiteDiario: LIMITE_DIARIO(),
      atualizadoEm: f.atualizadoEm,
      fonte: f.fonte,
      driver: this.storage.driver,
      opsEstimadas: ops,
    };
  }
}
