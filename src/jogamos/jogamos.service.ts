import { ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { ChatUserId, otherUser } from '../chat/chat-auth';
import { ChatGateway } from '../chat/chat.gateway';
import { validClientId } from '../chat/chat-storage';
import { FOTOS_POR_ITEM, TEXTO_MAX, TITULO_MAX, bad, idsDeFotos, isUniqueViolation, tem, texto, uuidOk } from '../nos/nos-valida';
import { JOGO_STATUS, JogamosJogo } from './jogamos-jogo.entity';
import { ANOTACAO_TIPOS, JogamosAnotacao } from './jogamos-anotacao.entity';
import { capaOk } from './jogamos-steam.service';

const MAX_JOGOS = 2000;
const MAX_ANOTACOES = 2000;
const MES_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

// 1 a 5 estrelas; null/0 = sem nota
function estrelas(v: unknown): number | null {
  if (v == null || v === 0 || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 5) throw bad('nota precisa ser de 1 a 5 estrelas');
  return n;
}

function mesOpc(v: unknown, campo: string): string | null {
  if (v == null || v === '') return null;
  if (typeof v !== 'string' || !MES_RE.test(v)) throw bad(`${campo} inválido (use 'YYYY-MM')`);
  const y = Number(v.slice(0, 4));
  if (y < 1970 || y > 2200) throw bad(`${campo} fora da faixa`);
  return v;
}

function horasOpc(v: unknown): number | null {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 100_000) throw bad('horas inválidas');
  return Math.round(n);
}

function status(v: unknown) {
  if (typeof v !== 'string' || !(JOGO_STATUS as readonly string[]).includes(v)) throw bad('status inválido');
  return v as JogamosJogo['status'];
}

function tipo(v: unknown) {
  if (typeof v !== 'string' || !(ANOTACAO_TIPOS as readonly string[]).includes(v)) throw bad('tipo de anotação inválido');
  return v as JogamosAnotacao['tipo'];
}

type FotoOut = { id: string; createdBy: string; width: number; height: number; thumb: string | null; takenAt: Date | null; createdAt: Date };

@Injectable()
export class JogamosService {
  private readonly log = new Logger('Jogamos');

  constructor(
    @InjectRepository(JogamosJogo) private readonly jogos: Repository<JogamosJogo>,
    @InjectRepository(JogamosAnotacao) private readonly anotacoes: Repository<JogamosAnotacao>,
    private readonly db: DataSource,
    private readonly gateway: ChatGateway,
  ) {}

  // nos:update { kind: 'jogo' } para os dois, depois da resposta
  private notify(id: string, user: ChatUserId) {
    setImmediate(() => {
      try {
        const payload = { kind: 'jogo', id, user };
        this.gateway.emitTo(user, 'nos:update', payload);
        this.gateway.emitTo(otherUser(user), 'nos:update', payload);
      } catch (e) {
        this.log.warn(`nos:update não saiu: ${(e as Error).message}`);
      }
    });
  }

  // ===== fotos permanentes do Nós (nos_photos), numa consulta só =====

  private async fotos(ids: Iterable<string>): Promise<Map<string, FotoOut>> {
    const uniq = [...new Set([...ids].filter(Boolean))];
    const map = new Map<string, FotoOut>();
    if (!uniq.length) return map;
    const rows = await this.db.query(
      `SELECT id, created_by, width, height, thumb, taken_at, created_at FROM nos_photos WHERE id = ANY($1::uuid[])`,
      [uniq],
    );
    for (const r of rows) {
      map.set(r.id, { id: r.id, createdBy: r.created_by, width: r.width, height: r.height, thumb: r.thumb, takenAt: r.taken_at, createdAt: r.created_at });
    }
    return map;
  }

  private async fotoOk(v: unknown, campo: string): Promise<string | null> {
    if (v == null || v === '') return null;
    if (!uuidOk(v)) throw bad(`${campo} inválido`);
    const id = v.toLowerCase();
    const r = await this.db.query(`SELECT 1 FROM nos_photos WHERE id = $1`, [id]);
    if (!r.length) throw bad('Essa foto não existe mais');
    return id;
  }

