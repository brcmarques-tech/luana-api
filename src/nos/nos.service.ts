import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DataSource, IsNull, Repository } from 'typeorm';
import { CHAT_USERS, ChatUserId, otherUser } from '../chat/chat-auth';
import { ChatStorage, validClientId } from '../chat/chat-storage';
import { ChatPushService } from '../chat/chat-push.service';
import { ChatUploadsService } from '../chat/chat-uploads.service';
import { NosFotosService, MUSICA_KEY_RE, MUSICA_MAX } from './nos-fotos.service';
import { NosMusic, NosPlace, levelOf } from './nos-place.entity';
import { NosMoment } from './nos-moment.entity';
import { NosDream } from './nos-dream.entity';
import { LETTER_WHEN, LetterWhen, NosLetter } from './nos-letter.entity';
import { DATE_KINDS, DateKind, NosDate } from './nos-date.entity';
import {
  TEXTO_MAX,
  TITULO_MAX,
  abreEm,
  bad,
  dataIso,
  dia,
  diaIso,
  emoji,
  idsDeFotos,
  isUniqueViolation,
  mes,
  mesDiaSP,
  tem,
  texto,
  uuidOk,
} from './nos-valida';

type Foto = ReturnType<NosFotosService['out']>;
type Fotos = Map<string, Foto>;

export const MUSICAS_NOSSAS = ['antes-do-primeiro-beijo', 'kimi-datta', 'cetait-toi', 'neoyeosseo', 'eto-ty'];
const FOTOS_POR_LUGAR = 500;

const fotosDe = (ids: string[], map: Fotos) => ids.map((id) => map.get(id)).filter(Boolean) as Foto[];

// semente das datas (quando a lista está vazia)
const SEMENTE: Array<Pick<NosDate, 'clientId' | 'title' | 'date' | 'kind' | 'yearly' | 'emoji'>> = [
  { clientId: 'semente_namoro', title: 'Começamos a namorar', date: '2025-06-17', kind: 'namoro', yearly: true, emoji: '💕' },
  { clientId: 'semente_noivado', title: 'Noivado', date: '2025-12-25', kind: 'noivado', yearly: true, emoji: '💍' },
];

@Injectable()
export class NosService {
  private readonly log = new Logger('Nos');

  constructor(
    @InjectRepository(NosPlace) private readonly places: Repository<NosPlace>,
    @InjectRepository(NosMoment) private readonly moments: Repository<NosMoment>,
    @InjectRepository(NosDream) private readonly dreams: Repository<NosDream>,
    @InjectRepository(NosLetter) private readonly letters: Repository<NosLetter>,
    @InjectRepository(NosDate) private readonly dates: Repository<NosDate>,
    private readonly db: DataSource,
    private readonly fotos: NosFotosService,
    private readonly storage: ChatStorage,
    private readonly uploads: ChatUploadsService,
    private readonly push: ChatPushService,
  ) {}

  private async placeOk(v: unknown): Promise<string | null> {
    if (v == null || v === '') return null;
    if (!uuidOk(v)) throw bad('placeId inválido');
    if (!(await this.places.exist({ where: { id: v } }))) throw bad('Esse lugar não existe mais');
    return v;
  }

  private async fotosOk(v: unknown) {
    const ids = idsDeFotos(v);
    await this.fotos.assertExist(ids);
    return ids;
  }

  // ===================== lugares =====================

  private placeBase(p: NosPlace) {
    return {
      id: p.id,
      level: levelOf(p),
      country: p.country,
      countryName: p.countryName,
      admin1: p.admin1,
      admin1Name: p.admin1Name,
      city: p.city,
      lat: p.lat,
      lng: p.lng,
      title: p.title,
      text: p.text,
      music: p.music,
      coverPhotoId: p.coverPhotoId,
      createdBy: p.createdBy,
      updatedAt: p.updatedAt,
    };
  }

  private async placeFull(p: NosPlace) {
    const map = await this.fotos.load(p.photoIds);
    return { ...this.placeBase(p), photos: fotosDe(p.photoIds, map) };
  }

