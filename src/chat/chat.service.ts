import { Injectable, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, LessThan, LessThanOrEqual, Not, Repository } from 'typeorm';
import { Message, MessageType } from './message.entity';
import { ChatUser } from './chat-user.entity';
import { CHAT_USERS, ChatUserId, otherUser } from './chat-auth';
import { ChatStorage, extOf, validateMedia } from './chat-storage';

export const MEDIA_TTL_DAYS = 7;
const PAGE_MAX = 60;

export interface SendInput {
  clientId: string;
  type?: MessageType;
  text?: string | null;
  replyToId?: string | null;
  lat?: number | null;
  lng?: number | null;
  media?: MediaInput | null;
}

export interface MediaInput {
  key: string;
  mime: string;
  size: number;
  width?: number | null;
  height?: number | null;
  duration?: number | null;
  thumb?: string | null;
}

const THUMB_MAX = 12 * 1024;
const MEDIA_TYPES = ['image', 'video', 'audio'];
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

@Injectable()
export class ChatService implements OnModuleInit {
  constructor(
    @InjectRepository(Message) private readonly messages: Repository<Message>,
    @InjectRepository(ChatUser) private readonly users: Repository<ChatUser>,
    private readonly storage: ChatStorage,
  ) {}

  // garante as duas linhas de usuário
  async onModuleInit() {
    for (const [id, u] of Object.entries(CHAT_USERS)) {
      if (!(await this.users.findOneBy({ id }))) {
        await this.users.save({ id, name: u.name, lastSeenAt: null });
      }
    }
  }

  getUser(id: ChatUserId) {
    return this.users.findOneBy({ id });
  }

  touchLastSeen(id: ChatUserId) {
    return this.users.update({ id }, { lastSeenAt: new Date() });
  }

  // página de histórico: as `limit` mais recentes antes de `before`, em ordem cronológica
  async page(before: Date | null, limit = 40) {
    const take = Math.min(Math.max(limit, 1), PAGE_MAX);
    const rows = await this.messages.find({
      where: before ? { createdAt: LessThan(before) } : {},
      order: { createdAt: 'DESC' },
      take,
    });
    return { messages: rows.reverse(), hasMore: rows.length === take };
  }

  // idempotente pelo clientId: reenvio devolve a mesma mensagem
  async send(author: ChatUserId, input: SendInput, recipientOnline: boolean) {
    const existing = await this.messages.findOneBy({ clientId: input.clientId });
    if (existing) return { message: existing, created: false };

    const type: MessageType = input.type ?? 'text';
    if (![...MEDIA_TYPES, 'text', 'location'].includes(type)) throw new Error('tipo inválido');
    const text = (input.text ?? '').trim();
    if (type === 'text' && !text) throw new Error('mensagem vazia');
    if (text.length > 8000) throw new Error('mensagem longa demais');
    if (type === 'location' && (!Number.isFinite(input.lat) || !Number.isFinite(input.lng))) {
      throw new Error('localização inválida');
    }

    const media = MEDIA_TYPES.includes(type) ? await this.checkMedia(author, type, input.media) : null;

    const message = await this.messages.save(
      this.messages.create({
        clientId: input.clientId,
        author,
        type,
        text: text || null,
        replyToId: input.replyToId ?? null,
        lat: type === 'location' ? input.lat : null,
        lng: type === 'location' ? input.lng : null,
        deliveredAt: recipientOnline ? new Date() : null,
        ...(media ?? {}),
      }),
    );
    return { message, created: true };
  }

  // confere a mídia já enviada pro storage e devolve as colunas a gravar
  private async checkMedia(author: ChatUserId, type: MessageType, m: MediaInput | null | undefined) {
    if (!m) throw new Error('mídia ausente');
    if (!this.storage.validKey(m.key, author)) throw new Error('chave de mídia inválida');
    if (!m.key.endsWith('.' + extOf(m.mime))) throw new Error('mime não bate com o arquivo enviado');
    const real = await this.storage.size(m.key);
    if (real === null) throw new Error('arquivo da mídia não encontrado (envio não terminou?)');
    const err = validateMedia(type, m.mime, real);
    if (err) throw new Error(err);
    const thumb = m.thumb ?? null;
    if (thumb !== null && (typeof thumb !== 'string' || !thumb.startsWith('data:image/') || thumb.length > THUMB_MAX)) {
      throw new Error('miniatura inválida ou maior que 12 KB');
    }
    return {
      mediaKey: m.key,
      mediaMime: m.mime,
      mediaSize: real,
      mediaWidth: num(m.width) !== null ? Math.round(m.width) : null,
      mediaHeight: num(m.height) !== null ? Math.round(m.height) : null,
      mediaDuration: num(m.duration),
      mediaThumb: thumb,
      mediaExpiresAt: new Date(Date.now() + MEDIA_TTL_DAYS * 24 * 3600 * 1000),
      mediaExpired: false,
    };
  }