  private async fotosExistem(ids: string[]) {
    if (!ids.length) return;
    const r = await this.db.query(`SELECT count(*)::int AS n FROM nos_photos WHERE id = ANY($1::uuid[])`, [ids]);
    if (r[0].n !== ids.length) throw bad('Alguma foto não existe mais');
  }

  // ===== saída =====

  private resumo(j: JogamosJogo, fotos: Map<string, FotoOut>, nAnot: number) {
    return {
      id: j.id,
      clientId: j.clientId,
      titulo: j.titulo,
      fonte: j.fonte,
      steamId: j.steamId,
      capa: j.capa,
      capaLarga: j.capaLarga,
      capaFotoId: j.capaFotoId,
      capaFoto: j.capaFotoId ? fotos.get(j.capaFotoId) ?? null : null,
      status: j.status,
      deMes: j.deMes,
      ateMes: j.ateMes,
      horas: j.horas,
      plataforma: j.plataforma,
      mundo: j.mundo,
      notas: { bruno: j.notaBruno, luana: j.notaLuana },
      fotosCount: j.fotoIds.length,
      anotacoesCount: nAnot,
      createdBy: j.createdBy,
      createdAt: j.createdAt,
      updatedAt: j.updatedAt,
    };
  }

  private anotOut(a: JogamosAnotacao, fotos: Map<string, FotoOut>) {
    return {
      id: a.id,
      clientId: a.clientId,
      jogoId: a.jogoId,
      tipo: a.tipo,
      texto: a.texto,
      fotoId: a.fotoId,
      foto: a.fotoId ? fotos.get(a.fotoId) ?? null : null,
      autor: a.autor,
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
    };
  }

  private async contagens(ids: string[]) {
    const map = new Map<string, number>();
    if (!ids.length) return map;
    const rows = await this.db.query(
      `SELECT jogo_id, count(*)::int AS n FROM jogamos_anotacoes WHERE jogo_id = ANY($1::uuid[]) GROUP BY jogo_id`,
      [ids],
    );
    for (const r of rows) map.set(r.jogo_id, r.n);
    return map;
  }

  private async umJogo(id: string) {
    const j = await this.jogos.findOneBy({ id });
    if (!j) throw new NotFoundException('jogo não encontrado');
    return j;
  }

  // ===== leitura =====

  /** estante: todos os jogos (sem a galeria completa) + totais */
  async list() {
    const rows = await this.jogos.find({ order: { updatedAt: 'DESC' } });
    const [fotos, n] = await Promise.all([
      this.fotos(rows.map((j) => j.capaFotoId).filter(Boolean)),
      this.contagens(rows.map((j) => j.id)),
    ]);
    const jogos = rows.map((j) => this.resumo(j, fotos, n.get(j.id) ?? 0));
    return {
      jogos,
      totais: {
        jogos: jogos.length,
        horas: jogos.reduce((s, j) => s + (j.horas ?? 0), 0),
        zeramos: jogos.filter((j) => j.status === 'zeramos').length,
      },
    };
  }

  /** página do jogo: galeria em ordem + anotações (mais novas primeiro) */
  async get(id: string) {
    const j = await this.umJogo(id);
    const anots = await this.anotacoes.find({ where: { jogoId: id }, order: { createdAt: 'DESC' }, take: MAX_ANOTACOES });
    const fotos = await this.fotos([...j.fotoIds, j.capaFotoId, ...anots.map((a) => a.fotoId)]);
    return {
      jogo: { ...this.resumo(j, fotos, anots.length), fotos: j.fotoIds.map((x) => fotos.get(x)).filter(Boolean) },
      anotacoes: anots.map((a) => this.anotOut(a, fotos)),
    };
  }

  // ===== jogo =====