  private async getPlace(id: string) {
    const p = await this.places.findOneBy({ id });
    if (!p) throw new NotFoundException('lugar não encontrado');
    return p;
  }

  // pinos do mapa: só a capa (todas as capas numa consulta)
  async listPlaces() {
    const rows = await this.places.find({ order: { updatedAt: 'DESC' } });
    const coverOf = (p: NosPlace) => p.coverPhotoId ?? p.photoIds[0] ?? null;
    const map = await this.fotos.load(rows.map(coverOf).filter(Boolean) as string[]);
    return {
      places: rows.map((p) => ({ ...this.placeBase(p), photoCount: p.photoIds.length, cover: map.get(coverOf(p)) ?? null })),
    };
  }

  async place(id: string) {
    return { place: await this.placeFull(await this.getPlace(id)) };
  }

  // idempotente por (country, admin1 ou '', city ou ''); nível: país, estado ou cidade
  async createPlace(user: ChatUserId, body: any) {
    const country = typeof body?.country === 'string' ? body.country.trim().toUpperCase() : '';
    if (!/^[A-Z]{2}$/.test(country)) throw bad('country precisa ser o código ISO de 2 letras (ex.: BR)');
    const countryName = texto(body?.countryName, 'countryName', TITULO_MAX, true);
    const admin1 = texto(body?.admin1, 'admin1', TITULO_MAX) ?? '';
    const admin1Name = texto(body?.admin1Name, 'admin1Name', TITULO_MAX) ?? admin1;
    const city = texto(body?.city, 'city', TITULO_MAX) ?? '';
    const lat = body?.lat;
    const lng = body?.lng;
    if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) throw bad('lat inválida (-90 a 90)');
    if (typeof lng !== 'number' || !Number.isFinite(lng) || lng < -180 || lng > 180) throw bad('lng inválida (-180 a 180)');

