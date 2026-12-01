import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ChatService } from './chat.service';
import { ChatStorage } from './chat-storage';
import { ChatGateway } from './chat.gateway';
import { ChatUserId } from './chat-auth';

// apaga do storage a mídia com mais de 7 dias (a linha da mensagem fica, com a miniatura)
@Injectable()
export class ChatCleanupService implements OnApplicationBootstrap {
  private readonly log = new Logger('ChatCleanup');
  private running = false;

  constructor(
    private readonly chat: ChatService,
    private readonly storage: ChatStorage,
    private readonly gateway: ChatGateway,
  ) {}

  // o Render dorme: roda também logo depois de subir pra não depender só do cron
  onApplicationBootstrap() {
    setTimeout(() => void this.cleanup(), 5000).unref();
  }

  @Cron(CronExpression.EVERY_HOUR)
  async cleanup() {
    if (this.running) return 0;
    this.running = true;
    let total = 0;
    try {
      for (;;) {
        const batch = await this.chat.findExpiredMedia();
        if (!batch.length) break;
        let done = 0;
        for (const msg of batch) {
          try {
            await this.storage.remove(msg.mediaKey);
            const updated = await this.chat.markMediaExpired(msg.id);
            if (updated) this.gateway.broadcastMessage(msg.author as ChatUserId, updated);
            done++;
          } catch (e) {
            this.log.warn(`não consegui apagar ${msg.mediaKey}: ${(e as Error).message}`);
          }
        }
        total += done;
        if (done === 0) break; // tudo falhou: tenta de novo na próxima hora
      }
      if (total) this.log.log(`${total} mídia(s) expirada(s) apagada(s)`);
    } finally {
      this.running = false;
    }
    return total;
  }

  // localização com mais de 2 h não fica no banco
  @Cron(CronExpression.EVERY_DAY_AT_5AM)
  clearOldLocations() {
    void this.chat.clearOldLocations().then((n) => {
      if (n) this.log.log(`${n} localização(ões) velha(s) apagada(s)`);
    });
  }
}
