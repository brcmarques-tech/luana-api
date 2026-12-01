import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { ChatService, SendInput, StatusChange } from './chat.service';
import { ChatUserId, otherUser, userFromToken } from './chat-auth';
import { ChatPushService } from './chat-push.service';
import { ChatStorage } from './chat-storage';
import { Logger } from '@nestjs/common';

const LOCATION_MIN_INTERVAL_MS = 3000;

export const CHAT_ORIGINS = [
  'https://luana-1-ano.onrender.com',
  'https://luana.bcmtech.com.br',
  'http://localhost:8080',
  'http://127.0.0.1:8080',
];

const room = (id: ChatUserId) => `user:${id}`;

@WebSocketGateway({ namespace: '/chat', cors: { origin: CHAT_ORIGINS } })
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer() server: Server;

  // presença em memória (instância única no Render)
  private readonly online = new Map<ChatUserId, Set<string>>();

  private readonly log = new Logger('ChatGateway');

  // última location:update aceita de cada um (anti-flood)
  private readonly lastLocation = new Map<ChatUserId, number>();

  constructor(
    private readonly chat: ChatService,
    private readonly push: ChatPushService,
    private readonly storage: ChatStorage,
  ) {
    // reenvio de mensagem que já estava no banco: os dois recebem a original (casa pelo clientId)
    chat.onReplaced = (m) => this.broadcastMessage(m.author as ChatUserId, m);
    // o banco recusou de vez uma mensagem já confirmada: os dois ficam sabendo
    chat.onFailed = (m) => {
      const author = m.author as ChatUserId;
      const payload = { clientId: m.clientId, id: m.id };
      this.emitTo(author, 'message:failed', payload);
      this.emitTo(otherUser(author), 'message:failed', payload);
    };
  }

  isOnline(id: ChatUserId) {
    return (this.online.get(id)?.size ?? 0) > 0;
  }

  private userOf(socket: Socket): ChatUserId {
    return socket.data.user;
  }

  async handleConnection(socket: Socket) {
    const user = userFromToken(socket.handshake.auth?.token);
    if (!user) {
      socket.emit('auth:error');
      socket.disconnect(true);
      return;
    }
    socket.data.user = user;
    socket.join(room(user));
    // abriu o app: acorda o banco agora, sem segurar o handshake
    this.chat.warmup();

    const wasOnline = this.isOnline(user);
    if (!this.online.has(user)) this.online.set(user, new Set());
    this.online.get(user).add(socket.id);

    if (!wasOnline) this.emitTo(otherUser(user), 'presence', { user, online: true });

    // o que chegou enquanto estava fora vira "entregue" (✓✓ cinza pra quem mandou)
    this.emitStatus(otherUser(user), this.chat.markDelivered(user), (ids, at) => ({ ids, deliveredAt: at }));
  }

  // status resolvido em memória sai na hora; o que só o banco sabia sai quando ele responder
  private emitStatus(to: ChatUserId, change: StatusChange, payload: (ids: string[], at: Date) => object) {
    if (change.ids.length) this.emitTo(to, 'message:status', payload(change.ids, change.at));
    void change.more.then((ids) => {
      if (ids.length) this.emitTo(to, 'message:status', payload(ids, change.at));
    });
  }

  async handleDisconnect(socket: Socket) {
    const user = this.userOf(socket);
    if (!user) return;
    const set = this.online.get(user);
    set?.delete(socket.id);
    if (!this.isOnline(user)) {
      const at = new Date();
      this.chat.touchLastSeen(user, at);
      this.emitTo(otherUser(user), 'presence', { user, online: false, lastSeenAt: at });
    }
  }

  emitTo(user: ChatUserId, event: string, payload: unknown) {
    this.server.to(room(user)).emit(event, payload);
  }

  // mensagem nova vai pros dois (o outro celular de quem mandou também atualiza)
  broadcastMessage(author: ChatUserId, message: unknown) {
    this.emitTo(author, 'message:new', message);
    this.emitTo(otherUser(author), 'message:new', message);
  }

  @SubscribeMessage('message:send')
  async onSend(@ConnectedSocket() socket: Socket, @MessageBody() body: SendInput) {
    const user = this.userOf(socket);
    const t0 = performance.now();
    try {
      // o banco fica fora do caminho: a gravação vai pela fila (ChatQueueService)
      const { message, created } = await this.chat.send(user, body, this.isOnline(otherUser(user)));
      if (created) {
        this.broadcastMessage(user, message);
        // push sempre; o service worker decide se mostra. Nunca segura o envio
        void this.push.notify(otherUser(user), message);
      }
      this.log.debug(`message:send ${message.type}${created ? '' : ' (repetida)'} ack em ${(performance.now() - t0).toFixed(1)} ms`);
      return { ok: true, message };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  @SubscribeMessage('message:read')
  async onRead(@ConnectedSocket() socket: Socket, @MessageBody() body: { upTo: string }) {
    const user = this.userOf(socket);
    const upTo = new Date(body?.upTo);
    if (Number.isNaN(upTo.getTime())) return { ok: false };
    this.emitStatus(otherUser(user), this.chat.markRead(user, upTo), (ids, at) => ({ ids, readAt: at, deliveredAt: at }));
    return { ok: true };
  }

  @SubscribeMessage('message:delete')
  async onDelete(@ConnectedSocket() socket: Socket, @MessageBody() body: { id: string }) {
    const user = this.userOf(socket);
    const msg = await this.chat.remove(user, body?.id);
    if (!msg) return { ok: false };
    this.broadcastMessage(user, msg);
    // apagou pra todos: o arquivo sai do storage logo em seguida, fora do caminho do ack
    if (msg.mediaKey && !msg.mediaExpired) void this.dropMedia(user, msg.id, msg.mediaKey);
    return { ok: true };
  }

  private async dropMedia(user: ChatUserId, id: string, key: string) {
    try {
      await this.storage.remove(key);
      const out = await this.chat.markMediaExpired(id);
      if (out) this.broadcastMessage(user, out);
    } catch (e) {
      this.log.warn(`falha ao apagar mídia ${key}: ${(e as Error).message}`);
    }
  }

  @SubscribeMessage('message:react')
  async onReact(@ConnectedSocket() socket: Socket, @MessageBody() body: { id: string; emoji?: string | null }) {
    const user = this.userOf(socket);
    const msg = await this.chat.react(user, body?.id, body?.emoji);
    if (!msg) return { ok: false };
    this.broadcastMessage(msg.author as ChatUserId, msg);
    return { ok: true };
  }

  @SubscribeMessage('location:update')
  async onLocation(
    @ConnectedSocket() socket: Socket,
    @MessageBody() body: { lat: number; lng: number; accuracy?: number | null },
  ) {
    const user = this.userOf(socket);
    const { lat, lng } = body ?? ({} as any);
    const accuracy = Number.isFinite(body?.accuracy) ? Number(body.accuracy) : null;
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return { ok: false, error: 'localização inválida' };
    }
    const now = Date.now();
    if (now - (this.lastLocation.get(user) ?? 0) < LOCATION_MIN_INTERVAL_MS) return { ok: false, error: 'rápido demais' };
    this.lastLocation.set(user, now);
    const at = new Date(now);
    this.emitTo(otherUser(user), 'location:update', { user, lat, lng, accuracy, at });
    this.chat.saveLocation(user, lat, lng, accuracy, at);
    return { ok: true };
  }

  @SubscribeMessage('typing')
  onTyping(@ConnectedSocket() socket: Socket, @MessageBody() body: { on: boolean }) {
    const user = this.userOf(socket);
    this.emitTo(otherUser(user), 'typing', { user, on: !!body?.on });
  }
}
