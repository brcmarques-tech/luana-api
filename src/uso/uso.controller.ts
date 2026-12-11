import { Controller, ForbiddenException, Get, Header, HttpException, HttpStatus, Req, UseGuards } from '@nestjs/common';
import { ChatAuthGuard } from '../chat/chat-auth';
import { overLimit } from '../chat/rate-limit';
import { UsoService } from './uso.service';

// painel de uso do armazenamento (Cloudflare R2): só o Bruno
@Controller('nos/uso')
export class UsoController {
  constructor(private readonly uso: UsoService) {}

  @Get()
  @UseGuards(ChatAuthGuard)
  @Header('Cache-Control', 'no-store')
  painel(@Req() req) {
    if (req.chatUser !== 'bruno') throw new ForbiddenException('Só o Bruno vê o uso do armazenamento');
    if (overLimit('uso:bruno', 240)) throw new HttpException('muitas leituras, tenta daqui a pouco', HttpStatus.TOO_MANY_REQUESTS);
    return this.uso.painel();
  }
}
