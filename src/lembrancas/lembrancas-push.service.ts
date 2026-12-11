import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import { CHAT_USERS, ChatUserId } from '../chat/chat-auth';
import { ChatPushService } from '../chat/chat-push.service';
import { CapsulasService } from './capsulas.service';
import { NesteDiaService } from './neste-dia.service';
import { TZ, agoraSP } from './dia';

// a partir de que hora (Brasília) o push do dia pode sair
const HORA_PUSH = 9;
const nomes = Object.fromEntries(Object.entries(CHAT_USERS).map(([k, v]) => [k, v.name]));
const rows = (r: any) => (Array.isArray(r?.[0]) ? r[0] : r) as any[];

// push "Neste dia" (9h de Brasília, no máximo 1 por pessoa por dia) e "a cápsula abriu".
// Roda a cada 15 min e no boot: se o servidor dormiu às 9h (Render grátis), avisa quando acordar.
// Idempotente pelo banco (chave primária pessoa+dia / notified_at), mesmo com duas instâncias.
@Injectable()
export class LembrancasPushService implements OnApplicationBootstrap {
  private readonly log = new Logger('Lembrancas');
  private rodando = false;

  constructor(
    private readonly db: DataSource,
    private readonly push: ChatPushService,
    private readonly nesteDia: NesteDiaService,
    private readonly capsulas: CapsulasService,
  ) {}

  // teste local: LEMBRANCAS_PUSH_DRY=1 só escreve no log (não manda push de verdade)
  private enviar(to: ChatUserId, note: { title: string; body: string; tag: string; url: string }) {
    if (process.env.LEMBRANCAS_PUSH_DRY === '1') {
      this.log.log(`[dry] push para ${to}: ${note.title} · ${note.body}`);
      return;
    }
    void this.push.notifyText(to, note);
  }

  onApplicationBootstrap() {
    setTimeout(() => void this.tick(), 30_000).unref();
  }

  @Cron('*/15 * * * *', { timeZone: TZ })
  async tick(agora = new Date()) {
    if (this.rodando) return;
    const { dia, hora } = agoraSP(agora);
    if (hora < HORA_PUSH) return;
    this.rodando = true;
    try {
      await this.nesteDiaPush(dia);
      for (const a of await this.capsulas.avisarAbertas()) {
        this.enviar(a.to, { title: 'Cápsula do tempo 🕰️', body: a.body, tag: 'capsula', url: '/chat/lembrancas/?aba=capsulas' });
      }
    } catch (e) {
      this.log.warn(`push das lembranças falhou: ${(e as Error).message}`);
    } finally {
      this.rodando = false;
    }
  }

  private async nesteDiaPush(dia: string) {
    const ja = rows(await this.db.query(`SELECT "user" FROM nos_lembranca_push WHERE dia = $1::date`, [dia])).map((r) => r.user);
    const faltam = (Object.keys(CHAT_USERS) as ChatUserId[]).filter((u) => !ja.includes(u));
    if (!faltam.length) return;
    const texto = this.nesteDia.resumoPush(await this.nesteDia.buscar(dia), nomes);
    for (const u of faltam) {
      // a linha é a trava: só quem conseguiu inserir manda (nunca 2 no mesmo dia)
      const ganhou = rows(
        await this.db.query(
          `INSERT INTO nos_lembranca_push ("user", dia, enviado, texto) VALUES ($1, $2::date, $3, $4) ON CONFLICT DO NOTHING RETURNING "user"`,
          [u, dia, !!texto, texto ? texto.slice(0, 300) : null],
        ),
      ).length;
      if (ganhou && texto) {
        this.enviar(u, { title: 'Neste dia 🕰️', body: texto, tag: `neste-dia-${dia}`, url: '/chat/lembrancas/' });
      }
    }
  }
}
