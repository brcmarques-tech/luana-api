import {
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
import { Request, Response } from 'express';
import { createReadStream, promises as fs } from 'fs';
import { ChatAuthGuard, ChatUserId, userFromToken } from '../chat/chat-auth';
import { ChatStorage } from '../chat/chat-storage';
import { overLimit } from '../chat/rate-limit';
import { friendlyName } from '../chat/chat-media.controller';
import { NosFotosService, MUSICA_KEY_RE } from './nos-fotos.service';
import { NosService } from './nos.service';

const uuid = new ParseUUIDPipe({ exceptionFactory: () => new BadRequestException('id inválido') });
// mesma trava de leituras do chat (o mesmo balde `get:`): ~4,5M leituras/mês no máximo pros dois
const READS_PER_HOUR = 3000;
// trava contra laço de escrita no app
const WRITES_PER_HOUR = 1500;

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

// token pelo header ou por ?k= (<img>/<audio> não mandam header)
const userFromReq = (req: Request): ChatUserId | null => {
  const auth = String(req.headers['authorization'] ?? '').replace(/^Bearer /, '');
  return userFromToken(auth || (typeof req.query.k === 'string' ? req.query.k : undefined));
};

// rotas fixas antes das com :id
@Controller('nos')
export class NosController {
  constructor(
    private readonly nos: NosService,
    private readonly fotos: NosFotosService,
    private readonly storage: ChatStorage,
  ) {}

  private escrita(req: any): ChatUserId {
    const user: ChatUserId = req.chatUser;
    if (overLimit(`nos-w:${user}`, WRITES_PER_HOUR)) {
      throw new HttpException('Muitas mudanças em pouco tempo, espera um pouquinho', HttpStatus.TOO_MANY_REQUESTS);
    }
    return user;
  }

  // arquivo do storage: no R2, 302 para a URL assinada (1 h); local, servido daqui com Range
  // filename: ?download=1 → Content-Disposition: attachment (no R2, dentro da URL assinada)
  private async servir(key: string, mime: string, req: Request, res: Response, filename: string | null = null) {
    if (this.storage.driver === 'r2') {
      res.setHeader('Cache-Control', 'private, max-age=3000');
      return res.redirect(302, await this.storage.downloadUrl(key, filename));
    }
    if (filename) res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    const path = this.storage.localPath(key);
    const stat = await fs.stat(path).catch(() => null);
    if (!stat?.isFile()) return res.status(404).json({ error: 'não encontrada' });
    const total = stat.size;
    res.setHeader('Content-Type', mime);
    res.setHeader('Accept-Ranges', 'bytes');
    // o arquivo de uma key nunca muda
    res.setHeader('Cache-Control', 'private, max-age=86400');
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (range && (range[1] || range[2])) {
      let start: number;
      let end: number;
      if (range[1]) {
        start = Number(range[1]);
        end = range[2] ? Math.min(Number(range[2]), total - 1) : total - 1;
      } else {
        start = Math.max(total - Number(range[2]), 0);
        end = total - 1;
      }
      if (start >= total || start > end) {
        res.setHeader('Content-Range', `bytes */${total}`);
        return res.status(416).end();
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      res.setHeader('Content-Length', String(end - start + 1));
      return createReadStream(path, { start, end }).pipe(res);
    }
    res.setHeader('Content-Length', String(total));
    createReadStream(path)
      .on('error', () => res.status(404).end())
      .pipe(res);
  }

  // ===== fotos =====

  @Post('photos/upload-url')
  @UseGuards(ChatAuthGuard)
  @HttpCode(200)
  photoUploadUrl(@Req() req, @Body() body: { mime: string; size: number }) {
    return this.fotos.uploadUrl(req.chatUser, body?.mime, Number(body?.size));
  }

  @Post('photos')
  @UseGuards(ChatAuthGuard)
  createPhoto(@Req() req, @Body() body: any) {
    return this.fotos.create(this.escrita(req), body);
  }

  @Get('photos')
  @UseGuards(ChatAuthGuard)
  photos(@Query('before') before: string, @Query('limit') limit: string) {
    return this.fotos.list(parseBefore(before), clampLimit(limit, 60, 100));
  }

  @Get('photos/:id')
  // ?w=400 → versão média (se o celular mandou; senão a original) · ?download=1 → baixar com nome amigável
  async photo(@Param('id') id: string, @Query('w') w: string, @Query('download') download: string, @Req() req: Request, @Res() res: Response) {
    const user = userFromReq(req);
    if (!user) throw new UnauthorizedException('Link do chat inválido');
    if (overLimit(`get:${user}`, READS_PER_HOUR)) return res.status(429).json({ error: 'muitas leituras, tenta daqui a pouco' });
    if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(404).json({ error: 'não encontrada' });
    const f = await this.fotos.fileOf(id.toLowerCase());
    if (!f) return res.status(404).json({ error: 'não encontrada' });
    const key = w && Number(w) <= 400 && f.mediumKey ? f.mediumKey : f.key;
    const mime = key.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
    return this.servir(key, mime, req, res, download === '1' ? friendlyName(f.at, mime) : null);
  }

  @Delete('photos/:id')
  @UseGuards(ChatAuthGuard)
  deletePhoto(@Req() req, @Param('id', uuid) id: string) {
    return this.fotos.remove(this.escrita(req), id);
  }

  // ===== músicas enviadas (mp3) =====

  @Post('music/upload-url')
  @UseGuards(ChatAuthGuard)
  @HttpCode(200)
  musicUploadUrl(@Req() req, @Body() body: { mime: string; size: number }) {
    return this.fotos.musicUploadUrl(req.chatUser, body?.mime, Number(body?.size));
  }

  @Get('music')
  async music(@Query('key') key: string, @Req() req: Request, @Res() res: Response) {
    const user = userFromReq(req);
    if (!user) throw new UnauthorizedException('Link do chat inválido');
    if (overLimit(`get:${user}`, READS_PER_HOUR)) return res.status(429).json({ error: 'muitas leituras, tenta daqui a pouco' });
    if (typeof key !== 'string' || !MUSICA_KEY_RE.test(key)) return res.status(404).json({ error: 'não encontrada' });
    return this.servir(key, 'audio/mpeg', req, res);
  }

  // ===== lugares =====

  @Get('places')
  @UseGuards(ChatAuthGuard)
  places() {
    return this.nos.listPlaces();
  }

  @Get('places/:id')
  @UseGuards(ChatAuthGuard)
  place(@Param('id', uuid) id: string) {
    return this.nos.place(id);
  }

  @Post('places')
  @UseGuards(ChatAuthGuard)
  createPlace(@Req() req, @Body() body: any) {
    return this.nos.createPlace(this.escrita(req), body);
  }

  @Put('places/:id')
  @UseGuards(ChatAuthGuard)
  updatePlace(@Req() req, @Param('id', uuid) id: string, @Body() body: any) {
    return this.nos.updatePlace(this.escrita(req), id, body);
  }

  @Post('places/:id/photos')
  @UseGuards(ChatAuthGuard)
  @HttpCode(200)
  addPlacePhoto(@Req() req, @Param('id', uuid) id: string, @Body() body: { photoId: string }) {
    return this.nos.addPlacePhoto(this.escrita(req), id, body?.photoId);
  }

  @Delete('places/:id/photos/:photoId')
  @UseGuards(ChatAuthGuard)
  removePlacePhoto(@Req() req, @Param('id', uuid) id: string, @Param('photoId', uuid) photoId: string) {
    return this.nos.removePlacePhoto(this.escrita(req), id, photoId.toLowerCase());
  }

  @Delete('places/:id')
  @UseGuards(ChatAuthGuard)
  deletePlace(@Req() req, @Param('id', uuid) id: string) {
    return this.nos.deletePlace(this.escrita(req), id);
  }

  // ===== linha do tempo =====

  @Get('timeline')
  @UseGuards(ChatAuthGuard)
  timeline() {
    return this.nos.timeline();
  }

  @Post('timeline')
  @UseGuards(ChatAuthGuard)
  createMoment(@Req() req, @Body() body: any) {
    return this.nos.createMoment(this.escrita(req), body);
  }

  @Put('timeline/:id')
  @UseGuards(ChatAuthGuard)
  updateMoment(@Req() req, @Param('id', uuid) id: string, @Body() body: any) {
    return this.nos.updateMoment(this.escrita(req), id, body);
  }

  @Delete('timeline/:id')
  @UseGuards(ChatAuthGuard)
  deleteMoment(@Req() req, @Param('id', uuid) id: string) {
    return this.nos.deleteMoment(this.escrita(req), id);
  }

  // ===== sonhos =====

  @Get('dreams')
  @UseGuards(ChatAuthGuard)
  dreams() {
    return this.nos.listDreams();
  }

  @Post('dreams')
  @UseGuards(ChatAuthGuard)
  createDream(@Req() req, @Body() body: any) {
    return this.nos.createDream(this.escrita(req), body);
  }

  @Post('dreams/:id/done')
  @UseGuards(ChatAuthGuard)
  @HttpCode(200)
  doneDream(@Req() req, @Param('id', uuid) id: string, @Body() body: any) {
    return this.nos.doneDream(this.escrita(req), id, body ?? {});
  }

  @Put('dreams/:id')
  @UseGuards(ChatAuthGuard)
  updateDream(@Req() req, @Param('id', uuid) id: string, @Body() body: any) {
    return this.nos.updateDream(this.escrita(req), id, body);
  }

  @Delete('dreams/:id')
  @UseGuards(ChatAuthGuard)
  deleteDream(@Req() req, @Param('id', uuid) id: string) {
    return this.nos.deleteDream(this.escrita(req), id);
  }

  // ===== cartas =====

  @Get('letters')
  @UseGuards(ChatAuthGuard)
  letters(@Req() req) {
    return this.nos.listLetters(req.chatUser);
  }

  @Post('letters')
  @UseGuards(ChatAuthGuard)
  createLetter(@Req() req, @Body() body: any) {
    return this.nos.createLetter(this.escrita(req), body);
  }

  @Post('letters/:id/open')
  @UseGuards(ChatAuthGuard)
  @HttpCode(200)
  openLetter(@Req() req, @Param('id', uuid) id: string) {
    return this.nos.openLetter(this.escrita(req), id);
  }

  @Put('letters/:id')
  @UseGuards(ChatAuthGuard)
  updateLetter(@Req() req, @Param('id', uuid) id: string, @Body() body: any) {
    return this.nos.updateLetter(this.escrita(req), id, body);
  }

  @Delete('letters/:id')
  @UseGuards(ChatAuthGuard)
  deleteLetter(@Req() req, @Param('id', uuid) id: string) {
    return this.nos.deleteLetter(this.escrita(req), id);
  }

  // ===== datas =====

  @Get('dates')
  @UseGuards(ChatAuthGuard)
  dates(@Req() req) {
    return this.nos.listDates(req.chatUser);
  }

  @Post('dates')
  @UseGuards(ChatAuthGuard)
  createDate(@Req() req, @Body() body: any) {
    return this.nos.createDate(this.escrita(req), body);
  }

  @Put('dates/:id')
  @UseGuards(ChatAuthGuard)
  updateDate(@Req() req, @Param('id', uuid) id: string, @Body() body: any) {
    return this.nos.updateDate(this.escrita(req), id, body);
  }

  @Delete('dates/:id')
  @UseGuards(ChatAuthGuard)
  deleteDate(@Req() req, @Param('id', uuid) id: string) {
    return this.nos.deleteDate(this.escrita(req), id);
  }
}
