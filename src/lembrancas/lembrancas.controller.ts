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
  Query,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { createReadStream } from 'fs';
import { ChatAuthGuard, ChatUserId, userFromToken } from '../chat/chat-auth';
import { ChatStorage } from '../chat/chat-storage';
import { overLimit } from '../chat/rate-limit';
import { CapsulasService } from './capsulas.service';
import { NesteDiaService } from './neste-dia.service';
import { diaValido, hojeSP } from './dia';

const uuid = new ParseUUIDPipe({ exceptionFactory: () => new BadRequestException('id inválido') });
// mesmo balde de leituras do chat e do Nós
const READS_PER_HOUR = 3000;

// Lembranças: "Neste dia" + cápsulas do tempo
@Controller('nos')
export class LembrancasController {
  constructor(
    private readonly nesteDia: NesteDiaService,
    private readonly capsulas: CapsulasService,
    private readonly storage: ChatStorage,
  ) {}

  private leitura(user: ChatUserId) {
    if (overLimit(`get:${user}`, READS_PER_HOUR)) throw new HttpException('muitas leituras, tenta daqui a pouco', HttpStatus.TOO_MANY_REQUESTS);
  }

  @Get('neste-dia')
  @UseGuards(ChatAuthGuard)
  async nesteDiaGet(@Req() req, @Query('date') date: string) {
    this.leitura(req.chatUser);
    const hoje = hojeSP();
    const dia = date ? diaValido(date) : hoje;
    if (!dia) throw new BadRequestException("date inválida (use 'YYYY-MM-DD')");
    return { hoje, ...(await this.nesteDia.buscar(dia)) };
  }

  @Get('capsulas')
  @UseGuards(ChatAuthGuard)
  listar(@Req() req) {
    this.leitura(req.chatUser);
    return this.capsulas.listar();
  }

  @Post('capsulas/upload-url')
  @UseGuards(ChatAuthGuard)
  @HttpCode(200)
  uploadUrl(@Req() req, @Body() body: { mime: string; size: number }) {
    return this.capsulas.uploadUrl(req.chatUser, body?.mime, Number(body?.size));
  }

  @Post('capsulas')
  @UseGuards(ChatAuthGuard)
  criar(@Req() req, @Body() body: any) {
    return this.capsulas.criar(req.chatUser, body);
  }

  @Get('capsulas/:id')
  @UseGuards(ChatAuthGuard)
  um(@Req() req, @Param('id', uuid) id: string) {
    this.leitura(req.chatUser);
    return this.capsulas.um(id);
  }

  @Post('capsulas/:id/abrir')
  @UseGuards(ChatAuthGuard)
  @HttpCode(200)
  abrir(@Req() req, @Param('id', uuid) id: string) {
    return this.capsulas.abrir(req.chatUser, id);
  }

  @Delete('capsulas/:id')
  @UseGuards(ChatAuthGuard)
  apagar(@Req() req, @Param('id', uuid) id: string) {
    return this.capsulas.apagar(req.chatUser, id);
  }

  // <img> não manda header: ?k=<token>. Trancada = 404 (nem confirma que a foto existe)
  @Get('capsulas/:id/fotos/:i')
  async foto(@Param('id') id: string, @Param('i') i: string, @Req() req: Request, @Res() res: Response) {
    const auth = String(req.headers['authorization'] ?? '').replace(/^Bearer /, '');
    const user = userFromToken(auth || (typeof req.query.k === 'string' ? req.query.k : undefined));
    if (!user) throw new UnauthorizedException('Link do chat inválido');
    if (overLimit(`get:${user}`, READS_PER_HOUR)) return res.status(429).json({ error: 'muitas leituras, tenta daqui a pouco' });
    if (!/^[0-9a-f-]{36}$/i.test(id) || !/^\d{1,2}$/.test(i)) return res.status(404).json({ error: 'não encontrada' });
    const key = await this.capsulas.arquivo(id.toLowerCase(), Number(i));
    if (!key) return res.status(404).json({ error: 'não encontrada' });
    if (this.storage.driver === 'r2') {
      res.setHeader('Cache-Control', 'private, max-age=3000');
      return res.redirect(302, await this.storage.downloadUrl(key, null));
    }
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('Content-Type', key.endsWith('.webp') ? 'image/webp' : 'image/jpeg');
    createReadStream(this.storage.localPath(key))
      .on('error', () => res.status(404).end())
      .pipe(res);
  }
}
