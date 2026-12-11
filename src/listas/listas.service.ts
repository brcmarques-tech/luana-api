import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { ChatUserId, CHAT_USERS, otherUser } from '../chat/chat-auth';
import { ChatGateway } from '../chat/chat.gateway';
import { validClientId } from '../chat/chat-storage';
import { semNulo } from '../chat/texto';
import { TEXTO_MAX, TITULO_MAX, bad, diaIso, emoji, isUniqueViolation, mesDiaSP, tem, texto, uuidOk } from '../nos/nos-valida';
import { capaOk } from './listas-busca.service';
import { FILME_STATUS, FILME_TIPOS, ListaFilme } from './listas-filme.entity';
import { ListaLugar } from './listas-lugar.entity';
import { ListaPresente, OCASIOES } from './listas-presente.entity';
import { ListaItem, ListaLivre } from './listas-livre.entity';

export type ListasKind = 'filme' | 'lugar' | 'presente' | 'lista';

const FONTES = ['wiki', 'tvmaze', 'manual'];
const ITEM_MAX = 200;
const MAX_FILMES = 3000;
const MAX_LUGARES = 3000;
const MAX_PRESENTES = 1000;
const MAX_LISTAS = 100;
const MAX_ITENS = 500;

const hojeSP = () => {
  const { month, day } = mesDiaSP(new Date());
  return `${month}-${String(day).padStart(2, '0')}`;
};

// 1 a 5 estrelas; null/0 = sem nota
function estrelas(v: unknown): number | null {
  if (v == null || v === 0 || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 5) throw bad('nota precisa ser de 1 a 5 estrelas');
  return n;
}

function inteiro(v: unknown, campo: string, min: number, max: number): number | null {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw bad(`${campo} inválido`);
  return n;
}

// link http(s) opcional
function link(v: unknown): string | null {
  const s = texto(v, 'link', 500);
  if (!s) return null;
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : 'https://' + s);
  } catch {
    throw bad('link inválido');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw bad('link precisa começar com http(s)');
  return u.toString().slice(0, 500);
}

const dia = (v: unknown, campo: string) => (v == null || v === '' ? null : diaIso(v, campo));
const usuario = (v: unknown, def: ChatUserId): ChatUserId => {
  if (v == null || v === '') return def;
  if (typeof v !== 'string' || !(v in CHAT_USERS)) throw bad('pessoa inválida');
  return v as ChatUserId;
};
// texto vindo de fonte externa: corta em vez de recusar
const cortado = (v: unknown, max: number) => {
  if (typeof v !== 'string') return null;
  const s = semNulo(v).trim();
  return s ? s.slice(0, max) : null;
};
const nota = (b: number | null, l: number | null) => ({ bruno: b, luana: l });

@Injectable()
export class ListasService {
  private readonly log = new Logger('Listas');

  constructor(
    @InjectRepository(ListaFilme) private readonly filmes: Repository<ListaFilme>,
    @InjectRepository(ListaLugar) private readonly lugares: Repository<ListaLugar>,
    @InjectRepository(ListaPresente) private readonly presentes: Repository<ListaPresente>,
    @InjectRepository(ListaLivre) private readonly livres: Repository<ListaLivre>,
    @InjectRepository(ListaItem) private readonly itens: Repository<ListaItem>,
    private readonly db: DataSource,
    private readonly gateway: ChatGateway,
  ) {}

  // nos:update depois da resposta. Presente é SECRETO: só vai para o dono, nunca para o outro.
  private notify(kind: ListasKind, id: string, user: ChatUserId) {
    setImmediate(() => {
      try {
        const payload = { kind, id, user };
        this.gateway.emitTo(user, 'nos:update', payload);
        if (kind !== 'presente') this.gateway.emitTo(otherUser(user), 'nos:update', payload);
      } catch (e) {
        this.log.warn(`nos:update não saiu: ${(e as Error).message}`);
      }
    });
  }

