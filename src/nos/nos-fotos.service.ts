import { ForbiddenException, HttpException, HttpStatus, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, LessThan, Repository } from 'typeorm';
import { randomBytes } from 'crypto';
import { ChatUserId, otherUser } from '../chat/chat-auth';
import { ChatStorage } from '../chat/chat-storage';
import { ChatGateway } from '../chat/chat.gateway';
import { ChatUploadsService } from '../chat/chat-uploads.service';
import { overLimit } from '../chat/rate-limit';
import { NosPhoto } from './nos-photo.entity';
import { bad, dataIso, isUniqueViolation } from './nos-valida';

const MB = 1024 * 1024;
export const FOTO_MAX = 8 * MB;
export const MUSICA_MAX = 15 * MB;
export const THUMB_MAX = 12 * 1024;
const FOTO_MIMES: Record<string, string> = { 'image/jpeg': 'jpg', 'image/webp': 'webp' };
// mesmas travas do chat: 120 envios por pessoa por hora
const FOTOS_POR_HORA = 120;
const MUSICAS_POR_HORA = 20;

export const FOTO_KEY_RE = /^nos\/(bruno|luana)\/[A-Za-z0-9_-]{6,80}\.(jpg|webp)$/;
export const MUSICA_KEY_RE = /^nos\/(bruno|luana)\/[A-Za-z0-9_-]{6,80}\.mp3$/;
const THUMB_RE = /^data:image\/(jpeg|webp|png);base64,[A-Za-z0-9+/]+={0,2}$/;

export type NosKind = 'photo' | 'place' | 'moment' | 'dream' | 'letter' | 'date';

// fotos permanentes + o que todo o módulo usa (aviso em tempo real, carga de fotos em lote)
@Injectable()
export class NosFotosService {
  private readonly log = new Logger('Nos');
  // id → key (a foto nunca muda; apagar tira daqui)
  private readonly keyCache = new Map<string, string>();

  constructor(
    @InjectRepository(NosPhoto) private readonly photos: Repository<NosPhoto>,
    private readonly db: DataSource,
    private readonly storage: ChatStorage,
    private readonly gateway: ChatGateway,
    private readonly uploads: ChatUploadsService,
  ) {}

  // nos:update para os dois, depois da resposta (não segura a requisição)
  notify(kind: NosKind, id: string, user: ChatUserId) {
    setImmediate(() => {
      try {
        const payload = { kind, id, user };
        this.gateway.emitTo(user, 'nos:update', payload);
        this.gateway.emitTo(otherUser(user), 'nos:update', payload);
      } catch (e) {
        this.log.warn(`nos:update não saiu: ${(e as Error).message}`);
      }
    });
  }

  out(p: NosPhoto) {
    return {
      id: p.id,
      key: p.key,
      createdBy: p.createdBy,
      width: p.width,
      height: p.height,
      size: p.size,
      thumb: p.thumb,
      takenAt: p.takenAt,
      createdAt: p.createdAt,
      // o front completa com o token: `${url}${token}`
      url: `${this.storage.publicApiUrl()}/nos/photos/${p.id}?k=`,
    };
  }

  // todas as fotos de uma lista de entidades numa consulta só (sem N+1)
  async load(ids: Iterable<string>) {
    const uniq = [...new Set(ids)];
    const map = new Map<string, ReturnType<NosFotosService['out']>>();
    if (!uniq.length) return map;
    for (const p of await this.photos.findBy({ id: In(uniq) })) map.set(p.id, this.out(p));
    return map;
  }

  // todas existem? (senão 400)
  async assertExist(ids: string[]) {
    if (!ids.length) return;
    const r = await this.db.query(`SELECT count(*)::int AS n FROM nos_photos WHERE id = ANY($1::uuid[])`, [ids]);
    if (r[0].n !== ids.length) throw bad('Alguma foto não existe mais');
  }

  // ===== envio =====

  async uploadUrl(user: ChatUserId, mime: string, size: number) {
    const ext = FOTO_MIMES[mime];
    if (!ext) throw bad('A foto precisa ser JPG ou WebP');
    if (!(Number.isFinite(size) && size > 0 && size <= FOTO_MAX)) throw bad('Foto grande demais: máximo 8 MB');
    if (overLimit(`nos-foto:${user}`, FOTOS_POR_HORA)) {
      throw new HttpException('Muitas fotos em pouco tempo, espera um pouquinho', HttpStatus.TOO_MANY_REQUESTS);
    }
    return this.link(user, `nos/${user}/${randomBytes(12).toString('base64url')}.${ext}`, mime, size);
  }

  async musicUploadUrl(user: ChatUserId, mime: string, size: number) {
    if (mime !== 'audio/mpeg') throw bad('A música precisa ser MP3 (audio/mpeg)');
    if (!(Number.isFinite(size) && size > 0 && size <= MUSICA_MAX)) throw bad('Música grande demais: máximo 15 MB');
    if (overLimit(`nos-musica:${user}`, MUSICAS_POR_HORA)) {
      throw new HttpException('Muitas músicas em pouco tempo, espera um pouquinho', HttpStatus.TOO_MANY_REQUESTS);
    }
    return this.link(user, `nos/${user}/${randomBytes(12).toString('base64url')}.mp3`, mime, size);
  }