  async create(user: ChatUserId, body: any) {
    const clientId = body?.clientId;
    if (!validClientId(clientId)) throw bad('clientId inválido');
    const dup = await this.jogos.findOneBy({ clientId });
    if (dup) return this.get(dup.id).then((r) => ({ jogo: r.jogo }));

    const titulo = texto(body?.titulo, 'titulo', TITULO_MAX, true);
    const fonte = body?.fonte === 'steam' ? 'steam' : 'manual';
    let steamId: number | null = null;
    if (fonte === 'steam') {
      steamId = Number(body?.steamId);
      if (!Number.isInteger(steamId) || steamId < 1 || steamId > 100_000_000) throw bad('steamId inválido');
      // o mesmo jogo da Steam não entra duas vezes na estante
      const ja = await this.jogos.findOneBy({ steamId });
      if (ja) return { jogo: (await this.get(ja.id)).jogo, jaTinha: true };
    }
    const capa = fonte === 'steam' ? capaOk(body?.capa) : null;
    const capaLarga = fonte === 'steam' ? capaOk(body?.capaLarga) : null;
    const capaFotoId = await this.fotoOk(body?.capaFotoId, 'capaFotoId');
    const st = body?.status == null ? 'jogando' : status(body.status);
    if ((await this.jogos.count()) >= MAX_JOGOS) throw bad('A estante ficou grande demais');

    const minha = estrelas(body?.nota);
    let j: JogamosJogo;
    try {
      j = await this.jogos.save(
        this.jogos.create({
          clientId,
          titulo,
          fonte,
          steamId,
          capa,
          capaLarga,
          capaFotoId,
          status: st,
          deMes: mesOpc(body?.deMes, 'deMes'),
          ateMes: mesOpc(body?.ateMes, 'ateMes'),
          horas: horasOpc(body?.horas),
          plataforma: texto(body?.plataforma, 'plataforma', 40),
          mundo: texto(body?.mundo, 'mundo', 120),
          notaBruno: user === 'bruno' ? minha : null,
          notaLuana: user === 'luana' ? minha : null,
          fotoIds: [],
          createdBy: user,
        }),
      );
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      j = await this.jogos.findOneBy({ clientId });
    }
    this.notify(j.id, user);
    return { jogo: (await this.get(j.id)).jogo };
  }

  /** só grava os campos enviados. `nota` é a de quem chamou. */
  async update(user: ChatUserId, id: string, body: any) {
    const j = await this.umJogo(id);
    const p: Partial<JogamosJogo> = {};
    if (tem(body, 'titulo')) p.titulo = texto(body.titulo, 'titulo', TITULO_MAX, true);
    if (tem(body, 'status')) p.status = status(body.status);
    if (tem(body, 'deMes')) p.deMes = mesOpc(body.deMes, 'deMes');
    if (tem(body, 'ateMes')) p.ateMes = mesOpc(body.ateMes, 'ateMes');
    if (tem(body, 'horas')) p.horas = horasOpc(body.horas);
    if (tem(body, 'plataforma')) p.plataforma = texto(body.plataforma, 'plataforma', 40);
    if (tem(body, 'mundo')) p.mundo = texto(body.mundo, 'mundo', 120);
    if (tem(body, 'capaFotoId')) p.capaFotoId = await this.fotoOk(body.capaFotoId, 'capaFotoId');
    if (tem(body, 'nota')) p[user === 'bruno' ? 'notaBruno' : 'notaLuana'] = estrelas(body.nota);
    const de = tem(body, 'deMes') ? p.deMes : j.deMes;
    const ate = tem(body, 'ateMes') ? p.ateMes : j.ateMes;
    if (de && ate && ate < de) throw bad('"até" não pode ser antes de "de"');
    if (Object.keys(p).length) {
      await this.jogos.update({ id }, p);
      this.notify(id, user);
    }
    return { jogo: (await this.get(id)).jogo };
  }

  async remove(user: ChatUserId, id: string) {
    await this.umJogo(id);
    await this.db.transaction(async (m) => {
      await m.query(`DELETE FROM jogamos_anotacoes WHERE jogo_id = $1`, [id]);
      await m.query(`DELETE FROM jogamos_jogos WHERE id = $1`, [id]);
    });
    this.notify(id, user);
    return { ok: true };
  }

  // ===== galeria =====