  // foto permanente do Nós (álbum); precisa existir
  private async fotoOk(v: unknown, campo: string): Promise<string | null> {
    if (v == null || v === '') return null;
    if (!uuidOk(v)) throw bad(`${campo} inválido`);
    const id = v.toLowerCase();
    const r = await this.db.query(`SELECT 1 FROM nos_photos WHERE id = $1`, [id]);
    if (!r.length) throw bad('Essa foto não existe mais');
    return id;
  }

  private async teto(repo: Repository<any>, max: number, where: object = {}) {
    if ((await repo.countBy(where)) >= max) throw bad('A lista ficou grande demais');
  }

  // ===================== filmes e séries =====================

  private filmeOut(f: ListaFilme) {
    return {
      id: f.id,
      clientId: f.clientId,
      tipo: f.tipo,
      titulo: f.titulo,
      ano: f.ano,
      capa: f.capa,
      capaFotoId: f.capaFotoId,
      fonte: f.fonte,
      fonteId: f.fonteId,
      sinopse: f.sinopse,
      status: f.status,
      temporada: f.temporada,
      episodio: f.episodio,
      vistoEm: f.vistoEm,
      notas: nota(f.notaBruno, f.notaLuana),
      comentarios: { bruno: f.comentBruno, luana: f.comentLuana },
      createdBy: f.createdBy,
      createdAt: f.createdAt,
      updatedAt: f.updatedAt,
    };
  }

  async listFilmes() {
    const rows = await this.filmes.find({ order: { createdAt: 'DESC' } });
    return { filmes: rows.map((f) => this.filmeOut(f)) };
  }

  async createFilme(user: ChatUserId, body: any) {
    const clientId = body?.clientId;
    if (!validClientId(clientId)) throw bad('clientId inválido');
    const dup = await this.filmes.findOneBy({ clientId });
    if (dup) return { filme: this.filmeOut(dup) };
    const tipo = body?.tipo;
    if (!FILME_TIPOS.includes(tipo)) throw bad("tipo precisa ser 'filme' ou 'serie'");
    const fonte = FONTES.includes(body?.fonte) ? body.fonte : 'manual';
    const fonteId = fonte === 'manual' ? null : cortado(String(body?.fonteId ?? ''), 80);
    // o mesmo título da mesma fonte não entra duas vezes
    if (fonteId) {
      const ja = await this.filmes.findOneBy({ fonte, fonteId, tipo });
      if (ja) return { filme: this.filmeOut(ja), ja: true };
    }
    const status = body?.status ?? 'quero';
    if (!FILME_STATUS.includes(status)) throw bad('status inválido');
    await this.teto(this.filmes, MAX_FILMES);
    const data: Partial<ListaFilme> = {
      clientId,
      tipo,
      titulo: texto(body?.titulo, 'titulo', TITULO_MAX, true),
      ano: inteiro(body?.ano, 'ano', 1880, 2100),
      capa: capaOk(body?.capa),
      capaFotoId: await this.fotoOk(body?.capaFotoId, 'capaFotoId'),
      fonte,
      fonteId,
      sinopse: cortado(body?.sinopse, 600),
      status,
      vistoEm: status === 'visto' ? dia(body?.vistoEm, 'vistoEm') ?? hojeSP() : null,
      createdBy: user,
    };
    let f: ListaFilme;
    try {
      f = await this.filmes.save(this.filmes.create(data));
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      f = await this.filmes.findOneBy({ clientId });
    }
    this.notify('filme', f.id, user);
    return { filme: this.filmeOut(f) };
  }

  private async getFilme(id: string) {
    const f = await this.filmes.findOneBy({ id });
    if (!f) throw new NotFoundException('não encontrado');
    return f;
  }

