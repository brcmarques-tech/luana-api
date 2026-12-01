import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, LessThan, Not, Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { Message, MessageType } from './message.entity';
import { ChatUser } from './chat-user.entity';
import { CHAT_USERS, ChatUserId, otherUser } from './chat-auth';
import { ChatStorage, clientIdOfKey, extOf, validClientId, validateMedia } from './chat-storage';
import { ChatQueueService } from './chat-queue.service';
import { ChatUploadsService } from './chat-uploads.service';
import { intNaFaixa, numNaFaixa, reacaoValida, semNulo } from './texto';

export const MEDIA_TTL_DAYS = 7;
const PAGE_MAX = 60;
// mensagens recentes em memória: idempotência, status e reações sem ir no banco
const RECENT_MAX = 1000;
const RECENT_BOOT = 300;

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

// `more`: ids que só o banco conhecia (mensagens antigas), chegam depois da gravação
export interface StatusChange {
  ids: string[];
  at: Date;
  more: Promise<string[]>;
}

const THUMB_MAX = 12 * 1024;
// miniatura: só data URL de imagem comum, base64 puro (nada de svg/html)
const THUMB_RE = /^data:image\/(jpeg|webp|png);base64,[A-Za-z0-9+/=]+$/;
// posição mais velha que isso não aparece pro outro
export const LOCATION_MAX_AGE_MS = 2 * 3600_000;
const MEDIA_TYPES = ['image', 'video', 'audio'];
const UUID_RE = /^[0-9a-f-]{36}$/i;

@Injectable()
export class ChatService implements OnModuleInit {
  private readonly log = new Logger('ChatService');
  // por id e por clientId; a ordem do Map é a de chegada (a mais antiga sai primeiro)
  private readonly recent = new Map<string, Message>();
  private readonly byClient = new Map<string, Message>();
  // envio em andamento (mídia esperando o HEAD no storage) com o mesmo clientId
  private readonly sending = new Map<string, Promise<{ message: Message; created: boolean }>>();
  private lastTs = 0;
  private warming: Promise<unknown> | null = null;

  // reenvio de mensagem antiga descoberto só na gravação: o gateway manda a original
  onReplaced: ((msg: Message) => void) | null = null;

  // o banco recusou a mensagem (já confirmada pro celular): o gateway avisa os dois
  onFailed: ((msg: Message) => void) | null = null;

  constructor(
    @InjectRepository(Message) private readonly messages: Repository<Message>,
    @InjectRepository(ChatUser) private readonly users: Repository<ChatUser>,
    private readonly storage: ChatStorage,
    private readonly queue: ChatQueueService,
    private readonly uploads: ChatUploadsService,
  ) {
    queue.onInsertConflict = (m) => void this.reconcile(m);
    queue.onInsertDiscarded = (m) => {
      this.forget(m);
      this.onFailed?.(m);
    };
  }

  // garante as duas linhas de usuário e carrega as mensagens recentes
  async onModuleInit() {
    for (const [id, u] of Object.entries(CHAT_USERS)) {
      if (!(await this.users.findOneBy({ id }))) {
        await this.users.save({ id, name: u.name, lastSeenAt: null });
      }
    }
    const rows = await this.messages.find({ order: { createdAt: 'DESC' }, take: RECENT_BOOT });
    for (const m of rows.reverse()) this.remember(m);
  }

  // acorda o Neon em segundo plano (alguém abriu o app); sem ping periódico
  warmup() {
    this.warming ??= this.messages
      .query('SELECT 1')
      .catch(() => undefined)
      .finally(() => (this.warming = null));
  }

  private remember(m: Message) {
    this.recent.delete(m.id);
    this.recent.set(m.id, m);
    this.byClient.set(m.clientId, m);
    while (this.recent.size > RECENT_MAX) this.forget(this.recent.values().next().value);
    return m;
  }

  private forget(m: Message) {
    this.recent.delete(m.id);
    if (this.byClient.get(m.clientId) === m) this.byClient.delete(m.clientId);
  }

  // memória primeiro; se não estiver, espera a fila e lê do banco
  private async load(id: string) {
    const hit = this.recent.get(id);
    if (hit) return hit;
    await this.queue.drain();
    const row = await this.messages.findOneBy({ id });
    if (!row) return null;
    return this.recent.get(id) ?? this.remember(row);
  }

