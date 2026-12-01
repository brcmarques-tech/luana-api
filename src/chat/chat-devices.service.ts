import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { randomBytes } from 'crypto';
import { ChatUserId, CHAT_USERS, deviceIndex, deviceUse, hashToken } from './chat-auth';
import { ChatDevice } from './chat-device.entity';
import { semNulo } from './texto';

const REFRESH_MS = 2 * 60_000;
const FLUSH_MS = 5 * 60_000;
const MAX_DEVICES = 20; // por pessoa: passou disso, sai o usado há mais tempo

// tokens por aparelho: o login gera um aleatório e o banco só guarda o sha256
@Injectable()
export class ChatDevicesService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('ChatDevices');
  private readonly used = new Map<string, Date>();
  private timers: NodeJS.Timeout[] = [];

  constructor(@InjectRepository(ChatDevice) private readonly devices: Repository<ChatDevice>) {}

  async onModuleInit() {
    await this.refresh();
    deviceUse.onUse = (id) => this.used.set(id, new Date());
    this.timers.push(
      setInterval(() => void this.refresh().catch((e) => this.log.warn(`não reli os aparelhos: ${e.message}`)), REFRESH_MS),
      setInterval(() => void this.flushUse(), FLUSH_MS),
    );
    for (const t of this.timers) t.unref();
  }

  async onModuleDestroy() {
    for (const t of this.timers) clearInterval(t);
    await this.flushUse();
  }

  // relê do banco (outra instância/admin pode ter revogado); login que entrou
  // durante a leitura não some porque só sai quem é mais velho que o começo dela
  async refresh() {
    const started = Date.now();
    const rows = await this.devices.find({ select: ['id', 'user', 'tokenHash', 'createdAt'] });
    const live = new Set<string>();
    for (const r of rows) {
      if (!(r.user in CHAT_USERS)) continue;
      live.add(r.tokenHash);
      deviceIndex.set(r.tokenHash, { id: r.id, user: r.user as ChatUserId, createdAt: r.createdAt.getTime() });
    }
    for (const [hash, d] of deviceIndex) if (!live.has(hash) && d.createdAt < started) deviceIndex.delete(hash);
  }

  // novo aparelho: devolve o token (só aparece aqui, nunca mais)
  async create(user: ChatUserId, userAgent: string | undefined) {
    const token = randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);
    const now = new Date();
    const ins = await this.devices.insert({
      user,
      tokenHash,
      createdAt: now,
      lastUsedAt: now,
      userAgent: typeof userAgent === 'string' ? semNulo(userAgent).slice(0, 160) || null : null,
    });
    const id = ins.identifiers[0].id as string;
    deviceIndex.set(tokenHash, { id, user, createdAt: Date.now() });
    await this.trim(user).catch((e) => this.log.warn(`não limpei aparelhos antigos: ${e.message}`));
    return { token, id };
  }

  private async trim(user: ChatUserId) {
    const rows = await this.devices.find({ where: { user }, select: ['id', 'lastUsedAt', 'createdAt'] });
    if (rows.length <= MAX_DEVICES) return;
    const last = (d: ChatDevice) => (d.lastUsedAt ?? d.createdAt).getTime();
    const old = rows.sort((a, b) => last(b) - last(a)).slice(MAX_DEVICES).map((d) => d.id);
    await this.revokeIds(old);
  }

  async list(user: ChatUserId) {
    const rows = await this.devices.find({
      where: { user },
      select: ['id', 'createdAt', 'lastUsedAt', 'userAgent'],
      order: { createdAt: 'DESC' },
    });
    return rows.map((d) => ({
      id: d.id,
      createdAt: d.createdAt,
      lastUsedAt: this.used.get(d.id) ?? d.lastUsedAt,
      userAgent: d.userAgent,
    }));
  }

  // só aparelho do próprio usuário; devolve se achou
  async revoke(user: ChatUserId, id: string) {
    const row = await this.devices.findOne({ where: { id, user }, select: ['id'] });
    if (!row) return false;
    await this.revokeIds([id]);
    return true;
  }

  private async revokeIds(ids: string[]) {
    if (!ids.length) return;
    await this.devices.delete({ id: In(ids) });
    const gone = new Set(ids);
    for (const [hash, d] of deviceIndex) if (gone.has(d.id)) deviceIndex.delete(hash);
    for (const id of ids) this.used.delete(id);
  }

  // last_used_at em lote, no máximo a cada 5 min
  private async flushUse() {
    if (!this.used.size) return;
    const batch = [...this.used];
    this.used.clear();
    for (const [id, at] of batch) {
      await this.devices.update({ id }, { lastUsedAt: at }).catch(() => undefined);
    }
  }
}
