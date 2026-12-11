import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpException,
  HttpStatus,
  Param,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ChatAuthGuard, ChatUserId } from '../chat/chat-auth';
import { ChatGateway } from '../chat/chat.gateway';
import { overLimit } from '../chat/rate-limit';
import { intNaFaixa } from '../chat/texto';
import { avisar, Foco, ITENS_MENU, MenuConfigService } from './menu-config.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WRITES_PER_HOUR = 300;

// configuração do casal para o menu "Mais": capas dos cartões (foto + ponto focal)
@Controller('nos/config')
@UseGuards(ChatAuthGuard)
export class MenuConfigController {
  constructor(
    private readonly config: MenuConfigService,
    private readonly gateway: ChatGateway,
  ) {}

  @Get('menu')
  @Header('Cache-Control', 'no-store')
  menu() {
    return this.config.ler();
  }

  @Put('menu/:item')
  async trocar(@Req() req, @Param('item') item: string, @Body() body: any) {
    const user: ChatUserId = req.chatUser;
    if (!(ITENS_MENU as readonly string[]).includes(item)) throw new BadRequestException('atalho desconhecido');
    if (overLimit(`menu-w:${user}`, WRITES_PER_HOUR)) {
      throw new HttpException('Muitas mudanças em pouco tempo, espera um pouquinho', HttpStatus.TOO_MANY_REQUESTS);
    }
    const b = body && typeof body === 'object' ? body : {};
    let photoId: string | null | undefined;
    if (b.photoId === null) photoId = null;
    else if (b.photoId !== undefined) {
      if (typeof b.photoId !== 'string' || !UUID.test(b.photoId)) throw new BadRequestException('photoId inválido');
      photoId = b.photoId.toLowerCase();
    }
    let foco: Foco | undefined;
    if (b.foco != null) {
      const x = intNaFaixa(b.foco?.x, 0, 100);
      const y = intNaFaixa(b.foco?.y, 0, 100);
      if (x == null || y == null) throw new BadRequestException('foco precisa de x e y entre 0 e 100');
      foco = { x, y };
    }
    if (photoId === undefined && !foco) throw new BadRequestException('mande photoId ou foco');
    const r = await this.config.gravar(item, user, photoId, photoId === null ? undefined : foco);
    avisar(this.gateway, item, user);
    return r;
  }
}
