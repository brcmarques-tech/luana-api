import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpException,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { randomBytes } from 'crypto';
import { createReadStream } from 'fs';
import { Request, Response } from 'express';
import { CHAT_USERS, ChatAuthGuard, ChatUserId, otherUser, userFromToken } from './chat-auth';
import { ChatStorage } from './chat-storage';
import { ChatGateway } from './chat.gateway';
import { ChatUser } from './chat-user.entity';
import { ChatUploadsService } from './chat-uploads.service';
import { overLimit } from './rate-limit';

const AVATAR_MIMES = ['image/jpeg', 'image/webp'];
const AVATAR_MAX = 2 * 1024 * 1024;
const AVATAR_URLS_PER_HOUR = 30; // por pessoa

// versão que vai na URL da foto: muda quando a foto muda (o navegador baixa de novo)
export const avatarVersion = (u: ChatUser | null) => (u?.avatarKey && u.avatarAt ? u.avatarAt.getTime() : null);

@Controller('chat')
export class ChatAvatarController {
  constructor(
    @InjectRepository(ChatUser) private readonly users: Repository<ChatUser>,
    private readonly storage: ChatStorage,
    private readonly gateway: ChatGateway,
    private readonly uploads: ChatUploadsService,
  ) {}

  // 1) celular pede onde subir a foto (já recortada e comprimida no aparelho)
  @Post('avatar/upload-url')
  @UseGuards(ChatAuthGuard)
  async uploadUrl(@Req() req, @Body() body: { mime: string; size: number }) {
    const user: ChatUserId = req.chatUser;
    const size = Number(body?.size);
    if (!AVATAR_MIMES.includes(body?.mime)) throw new BadRequestException('A foto de perfil precisa ser JPG ou WebP');
    if (!(size > 0 && size <= AVATAR_MAX)) throw new BadRequestException('Foto de perfil grande demais: máximo 2 MB');
    if (overLimit(`avatar:${user}`, AVATAR_URLS_PER_HOUR)) {
      throw new HttpException('Muitas trocas de foto em pouco tempo, espera um pouquinho', HttpStatus.TOO_MANY_REQUESTS);
    }
    const key = `avatar/${user}/${randomBytes(9).toString('base64url')}.${body.mime === 'image/webp' ? 'webp' : 'jpg'}`;
    await this.uploads.reserve(user, key, size);
    return {
      uploadUrl: await this.storage.uploadUrl(key, body.mime, size),
      method: 'PUT',
      headers: { 'Content-Type': body.mime },
      key,
    };
  }

  // 2) confirma a foto nova: troca a antiga e avisa os dois
  @Post('avatar')
  @UseGuards(ChatAuthGuard)
  async set(@Req() req, @Body() body: { key: string }) {
    const user: ChatUserId = req.chatUser;
    const key = body?.key;
    if (!this.storage.validKey(key) || !key.startsWith(`avatar/${user}/`)) throw new BadRequestException('foto inválida');
    const size = await this.storage.size(key);
    if (size == null) throw new BadRequestException('a foto não terminou de subir');
    if (size > AVATAR_MAX) {
      await this.storage.remove(key).catch(() => {});
      throw new BadRequestException('Foto de perfil grande demais: máximo 2 MB');
    }

    const row = await this.users.findOneBy({ id: user });
    const old = row.avatarKey;
    row.avatarKey = key;
    row.avatarAt = new Date();
    await this.users.save(row);
    await this.uploads.confirm(key).catch(() => undefined);
    if (old && old !== key) await this.storage.remove(old).catch(() => {});

    const payload = { user, avatarVersion: avatarVersion(row) };
    this.gateway.emitTo(user, 'profile', payload);
    this.gateway.emitTo(otherUser(user), 'profile', payload);
    return payload;
  }

  // 3) a foto em si (<img src> manda o token por ?k=)
  @Get('avatar/:user')
  async get(@Param('user') user: string, @Query('k') k: string, @Req() req: Request, @Res() res: Response) {
    const auth = String(req.headers['authorization'] ?? '').replace(/^Bearer /, '');
    if (!userFromToken(auth || k)) throw new UnauthorizedException('Link do chat inválido');
    if (!(user in CHAT_USERS)) return res.status(404).json({ error: 'não encontrada' });
    const row = await this.users.findOneBy({ id: user });
    if (!row?.avatarKey) return res.status(404).json({ error: 'sem foto' });

    // a URL já carrega a versão: pode cachear bastante
    res.setHeader('Cache-Control', 'private, max-age=3000');
    if (this.storage.driver === 'r2') return res.redirect(302, await this.storage.downloadUrl(row.avatarKey, null));

    const path = this.storage.localPath(row.avatarKey);
    res.setHeader('Content-Type', row.avatarKey.endsWith('.webp') ? 'image/webp' : 'image/jpeg');
    createReadStream(path)
      .on('error', () => res.status(404).end())
      .pipe(res);
  }
}