  // relógio da app estritamente crescente: rajada no mesmo ms não embaralha a ordem
  private now() {
    this.lastTs = Math.max(Date.now(), this.lastTs + 1);
    return new Date(this.lastTs);
  }

  async getUser(id: ChatUserId) {
    await this.queue.drain();
    return this.users.findOneBy({ id });
  }

  touchLastSeen(id: ChatUserId, at: Date) {
    this.queue.run(`visto ${id}`, () => this.users.update({ id }, { lastSeenAt: at }));
  }

  // página de histórico: as `limit` mais recentes antes de `before`, em ordem cronológica
  async page(before: Date | null, limit = 40) {
    await this.queue.drain();
    const take = Math.min(Math.max(limit, 1), PAGE_MAX);
    const rows = await this.messages.find({
      where: before ? { createdAt: LessThan(before) } : {},
      order: { createdAt: 'DESC' },
      take,
    });
    return { messages: rows.reverse(), hasMore: rows.length === take };
  }

  // idempotente pelo clientId: reenvio devolve a mesma mensagem. Não espera o banco
  async send(author: ChatUserId, input: SendInput, recipientOnline: boolean) {
    const clientId = input?.clientId;
    if (!validClientId(clientId)) throw new Error('clientId inválido');
    const known = this.byClient.get(clientId);
    if (known) return { message: known, created: false };
    const running = this.sending.get(clientId);
    if (running) return running.then((r) => ({ message: r.message, created: false }));

    const p = this.create(author, input, recipientOnline);
    this.sending.set(clientId, p);
    try {
      return await p;
    } finally {
      this.sending.delete(clientId);
    }
  }

  private async create(author: ChatUserId, input: SendInput, recipientOnline: boolean) {
    const type: MessageType = input.type ?? 'text';
    if (![...MEDIA_TYPES, 'text', 'location'].includes(type)) throw new Error('tipo inválido');
    const text = typeof input.text === 'string' ? semNulo(input.text).trim() : '';
    if (type === 'text' && !text) throw new Error('mensagem vazia');
    if (text.length > 8000) throw new Error('mensagem longa demais');
    if (type === 'location' && (!Number.isFinite(input.lat) || !Number.isFinite(input.lng))) {
      throw new Error('localização inválida');
    }

    // a mídia ainda confere o arquivo no storage (segurança); o INSERT vai pela fila igual
    const media = MEDIA_TYPES.includes(type) ? await this.checkMedia(author, type, input.clientId, input.media) : null;

    const createdAt = this.now();
    const message = this.messages.create({
      id: randomUUID(),
      clientId: input.clientId,
      author,
      type,
      text: text || null,
      // uuid inválido travaria a fila com erro de SQL
      replyToId: typeof input.replyToId === 'string' && UUID_RE.test(input.replyToId) ? input.replyToId : null,
      mediaKey: null,
      mediaMime: null,
      mediaSize: null,
      mediaWidth: null,
      mediaHeight: null,
      mediaDuration: null,
      mediaThumb: null,
      mediaExpiresAt: null,
      mediaExpired: false,
      lat: type === 'location' ? input.lat : null,
      lng: type === 'location' ? input.lng : null,
      reactions: {},
      createdAt,
      deliveredAt: recipientOnline ? createdAt : null,
      readAt: null,
      deletedAt: null,
      ...(media ?? {}),
    });
    this.remember(message);
    this.queue.insert(message);
    // a key foi usada: a limpeza de envios não pedidos não apaga mais
    if (media) this.queue.run(`upload usado ${media.mediaKey}`, () => this.uploads.confirm(media.mediaKey));
    return { message, created: true };
  }

  // o INSERT bateu num client_id que já estava no banco (reenvio de antes do restart)
  private async reconcile(dup: Message) {
    try {
      const real = await this.messages.findOneBy({ clientId: dup.clientId });
      if (!real) {
        this.log.error(`insert ignorado sem linha no banco: ${dup.id} (clientId ${dup.clientId})`);
        return;
      }
      this.forget(dup);
      this.remember(real);
      this.log.warn(`reenvio de mensagem antiga (clientId ${dup.clientId}): mantida a original ${real.id}`);
      this.onReplaced?.(real);
    } catch (e) {
      this.log.error(`falha ao reconciliar ${dup.clientId}: ${(e as Error).message}`);
    }
  }

