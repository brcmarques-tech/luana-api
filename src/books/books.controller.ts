import {
  BadGatewayException,
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import { createReadStream } from 'fs';
import { Request, Response } from 'express';
import { ChatAuthGuard, ChatUserId, userFromToken } from '../chat/chat-auth';
import { ChatStorage } from '../chat/chat-storage';
import { ChatUploadsService } from '../chat/chat-uploads.service';
import { overLimit } from '../chat/rate-limit';
import { BookSearchService } from './book-search.service';
import { BooksService, COVER_MAX, PHOTO_MAX, coverKeyOf } from './books.service';

const PHOTO_MIMES = ['image/jpeg', 'image/webp'];
const PHOTO_URLS_PER_HOUR = 30; // por pessoa
const COVER_URLS_PER_HOUR = 20; // por pessoa
const uuid = new ParseUUIDPipe({ exceptionFactory: () => new BadRequestException('id inválido') });

const clampLimit = (v: unknown, def: number, max: number) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : def;
};

const parseBefore = (v: unknown) => {
  if (v == null || v === '') return null;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new BadRequestException('before inválido (use data ISO)');
  return d;
};

const parseYear = (v: unknown) => {
  if (v == null || v === '') return Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric' }).format(new Date()));
  const n = Number(v);
  if (!Number.isInteger(n) || n < 2000 || n > 2200) throw new BadRequestException('Ano inválido');
  return n;
};

// rotas fixas primeiro: senão /books/:id engole "library", "search"...
@Controller('books')
export class BooksController {
  constructor(
    private readonly books: BooksService,
    private readonly search: BookSearchService,
    private readonly storage: ChatStorage,
    private readonly uploads: ChatUploadsService,
  ) {}

  // ===== busca e catálogo =====

  @Get('search')
  @UseGuards(ChatAuthGuard)
  async find(@Query('q') q: string, @Query('limit') limit: string) {
    const text = String(q ?? '').trim();
    if (text.length < 2) throw new BadRequestException('Digite pelo menos 2 letras para buscar');
    if (text.length > 200) throw new BadRequestException('Busca grande demais');
    let found;
    try {
      found = await this.search.search(text, clampLimit(limit, 20, 40));
    } catch (e) {
      throw new BadGatewayException((e as Error).message);
    }
    const ids = await this.books.inLibraryIds(found.results);
    return { results: found.results.map((b, i) => ({ ...b, inLibrary: ids[i] })) };
  }

  @Post()
  @UseGuards(ChatAuthGuard)
  async add(@Req() req, @Body() body: any) {
    const { book } = await this.books.addBook(req.chatUser, body);
    return { book };
  }

  // capa de livro que a busca não acha: o celular comprime (≤ 800 px) e pede onde subir
  @Post('cover-url')
  @UseGuards(ChatAuthGuard)
  @HttpCode(200)
  async coverUrl(@Req() req, @Body() body: { mime: string; size: number }) {
    const user: ChatUserId = req.chatUser;
    const size = Number(body?.size);
    if (!PHOTO_MIMES.includes(body?.mime)) throw new BadRequestException('A capa precisa ser JPG ou WebP');
    if (!(size > 0 && size <= COVER_MAX)) throw new BadRequestException('Capa grande demais: máximo 2 MB');
    if (overLimit(`book-cover:${user}`, COVER_URLS_PER_HOUR)) {
      throw new HttpException('Muitas capas em pouco tempo, espera um pouquinho', HttpStatus.TOO_MANY_REQUESTS);
    }
    const name = `capa-${randomBytes(9).toString('base64url')}.${body.mime === 'image/webp' ? 'webp' : 'jpg'}`;
    const key = `books/${user}/${name}`;
    await this.uploads.reserve(user, key, size);
    return {
      uploadUrl: await this.storage.uploadUrl(key, body.mime, size),
      method: 'PUT',
      headers: { 'Content-Type': body.mime },
      key,
      // vai no coverUrl do POST /books
      coverUrl: `/books/cover/${user}/${name}`,
    };
  }

  // a capa em si (<img src> manda o token por ?k=); nunca muda, pode cachear
  @Get('cover/:user/:name')
  async cover(@Param('user') user: string, @Param('name') name: string, @Query('k') k: string, @Req() req: Request, @Res() res: Response) {
    const auth = String(req.headers['authorization'] ?? '').replace(/^Bearer /, '');
    if (!userFromToken(auth || k)) throw new UnauthorizedException('Link do chat inválido');
    const key = coverKeyOf(`/books/cover/${user}/${name}`);
    if (!key) return res.status(404).json({ error: 'capa não encontrada' });
    if (this.storage.driver === 'r2') {
      res.setHeader('Cache-Control', 'private, max-age=3000');
      return res.redirect(302, await this.storage.downloadUrl(key, null));
    }
    res.setHeader('Cache-Control', 'private, max-age=604800, immutable');
    res.setHeader('Content-Type', key.endsWith('.webp') ? 'image/webp' : 'image/jpeg');
    createReadStream(this.storage.localPath(key))
      .on('error', () => res.status(404).end())
      .pipe(res);
  }

  @Get('library')
  @UseGuards(ChatAuthGuard)
  library() {
    return this.books.library();
  }

  // ===== metas e estatísticas =====

  @Get('goals')
  @UseGuards(ChatAuthGuard)
  goals(@Query('year') year: string) {
    return this.books.getGoals(parseYear(year));
  }

  @Put('goals')
  @UseGuards(ChatAuthGuard)
  setGoal(@Req() req, @Body() body: any) {
    return this.books.setGoal(req.chatUser, body);
  }

