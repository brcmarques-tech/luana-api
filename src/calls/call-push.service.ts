import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as webpush from 'web-push';
import { CHAT_USERS, ChatUserId } from '../chat/chat-auth';
import { PushSub } from '../chat/push-sub.entity';
import { ChatPushService } from '../chat/chat-push.service';

// push de "chamada recebida" usando as MESMAS inscrições do chat (tabela chat_push_subs).
// As chaves VAPID são configuradas no construtor do ChatPushService (global no web-push);
// por isso ele é injetado aqui: garante que já rodou antes do primeiro envio.
@Injectable()
export class CallPushService {
  private readonly log = new Logger('CallPush');

  constructor(
    @InjectRepository(PushSub) private readonly subs: Repository<PushSub>,
    readonly chatPush: ChatPushService,
  ) {}

  // nunca lança
  async incoming(to: ChatUserId, from: ChatUserId, callId: string, kind: 'voz' | 'video') {
    try {
      const subs = await this.subs.findBy({ user: to });
      if (!subs.length) return 0;
      const payload = JSON.stringify({
        title: CHAT_USERS[from]?.name ?? 'Nós 💛',
        body: kind === 'video' ? '🎥 chamada de vídeo…' : '📞 te ligando…',
        tag: 'call',
        callId,
        kind,
        url: `/?aba=conversa&chamada=${encodeURIComponent(callId)}`,
      });
      // TTL curto: a chamada toca no máximo ~45 s; depois disso a notificação não faz sentido
      // urgency high: o Android acorda o aparelho na hora
      await Promise.all(
        subs.map((s) =>
          webpush
            .sendNotification({ endpoint: s.endpoint, keys: s.keys }, payload, { TTL: 60, urgency: 'high', timeout: 10000 })
            .catch(async (e) => {
              if (e?.statusCode === 404 || e?.statusCode === 410) await this.subs.delete({ endpoint: s.endpoint });
              else this.log.warn(`push de chamada falhou (${e?.statusCode ?? e?.message})`);
            }),
        ),
      );
      return subs.length;
    } catch (e) {
      this.log.warn(`push de chamada falhou: ${(e as Error).message}`);
      return 0;
    }
  }
}