  // confere a mídia já enviada pro storage e devolve as colunas a gravar
  private async checkMedia(author: ChatUserId, type: MessageType, clientId: string, m: MediaInput | null | undefined) {
    if (!m) throw new Error('mídia ausente');
    if (!this.storage.validKey(m.key, author)) throw new Error('chave de mídia inválida');
    // a key é chat/<autor>/<clientId>.<ext>: só a mensagem dona dela pode usar (nada de reaproveitar mídia alheia)
    if (clientIdOfKey(m.key) !== clientId) throw new Error('a mídia não é desta mensagem');
    if (typeof m.mime !== 'string') throw new Error('mime inválido');
    if (!m.key.endsWith('.' + extOf(m.mime))) throw new Error('mime não bate com o arquivo enviado');
    const real = await this.storage.size(m.key);
    if (real === null) throw new Error('arquivo da mídia não encontrado (envio não terminou?)');
    const err = validateMedia(type, m.mime, real);
    if (err) throw new Error(err);
    const thumb = m.thumb ?? null;
    if (thumb !== null && (typeof thumb !== 'string' || thumb.length > THUMB_MAX || !THUMB_RE.test(thumb))) {
      throw new Error('miniatura inválida ou maior que 12 KB');
    }
    return {
      mediaKey: m.key,
      mediaMime: m.mime,
      mediaSize: real,
      mediaWidth: intNaFaixa(m.width, 1, 20_000),
      mediaHeight: intNaFaixa(m.height, 1, 20_000),
      mediaDuration: numNaFaixa(m.duration, 0, 86_400),
      mediaThumb: thumb,
      mediaExpiresAt: new Date(Date.now() + MEDIA_TTL_DAYS * 24 * 3600 * 1000),
      mediaExpired: false,
    };
  }

  findOne(id: string) {
    return this.load(id);
  }

  // clientId já virou mensagem (ou está virando)? Então o link de envio dele não sai de novo
  async clientIdUsed(clientId: string) {
    if (this.byClient.has(clientId) || this.sending.has(clientId)) return true;
    await this.queue.drain();
    return this.messages.exist({ where: { clientId } });
  }

  // reação: emoji vazio/null remove a minha
  async react(user: ChatUserId, id: string, emoji: string | null | undefined) {
    if (typeof id !== 'string' || !UUID_RE.test(id)) return null;
    const value = typeof emoji === 'string' ? emoji.trim() : '';
    // só a lista fixa (vazio/null remove)
    if (value && !reacaoValida(value)) return null;
    const msg = await this.load(id);
    if (!msg || msg.deletedAt) return null;
    const reactions = { ...(msg.reactions ?? {}) };
    if (value) reactions[user] = value;
    else delete reactions[user];
    msg.reactions = reactions;
    this.queue.run(`reação ${id}`, () => this.messages.update({ id }, { reactions }));
    return msg;
  }

  // arquivo apagado do storage: a linha fica, com a miniatura
  async markMediaExpired(id: string) {
    const msg = await this.load(id);
    if (!msg) return null;
    msg.mediaExpired = true;
    this.queue.run(`mídia expirada ${id}`, () => this.messages.update({ id }, { mediaExpired: true }));
    return msg;
  }

  // soma das mídias que ainda estão no servidor
  async storageUsage() {
    await this.queue.drain();
    const r = await this.messages
      .createQueryBuilder('m')
      .select('COALESCE(SUM(m.media_size), 0)', 'used')
      .addSelect('COUNT(*)', 'files')
      .where('m.media_key IS NOT NULL AND m.media_expired = false')
      .getRawOne();
    return { usedBytes: Number(r.used), activeFiles: Number(r.files) };
  }

  saveLocation(id: ChatUserId, lat: number, lng: number, accuracy: number | null, at: Date) {
    this.queue.run(`localização ${id}`, () =>
      this.users.update({ id }, { lastLat: lat, lastLng: lng, lastAccuracy: accuracy, lastLocAt: at }),
    );
  }

  async locations() {
    await this.queue.drain();
    const rows = await this.users.find();
    const out: Record<string, { lat: number; lng: number; accuracy: number | null; at: Date } | null> = {};
    const fresh = Date.now() - LOCATION_MAX_AGE_MS;
    for (const id of Object.keys(CHAT_USERS)) {
      const u = rows.find((r) => r.id === id);
      out[id] = u && u.lastLat !== null && u.lastLng !== null && u.lastLocAt && u.lastLocAt.getTime() >= fresh
        ? { lat: u.lastLat, lng: u.lastLng, accuracy: u.lastAccuracy, at: u.lastLocAt }
        : null;
    }
    return out;
  }

