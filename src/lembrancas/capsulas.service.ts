import { BadRequestException, ForbiddenException, HttpException, HttpStatus, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { randomBytes } from 'crypto';
import { CHAT_USERS, ChatUserId, otherUser } from '../chat/chat-auth';
import { ChatStorage } from '../chat/chat-storage';
import { ChatGateway } from '../chat/chat.gateway';
import { ChatUploadsService } from '../chat/chat-uploads.service';
import { overLimit } from '../chat/rate-limit';
import { semNulo } from '../chat/texto';
import { CapsulaFoto, NosCapsula } from './capsula.entity';
import { diaValido, hojeSP, somaDias } from './dia';

const MB = 1024 * 1024;
const FOTO_MAX = 8 * MB;
const FOTOS_MAX = 10;
const TITULO_MAX = 120;
const TEXTO_MAX = 4000;
const THUMB_MAX = 12 * 1024;
const FOTOS_POR_HORA = 60;
const CAPSULAS_POR_HORA = 30;
// até quando dá para trancar
const ANOS_MAX = 30;
const MIMES: Record<string, string> = { 'image/jpeg': 'jpg', 'image/webp': 'webp' };
export const CAP_KEY_RE = /^nos\/(bruno|luana)\/cap_[A-Za-z0-9_-]{16}\.(jpg|webp)$/;
const THUMB_RE = /^data:image\/(jpeg|webp|png);base64,[A-Za-z0-9+/]+={0,2}$/;
const CLIENT_RE = /^[A-Za-z0-9_-]{6,80}$/;

const bad = (m: string) => new BadRequestException(m);
const rows = (r: any) => (Array.isArray(r?.[0]) ? r[0] : r) as any[];

@Injectable()
export class CapsulasService {
  private readonly log = new Logger('Capsulas');

  constructor(
    @InjectRepository(NosCapsula) private readonly repo: Repository<NosCapsula>,
    private readonly db: DataSource,
    private readonly storage: ChatStorage,
    private readonly gateway: ChatGateway,
    private readonly uploads: ChatUploadsService,
  ) {}

  aberta(c: NosCapsula, hoje = hojeSP()) {
    return String(c.abreEm) <= hoje;
  }

  notify(id: string, user: ChatUserId) {
    setImmediate(() => {
      try {
        const payload = { kind: 'capsula', id, user };
        this.gateway.emitTo('bruno', 'nos:update', payload);
        this.gateway.emitTo('luana', 'nos:update', payload);
      } catch (e) {
        this.log.warn(`nos:update não saiu: ${(e as Error).message}`);
      }
    });
  }

  // TRANCADA: só quem fez, para quem e quando abre — nem título, nem texto, nem fotos (nem a quantidade)
  out(c: NosCapsula, hoje = hojeSP()) {
    const base = { id: c.id, clientId: c.clientId, createdBy: c.createdBy, para: c.para, abreEm: String(c.abreEm), createdAt: c.createdAt };
    if (!this.aberta(c, hoje)) return { ...base, aberta: false };
    const api = this.storage.publicApiUrl();
    return {
      ...base,
      aberta: true,
      titulo: c.titulo,
      texto: c.texto,
      fotos: (c.fotos ?? []).map((f, i) => ({ i, width: f.width, height: f.height, thumb: f.thumb, url: `${api}/nos/capsulas/${c.id}/fotos/${i}?k=` })),
      abertaPor: c.abertaPor ?? {},
    };
  }

  async listar() {
    const hoje = hojeSP();
    const list = await this.repo.find({ order: { abreEm: 'ASC', createdAt: 'ASC' } });
    return { hoje, agora: new Date().toISOString(), capsulas: list.map((c) => this.out(c, hoje)) };
  }

  async uploadUrl(user: ChatUserId, mime: string, size: number) {
    const ext = MIMES[mime];
    if (!ext) throw bad('A foto precisa ser JPG ou WebP');
    if (!(Number.isFinite(size) && size > 0 && size <= FOTO_MAX)) throw bad('Foto grande demais: máximo 8 MB');
    if (overLimit(`cap-foto:${user}`, FOTOS_POR_HORA)) {
      throw new HttpException('Muitas fotos em pouco tempo, espera um pouquinho', HttpStatus.TOO_MANY_REQUESTS);
    }
    const key = `nos/${user}/cap_${randomBytes(12).toString('base64url')}.${ext}`;
    // teto diário/global e limpeza em 2 h se a cápsula não for criada
    await this.uploads.reserve(user, key, size);
    return { uploadUrl: await this.storage.uploadUrl(key, mime, size), method: 'PUT', headers: { 'Content-Type': mime }, key };
  }

  private texto(v: unknown, campo: string, max: number) {
    if (v == null || v === '') return null;
    if (typeof v !== 'string') throw bad(`${campo} precisa ser texto`);
    const s = semNulo(v).trim();
    if (s.length > max) throw bad(`${campo} passa de ${max} caracteres`);
    return s || null;
  }

  async criar(user: ChatUserId, body: any) {
    if (overLimit(`cap-w:${user}`, CAPSULAS_POR_HORA)) {
      throw new HttpException('Muitas cápsulas em pouco tempo, espera um pouquinho', HttpStatus.TOO_MANY_REQUESTS);
    }
    const clientId = body?.clientId;
    if (typeof clientId !== 'string' || !CLIENT_RE.test(clientId)) throw bad('clientId inválido');
    const dup = await this.repo.findOneBy({ clientId });
    if (dup) {
      if (dup.createdBy !== user) throw bad('clientId já usado');
      return { capsula: this.out(dup) };
    }

    const para = body?.para === 'nos' || body?.para == null ? 'nos' : body?.para === 'outro' ? otherUser(user) : null;
    if (!para) throw bad("para precisa ser 'nos' ou 'outro'");
    const titulo = this.texto(body?.titulo, 'titulo', TITULO_MAX);
    const texto = this.texto(body?.texto, 'texto', TEXTO_MAX);

    const hoje = hojeSP();
    const abreEm = diaValido(body?.abreEm);
    if (!abreEm) throw bad("abreEm inválida (use 'YYYY-MM-DD')");
    if (abreEm <= hoje) throw bad('A cápsula precisa abrir de amanhã em diante');
    if (abreEm > somaDias(hoje, ANOS_MAX * 366)) throw bad(`No máximo ${ANOS_MAX} anos pra frente`);

    const fotos = this.fotos(user, body?.fotos);
    if (!texto && !fotos.length) throw bad('Escreva uma mensagem ou ponha uma foto');
    await this.conferirArquivos(user, fotos.map((f) => f.key));

    let c: NosCapsula;
    try {
      c = await this.repo.save(this.repo.create({ clientId, createdBy: user, para, titulo, texto, fotos, abreEm, notifiedAt: null, abertaPor: {} }));
    } catch (e: any) {
      if (e?.code === '23505' || e?.driverError?.code === '23505') {
        const again = await this.repo.findOneBy({ clientId });
        if (again) return { capsula: this.out(again) };
      }
      throw e;
    }
    // a limpeza de envios não apaga mais essas fotos
    await Promise.all(fotos.map((f) => this.uploads.confirm(f.key)));
    this.notify(c.id, user);
    return { capsula: this.out(c) };
  }

  private fotos(user: ChatUserId, v: unknown): CapsulaFoto[] {
    if (v == null) return [];
    if (!Array.isArray(v)) throw bad('fotos precisa ser uma lista');
    if (v.length > FOTOS_MAX) throw bad(`No máximo ${FOTOS_MAX} fotos por cápsula`);
    const out: CapsulaFoto[] = [];
    for (const f of v) {
      const key = f?.key;
      if (typeof key !== 'string' || !CAP_KEY_RE.test(key) || !key.startsWith(`nos/${user}/`)) throw bad('foto inválida');
      if (out.some((x) => x.key === key)) continue;
      const width = Number(f?.width);
      const height = Number(f?.height);
      if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 20000 || height > 20000) {
        throw bad('tamanho da foto inválido');
      }
      const thumb = typeof f?.thumb === 'string' && f.thumb.length <= THUMB_MAX && THUMB_RE.test(f.thumb) ? f.thumb : null;
      out.push({ key, width, height, thumb });
    }
    return out;
  }

  // a foto foi pedida por esta pessoa, ainda não foi usada e chegou no storage
  private async conferirArquivos(user: ChatUserId, keys: string[]) {
    if (!keys.length) return;
    const ok = rows(
      await this.db.query(
        `SELECT key FROM pending_uploads WHERE key = ANY($1::text[]) AND "user" = $2 AND confirmed_at IS NULL AND cleaned_at IS NULL`,
        [keys, user],
      ),
    ).map((r) => r.key);
    if (ok.length !== keys.length) throw bad('Alguma foto não chegou ou já foi usada; envie de novo');
    const tamanhos = await Promise.all(keys.map((k) => this.storage.size(k)));
    if (tamanhos.some((n) => !n)) throw bad('Alguma foto ainda não terminou de subir');
  }

  async um(id: string) {
    const c = await this.repo.findOneBy({ id });
    if (!c) throw new NotFoundException('cápsula não encontrada');
    return { capsula: this.out(c) };
  }

  // a pessoa viu a animação de abrir (só depois da data)
  async abrir(user: ChatUserId, id: string) {
    const c = await this.repo.findOneBy({ id });
    if (!c) throw new NotFoundException('cápsula não encontrada');
    if (!this.aberta(c)) throw new ForbiddenException('Ainda não chegou o dia 🔒');
    if (!c.abertaPor?.[user]) {
      await this.db.query(`UPDATE nos_capsulas SET aberta_por = aberta_por || jsonb_build_object($2::text, $3::text) WHERE id = $1`, [
        id,
        user,
        new Date().toISOString(),
      ]);
      c.abertaPor = { ...(c.abertaPor ?? {}), [user]: new Date().toISOString() };
      this.notify(id, user);
    }
    return { capsula: this.out(c) };
  }

  async apagar(user: ChatUserId, id: string) {
    const c = await this.repo.findOneBy({ id });
    if (!c) throw new NotFoundException('cápsula não encontrada');
    if (c.createdBy !== user) throw new ForbiddenException('Só quem fez pode apagar essa cápsula');
    await this.repo.delete({ id });
    for (const f of c.fotos ?? []) {
      this.storage.remove(f.key).catch((e) => this.log.warn(`não consegui apagar ${f.key}: ${(e as Error).message}`));
    }
    this.notify(id, user);
    return { ok: true };
  }

  // arquivo da foto i — só se a cápsula já abriu
  async arquivo(id: string, i: number) {
    const c = await this.repo.findOne({ where: { id }, select: ['id', 'abreEm', 'fotos'] });
    if (!c || !this.aberta(c)) return null;
    return c.fotos?.[i]?.key ?? null;
  }

  // ===== push do dia em que abre (chamado pelo agendador) =====
  async avisarAbertas() {
    const hoje = hojeSP();
    // marca antes de mandar: duas chamadas ao mesmo tempo não avisam duas vezes
    const marcadas = rows(
      await this.db.query(
        `UPDATE nos_capsulas SET notified_at = now() WHERE abre_em <= $1::date AND notified_at IS NULL RETURNING id, created_by, para`,
        [hoje],
      ),
    );
    if (!marcadas.length) return [];
    const avisos: { to: ChatUserId; body: string }[] = [];
    for (const to of Object.keys(CHAT_USERS) as ChatUserId[]) {
      const minhas = marcadas.length;
      const praMim = marcadas.filter((c) => c.para === to).length;
      const deOutro = marcadas.filter((c) => c.created_by !== to).length;
      let body: string;
      if (minhas > 1) body = `${minhas} cápsulas do tempo abriram hoje! Vem ver 💌`;
      else if (praMim && deOutro) body = `${CHAT_USERS[otherUser(to)].name} deixou uma cápsula do tempo pra você, e ela abriu hoje 💌`;
      else if (marcadas[0].para === 'nos') body = 'A cápsula do tempo de vocês abriu hoje! Vem ver 💌';
      else body = `A cápsula que você fez para ${CHAT_USERS[otherUser(to)].name} abriu hoje 💌`;
      avisos.push({ to, body });
    }
    for (const c of marcadas) this.notify(c.id, c.created_by);
    return avisos;
  }
}