  // nota e comentário são de quem chama (cada um só mexe no seu)
  async updateFilme(user: ChatUserId, id: string, body: any) {
    const atual = await this.getFilme(id);
    const p: Partial<ListaFilme> = {};
    if (tem(body, 'titulo')) p.titulo = texto(body.titulo, 'titulo', TITULO_MAX, true);
    if (tem(body, 'ano')) p.ano = inteiro(body.ano, 'ano', 1880, 2100);
    if (tem(body, 'capa')) p.capa = capaOk(body.capa);
    if (tem(body, 'capaFotoId')) p.capaFotoId = await this.fotoOk(body.capaFotoId, 'capaFotoId');
    if (tem(body, 'tipo')) {
      if (!FILME_TIPOS.includes(body.tipo)) throw bad('tipo inválido');
      p.tipo = body.tipo;
    }
    if (tem(body, 'status')) {
      if (!FILME_STATUS.includes(body.status)) throw bad('status inválido');
      p.status = body.status;
      if (body.status === 'visto' && !atual.vistoEm && !tem(body, 'vistoEm')) p.vistoEm = hojeSP();
      if (body.status === 'quero') p.vistoEm = null;
    }
    if (tem(body, 'vistoEm')) p.vistoEm = dia(body.vistoEm, 'vistoEm');
    if (tem(body, 'temporada')) p.temporada = inteiro(body.temporada, 'temporada', 0, 999);
    if (tem(body, 'episodio')) p.episodio = inteiro(body.episodio, 'episodio', 0, 9999);
    if (tem(body, 'nota')) p[user === 'bruno' ? 'notaBruno' : 'notaLuana'] = estrelas(body.nota);
    if (tem(body, 'comentario')) p[user === 'bruno' ? 'comentBruno' : 'comentLuana'] = texto(body.comentario, 'comentario', TEXTO_MAX);
    if (Object.keys(p).length) await this.filmes.update({ id }, p);
    this.notify('filme', id, user);
    return { filme: this.filmeOut(await this.getFilme(id)) };
  }

  async deleteFilme(user: ChatUserId, id: string) {
    const r = await this.filmes.delete({ id });
    if (!r.affected) throw new NotFoundException('não encontrado');
    this.notify('filme', id, user);
    return { ok: true };
  }

  // ===================== lugares =====================

  private lugarOut(l: ListaLugar) {
    return {
      id: l.id,
      clientId: l.clientId,
      nome: l.nome,
      cidade: l.cidade,
      link: l.link,
      texto: l.texto,
      fotoId: l.fotoId,
      sugeridoPor: l.sugeridoPor,
      fomos: l.fomos,
      fomosEm: l.fomosEm,
      fotoFomosId: l.fotoFomosId,
      notas: nota(l.notaBruno, l.notaLuana),
      createdBy: l.createdBy,
      createdAt: l.createdAt,
      updatedAt: l.updatedAt,
    };
  }

  async listLugares() {
    const rows = await this.lugares.find({ order: { createdAt: 'DESC' } });
    return { lugares: rows.map((l) => this.lugarOut(l)) };
  }

  async createLugar(user: ChatUserId, body: any) {
    const clientId = body?.clientId;
    if (!validClientId(clientId)) throw bad('clientId inválido');
    const dup = await this.lugares.findOneBy({ clientId });
    if (dup) return { lugar: this.lugarOut(dup) };
    await this.teto(this.lugares, MAX_LUGARES);
    const data: Partial<ListaLugar> = {
      clientId,
      nome: texto(body?.nome, 'nome', TITULO_MAX, true),
      cidade: texto(body?.cidade, 'cidade', TITULO_MAX),
      link: link(body?.link),
      texto: texto(body?.texto, 'texto', TEXTO_MAX),
      fotoId: await this.fotoOk(body?.fotoId, 'fotoId'),
      sugeridoPor: usuario(body?.sugeridoPor, user),
      createdBy: user,
    };
    let l: ListaLugar;
    try {
      l = await this.lugares.save(this.lugares.create(data));
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      l = await this.lugares.findOneBy({ clientId });
    }
    this.notify('lugar', l.id, user);
    return { lugar: this.lugarOut(l) };
  }

