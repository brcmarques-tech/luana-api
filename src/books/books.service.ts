import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, LessThan, Repository } from 'typeorm';
import { CHAT_USERS, ChatUserId, otherUser } from '../chat/chat-auth';
import { ChatGateway } from '../chat/chat.gateway';
import { ChatStorage, validClientId } from '../chat/chat-storage';
import { ChatUploadsService } from '../chat/chat-uploads.service';
import { reacaoValida, semNulo } from '../chat/texto';
import { Book } from './book.entity';
import { BookEntry, ReadDate, SHELF_STATUSES, ShelfStatus } from './book-entry.entity';
import { BookSession } from './book-session.entity';
import { BookNote, NOTE_KINDS } from './book-note.entity';
import { BookNoteComment } from './book-note-comment.entity';
import { BookGoal } from './book-goal.entity';
import { FoundBook, asIsbn13, hasTitleKey, matchKeyOf, plainText } from './book-search.service';

const USERS = Object.keys(CHAT_USERS) as ChatUserId[];
const TZ = 'America/Sao_Paulo';
export const PHOTO_MAX = 5 * 1024 * 1024;

export type UpdateKind = 'shelf' | 'note' | 'comment' | 'reaction' | 'session' | 'goal' | 'book';

// colunas do livro na lista (sem nada pesado além da sinopse)
const BOOK_COLS: (keyof Book)[] = [
  'id', 'title', 'subtitle', 'authors', 'coverUrl', 'pages', 'isbn13', 'publisher', 'year',
  'description', 'language', 'openLibraryKey', 'googleId', 'createdAt',
];
const NOTE_COLS: (keyof BookNote)[] = [
  'id', 'clientId', 'bookId', 'user', 'page', 'kind', 'text', 'spoiler', 'photoKey', 'reactions', 'createdAt', 'updatedAt',
];

// ===== validação simples (pt-BR) =====

const bad = (msg: string) => new BadRequestException(msg);

const optInt = (v: unknown, field: string, min = 0, max = 100_000): number | null => {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw bad(`${field} inválido`);
  return n;
};

const optDate = (v: unknown, field: string): Date | null => {
  if (v == null || v === '') return null;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw bad(`${field} inválida`);
  return d;
};

const optText = (v: unknown, max: number, field: string): string | null => {
  if (v == null) return null;
  if (typeof v !== 'string') throw bad(`${field} inválido`);
  const t = semNulo(v).trim();
  if (t.length > max) throw bad(`${field} grande demais: máximo ${max} caracteres`);
  return t || null;
};

const isUniqueViolation = (e: any) => e?.code === '23505' || e?.driverError?.code === '23505';

// ===== formato de saída (contrato) =====

const entryOut = (e: BookEntry) => ({
  bookId: e.bookId,
  user: e.user,
  status: e.status,
  currentPage: e.currentPage,
  startedAt: e.startedAt,
  finishedAt: e.finishedAt,
  rating: e.rating,
  review: e.review,
  favorite: e.favorite,
  readDates: e.readDates ?? [],
  updatedAt: e.updatedAt,
});

// leituras de um livro já lido: [{ at: 'AAAA' | 'AAAA-MM' | 'AAAA-MM-DD' | null, with: texto | null }]
const READ_AT = /^(\d{4})(?:-(0[1-9]|1[0-2])(?:-(0[1-9]|[12]\d|3[01]))?)?$/;
const parseReadDates = (v: unknown): ReadDate[] => {
  if (v == null) return [];
  if (!Array.isArray(v)) throw bad('readDates precisa ser uma lista');
  if (v.length > 50) throw bad('Leituras demais: máximo 50');
  return v.map((r: any) => {
    if (!r || typeof r !== 'object') throw bad('Leitura inválida');
    let at: string | null = null;
    if (r.at != null && r.at !== '') {
      const m = READ_AT.exec(String(r.at));
      if (!m || +m[1] < 1900 || +m[1] > 2200) throw bad('Data da leitura inválida (use AAAA, AAAA-MM ou AAAA-MM-DD)');
      at = m[0];
    }
    return { at, with: optText(r.with, 120, 'Com quem/onde') };
  });
};