  /** junta prints na galeria (atômico: vários envios em paralelo não se perdem; repetido não entra) */
  async addFotos(user: ChatUserId, id: string, body: any) {
    const ids = idsDeFotos(body?.photoIds);
    if (!ids.length) throw bad('photoIds vazio');
    await this.umJogo(id);
    await this.fotosExistem(ids);
    const r = await this.db.query(
      `UPDATE jogamos_jogos j SET foto_ids = j.foto_ids || ARRAY(
           SELECT u.x FROM unnest($2::uuid[]) WITH ORDINALITY u(x, o) WHERE NOT (u.x = ANY(j.foto_ids)) ORDER BY u.o
         ), updated_at = now()
        WHERE j.id = $1 AND cardinality(j.foto_ids) + $3 <= $4 RETURNING j.id`,
      [id, ids, ids.length, FOTOS_POR_ITEM],
    );
    const ok = Array.isArray(r?.[0]) ? r[0].length : r.length;
    if (!ok) throw bad(`No máximo ${FOTOS_POR_ITEM} fotos por jogo`);
    this.notify(id, user);
    return { jogo: (await this.get(id)).jogo };
  }

  async removeFoto(user: ChatUserId, id: string, photoId: string) {
    await this.umJogo(id);
    await this.db.query(
      `UPDATE jogamos_jogos SET foto_ids = array_remove(foto_ids, $2::uuid),
              capa_foto_id = NULLIF(capa_foto_id, $2::uuid), updated_at = now() WHERE id = $1`,
      [id, photoId],
    );
    this.notify(id, user);
    return { jogo: (await this.get(id)).jogo };
  }

  // ===== anotações =====

  async createAnotacao(user: ChatUserId, jogoId: string, body: any) {
    const clientId = body?.clientId;
    if (!validClientId(clientId)) throw bad('clientId inválido');
    const dup = await this.anotacoes.findOneBy({ clientId });
    if (dup) return { anotacao: this.anotOut(dup, await this.fotos([dup.fotoId])) };
    await this.umJogo(jogoId);
    const t = tipo(body?.tipo);
    const txt = texto(body?.texto, 'texto', TEXTO_MAX, true);
    const fotoId = await this.fotoOk(body?.fotoId, 'fotoId');
    if ((await this.anotacoes.countBy({ jogoId })) >= MAX_ANOTACOES) throw bad('Anotações demais neste jogo');
    let a: JogamosAnotacao;
    try {
      a = await this.anotacoes.save(this.anotacoes.create({ clientId, jogoId, tipo: t, texto: txt, fotoId, autor: user }));
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      a = await this.anotacoes.findOneBy({ clientId });
    }
    await this.jogos.update({ id: jogoId }, { updatedAt: new Date() });
    this.notify(jogoId, user);
    return { anotacao: this.anotOut(a, await this.fotos([a.fotoId])) };
  }

  private async minhaAnotacao(user: ChatUserId, id: string) {
    const a = await this.anotacoes.findOneBy({ id });
    if (!a) throw new NotFoundException('anotação não encontrada');
    if (a.autor !== user) throw new ForbiddenException('Só quem escreveu mexe nessa anotação');
    return a;
  }

  async updateAnotacao(user: ChatUserId, id: string, body: any) {
    const a = await this.minhaAnotacao(user, id);
    const p: Partial<JogamosAnotacao> = {};
    if (tem(body, 'tipo')) p.tipo = tipo(body.tipo);
    if (tem(body, 'texto')) p.texto = texto(body.texto, 'texto', TEXTO_MAX, true);
    if (tem(body, 'fotoId')) p.fotoId = await this.fotoOk(body.fotoId, 'fotoId');
    if (Object.keys(p).length) {
      await this.anotacoes.update({ id }, p);
      Object.assign(a, p);
      this.notify(a.jogoId, user);
    }
    const nova = await this.anotacoes.findOneBy({ id });
    return { anotacao: this.anotOut(nova, await this.fotos([nova.fotoId])) };
  }

  async removeAnotacao(user: ChatUserId, id: string) {
    const a = await this.minhaAnotacao(user, id);
    await this.anotacoes.delete({ id });
    this.notify(a.jogoId, user);
    return { ok: true };
  }
}
