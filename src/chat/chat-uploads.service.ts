import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DataSource, IsNull, LessThan, Repository } from 'typeorm';
import { ChatUserId } from './chat-auth';
import { ChatStorage } from './chat-storage';
import { ChatQueueService } from './chat-queue.service';
import { PendingUpload } from './pending-upload.entity';

const GB = 1024 ** 3;
const HOUR = 3600_000;
// teto do storage todo (o R2 grátis vai até 10 GB)
const STORAGE_CAP = () => (Number(process.env.CHAT_STORAGE_CAP_GB) || 8) * GB;
// quanto cada pessoa pode pedir em 24 h
const DAILY_CAP = () => (Number(process.env.CHAT_UPLOAD_DAILY_GB) || 3) * GB;
// pedido e não usado depois disso: o arquivo é apagado
export const UNCONFIRMED_TTL_MS = 2 * HOUR;

// links de envio pedidos (chat/, avatar/, books/): teto de espaço e limpeza do que não foi usado
@Injectable()
export class ChatUploadsService {
  private readonly log = new Logger('ChatUploads');
  private sweeping = false;

  constructor(
    @InjectRepository(PendingUpload) private readonly pending: Repository<PendingUpload>,
    private readonly db: DataSource,
    private readonly storage: ChatStorage,
    private readonly queue: ChatQueueService,
  ) {}

  // antes de devolver o link de envio: confere os tetos e registra o pedido
  async reserve(user: ChatUserId, key: string, size: number) {
    const cur = await this.pending.findOneBy({ key });
    if (cur?.confirmedAt) throw new BadRequestException('Esse arquivo já foi usado; manda de novo como mídia nova');

    const since = new Date(Date.now() - 24 * HOUR);
    const [mine, active, waiting] = await Promise.all([
      this.sum(`"user" = $1 AND created_at > $2 AND key <> $3`, [user, since, key]),
      this.db
        .query(
          `SELECT (SELECT COALESCE(SUM(media_size), 0) FROM chat_messages WHERE media_key IS NOT NULL AND media_expired = false)
                + (SELECT COALESCE(SUM(size + COALESCE(medium_size, 0)), 0) FROM nos_photos) AS n`,
        )
        .then((r) => Number(r[0]?.n ?? 0)),
      // pedidos ainda não usados nem apagados (os usados no chat já entram em `active`)
      this.sum(`confirmed_at IS NULL AND cleaned_at IS NULL AND created_at > $1 AND key <> $2`, [since, key]),
    ]);
    if (mine + size > DAILY_CAP()) {
      throw new BadRequestException(`Limite de envio do dia atingido (${Math.round(DAILY_CAP() / GB)} GB em 24 h). Tenta amanhã.`);
    }
    if (active + waiting + size > STORAGE_CAP()) {
      throw new BadRequestException(
        `Espaço do chat cheio (${Math.round(STORAGE_CAP() / GB)} GB). Espera algumas mídias expirarem ou apaga vídeos grandes.`,
      );
    }
    // pedir de novo a mesma key (link venceu) só renova o pedido
    await this.pending.upsert({ key, user, size, createdAt: new Date(), confirmedAt: null, cleanedAt: null }, ['key']);
  }

  private async sum(where: string, params: unknown[]) {
    const r = await this.db.query(`SELECT COALESCE(SUM(size), 0) AS n FROM pending_uploads WHERE ${where}`, params);
    return Number(r[0]?.n ?? 0);
  }

  async isConfirmed(key: string) {
    return !!(await this.pending.findOne({ where: { key }, select: ['key', 'confirmedAt'] }))?.confirmedAt;
  }

  // a mensagem/nota/avatar usou a key: a limpeza não apaga mais
  async confirm(key: string) {
    await this.pending.update({ key, confirmedAt: IsNull() }, { confirmedAt: new Date() });
  }

  // a key está em uso de verdade? (vale mesmo se a confirmação não tiver sido gravada)
  private async inUse(key: string) {
    const r = await this.db.query(
      `SELECT EXISTS (SELECT 1 FROM chat_messages WHERE media_key = $1)
           OR EXISTS (SELECT 1 FROM book_notes WHERE photo_key = $1)
           OR EXISTS (SELECT 1 FROM chat_users WHERE avatar_key = $1)
           OR EXISTS (SELECT 1 FROM books WHERE cover_url = '/books/cover/' || substr($1, 7))
           OR EXISTS (SELECT 1 FROM nos_photos WHERE key = $1 OR medium_key = $1)
           OR EXISTS (SELECT 1 FROM nos_places WHERE music->>'key' = $1) AS used`,
      [key],
    );
    return !!r[0]?.used;
  }

  // de hora em hora: apaga do storage o que foi pedido há mais de 2 h e ninguém usou
  @Cron(CronExpression.EVERY_HOUR)
  async sweep(now = new Date()) {
    if (this.sweeping) return { removed: 0, kept: 0 };
    this.sweeping = true;
    let removed = 0;
    let kept = 0;
    try {
      // mensagem ainda na fila de gravação também conta como uso
      await this.queue.drain();
      const rows = await this.pending.find({
        where: { confirmedAt: IsNull(), cleanedAt: IsNull(), createdAt: LessThan(new Date(now.getTime() - UNCONFIRMED_TTL_MS)) },
        take: 500,
      });
      for (const p of rows) {
        try {
          if (await this.inUse(p.key)) {
            await this.pending.update({ key: p.key }, { confirmedAt: new Date() });
            kept++;
            continue;
          }
          await this.storage.remove(p.key);
          await this.pending.update({ key: p.key }, { cleanedAt: new Date() });
          removed++;
        } catch (e) {
          this.log.warn(`não consegui limpar ${p.key}: ${(e as Error).message}`);
        }
      }
      // pedido resolvido com mais de 3 dias não conta pra teto nenhum
      await this.db.query(
        `DELETE FROM pending_uploads WHERE created_at < $1 AND (confirmed_at IS NOT NULL OR cleaned_at IS NOT NULL)`,
        [new Date(now.getTime() - 72 * HOUR)],
      );
      if (removed) this.log.log(`${removed} envio(s) pedido(s) e não usado(s) apagado(s) do storage`);
    } catch (e) {
      this.log.warn(`limpeza de envios falhou: ${(e as Error).message}`);
    } finally {
      this.sweeping = false;
    }
    return { removed, kept };
  }
}