  private async getLugar(id: string) {
    const l = await this.lugares.findOneBy({ id });
    if (!l) throw new NotFoundException('não encontrado');
    return l;
  }

  async updateLugar(user: ChatUserId, id: string, body: any) {
    const atual = await this.getLugar(id);
    const p: Partial<ListaLugar> = {};
    if (tem(body, 'nome')) p.nome = texto(body.nome, 'nome', TITULO_MAX, true);
    if (tem(body, 'cidade')) p.cidade = texto(body.cidade, 'cidade', TITULO_MAX);
    if (tem(body, 'link')) p.link = link(body.link);
    if (tem(body, 'texto')) p.texto = texto(body.texto, 'texto', TEXTO_MAX);
    if (tem(body, 'fotoId')) p.fotoId = await this.fotoOk(body.fotoId, 'fotoId');
    if (tem(body, 'sugeridoPor')) p.sugeridoPor = usuario(body.sugeridoPor, user);
    if (tem(body, 'fomos')) {
      p.fomos = !!body.fomos;
      if (p.fomos && !atual.fomosEm && !tem(body, 'fomosEm')) p.fomosEm = hojeSP();
      if (!p.fomos) p.fomosEm = null;
    }
    if (tem(body, 'fomosEm')) p.fomosEm = dia(body.fomosEm, 'fomosEm');
    if (tem(body, 'fotoFomosId')) p.fotoFomosId = await this.fotoOk(body.fotoFomosId, 'fotoFomosId');
    if (tem(body, 'nota')) p[user === 'bruno' ? 'notaBruno' : 'notaLuana'] = estrelas(body.nota);
    if (Object.keys(p).length) await this.lugares.update({ id }, p);
    this.notify('lugar', id, user);
    return { lugar: this.lugarOut(await this.getLugar(id)) };
  }

  async deleteLugar(user: ChatUserId, id: string) {
    const r = await this.lugares.delete({ id });
    if (!r.affected) throw new NotFoundException('não encontrado');
    this.notify('lugar', id, user);
    return { ok: true };
  }

  // ===================== presentes (secretos: tudo filtrado por dono) =====================

  private presenteOut(p: ListaPresente) {
    return {
      id: p.id,
      clientId: p.clientId,
      dono: p.dono,
      para: otherUser(p.dono as ChatUserId),
      titulo: p.titulo,
      preco: p.preco == null ? null : p.preco / 100,
      link: p.link,
      ocasiao: p.ocasiao,
      texto: p.texto,
      dado: p.dado,
      dadoEm: p.dadoEm,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    };
  }

  private preco(v: unknown): number | null {
    if (v == null || v === '') return null;
    const n = typeof v === 'string' ? Number(v.replace(/\./g, '').replace(',', '.')) : Number(v);
    if (!Number.isFinite(n) || n < 0 || n > 10_000_000) throw bad('preço inválido');
    return Math.round(n * 100);
  }

  private ocasiao(v: unknown) {
    if (v == null || v === '') return 'sem-motivo';
    if (!OCASIOES.includes(v as any)) throw bad('ocasião inválida');
    return v as string;
  }

  async listPresentes(user: ChatUserId) {
    const rows = await this.presentes.find({ where: { dono: user }, order: { createdAt: 'DESC' } });
    return { presentes: rows.map((p) => this.presenteOut(p)) };
  }