  // registra em pending_uploads (teto diário/global; não usado em 2 h = apagado) e assina o PUT
  private async link(user: ChatUserId, key: string, mime: string, size: number) {
    await this.uploads.reserve(user, key, size);
    return { uploadUrl: await this.storage.uploadUrl(key, mime, size), method: 'PUT', headers: { 'Content-Type': mime }, key };
  }

  // a foto subiu: vira foto permanente (idempotente pela key)
  async create(user: ChatUserId, body: any) {
    const key = body?.key;
    if (typeof key !== 'string' || !FOTO_KEY_RE.test(key) || !key.startsWith(`nos/${user}/`)) throw bad('foto inválida');
    const dup = await this.photos.findOneBy({ key });
    if (dup) return { photo: this.out(dup) };

    const width = Number(body?.width);
    const height = Number(body?.height);
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 20000 || height > 20000) {
      throw bad('width/height inválidos');
    }
    let thumb: string | null = null;
    if (body?.thumb != null && body.thumb !== '') {
      if (typeof body.thumb !== 'string' || !THUMB_RE.test(body.thumb)) throw bad('thumb precisa ser um data URL de imagem');
      if (body.thumb.length > THUMB_MAX) throw bad('thumb grande demais: máximo 12 KB');
      thumb = body.thumb;
    }
    const takenAt = dataIso(body?.takenAt, 'takenAt');

    const size = await this.storage.size(key);
    if (size == null) throw bad('a foto não terminou de subir');
    if (size > FOTO_MAX) {
      await this.storage.remove(key).catch(() => undefined);
      throw bad('Foto grande demais: máximo 8 MB');
    }

    let photo: NosPhoto;
    try {
      photo = await this.photos.save(this.photos.create({ key, createdBy: user, width, height, size, thumb, takenAt }));
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      photo = await this.photos.findOneBy({ key });
    }
    await this.uploads.confirm(key).catch(() => undefined);
    this.notify('photo', photo.id, user);
    return { photo: this.out(photo) };
  }

  // álbum "Nossas fotos": mais novas primeiro, de 60 em 60
  async list(before: Date | null, limit: number) {
    const rows = await this.photos.find({
      where: before ? { createdAt: LessThan(before) } : {},
      order: { createdAt: 'DESC', id: 'DESC' },
      take: limit + 1,
    });
    return { photos: rows.slice(0, limit).map((p) => this.out(p)), hasMore: rows.length > limit };
  }

  async keyOf(id: string) {
    const hit = this.keyCache.get(id);
    if (hit) return hit;
    const row = await this.photos.findOne({ where: { id }, select: ['id', 'key'] });
    if (!row) return null;
    if (this.keyCache.size >= 5000) this.keyCache.delete(this.keyCache.keys().next().value);
    this.keyCache.set(id, row.key);
    return row.key;
  }

  // só quem enviou apaga; sai de todo lugar/momento/sonho onde estava
  async remove(user: ChatUserId, id: string) {
    const p = await this.photos.findOne({ where: { id }, select: ['id', 'key', 'createdBy'] });
    if (!p) throw new NotFoundException('foto não encontrada');
    if (p.createdBy !== user) throw new ForbiddenException('Só quem enviou pode apagar essa foto');

    const tocados = await this.db.transaction(async (m) => {
      // mesma conexão: uma depois da outra
      const places = await m.query(
        `UPDATE nos_places SET photo_ids = array_remove(photo_ids, $1::uuid), cover_photo_id = NULLIF(cover_photo_id, $1::uuid), updated_at = now()
          WHERE $1::uuid = ANY(photo_ids) OR cover_photo_id = $1::uuid RETURNING id`,
        [id],
      );
      const moments = await m.query(
        `UPDATE nos_moments SET photo_ids = array_remove(photo_ids, $1::uuid), updated_at = now() WHERE $1::uuid = ANY(photo_ids) RETURNING id`,
        [id],
      );
      const dreams = await m.query(
        `UPDATE nos_dreams SET photo_ids = array_remove(photo_ids, $1::uuid), updated_at = now() WHERE $1::uuid = ANY(photo_ids) RETURNING id`,
        [id],
      );
      await m.query(`DELETE FROM nos_photos WHERE id = $1`, [id]);
      // UPDATE ... RETURNING no driver pg vem como [linhas, quantidade]
      const ids = (r: any) => (Array.isArray(r?.[0]) ? r[0] : r).map((x: any) => x.id as string);
      return { places: ids(places), moments: ids(moments), dreams: ids(dreams) };
    });
    this.keyCache.delete(id);
    this.storage.remove(p.key).catch((e) => this.log.warn(`não consegui apagar ${p.key}: ${(e as Error).message}`));

    this.notify('photo', id, user);
    for (const x of tocados.places) this.notify('place', x, user);
    for (const x of tocados.moments) this.notify('moment', x, user);
    for (const x of tocados.dreams) this.notify('dream', x, user);
    return { ok: true };
  }
}