  // posição velha não fica guardada (roda 1x por dia)
  clearOldLocations() {
    const before = new Date(Date.now() - LOCATION_MAX_AGE_MS);
    return new Promise<number>((resolve) =>
      this.queue.run('limpar localizações velhas', async () => {
        const r = await this.users.update(
          { lastLocAt: LessThan(before) },
          { lastLat: null, lastLng: null, lastAccuracy: null, lastLocAt: null },
        );
        resolve(r.affected ?? 0);
      }),
    );
  }

  // UPDATE … RETURNING id pela fila: devolve só os ids que a memória não tinha resolvido
  private later(label: string, known: string[], sql: () => Promise<string[]>, apply: (m: Message) => boolean) {
    return new Promise<string[]>((resolve) => {
      this.queue.run(label, async () => {
        const ids = await sql();
        const seen = new Set(known);
        resolve(
          ids.filter((id) => {
            if (seen.has(id)) return false;
            const m = this.recent.get(id);
            return !m || apply(m);
          }),
        );
      });
    });
  }

  // quem acabou de conectar recebe tudo que estava pendente: marca como entregue
  markDelivered(recipient: ChatUserId): StatusChange {
    const at = new Date();
    const from = otherUser(recipient);
    const apply = (m: Message) => (m.deliveredAt ? false : ((m.deliveredAt = at), true));
    const ids: string[] = [];
    for (const m of this.recent.values()) if (m.author === from && apply(m)) ids.push(m.id);
    const more = this.later(
      `entregue p/ ${recipient}`,
      ids,
      async () => {
        const r = await this.messages
          .createQueryBuilder()
          .update(Message)
          .set({ deliveredAt: at })
          .where('author = :from AND delivered_at IS NULL', { from })
          .returning('id')
          .execute();
        return (r.raw as { id: string }[]).map((x) => x.id);
      },
      apply,
    );
    return { ids, at, more };
  }

  // leu até a mensagem `upTo` (inclusive): marca como lidas as do outro
  markRead(reader: ChatUserId, upTo: Date): StatusChange {
    const at = new Date();
    const from = otherUser(reader);
    // +1 ms: o banco guarda microssegundos e o JSON só leva milissegundos
    const limit = new Date(upTo.getTime() + 1);
    const apply = (m: Message) => (m.readAt ? false : ((m.readAt = at), (m.deliveredAt = at), true));
    const ids: string[] = [];
    for (const m of this.recent.values()) if (m.author === from && m.createdAt <= limit && apply(m)) ids.push(m.id);
    const more = this.later(
      `lido por ${reader}`,
      ids,
      async () => {
        const r = await this.messages
          .createQueryBuilder()
          .update(Message)
          .set({ readAt: at, deliveredAt: at })
          .where('author = :from AND read_at IS NULL AND created_at <= :limit', { from, limit })
          .returning('id')
          .execute();
        return (r.raw as { id: string }[]).map((x) => x.id);
      },
      apply,
    );
    return { ids, at, more };
  }

  // apagar pra todos: só quem enviou
  async remove(author: ChatUserId, id: string) {
    if (typeof id !== 'string' || !UUID_RE.test(id)) return null;
    const msg = await this.load(id);
    if (!msg || msg.author !== author || msg.deletedAt) return null;
    const patch = { deletedAt: new Date(), text: null, lat: null, lng: null, mediaThumb: null };
    Object.assign(msg, patch);
    this.queue.run(`apagar ${id}`, () => this.messages.update({ id }, patch));
    return msg;
  }

  async countUnread(reader: ChatUserId) {
    await this.queue.drain();
    return this.messages.count({ where: { author: otherUser(reader), readAt: IsNull(), deletedAt: IsNull() } });
  }

  // mídia com prazo vencido e ainda não marcada (usado pela limpeza)
  async findExpiredMedia(now = new Date()) {
    await this.queue.drain();
    return this.messages.find({
      where: { mediaExpired: false, mediaKey: Not(IsNull()), mediaExpiresAt: LessThan(now) },
      take: 200,
    });
  }
}