  async createPresente(user: ChatUserId, body: any) {
    const clientId = body?.clientId;
    if (!validClientId(clientId)) throw bad('clientId inválido');
    const dup = await this.presentes.findOneBy({ clientId });
    if (dup) {
      // clientId de outra pessoa: não conta nada sobre ele
      if (dup.dono !== user) throw bad('clientId inválido');
      return { presente: this.presenteOut(dup) };
    }
    await this.teto(this.presentes, MAX_PRESENTES, { dono: user });
    const data: Partial<ListaPresente> = {
      clientId,
      dono: user,
      titulo: texto(body?.titulo, 'titulo', TITULO_MAX, true),
      preco: this.preco(body?.preco),
      link: link(body?.link),
      ocasiao: this.ocasiao(body?.ocasiao),
      texto: texto(body?.texto, 'texto', TEXTO_MAX),
    };
    let p: ListaPresente;
    try {
      p = await this.presentes.save(this.presentes.create(data));
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      p = await this.presentes.findOneBy({ clientId, dono: user });
      if (!p) throw bad('clientId inválido');
    }
    this.notify('presente', p.id, user);
    return { presente: this.presenteOut(p) };
  }

  private async getPresente(user: ChatUserId, id: string) {
    const p = await this.presentes.findOneBy({ id, dono: user });
    if (!p) throw new NotFoundException('não encontrado');
    return p;
  }

  async updatePresente(user: ChatUserId, id: string, body: any) {
    const atual = await this.getPresente(user, id);
    const p: Partial<ListaPresente> = {};
    if (tem(body, 'titulo')) p.titulo = texto(body.titulo, 'titulo', TITULO_MAX, true);
    if (tem(body, 'preco')) p.preco = this.preco(body.preco);
    if (tem(body, 'link')) p.link = link(body.link);
    if (tem(body, 'ocasiao')) p.ocasiao = this.ocasiao(body.ocasiao);
    if (tem(body, 'texto')) p.texto = texto(body.texto, 'texto', TEXTO_MAX);
    if (tem(body, 'dado')) {
      p.dado = !!body.dado;
      if (p.dado && !atual.dadoEm && !tem(body, 'dadoEm')) p.dadoEm = hojeSP();
      if (!p.dado) p.dadoEm = null;
    }
    if (tem(body, 'dadoEm')) p.dadoEm = dia(body.dadoEm, 'dadoEm');
    if (Object.keys(p).length) await this.presentes.update({ id, dono: user }, p);
    this.notify('presente', id, user);
    return { presente: this.presenteOut(await this.getPresente(user, id)) };
  }

  async deletePresente(user: ChatUserId, id: string) {
    const r = await this.presentes.delete({ id, dono: user });
    if (!r.affected) throw new NotFoundException('não encontrado');
    this.notify('presente', id, user);
    return { ok: true };
  }

  // ===================== listas livres =====================

  private itemOut(i: ListaItem) {
    return {
      id: i.id,
      clientId: i.clientId,
      listaId: i.listaId,
      texto: i.texto,
      feito: i.feito,
      feitoPor: i.feitoPor,
      feitoEm: i.feitoEm,
      createdBy: i.createdBy,
      createdAt: i.createdAt,
    };
  }

  private livreOut(l: ListaLivre, itens: ListaItem[]) {
    return {
      id: l.id,
      clientId: l.clientId,
      titulo: l.titulo,
      emoji: l.emoji,
      createdBy: l.createdBy,
      createdAt: l.createdAt,
      updatedAt: l.updatedAt,
      itens: itens.map((i) => this.itemOut(i)),
    };
  }

  // todas as listas com os itens em 2 consultas (sem N+1)
  async listLivres() {
    const ls = await this.livres.find({ order: { createdAt: 'ASC' } });
    const its = ls.length ? await this.itens.find({ where: { listaId: In(ls.map((l) => l.id)) }, order: { createdAt: 'ASC' } }) : [];
    const por = new Map<string, ListaItem[]>();
    for (const i of its) (por.get(i.listaId) ?? por.set(i.listaId, []).get(i.listaId)).push(i);
    return { listas: ls.map((l) => this.livreOut(l, por.get(l.id) ?? [])) };
  }

  private async livreFull(id: string) {
    const l = await this.livres.findOneBy({ id });
    if (!l) throw new NotFoundException('lista não encontrada');
    const its = await this.itens.find({ where: { listaId: id }, order: { createdAt: 'ASC' } });
    return this.livreOut(l, its);
  }