// capa enviada do celular (livro que a busca não acha): /books/cover/<pessoa>/capa-xxx.jpg
export const COVER_MAX = 2 * 1024 * 1024;
const COVER_PATH = /^\/books\/cover\/(bruno|luana)\/(capa-[A-Za-z0-9_-]{6,80}\.(?:jpg|webp))$/;
export const coverKeyOf = (url: string) => {
  const m = COVER_PATH.exec(url);
  return m ? `books/${m[1]}/${m[2]}` : null;
};

const sessionOut = (s: BookSession) => ({
  id: s.id,
  bookId: s.bookId,
  user: s.user,
  startedAt: s.startedAt,
  endedAt: s.endedAt,
  minutes: s.minutes,
  fromPage: s.fromPage,
  toPage: s.toPage,
});

const bookOut = (b: Book) => {
  const { matchKey, ...rest } = b as Book & { matchKey?: string };
  return rest;
};

@Injectable()
export class BooksService {
  private readonly log = new Logger('Books');

  constructor(
    @InjectRepository(Book) private readonly books: Repository<Book>,
    @InjectRepository(BookEntry) private readonly entries: Repository<BookEntry>,
    @InjectRepository(BookSession) private readonly sessions: Repository<BookSession>,
    @InjectRepository(BookNote) private readonly notes: Repository<BookNote>,
    @InjectRepository(BookNoteComment) private readonly comments: Repository<BookNoteComment>,
    @InjectRepository(BookGoal) private readonly goals: Repository<BookGoal>,
    private readonly db: DataSource,
    private readonly storage: ChatStorage,
    private readonly gateway: ChatGateway,
    private readonly uploads: ChatUploadsService,
  ) {}

  // avisa os dois depois da resposta (não segura a requisição)
  notify(kind: UpdateKind, bookId: string | null, user: ChatUserId) {
    setImmediate(() => {
      try {
        const payload = { kind, bookId, user };
        this.gateway.emitTo(user, 'books:update', payload);
        this.gateway.emitTo(otherUser(user), 'books:update', payload);
      } catch (e) {
        this.log.warn(`books:update não saiu: ${(e as Error).message}`);
      }
    });
  }

  // ===== catálogo =====

  // resultados da busca → id no catálogo, se já estiver (1 query)
  async inLibraryIds(found: FoundBook[]): Promise<(string | null)[]> {
    if (!found.length) return [];
    const isbns = found.map((f) => f.isbn13).filter(Boolean);
    const ols = found.map((f) => f.openLibraryKey).filter(Boolean);
    const gids = found.map((f) => f.googleId).filter(Boolean);
    // título sem chave (só japonês/cirílico/emoji): não casa por título+autor
    const mks = found.map((f) => (hasTitleKey(f.title) ? matchKeyOf(f.title, f.authors) : null));
    const keys = mks.filter(Boolean);
    const qb = this.books
      .createQueryBuilder('b')
      .select(['b.id', 'b.isbn13', 'b.openLibraryKey', 'b.googleId', 'b.matchKey'])
      .where(keys.length ? 'b.match_key IN (:...keys)' : 'false', { keys });
    if (isbns.length) qb.orWhere('b.isbn13 IN (:...isbns)', { isbns });
    if (ols.length) qb.orWhere('b.open_library_key IN (:...ols)', { ols });
    if (gids.length) qb.orWhere('b.google_id IN (:...gids)', { gids });
    const rows = await qb.getMany();
    return found.map((f, i) => {
      const r =
        rows.find((b) => (f.isbn13 && b.isbn13 === f.isbn13) || (f.openLibraryKey && b.openLibraryKey === f.openLibraryKey) || (f.googleId && b.googleId === f.googleId)) ??
        (mks[i] ? rows.find((b) => b.matchKey === mks[i]) : undefined);
      return r?.id ?? null;
    });
  }