    const r = await this.places
      .createQueryBuilder()
      .insert()
      .into(NosPlace)
      .values({ country, countryName, admin1, admin1Name, city, lat, lng, createdBy: user, music: null })
      .orIgnore()
      .returning(['id'])
      .execute();
    const p = await this.places.findOneBy({ country, admin1, city });
    if (r.raw?.length) this.fotos.notify('place', p.id, user);
    return { place: await this.placeFull(p) };
  }

  private async musica(v: unknown): Promise<NosMusic> {
    if (v == null) return null;
    if (typeof v !== 'object') throw bad('music inválida');
    const m = v as any;
    if (m.kind === 'nossa') {
      if (!MUSICAS_NOSSAS.includes(m.id)) throw bad('Essa música nossa não existe');
      return { kind: 'nossa', id: m.id };
    }
    if (m.kind === 'arquivo') {
      if (typeof m.key !== 'string' || !MUSICA_KEY_RE.test(m.key)) throw bad('Arquivo de música inválido');
      const name = texto(m.name, 'nome da música', TITULO_MAX) ?? 'Música';
      const size = await this.storage.size(m.key);
      if (size == null) throw bad('a música não terminou de subir');
      if (size > MUSICA_MAX) throw bad('Música grande demais: máximo 15 MB');
      return { kind: 'arquivo', key: m.key, name };
    }
    throw bad("music.kind precisa ser 'nossa' ou 'arquivo'");
  }

  // mp3 que nenhum lugar usa mais sai do storage
  private async soltarMusica(key: string | undefined) {
    if (!key) return;
    const r = await this.db.query(`SELECT EXISTS (SELECT 1 FROM nos_places WHERE music->>'key' = $1) AS used`, [key]);
    if (!r[0]?.used) await this.storage.remove(key).catch((e) => this.log.warn(`não consegui apagar ${key}: ${(e as Error).message}`));
  }

  // PUT do lugar: trava a linha (FOR UPDATE) e grava SÓ os campos enviados.
  // photoIds = nova ORDEM: as enviadas vêm primeiro (as novas entram), as que NÃO vieram continuam, no fim.
  // Lista velha nunca apaga foto; tirar é DELETE /places/:id/photos/:photoId ou photoIdsExact: true (substitui tudo).
  async updatePlace(user: ChatUserId, id: string, body: any) {
    // validação (pode ir ao storage) antes de abrir a transação
    const patch: Partial<NosPlace> = {};
    if (tem(body, 'title')) patch.title = texto(body.title, 'title', TITULO_MAX);
    if (tem(body, 'text')) patch.text = texto(body.text, 'text', TEXTO_MAX);
    if (tem(body, 'music')) patch.music = await this.musica(body.music);
    const ordem = tem(body, 'photoIds') ? await this.fotosOk(body.photoIds) : undefined;
    const exato = body?.photoIdsExact === true;
    let capa: string | null | undefined;
    if (tem(body, 'coverPhotoId')) capa = body.coverPhotoId == null || body.coverPhotoId === '' ? null : (await this.fotosOk([body.coverPhotoId]))[0];

    const oldKey = await this.db.transaction(async (m) => {
      const p = await m.getRepository(NosPlace).findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!p) throw new NotFoundException('lugar não encontrado');
      let photoIds = p.photoIds;
      let cover = p.coverPhotoId;
      if (ordem) {
        photoIds = exato ? ordem : [...ordem, ...p.photoIds.filter((x) => !ordem.includes(x))];
        if (cover && !photoIds.includes(cover)) cover = null;
      }
      if (capa !== undefined) {
        // capa que não estava no lugar entra no fim
        if (capa && !photoIds.includes(capa)) photoIds = [...photoIds, capa];
        cover = capa;
      }
      if (photoIds.length > FOTOS_POR_LUGAR) throw bad(`No máximo ${FOTOS_POR_LUGAR} fotos por lugar`);
      if (ordem || capa !== undefined) {
        patch.photoIds = photoIds;
        patch.coverPhotoId = cover;
      }
      if (Object.keys(patch).length) await m.update(NosPlace, { id }, patch);
      return p.music?.kind === 'arquivo' ? p.music.key : undefined;
    });

    const saved = await this.getPlace(id);
    const newKey = saved.music?.kind === 'arquivo' ? saved.music.key : undefined;
    if (newKey) await this.uploads.confirm(newKey).catch(() => undefined);
    if (oldKey && oldKey !== newKey) await this.soltarMusica(oldKey);
    this.fotos.notify('place', id, user);
    return { place: await this.placeFull(saved) };
  }

  async addPlacePhoto(user: ChatUserId, id: string, photoId: unknown) {
    if (!uuidOk(photoId)) throw bad('photoId inválido');
    const pid = photoId.toLowerCase();
    await this.fotos.assertExist([pid]);
    // um comando só: atômico contra outros POST/PUT/DELETE no mesmo lugar
    const r = await this.db.query(
      `UPDATE nos_places SET photo_ids = array_append(photo_ids, $2::uuid), updated_at = now()
        WHERE id = $1 AND NOT ($2::uuid = ANY(photo_ids)) AND cardinality(photo_ids) < $3 RETURNING id`,
      [id, pid, FOTOS_POR_LUGAR],
    );
    const p = await this.getPlace(id);
    if (!r[1] && !p.photoIds.includes(pid)) throw bad(`No máximo ${FOTOS_POR_LUGAR} fotos por lugar`);
    if (r[1]) this.fotos.notify('place', id, user);
    return { place: await this.placeFull(p) };
  }

  async removePlacePhoto(user: ChatUserId, id: string, photoId: string) {
    await this.getPlace(id);
    await this.db.query(
      `UPDATE nos_places SET photo_ids = array_remove(photo_ids, $2::uuid), cover_photo_id = NULLIF(cover_photo_id, $2::uuid), updated_at = now()
        WHERE id = $1 AND ($2::uuid = ANY(photo_ids) OR cover_photo_id = $2::uuid)`,
      [id, photoId],
    );
    this.fotos.notify('place', id, user);
    return this.place(id);
  }

  // apaga só o lugar: as fotos continuam no álbum; momentos/sonhos perdem o vínculo
  async deletePlace(user: ChatUserId, id: string) {
    const p = await this.getPlace(id);
    await this.db.transaction(async (m) => {
      await m.query(`UPDATE nos_moments SET place_id = NULL WHERE place_id = $1`, [id]);
      await m.query(`UPDATE nos_dreams SET place_id = NULL WHERE place_id = $1`, [id]);
      await m.query(`DELETE FROM nos_places WHERE id = $1`, [id]);
    });
    if (p.music?.kind === 'arquivo') await this.soltarMusica(p.music.key);
    this.fotos.notify('place', id, user);
    return { ok: true };
  }

  // ===================== linha do tempo =====================

  private momentOut(m: NosMoment, map: Fotos) {
    return {
      id: m.id,
      clientId: m.clientId,
      month: m.month,
      day: m.day,
      title: m.title,
      text: m.text,
      photos: fotosDe(m.photoIds, map),
      placeId: m.placeId,
      createdBy: m.createdBy,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
    };
  }

  private async momentFull(m: NosMoment) {
    return this.momentOut(m, await this.fotos.load(m.photoIds));
  }

  async timeline() {
    const rows = await this.moments
      .createQueryBuilder('m')
      .orderBy('m.month', 'ASC')
      .addOrderBy('m.day', 'ASC', 'NULLS FIRST')
      .addOrderBy('m.createdAt', 'ASC')
      .getMany();
    const map = await this.fotos.load(rows.flatMap((m) => m.photoIds));
    return { moments: rows.map((m) => this.momentOut(m, map)) };
  }

  async createMoment(user: ChatUserId, body: any) {
    const clientId = body?.clientId;
    if (!validClientId(clientId)) throw bad('clientId inválido');
    const dup = await this.moments.findOneBy({ clientId });
    if (dup) return { moment: await this.momentFull(dup) };

    const month = mes(body?.month);
    const data = {
      clientId,
      month,
      day: dia(body?.day, month),
      title: texto(body?.title, 'title', TITULO_MAX, true),
      text: texto(body?.text, 'text', TEXTO_MAX),
      photoIds: await this.fotosOk(body?.photoIds),
      placeId: await this.placeOk(body?.placeId),
      createdBy: user,
    };
    let m: NosMoment;
    try {
      m = await this.moments.save(this.moments.create(data));
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      m = await this.moments.findOneBy({ clientId });
    }
    this.fotos.notify('moment', m.id, user);
    return { moment: await this.momentFull(m) };
  }

  // trava a linha e grava só o que veio (PUT de texto não sobrescreve fotos mexidas ao mesmo tempo)
  async updateMoment(user: ChatUserId, id: string, body: any) {
    const patch: Partial<NosMoment> = {};
    if (tem(body, 'title')) patch.title = texto(body.title, 'title', TITULO_MAX, true);
    if (tem(body, 'text')) patch.text = texto(body.text, 'text', TEXTO_MAX);
    if (tem(body, 'photoIds')) patch.photoIds = await this.fotosOk(body.photoIds);
    if (tem(body, 'placeId')) patch.placeId = await this.placeOk(body.placeId);
    await this.db.transaction(async (m) => {
      const cur = await m.getRepository(NosMoment).findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!cur) throw new NotFoundException('momento não encontrado');
      const month = tem(body, 'month') ? mes(body.month) : cur.month;
      if (tem(body, 'month')) patch.month = month;
      if (tem(body, 'day')) patch.day = dia(body.day, month);
      else if (tem(body, 'month') && cur.day != null) patch.day = dia(cur.day, month); // o dia ainda cabe no mês novo?
      if (Object.keys(patch).length) await m.update(NosMoment, { id }, patch);
    });
    this.fotos.notify('moment', id, user);
    return { moment: await this.momentFull(await this.moments.findOneBy({ id })) };
  }

  async deleteMoment(user: ChatUserId, id: string) {
    const r = await this.moments.delete({ id });
    if (!r.affected) throw new NotFoundException('momento não encontrado');
    this.fotos.notify('moment', id, user);
    return { ok: true };
  }

  // ===================== sonhos =====================

  private dreamOut(d: NosDream, map: Fotos) {
    return {
      id: d.id,
      title: d.title,
      text: d.text,
      emoji: d.emoji,
      done: d.done,
      doneAt: d.doneAt,
      photos: fotosDe(d.photoIds, map),
      placeId: d.placeId,
      createdBy: d.createdBy,
      createdAt: d.createdAt,
    };
  }

  private async dreamFull(d: NosDream) {
    return this.dreamOut(d, await this.fotos.load(d.photoIds));
  }

  async listDreams() {
    const rows = await this.dreams.find({ order: { createdAt: 'ASC' } });
    const map = await this.fotos.load(rows.flatMap((d) => d.photoIds));
    return { dreams: rows.map((d) => this.dreamOut(d, map)) };
  }

  async createDream(user: ChatUserId, body: any) {
    const clientId = body?.clientId;
    if (!validClientId(clientId)) throw bad('clientId inválido');
    const dup = await this.dreams.findOneBy({ clientId });
    if (dup) return { dream: await this.dreamFull(dup) };
    const data = {
      clientId,
      title: texto(body?.title, 'title', TITULO_MAX, true),
      text: texto(body?.text, 'text', TEXTO_MAX),
      emoji: emoji(body?.emoji),
      photoIds: await this.fotosOk(body?.photoIds),
      placeId: await this.placeOk(body?.placeId),
      createdBy: user,
    };
    let d: NosDream;
    try {
      d = await this.dreams.save(this.dreams.create(data));
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      d = await this.dreams.findOneBy({ clientId });
    }
    this.fotos.notify('dream', d.id, user);
    return { dream: await this.dreamFull(d) };
  }

  private async getDream(id: string) {
    const d = await this.dreams.findOneBy({ id });
    if (!d) throw new NotFoundException('sonho não encontrado');
    return d;
  }

  async updateDream(user: ChatUserId, id: string, body: any) {
    const patch: Partial<NosDream> = {};
    if (tem(body, 'title')) patch.title = texto(body.title, 'title', TITULO_MAX, true);
    if (tem(body, 'text')) patch.text = texto(body.text, 'text', TEXTO_MAX);
    if (tem(body, 'emoji')) patch.emoji = emoji(body.emoji);
    if (tem(body, 'photoIds')) patch.photoIds = await this.fotosOk(body.photoIds);
    if (tem(body, 'placeId')) patch.placeId = await this.placeOk(body.placeId);
    // done: false desmarca (o momento criado fica na linha do tempo); done: true = mesmo que /done
    if (tem(body, 'done') && body.done === false) Object.assign(patch, { done: false, doneAt: null });
    const r = Object.keys(patch).length ? await this.dreams.update({ id }, patch) : null;
    if (r && !r.affected) throw new NotFoundException('sonho não encontrado');
    if (tem(body, 'done') && body.done === true) {
      const d = await this.getDream(id);
      if (!d.done) return { dream: (await this.doneDream(user, id, {})).dream };
    }
    this.fotos.notify('dream', id, user);
    return { dream: await this.dreamFull(await this.getDream(id)) };
  }

  async deleteDream(user: ChatUserId, id: string) {
    const r = await this.dreams.delete({ id });
    if (!r.affected) throw new NotFoundException('sonho não encontrado');
    this.fotos.notify('dream', id, user);
    return { ok: true };
  }

  // cumpriu: marca e cria (ou atualiza) o momento do mês de doneAt (linha travada durante tudo)
  async doneDream(user: ChatUserId, id: string, body: any) {
    const photoIds = tem(body, 'photoIds') ? await this.fotosOk(body.photoIds) : undefined;
    const placeId = tem(body, 'placeId') ? await this.placeOk(body.placeId) : undefined;
    const doneAtBody = dataIso(body?.doneAt, 'doneAt');

    const { d, moment } = await this.db.transaction(async (m) => {
      const d = await m.getRepository(NosDream).findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!d) throw new NotFoundException('sonho não encontrado');
      if (photoIds) d.photoIds = photoIds;
      if (placeId !== undefined) d.placeId = placeId;
      d.doneAt = doneAtBody ?? d.doneAt ?? new Date();
      d.done = true;
      await m.update(NosDream, { id }, { photoIds: d.photoIds, placeId: d.placeId, doneAt: d.doneAt, done: true });
      const { month, day } = mesDiaSP(d.doneAt);
      const clientId = `sonho_${d.id}`;
      const repo = m.getRepository(NosMoment);
      const mo = (await repo.findOne({ where: { clientId }, lock: { mode: 'pessimistic_write' } })) ?? repo.create({ clientId, createdBy: user });
      Object.assign(mo, { month, day, title: d.title, text: d.text, photoIds: d.photoIds, placeId: d.placeId });
      return { d, moment: await repo.save(mo) };
    });
    this.fotos.notify('dream', d.id, user);
    this.fotos.notify('moment', moment.id, user);
    const map = await this.fotos.load(d.photoIds);
    return { dream: this.dreamOut(d, map), moment: this.momentOut(moment, map) };
  }

  // ===================== cartas =====================

  // texto: sempre para o autor; para o destinatário só depois de aberta
  private letterOut(l: NosLetter, viewer: ChatUserId) {
    return {
      id: l.id,
      from: l.fromUser,
      to: l.toUser,
      when: l.when,
      whenText: l.whenText,
      title: l.title,
      text: l.fromUser === viewer || l.openedAt ? l.text : null,
      opensAt: l.opensAt,
      openedAt: l.openedAt,
      createdAt: l.createdAt,
    };
  }

  // push das cartas (CARTAS_PUSH_DRY=1: só no log, para teste local)
  private avisarCarta(to: ChatUserId, note: { title: string; body: string; tag: string; url: string }) {
    if (process.env.CARTAS_PUSH_DRY === '1') return this.log.log(`[dry] push para ${to}: ${note.title} · ${note.body}`);
    void this.push.notifyText(to, note);
  }

  async listLetters(user: ChatUserId) {
    const [para, minhas] = await Promise.all([
      this.letters.find({ where: { toUser: user }, order: { createdAt: 'DESC' } }),
      this.letters.find({ where: { fromUser: user }, order: { createdAt: 'DESC' } }),
    ]);
    // now: hora do servidor (a tela conta o tempo por ela, não pelo relógio do celular)
    return { para_mim: para.map((l) => this.letterOut(l, user)), minhas: minhas.map((l) => this.letterOut(l, user)), now: new Date().toISOString() };
  }

  private quando(v: unknown): LetterWhen {
    if (!LETTER_WHEN.includes(v as LetterWhen)) throw bad(`when precisa ser um de: ${LETTER_WHEN.join(', ')}`);
    return v as LetterWhen;
  }

  async createLetter(user: ChatUserId, body: any) {
    const clientId = body?.clientId;
    if (!validClientId(clientId)) throw bad('clientId inválido');
    const dup = await this.letters.findOneBy({ clientId });
    if (dup) {
      if (dup.fromUser !== user) throw bad('clientId já usado');
      return { letter: this.letterOut(dup, user) };
    }
    const data = {
      clientId,
      fromUser: user,
      toUser: otherUser(user),
      when: this.quando(body?.when),
      whenText: texto(body?.whenText, 'whenText', TITULO_MAX),
      title: texto(body?.title, 'title', TITULO_MAX, true),
      text: texto(body?.text, 'text', TEXTO_MAX, true),
      opensAt: abreEm(body?.opensAt),
    };
    let l: NosLetter;
    try {
      l = await this.letters.save(this.letters.create(data));
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      l = await this.letters.findOneBy({ clientId });
    }
    this.fotos.notify('letter', l.id, user);
    return { letter: this.letterOut(l, user) };
  }

  private async getLetter(id: string) {
    const l = await this.letters.findOneBy({ id });
    if (!l) throw new NotFoundException('carta não encontrada');
    return l;
  }

  async openLetter(user: ChatUserId, id: string) {
    const l = await this.getLetter(id);
    if (l.toUser !== user) throw new ForbiddenException('Só quem recebeu pode abrir a carta');
    if (!l.openedAt) {
      // trava de hora: vale a hora do servidor, nunca a do celular
      const agora = new Date();
      if (l.opensAt && l.opensAt > agora) {
        throw new ForbiddenException({ statusCode: 403, error: 'ainda não', opensAt: l.opensAt.toISOString(), now: agora.toISOString() });
      }
      // atômico: abrir em dois aparelhos ao mesmo tempo avisa uma vez só
      const r = await this.letters
        .createQueryBuilder()
        .update()
        .set({ openedAt: agora })
        .where('id = :id AND opened_at IS NULL AND (abre_em IS NULL OR abre_em <= :agora)', { id, agora })
        .execute();
      if (r.affected) {
        this.avisarCarta(l.fromUser as ChatUserId, {
          title: CHAT_USERS[user].name,
          body: `${CHAT_USERS[user].name} abriu sua carta 💌 "${l.title.slice(0, 80)}"`,
          tag: `carta-${l.id}`,
          url: '/',
        });
        this.fotos.notify('letter', id, user);
      }
    }
    return { letter: this.letterOut(await this.getLetter(id), user) };
  }

  private async letterDoAutor(user: ChatUserId, id: string) {
    const l = await this.getLetter(id);
    if (l.fromUser !== user) throw new ForbiddenException('Só quem escreveu pode mudar a carta');
    if (l.openedAt) throw new ConflictException('A carta já foi aberta: não dá mais para mudar');
    return l;
  }

  async updateLetter(user: ChatUserId, id: string, body: any) {
    const l = await this.letterDoAutor(user, id);
    if (tem(body, 'when')) l.when = this.quando(body.when);
    if (tem(body, 'whenText')) l.whenText = texto(body.whenText, 'whenText', TITULO_MAX);
    if (tem(body, 'title')) l.title = texto(body.title, 'title', TITULO_MAX, true);
    if (tem(body, 'text')) l.text = texto(body.text, 'text', TEXTO_MAX, true);
    if (tem(body, 'opensAt')) {
      // mandar a mesma hora de volta não revalida (ela pode já estar a menos de 5 min)
      const igual = body.opensAt == null || body.opensAt === '' ? !l.opensAt : !!l.opensAt && new Date(String(body.opensAt)).getTime() === l.opensAt.getTime();
      if (!igual) {
        l.opensAt = abreEm(body.opensAt);
        l.opensNotifiedAt = null;
      }
    }
    // só grava se continuar fechada (ela pode ter aberto no meio)
    const r = await this.letters.update(
      { id, openedAt: IsNull() },
      { when: l.when, whenText: l.whenText, title: l.title, text: l.text, opensAt: l.opensAt, opensNotifiedAt: l.opensNotifiedAt },
    );
    if (!r.affected) throw new ConflictException('A carta já foi aberta: não dá mais para mudar');
    this.fotos.notify('letter', id, user);
    return { letter: this.letterOut(await this.getLetter(id), user) };
  }

  async deleteLetter(user: ChatUserId, id: string) {
    await this.letterDoAutor(user, id);
    const r = await this.letters.delete({ id, openedAt: IsNull() });
    if (!r.affected) throw new ConflictException('A carta já foi aberta: não dá mais para apagar');
    this.fotos.notify('letter', id, user);
    return { ok: true };
  }

  // push "pode ser aberta agora": a cada minuto; a coluna aviso_abre_em é a trava (nunca repete, mesmo com 2 instâncias)
  @Cron(CronExpression.EVERY_MINUTE)
  async avisarCartasQueAbrem(agora = new Date()) {
    try {
      const res = await this.db.query(
        `UPDATE nos_letters SET aviso_abre_em = $1
          WHERE abre_em IS NOT NULL AND abre_em <= $1 AND aviso_abre_em IS NULL AND opened_at IS NULL
          RETURNING id, from_user, to_user`,
        [agora],
      );
      const linhas = (Array.isArray(res?.[0]) ? res[0] : res) as Array<{ id: string; from_user: string; to_user: string }>;
      for (const c of linhas) {
        this.avisarCarta(c.to_user as ChatUserId, {
          title: 'Cartas 💌',
          body: `💌 uma carta d${c.from_user === 'luana' ? 'a' : 'o'} ${CHAT_USERS[c.from_user as ChatUserId]?.name ?? c.from_user} pode ser aberta agora`,
          tag: `carta-abre-${c.id}`,
          url: '/?aba=cartas',
        });
        this.fotos.notify('letter', c.id, c.from_user as ChatUserId);
      }
    } catch (e) {
      this.log.warn(`aviso das cartas falhou: ${(e as Error).message}`);
    }
  }

  // ===================== datas =====================

  private dateOut(d: NosDate) {
    return { id: d.id, title: d.title, date: d.date, kind: d.kind, yearly: d.yearly, emoji: d.emoji, createdBy: d.createdBy };
  }

  async listDates(user: ChatUserId) {
    if ((await this.dates.count()) === 0) {
      // ON CONFLICT: dois GETs ao mesmo tempo não duplicam a semente
      await this.dates
        .createQueryBuilder()
        .insert()
        .into(NosDate)
        .values(SEMENTE.map((s) => ({ ...s, createdBy: user })))
        .orIgnore()
        .execute();
    }
    const rows = await this.dates.find({ order: { date: 'ASC', createdAt: 'ASC' } });
    return { dates: rows.map((d) => this.dateOut(d)) };
  }

  private tipo(v: unknown): DateKind {
    if (v == null || v === '') return 'outro';
    if (!DATE_KINDS.includes(v as DateKind)) throw bad(`kind precisa ser um de: ${DATE_KINDS.join(', ')}`);
    return v as DateKind;
  }

  async createDate(user: ChatUserId, body: any) {
    let clientId: string | null = null;
    if (body?.clientId != null) {
      if (!validClientId(body.clientId)) throw bad('clientId inválido');
      clientId = body.clientId;
      const dup = await this.dates.findOneBy({ clientId });
      if (dup) return { date: this.dateOut(dup) };
    }
    const kind = this.tipo(body?.kind);
    const data = {
      clientId,
      title: texto(body?.title, 'title', TITULO_MAX, true),
      date: diaIso(body?.date),
      kind,
      yearly: typeof body?.yearly === 'boolean' ? body.yearly : kind !== 'outro',
      emoji: emoji(body?.emoji),
      createdBy: user,
    };
    let d: NosDate;
    try {
      d = await this.dates.save(this.dates.create(data));
    } catch (e) {
      if (!isUniqueViolation(e) || !clientId) throw e;
      d = await this.dates.findOneBy({ clientId });
    }
    this.fotos.notify('date', d.id, user);
    return { date: this.dateOut(d) };
  }

  async updateDate(user: ChatUserId, id: string, body: any) {
    const d = await this.dates.findOneBy({ id });
    if (!d) throw new NotFoundException('data não encontrada');
    if (tem(body, 'title')) d.title = texto(body.title, 'title', TITULO_MAX, true);
    if (tem(body, 'date')) d.date = diaIso(body.date);
    if (tem(body, 'kind')) d.kind = this.tipo(body.kind);
    if (tem(body, 'yearly')) {
      if (typeof body.yearly !== 'boolean') throw bad('yearly precisa ser true/false');
      d.yearly = body.yearly;
    }
    if (tem(body, 'emoji')) d.emoji = emoji(body.emoji);
    const saved = await this.dates.save(d);
    this.fotos.notify('date', id, user);
    return { date: this.dateOut(saved) };
  }

  async deleteDate(user: ChatUserId, id: string) {
    const r = await this.dates.delete({ id });
    if (!r.affected) throw new NotFoundException('data não encontrada');
    this.fotos.notify('date', id, user);
    return { ok: true };
  }
}