  async createLivre(user: ChatUserId, body: any) {
    const clientId = body?.clientId;
    if (!validClientId(clientId)) throw bad('clientId inválido');
    const dup = await this.livres.findOneBy({ clientId });
    if (dup) return { lista: await this.livreFull(dup.id) };
    await this.teto(this.livres, MAX_LISTAS);
    let l: ListaLivre;
    try {
      l = await this.livres.save(
        this.livres.create({ clientId, titulo: texto(body?.titulo, 'titulo', TITULO_MAX, true), emoji: emoji(body?.emoji), createdBy: user }),
      );
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      l = await this.livres.findOneBy({ clientId });
    }
    this.notify('lista', l.id, user);
    return { lista: await this.livreFull(l.id) };
  }

  async updateLivre(user: ChatUserId, id: string, body: any) {
    const p: Partial<ListaLivre> = {};
    if (tem(body, 'titulo')) p.titulo = texto(body.titulo, 'titulo', TITULO_MAX, true);
    if (tem(body, 'emoji')) p.emoji = emoji(body.emoji);
    const r = Object.keys(p).length ? await this.livres.update({ id }, p) : null;
    if (r && !r.affected) throw new NotFoundException('lista não encontrada');
    this.notify('lista', id, user);
    return { lista: await this.livreFull(id) };
  }

  async deleteLivre(user: ChatUserId, id: string) {
    const apagou = await this.db.transaction(async (m) => {
      await m.delete(ListaItem, { listaId: id });
      return (await m.delete(ListaLivre, { id })).affected;
    });
    if (!apagou) throw new NotFoundException('lista não encontrada');
    this.notify('lista', id, user);
    return { ok: true };
  }

  async createItem(user: ChatUserId, listaId: string, body: any) {
    const clientId = body?.clientId;
    if (!validClientId(clientId)) throw bad('clientId inválido');
    const dup = await this.itens.findOneBy({ clientId });
    if (dup) return { item: this.itemOut(dup) };
    if (!(await this.livres.existsBy({ id: listaId }))) throw new NotFoundException('lista não encontrada');
    await this.teto(this.itens, MAX_ITENS, { listaId });
    let i: ListaItem;
    try {
      i = await this.itens.save(this.itens.create({ clientId, listaId, texto: texto(body?.texto, 'texto', ITEM_MAX, true), createdBy: user }));
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      i = await this.itens.findOneBy({ clientId });
    }
    this.notify('lista', listaId, user);
    return { item: this.itemOut(i) };
  }

  async updateItem(user: ChatUserId, id: string, body: any) {
    const atual = await this.itens.findOneBy({ id });
    if (!atual) throw new NotFoundException('item não encontrado');
    const p: Partial<ListaItem> = {};
    if (tem(body, 'texto')) p.texto = texto(body.texto, 'texto', ITEM_MAX, true);
    if (tem(body, 'feito')) {
      p.feito = !!body.feito;
      p.feitoPor = p.feito ? user : null;
      p.feitoEm = p.feito ? new Date() : null;
    }
    if (Object.keys(p).length) await this.itens.update({ id }, p);
    this.notify('lista', atual.listaId, user);
    return { item: this.itemOut({ ...atual, ...p } as ListaItem) };
  }

  async deleteItem(user: ChatUserId, id: string) {
    const atual = await this.itens.findOneBy({ id });
    if (!atual) throw new NotFoundException('item não encontrado');
    await this.itens.delete({ id });
    this.notify('lista', atual.listaId, user);
    return { ok: true };
  }

  // tira da lista tudo que já foi marcado
  async limparFeitos(user: ChatUserId, listaId: string) {
    if (!(await this.livres.existsBy({ id: listaId }))) throw new NotFoundException('lista não encontrada');
    const r = await this.itens.delete({ listaId, feito: true });
    this.notify('lista', listaId, user);
    return { ok: true, removidos: r.affected ?? 0 };
  }
}