  async addBook(user: ChatUserId, body: any) {
    const title = optText(body?.title, 300, 'Título');
    if (!title) throw bad('O livro precisa de título');
    if (body?.authors != null && !Array.isArray(body.authors)) throw bad('authors precisa ser uma lista');
    const authors = ((body?.authors ?? []) as unknown[])
      .filter((a) => typeof a === 'string' && semNulo(a).trim())
      .map((a: string) => semNulo(a).trim().slice(0, 120))
      .slice(0, 10);
    const cover = optText(body?.coverUrl, 500, 'coverUrl');
    const coverKey = cover ? coverKeyOf(cover) : null;
    if (cover && !coverKey && !/^https:\/\//.test(cover)) throw bad('A capa precisa ser um link https');
    if (coverKey) {
      // foto da capa tirada no celular: só a própria pessoa, e tem que ter subido
      if (!coverKey.startsWith(`books/${user}/`)) throw bad('Capa inválida');
      const size = await this.storage.size(coverKey);
      if (size == null) throw bad('A capa não terminou de subir');
      if (size > COVER_MAX) {
        await this.storage.remove(coverKey).catch(() => {});
        throw bad('Capa grande demais: máximo 2 MB');
      }
    }
    const isbnRaw = optText(body?.isbn13, 20, 'isbn13');
    const isbn13 = isbnRaw ? asIsbn13(isbnRaw) : null;
    if (isbnRaw && !isbn13) throw bad('ISBN inválido');
    const olKey = optText(body?.openLibraryKey, 40, 'openLibraryKey');
    if (olKey && !/^\/works\/OL\d+W$/.test(olKey)) throw bad('openLibraryKey inválida');
    const googleId = optText(body?.googleId, 40, 'googleId');
    if (googleId && !/^[A-Za-z0-9_-]+$/.test(googleId)) throw bad('googleId inválido');

    const data: Partial<Book> = {
      title,
      subtitle: optText(body?.subtitle, 300, 'Subtítulo'),
      authors,
      coverUrl: cover,
      pages: optInt(body?.pages, 'Número de páginas', 1, 20_000),
      isbn13,
      publisher: optText(body?.publisher, 200, 'Editora'),
      year: optInt(body?.year, 'Ano', -3000, 3000),
      description: typeof body?.description === 'string' ? plainText(body.description).slice(0, 5000) || null : null,
      language: optText(body?.language, 10, 'Idioma'),
      openLibraryKey: olKey,
      googleId,
      matchKey: matchKeyOf(title, authors),
    };

    const existing = await this.findSame(data);
    if (existing) return { book: bookOut(await this.enrich(existing, data)), created: false };

    try {
      const ins = await this.books.insert(data);
      const book = { ...data, ...ins.generatedMaps[0] } as Book;
      if (coverKey) await this.uploads.confirm(coverKey).catch(() => undefined);
      this.notify('book', book.id, user);
      return { book: bookOut(book), created: true };
    } catch (e) {
      // os dois adicionaram ao mesmo tempo: fica o primeiro
      if (!isUniqueViolation(e)) throw e;
      const again = await this.findSame(data);
      if (!again) throw e;
      return { book: bookOut(again), created: false };
    }
  }

  // mesmo livro já no catálogo? isbn / Open Library / Google; por último título+autor
  private async findSame(d: Partial<Book>): Promise<Book | null> {
    const byTitle = hasTitleKey(d.title);
    if (!byTitle && !d.isbn13 && !d.openLibraryKey && !d.googleId) return null;
    const qb = this.books.createQueryBuilder('b').where(byTitle ? 'b.match_key = :mk' : 'false', { mk: d.matchKey });
    if (d.isbn13) qb.orWhere('b.isbn13 = :isbn', { isbn: d.isbn13 });
    if (d.openLibraryKey) qb.orWhere('b.open_library_key = :ol', { ol: d.openLibraryKey });
    if (d.googleId) qb.orWhere('b.google_id = :gid', { gid: d.googleId });
    const rows = await qb.limit(5).getMany();
    return (
      rows.find((b) => (d.isbn13 && b.isbn13 === d.isbn13) || (d.openLibraryKey && b.openLibraryKey === d.openLibraryKey) || (d.googleId && b.googleId === d.googleId)) ??
      (byTitle ? rows.find((b) => b.matchKey === d.matchKey) : undefined) ??
      null
    );
  }

  // completa campos vazios do livro já existente com o que veio agora
  private async enrich(b: Book, d: Partial<Book>) {
    const patch: Partial<Book> = {};
    for (const f of ['subtitle', 'coverUrl', 'pages', 'isbn13', 'publisher', 'year', 'description', 'language', 'openLibraryKey', 'googleId'] as const) {
      if (b[f] == null && d[f] != null) (patch as any)[f] = d[f];
    }
    if (!b.authors?.length && d.authors?.length) patch.authors = d.authors;
    if (!Object.keys(patch).length) return b;
    try {
      await this.books.update(b.id, patch);
      const ck = patch.coverUrl ? coverKeyOf(patch.coverUrl) : null;
      if (ck) await this.uploads.confirm(ck).catch(() => undefined);
      return { ...b, ...patch };
    } catch (e) {
      // chave já usada por outro livro: deixa como está
      if (isUniqueViolation(e)) return b;
      throw e;
    }
  }

  private async mustBook(id: string, cols: (keyof Book)[] = ['id', 'pages']) {
    const b = await this.books.findOne({ where: { id }, select: cols });
    if (!b) throw new NotFoundException('Livro não encontrado');
    return b;
  }

  // ===== estante =====

  // livros que estão na estante de alguém + as estantes (2 queries)
  async library() {
    const all = await this.entries.find({ order: { updatedAt: 'DESC' } });
    const ids = [...new Set(all.map((e) => e.bookId))];
    const books = ids.length ? await this.books.find({ where: { id: In(ids) }, select: BOOK_COLS }) : [];
    const entries: Record<ChatUserId, ReturnType<typeof entryOut>[]> = { bruno: [], luana: [] };
    for (const e of all) entries[e.user as ChatUserId]?.push(entryOut(e));
    return { books: books.map(bookOut), entries };
  }

  async detail(id: string) {
    const [book, rows, sessions, notesCount] = await Promise.all([
      this.mustBook(id, BOOK_COLS),
      this.entries.find({ where: { bookId: id } }),
      this.sessions.find({ where: { bookId: id }, order: { startedAt: 'DESC' }, take: 50 }),
      this.notes.count({ where: { bookId: id } }),
    ]);
    const entries = { bruno: null, luana: null } as Record<ChatUserId, ReturnType<typeof entryOut> | null>;
    for (const e of rows) entries[e.user as ChatUserId] = entryOut(e);
    return { book: bookOut(book), entries, sessions: sessions.map(sessionOut), notesCount };
  }

  // grava a estante numa query só (INSERT ... ON CONFLICT), sem o SELECT + transação do save()
  private async writeEntry(e: BookEntry, repo: Repository<BookEntry> = this.entries) {
    e.updatedAt = new Date();
    await repo.upsert(e, ['bookId', 'user']);
    return e;
  }

  async setShelf(user: ChatUserId, bookId: string, body: any) {
    const [book, cur] = await Promise.all([this.mustBook(bookId), this.entries.findOneBy({ bookId, user })]);
    const e = cur ?? this.entries.create({ bookId, user, status: 'quero', currentPage: 0, favorite: false });
    const b = body ?? {};
    const prevStatus = cur?.status ?? null;

    if (b.status !== undefined) {
      if (!SHELF_STATUSES.includes(b.status)) throw bad('Status inválido (use quero, lendo, lido ou abandonei)');
      e.status = b.status as ShelfStatus;
    }
    if (b.startedAt !== undefined) e.startedAt = optDate(b.startedAt, 'Data de início');
    if (b.finishedAt !== undefined) e.finishedAt = optDate(b.finishedAt, 'Data de término');
    if (b.currentPage !== undefined) e.currentPage = optInt(b.currentPage, 'Página atual', 0, 100_000) ?? 0;
    if (b.rating !== undefined) {
      if (b.rating === null) e.rating = null;
      else {
        const r = Number(b.rating);
        if (!(r >= 0.5 && r <= 5 && Number.isInteger(r * 2))) throw bad('Nota inválida: de 0,5 a 5, de meia em meia');
        e.rating = r;
      }
    }
    if (b.review !== undefined) e.review = optText(b.review, 20_000, 'Resenha');
    if (b.favorite !== undefined) e.favorite = !!b.favorite;
    if (b.readDates !== undefined) e.readDates = parseReadDates(b.readDates);

    // regras da estante
    if (e.status === 'lendo' && !e.startedAt) e.startedAt = new Date();
    if (e.status === 'lido') {
      // terminou agora: data de hoje. Mandou finishedAt: null de propósito = "já li faz tempo, não lembro quando"
      if (!e.finishedAt && prevStatus !== 'lido' && b.finishedAt === undefined) e.finishedAt = new Date();
      if (book.pages && (b.status !== undefined || !cur)) e.currentPage = book.pages;
    } else if (b.status !== undefined && prevStatus === 'lido' && b.finishedAt === undefined && (e.status === 'lendo' || e.status === 'quero')) {
      // voltou a ler: o término antigo não vale mais
      e.finishedAt = null;
    }
    if (book.pages && e.currentPage > book.pages) e.currentPage = book.pages;

    const saved = await this.writeEntry(e);
    this.notify('shelf', bookId, user);
    return { entry: entryOut(saved) };
  }

  async removeShelf(user: ChatUserId, bookId: string) {
    await this.entries.delete({ bookId, user });
    this.notify('shelf', bookId, user);
    return { ok: true };
  }

  // ===== sessões =====

  async addSession(user: ChatUserId, bookId: string, body: any) {
    const startedAt = optDate(body?.startedAt, 'Início da sessão');
    const endedAt = optDate(body?.endedAt, 'Fim da sessão');
    if (!startedAt || !endedAt) throw bad('A sessão precisa de início e fim');
    const ms = endedAt.getTime() - startedAt.getTime();
    if (ms < 0) throw bad('A sessão termina antes de começar');
    if (ms > 24 * 3600_000) throw bad('Sessão longa demais: máximo 24 horas');
    if (endedAt.getTime() > Date.now() + 10 * 60_000) throw bad('A sessão não pode terminar no futuro');
    const fromPage = optInt(body?.fromPage, 'Página inicial');
    const toPage = optInt(body?.toPage, 'Página final');
    if (fromPage != null && toPage != null && toPage < fromPage) throw bad('A página final vem antes da inicial');

    const [book, cur] = await Promise.all([this.mustBook(bookId), this.entries.findOneBy({ bookId, user })]);
    const e = cur ?? this.entries.create({ bookId, user, status: 'quero', currentPage: 0, favorite: false });
    // começou a ler de verdade
    if (e.status === 'quero') e.status = 'lendo';
    if (e.status === 'lendo' && !e.startedAt) e.startedAt = startedAt;
    if (toPage != null) e.currentPage = book.pages ? Math.min(toPage, book.pages) : toPage;

    const { session, entry } = await this.db.transaction(async (m) => {
      const data = { bookId, user, startedAt, endedAt, minutes: Math.round(ms / 60_000), fromPage, toPage };
      const ins = await m.insert(BookSession, data);
      const session = { ...data, ...ins.generatedMaps[0] } as BookSession;
      const entry = await this.writeEntry(e, m.getRepository(BookEntry));
      return { session, entry };
    });
    this.notify('session', bookId, user);
    return { session: sessionOut(session), entry: entryOut(entry) };
  }

  async listSessions(bookId: string, limit: number) {
    await this.mustBook(bookId, ['id']);
    const rows = await this.sessions.find({ where: { bookId }, order: { startedAt: 'DESC' }, take: limit });
    return { sessions: rows.map(sessionOut) };
  }

  // ===== notas =====

  // notas + comentários em lote (2 queries, nunca uma por nota)
  private async withComments(notes: BookNote[], load = true) {
    const ids = notes.map((n) => n.id);
    const cs = load && ids.length
      ? await this.comments.find({
          where: { noteId: In(ids) },
          select: ['id', 'noteId', 'user', 'text', 'createdAt'],
          order: { createdAt: 'ASC' },
        })
      : [];
    const by = new Map<string, { id: string; user: string; text: string; createdAt: Date }[]>();
    for (const c of cs) {
      if (!by.has(c.noteId)) by.set(c.noteId, []);
      by.get(c.noteId).push({ id: c.id, user: c.user, text: c.text, createdAt: c.createdAt });
    }
    return notes.map((n) => ({
      id: n.id,
      clientId: n.clientId,
      bookId: n.bookId,
      user: n.user,
      page: n.page,
      kind: n.kind,
      text: n.text,
      spoiler: n.spoiler,
      photoKey: n.photoKey,
      hasPhoto: !!n.photoKey,
      createdAt: n.createdAt,
      updatedAt: n.updatedAt,
      comments: by.get(n.id) ?? [],
      reactions: n.reactions ?? {},
    }));
  }

  private async noteOut(id: string) {
    const n = await this.notes.findOne({ where: { id }, select: NOTE_COLS });
    if (!n) throw new NotFoundException('Nota não encontrada');
    return (await this.withComments([n]))[0];
  }

  async bookNotes(bookId: string, before: Date | null, limit: number) {
    const rows = await this.notes.find({
      where: { bookId, ...(before ? { createdAt: LessThan(before) } : {}) },
      select: NOTE_COLS,
      order: { createdAt: 'DESC' },
      take: limit + 1,
    });
    const hasMore = rows.length > limit;
    return { notes: await this.withComments(rows.slice(0, limit)), hasMore };
  }

  async feed(before: Date | null, limit: number) {
    const qb = this.notes
      .createQueryBuilder('n')
      .select(NOTE_COLS.map((c) => `n.${c}`))
      .addSelect(['b.id', 'b.title', 'b.coverUrl'])
      .innerJoin(Book, 'b', 'b.id = n.book_id')
      .orderBy('n.created_at', 'DESC')
      .limit(limit + 1);
    if (before) qb.where('n.created_at < :before', { before });
    const { entities, raw } = await qb.getRawAndEntities();
    const hasMore = entities.length > limit;
    const page = entities.slice(0, limit);
    const mini = new Map<string, { id: string; title: string; coverUrl: string | null }>();
    for (const r of raw) mini.set(r.b_id, { id: r.b_id, title: r.b_title, coverUrl: r.b_cover_url });
    const notes = await this.withComments(page);
    return { notes: notes.map((n) => ({ ...n, book: mini.get(n.bookId) ?? null })), hasMore };
  }

  async addNote(user: ChatUserId, bookId: string, body: any) {
    const clientId = body?.clientId;
    if (!validClientId(clientId)) throw bad('clientId inválido');

    // reenvio: devolve a nota que já existe
    const [dup, exists] = await Promise.all([
      this.notes.findOne({ where: { clientId }, select: ['id', 'user'] }),
      this.books.exist({ where: { id: bookId } }),
    ]);
    if (dup) {
      if (dup.user !== user) throw bad('clientId já usado');
      return { note: await this.noteOut(dup.id), created: false };
    }

    const kind = body?.kind ?? 'nota';
    if (!NOTE_KINDS.includes(kind)) throw bad('Tipo de nota inválido (use nota, citacao, destaque, pergunta, ficou, personagem ou conversa)');
    const text = optText(body?.text, 10_000, 'Texto') ?? '';
    const photoKey = body?.photoKey ?? null;
    if (!text && !photoKey) throw bad('A nota precisa de texto ou foto');
    const page = optInt(body?.page, 'Página');

    if (!exists) throw new NotFoundException('Livro não encontrado');

    if (photoKey != null) {
      if (!this.storage.validKey(photoKey) || !photoKey.startsWith(`books/${user}/`) || photoKey.includes('/capa-')) throw bad('Foto inválida');
      // uma foto = uma nota (nada de apontar pra foto de outra nota)
      if (await this.notes.exist({ where: { photoKey } })) throw bad('Essa foto já está em outra nota; manda a foto de novo');
      const size = await this.storage.size(photoKey);
      if (size == null) throw bad('A foto não terminou de subir');
      if (size > PHOTO_MAX) {
        await this.storage.remove(photoKey).catch(() => {});
        throw bad('Foto grande demais: máximo 5 MB');
      }
    }

    try {
      const data = { clientId, bookId, user, page, kind, text, spoiler: !!body?.spoiler, photoKey, reactions: {} };
      const ins = await this.notes.insert(data);
      const n = { ...data, ...ins.generatedMaps[0] } as BookNote;
      if (photoKey) await this.uploads.confirm(photoKey).catch(() => undefined);
      this.notify('note', bookId, user);
      // nota nova não tem comentário: nem consulta
      return { note: (await this.withComments([n], false))[0], created: true };
    } catch (e) {
      // o mesmo clientId chegou duas vezes ao mesmo tempo
      if (!isUniqueViolation(e)) throw e;
      const again = await this.notes.findOne({ where: { clientId }, select: ['id'] });
      // não foi o clientId: foi a foto, usada por outra nota ao mesmo tempo
      if (!again) throw bad('Essa foto já está em outra nota; manda a foto de novo');
      return { note: await this.noteOut(again.id), created: false };
    }
  }

  private async mustOwnNote(user: ChatUserId, noteId: string) {
    const n = await this.notes.findOne({ where: { id: noteId }, select: ['id', 'user', 'bookId', 'photoKey'] });
    if (!n) throw new NotFoundException('Nota não encontrada');
    if (n.user !== user) throw new ForbiddenException('Só quem escreveu pode mexer nessa nota');
    return n;
  }

  async editNote(user: ChatUserId, noteId: string, body: any) {
    const n = await this.mustOwnNote(user, noteId);
    const patch: Partial<BookNote> = {};
    if (body?.page !== undefined) patch.page = optInt(body.page, 'Página');
    if (body?.kind !== undefined) {
      if (!NOTE_KINDS.includes(body.kind)) throw bad('Tipo de nota inválido (use nota, citacao, destaque, pergunta, ficou, personagem ou conversa)');
      patch.kind = body.kind;
    }
    if (body?.text !== undefined) {
      const t = optText(body.text, 10_000, 'Texto') ?? '';
      if (!t && !n.photoKey) throw bad('A nota precisa de texto ou foto');
      patch.text = t;
    }
    if (body?.spoiler !== undefined) patch.spoiler = !!body.spoiler;
    if (Object.keys(patch).length) await this.notes.update(noteId, patch);
    this.notify('note', n.bookId, user);
    return { note: await this.noteOut(noteId) };
  }

  async deleteNote(user: ChatUserId, noteId: string) {
    const n = await this.mustOwnNote(user, noteId);
    await this.db.transaction(async (m) => {
      await m.delete(BookNoteComment, { noteId });
      await m.delete(BookNote, { id: noteId });
    });
    if (n.photoKey) {
      this.storage.remove(n.photoKey).catch((e) => this.log.warn(`não consegui apagar ${n.photoKey}: ${e.message}`));
    }
    this.notify('note', n.bookId, user);
    return { ok: true };
  }

  async addComment(user: ChatUserId, noteId: string, body: any) {
    const text = optText(body?.text, 4000, 'Comentário');
    if (!text) throw bad('Comentário vazio');
    const n = await this.notes.findOne({ where: { id: noteId }, select: ['id', 'bookId'] });
    if (!n) throw new NotFoundException('Nota não encontrada');
    await this.comments.insert({ noteId, user, text });
    this.notify('comment', n.bookId, user);
    return { note: await this.noteOut(noteId) };
  }

  async react(user: ChatUserId, noteId: string, body: any) {
    const emoji = body?.emoji ?? null;
    if (emoji !== null && !reacaoValida(typeof emoji === 'string' ? emoji.trim() : emoji)) throw bad('Reação inválida');
    // atualiza só a chave de quem reagiu, direto no jsonb
    const res: any[] = await this.db.query(
      emoji === null
        ? `UPDATE book_notes SET reactions = reactions - $2 WHERE id = $1 RETURNING book_id`
        : `UPDATE book_notes SET reactions = reactions || jsonb_build_object($2::text, $3::text) WHERE id = $1 RETURNING book_id`,
      emoji === null ? [noteId, user] : [noteId, user, emoji.trim()],
    );
    const row = res?.[0]?.[0] ?? res?.[0];
    if (!row?.book_id) throw new NotFoundException('Nota não encontrada');
    this.notify('reaction', row.book_id, user);
    return { note: await this.noteOut(noteId) };
  }

  async photoKeyOf(noteId: string) {
    const n = await this.notes.findOne({ where: { id: noteId }, select: ['id', 'photoKey'] });
    return n?.photoKey ?? null;
  }

  // ===== metas e estatísticas =====

  private async doneByUser(year: number): Promise<Record<string, number>> {
    const rows: { user: string; n: string }[] = await this.db.query(
      `SELECT "user", count(*) AS n FROM book_entries
        WHERE status = 'lido' AND finished_at >= make_timestamptz($1::int, 1, 1, 0, 0, 0, '${TZ}')
          AND finished_at < make_timestamptz($1::int + 1, 1, 1, 0, 0, 0, '${TZ}')
        GROUP BY "user"`,
      [year],
    );
    return Object.fromEntries(rows.map((r) => [r.user, Number(r.n)]));
  }

  async getGoals(year: number) {
    const [goals, done] = await Promise.all([this.goals.find({ where: { year } }), this.doneByUser(year)]);
    const out = {} as Record<ChatUserId, { target: number | null; done: number }>;
    for (const u of USERS) out[u] = { target: goals.find((g) => g.user === u)?.target ?? null, done: done[u] ?? 0 };
    return out;
  }

  async setGoal(user: ChatUserId, body: any) {
    const year = optInt(body?.year, 'Ano', 2000, 2200);
    if (year == null) throw bad('Informe o ano da meta');
    const target = optInt(body?.target, 'Meta', 1, 1000);
    if (target == null) {
      await this.goals.delete({ user, year });
    } else {
      await this.goals.upsert({ user, year, target }, ['user', 'year']);
    }
    this.notify('goal', null, user);
    return { goal: { user, year, target } };
  }

  async stats(year: number) {
    const range = { from: `make_timestamptz($1::int, 1, 1, 0, 0, 0, '${TZ}')`, to: `make_timestamptz($1::int + 1, 1, 1, 0, 0, 0, '${TZ}')` };
    // 4 queries independentes, em paralelo
    const [finished, sess, reading, days] = await Promise.all([
      this.db.query(
        `SELECT e."user", e.rating, b.pages, b.authors,
                extract(month FROM e.finished_at AT TIME ZONE '${TZ}')::int AS m,
                EXISTS (SELECT 1 FROM book_sessions s WHERE s.book_id = e.book_id AND s."user" = e."user" AND s.to_page IS NOT NULL) AS has_pages
           FROM book_entries e JOIN books b ON b.id = e.book_id
          WHERE e.status = 'lido' AND e.finished_at >= ${range.from} AND e.finished_at < ${range.to}`,
        [year],
      ),
      this.db.query(
        `SELECT "user", extract(month FROM started_at AT TIME ZONE '${TZ}')::int AS m,
                sum(minutes)::int AS minutes,
                coalesce(sum(greatest(to_page - coalesce(from_page, 0), 0)) FILTER (WHERE to_page IS NOT NULL), 0)::int AS pages
           FROM book_sessions
          WHERE started_at >= ${range.from} AND started_at < ${range.to}
          GROUP BY "user", m`,
        [year],
      ),
      this.db.query(`SELECT "user", count(*)::int AS n FROM book_entries WHERE status = 'lendo' GROUP BY "user"`),
      this.db.query(
        `SELECT DISTINCT "user", to_char(started_at AT TIME ZONE '${TZ}', 'YYYY-MM-DD') AS d
           FROM book_sessions WHERE started_at > now() - interval '400 days'
          ORDER BY 1, 2 DESC`,
      ),
    ]);

    const today = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
    const dayBefore = (d: string) => {
      const t = new Date(`${d}T12:00:00Z`);
      t.setUTCDate(t.getUTCDate() - 1);
      return t.toISOString().slice(0, 10);
    };

    const out = {} as Record<ChatUserId, any>;
    for (const u of USERS) {
      const byMonth = Array.from({ length: 12 }, () => ({ books: 0, pages: 0, minutes: 0 }));
      const mine = finished.filter((r: any) => r.user === u);
      const ratings: number[] = [];
      const authors = new Map<string, number>();
      for (const r of mine) {
        const m = byMonth[r.m - 1];
        m.books++;
        // sem páginas registradas em sessão: estima pelo livro inteiro
        if (!r.has_pages && r.pages) m.pages += r.pages;
        if (r.rating != null) ratings.push(Number(r.rating));
        for (const a of r.authors ?? []) authors.set(a, (authors.get(a) ?? 0) + 1);
      }
      for (const s of sess.filter((r: any) => r.user === u)) {
        byMonth[s.m - 1].minutes += s.minutes;
        byMonth[s.m - 1].pages += s.pages;
      }

      // dias seguidos com sessão, até hoje (ou até ontem, se hoje ainda não leu)
      const set = new Set(days.filter((r: any) => r.user === u).map((r: any) => r.d));
      let d = set.has(today) ? today : dayBefore(today);
      let streak = 0;
      while (set.has(d)) {
        streak++;
        d = dayBefore(d);
      }

      out[u] = {
        booksFinished: mine.length,
        pagesRead: byMonth.reduce((s, m) => s + m.pages, 0),
        minutesRead: byMonth.reduce((s, m) => s + m.minutes, 0),
        avgRating: ratings.length ? Math.round((ratings.reduce((a, b) => a + b, 0) / ratings.length) * 10) / 10 : null,
        byMonth,
        currentlyReading: reading.find((r: any) => r.user === u)?.n ?? 0,
        streakDays: streak,
        topAuthors: [...authors.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 5)
          .map(([name, books]) => ({ name, books })),
      };
    }
    return out;
  }
}