  @Get('stats')
  @UseGuards(ChatAuthGuard)
  stats(@Query('year') year: string) {
    return this.books.stats(parseYear(year));
  }

  // ===== notas (rotas fixas) =====

  @Get('notes/feed')
  @UseGuards(ChatAuthGuard)
  feed(@Query('before') before: string, @Query('limit') limit: string) {
    return this.books.feed(parseBefore(before), clampLimit(limit, 30, 100));
  }

  // celular pede onde subir a foto do trecho (já comprimida no aparelho)
  @Post('notes/photo-url')
  @UseGuards(ChatAuthGuard)
  @HttpCode(200)
  async photoUrl(@Req() req, @Body() body: { mime: string; size: number }) {
    const user: ChatUserId = req.chatUser;
    const size = Number(body?.size);
    if (!PHOTO_MIMES.includes(body?.mime)) throw new BadRequestException('A foto precisa ser JPG ou WebP');
    if (!(size > 0 && size <= PHOTO_MAX)) throw new BadRequestException('Foto grande demais: máximo 5 MB');
    if (overLimit(`book-photo:${user}`, PHOTO_URLS_PER_HOUR)) {
      throw new HttpException('Muitas fotos em pouco tempo, espera um pouquinho', HttpStatus.TOO_MANY_REQUESTS);
    }
    const key = `books/${user}/${randomBytes(9).toString('base64url')}.${body.mime === 'image/webp' ? 'webp' : 'jpg'}`;
    await this.uploads.reserve(user, key, size);
    return {
      uploadUrl: await this.storage.uploadUrl(key, body.mime, size),
      method: 'PUT',
      headers: { 'Content-Type': body.mime },
      key,
    };
  }

  @Put('notes/:noteId')
  @UseGuards(ChatAuthGuard)
  editNote(@Req() req, @Param('noteId', uuid) noteId: string, @Body() body: any) {
    return this.books.editNote(req.chatUser, noteId, body);
  }

  @Delete('notes/:noteId')
  @UseGuards(ChatAuthGuard)
  deleteNote(@Req() req, @Param('noteId', uuid) noteId: string) {
    return this.books.deleteNote(req.chatUser, noteId);
  }

  @Post('notes/:noteId/comments')
  @UseGuards(ChatAuthGuard)
  comment(@Req() req, @Param('noteId', uuid) noteId: string, @Body() body: any) {
    return this.books.addComment(req.chatUser, noteId, body);
  }

  @Post('notes/:noteId/react')
  @UseGuards(ChatAuthGuard)
  @HttpCode(200)
  react(@Req() req, @Param('noteId', uuid) noteId: string, @Body() body: any) {
    return this.books.react(req.chatUser, noteId, body);
  }

  // a foto em si (<img src> manda o token por ?k=)
  @Get('notes/:noteId/photo')
  async photo(@Param('noteId', uuid) noteId: string, @Query('k') k: string, @Req() req: Request, @Res() res: Response) {
    const auth = String(req.headers['authorization'] ?? '').replace(/^Bearer /, '');
    if (!userFromToken(auth || k)) throw new UnauthorizedException('Link do chat inválido');
    const key = await this.books.photoKeyOf(noteId);
    if (!key) return res.status(404).json({ error: 'sem foto' });

    if (this.storage.driver === 'r2') {
      // a URL assinada vale 1 h: o redirect não pode ficar em cache mais que isso
      res.setHeader('Cache-Control', 'private, max-age=3000');
      return res.redirect(302, await this.storage.downloadUrl(key, null));
    }
    // a foto de uma nota nunca muda: servida daqui pode cachear bastante
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('Content-Type', key.endsWith('.webp') ? 'image/webp' : 'image/jpeg');
    createReadStream(this.storage.localPath(key))
      .on('error', () => res.status(404).end())
      .pipe(res);
  }

  // ===== um livro =====

  @Get(':id')
  @UseGuards(ChatAuthGuard)
  detail(@Param('id', uuid) id: string) {
    return this.books.detail(id);
  }

  @Put(':id/shelf')
  @UseGuards(ChatAuthGuard)
  shelf(@Req() req, @Param('id', uuid) id: string, @Body() body: any) {
    return this.books.setShelf(req.chatUser, id, body);
  }

  @Delete(':id/shelf')
  @UseGuards(ChatAuthGuard)
  unshelf(@Req() req, @Param('id', uuid) id: string) {
    return this.books.removeShelf(req.chatUser, id);
  }

  @Post(':id/sessions')
  @UseGuards(ChatAuthGuard)
  addSession(@Req() req, @Param('id', uuid) id: string, @Body() body: any) {
    return this.books.addSession(req.chatUser, id, body);
  }

  @Get(':id/sessions')
  @UseGuards(ChatAuthGuard)
  sessions(@Param('id', uuid) id: string, @Query('limit') limit: string) {
    return this.books.listSessions(id, clampLimit(limit, 100, 500));
  }

  @Get(':id/notes')
  @UseGuards(ChatAuthGuard)
  notes(@Param('id', uuid) id: string, @Query('before') before: string, @Query('limit') limit: string) {
    return this.books.bookNotes(id, parseBefore(before), clampLimit(limit, 200, 500));
  }

  @Post(':id/notes')
  @UseGuards(ChatAuthGuard)
  async addNote(@Req() req, @Param('id', uuid) id: string, @Body() body: any) {
    const { note } = await this.books.addNote(req.chatUser, id, body);
    return { note };
  }
}