  findOne(id: string) {
    return this.messages.findOneBy({ id });
  }

  // reação: emoji vazio/null remove a minha
  async react(user: ChatUserId, id: string, emoji: string | null | undefined) {
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) return null;
    const msg = await this.messages.findOneBy({ id, deletedAt: IsNull() });
    if (!msg) return null;
    const value = typeof emoji === 'string' ? emoji.trim() : '';
    if (value.length > 16) return null;
    const reactions = { ...(msg.reactions ?? {}) };
    if (value) reactions[user] = value;
    else delete reactions[user];
    await this.messages.update({ id }, { reactions });
    msg.reactions = reactions;
    return msg;
  }

  // arquivo apagado do storage: a linha fica, com a miniatura
  async markMediaExpired(id: string) {
    await this.messages.update({ id }, { mediaExpired: true });
    return this.messages.findOneBy({ id });
  }

  // soma das mídias que ainda estão no servidor
  async storageUsage() {
    const r = await this.messages
      .createQueryBuilder('m')
      .select('COALESCE(SUM(m.media_size), 0)', 'used')
      .addSelect('COUNT(*)', 'files')
      .where('m.media_key IS NOT NULL AND m.media_expired = false')
      .getRawOne();
    return { usedBytes: Number(r.used), activeFiles: Number(r.files) };
  }

  saveLocation(id: ChatUserId, lat: number, lng: number, accuracy: number | null, at: Date) {
    return this.users.update({ id }, { lastLat: lat, lastLng: lng, lastAccuracy: accuracy, lastLocAt: at });
  }

  async locations() {
    const rows = await this.users.find();
    const out: Record<string, { lat: number; lng: number; accuracy: number | null; at: Date } | null> = {};
    for (const id of Object.keys(CHAT_USERS)) {
      const u = rows.find((r) => r.id === id);
      out[id] = u && u.lastLat !== null && u.lastLng !== null
        ? { lat: u.lastLat, lng: u.lastLng, accuracy: u.lastAccuracy, at: u.lastLocAt }
        : null;
    }
    return out;
  }

  // quem acabou de conectar recebe tudo que estava pendente: marca como entregue
  async markDelivered(recipient: ChatUserId) {
    const now = new Date();
    const pending = await this.messages.find({
      select: { id: true },
      where: { author: otherUser(recipient), deliveredAt: IsNull() },
    });
    if (!pending.length) return [];
    await this.messages.update({ author: otherUser(recipient), deliveredAt: IsNull() }, { deliveredAt: now });
    return pending.map((m) => m.id);
  }

  // leu até a mensagem `upTo` (inclusive): marca como lidas as do outro
  async markRead(reader: ChatUserId, upTo: Date) {
    const now = new Date();
    // +1 ms: o banco guarda microssegundos e o JSON só leva milissegundos
    const where = { author: otherUser(reader), readAt: IsNull(), createdAt: LessThanOrEqual(new Date(upTo.getTime() + 1)) };
    const unread = await this.messages.find({ select: { id: true }, where });
    if (!unread.length) return { ids: [], at: now };
    await this.messages.update(where, { readAt: now, deliveredAt: now });
    return { ids: unread.map((m) => m.id), at: now };
  }

  // apagar pra todos: só quem enviou
  async remove(author: ChatUserId, id: string) {
    const msg = await this.messages.findOneBy({ id, author, deletedAt: IsNull() });
    if (!msg) return null;
    msg.deletedAt = new Date();
    msg.text = null;
    msg.lat = null;
    msg.lng = null;
    msg.mediaThumb = null;
    return this.messages.save(msg);
  }

  countUnread(reader: ChatUserId) {
    return this.messages.count({ where: { author: otherUser(reader), readAt: IsNull(), deletedAt: IsNull() } });
  }

  // mídia com prazo vencido e ainda não marcada (usado pela limpeza)
  findExpiredMedia(now = new Date()) {
    return this.messages.find({
      where: { mediaExpired: false, mediaKey: Not(IsNull()), mediaExpiresAt: LessThan(now) },
      take: 200,
    });
  }
}
