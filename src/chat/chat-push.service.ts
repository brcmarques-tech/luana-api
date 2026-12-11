import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as webpush from 'web-push';
import { CHAT_USERS, ChatUserId } from './chat-auth';
import { PushSub } from './push-sub.entity';
import { Message } from './message.entity';

const BODY_BY_TYPE: Record<string, string> = {
  image: '📷 Foto',
  video: '🎥 Vídeo',
  audio: '🎤 Áudio',
  location: '📍 Localização',
};

// só serviços de push de verdade (senão o servidor vira proxy de POST pra qualquer lugar)
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^([a-z0-9-]+\.)*push\.apple\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^([a-z0-9-]+\.)*notify\.windows\.com$/,
];

export const pushEndpointOk = (endpoint: string) => {
  try {
    const u = new URL(endpoint);
    return (
      u.protocol === 'https:' && !u.username && !u.password && (u.port === '' || u.port === '443') && PUSH_HOSTS.some((re) => re.test(u.hostname))
    );
  } catch {
    return false;
  }
};

@Injectable()
export class ChatPushService {
  private readonly log = new Logger('ChatPush');
  readonly publicKey: string;

  constructor(@InjectRepository(PushSub) private readonly subs: Repository<PushSub>) {
    let pub = process.env.VAPID_PUBLIC_KEY;
    let priv = process.env.VAPID_PRIVATE_KEY;
    if (!pub || !priv) {
      // dev: par novo a cada boot (inscrições antigas param de valer)
      const keys = webpush.generateVAPIDKeys();
      pub = keys.publicKey;
      priv = keys.privateKey;
      this.log.warn('VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY ausentes: gerei um par temporário (defina no ambiente em produção)');
    }
    webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@bcmtech.com.br', pub, priv);
    this.publicKey = pub;
  }

  async subscribe(user: ChatUserId, body: any) {
    const endpoint = body?.endpoint;
    const keys = body?.keys;
    if (typeof endpoint !== 'string' || endpoint.length > 1000 || !pushEndpointOk(endpoint) || !keys?.p256dh || !keys?.auth) {
      return false;
    }
    await this.subs.upsert(
      { endpoint, user, keys: { p256dh: String(keys.p256dh), auth: String(keys.auth) } },
      ['endpoint'],
    );
    return true;
  }

  async unsubscribe(endpoint: string) {
    if (typeof endpoint === 'string') await this.subs.delete({ endpoint });
  }

  // manda pra todos os aparelhos do destinatário; nunca lança
  async notify(to: ChatUserId, msg: Message) {
    const text = (msg.text ?? '').trim();
    const body = msg.type === 'text' ? text.slice(0, 140) : text ? `${BODY_BY_TYPE[msg.type]}: ${text.slice(0, 120)}` : BODY_BY_TYPE[msg.type];
    return this.notifyText(to, {
      title: CHAT_USERS[msg.author as ChatUserId]?.name ?? 'Chat',
      body: body || 'Nova mensagem',
      tag: 'chat',
      url: '/chat/',
    });
  }

  // aviso qualquer (ex.: carta aberta no Nós); nunca lança
  async notifyText(to: ChatUserId, note: { title: string; body: string; tag: string; url: string }) {
    try {
      const subs = await this.subs.findBy({ user: to });
      if (!subs.length) return;
      const payload = JSON.stringify(note);
      await Promise.all(
        subs.map((s) =>
          webpush
            .sendNotification({ endpoint: s.endpoint, keys: s.keys }, payload, { TTL: 24 * 3600, timeout: 10_000 })
            .catch(async (e) => {
              if (e?.statusCode === 404 || e?.statusCode === 410) {
                await this.subs.delete({ endpoint: s.endpoint });
              } else {
                this.log.warn(`push falhou (${e?.statusCode ?? e?.message})`);
              }
            }),
        ),
      );
    } catch (e) {
      this.log.warn(`push falhou: ${(e as Error).message}`);
    }
  }
}
