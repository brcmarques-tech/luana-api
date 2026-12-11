import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, HttpException, NotFoundException, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ChatAuthGuard } from '../chat/chat-auth';
import { overLimit } from '../chat/rate-limit';
import { AdoisService, ErroJogo } from './adois.service';
import { AdoisGateway } from './adois.gateway';

// placar histórico + frases/pares/palavras do casal ("＋ nossa frase").
// O jogo em si é tempo real, no namespace /adois.
@Controller('adois')
@UseGuards(ChatAuthGuard)
export class AdoisController {
  constructor(
    private readonly svc: AdoisService,
    private readonly gateway: AdoisGateway,
  ) {}

  @Get('placar')
  placar() {
    return { placar: this.svc.placarTodo() };
  }

  @Get('itens')
  itens() {
    return { itens: this.svc.listarItens() };
  }

  @Post('itens')
  async criar(@Req() req, @Body() body: any) {
    if (overLimit(`adois-item:${req.chatUser}`, 120)) throw new HttpException('muitas frases por agora, tente mais tarde', 429);
    try {
      const x = await this.svc.criarItem(req.chatUser, body);
      this.gateway.itensMudaram(x.id, req.chatUser);
      return { item: { id: x.id, tipo: x.tipo, texto: x.texto, b: x.b, createdBy: x.createdBy, createdAt: x.createdAt } };
    } catch (e) {
      if (e instanceof ErroJogo) throw new BadRequestException(e.message);
      throw e;
    }
  }

  @Delete('itens/:id')
  async apagar(@Req() req, @Param('id') id: string) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new NotFoundException();
    if (overLimit(`adois-item:${req.chatUser}`, 120)) throw new HttpException('devagar 😅', 429);
    try {
      const ok = await this.svc.apagarItem(req.chatUser, id);
      if (!ok) throw new NotFoundException();
      this.gateway.itensMudaram(id, req.chatUser);
      return { ok: true };
    } catch (e) {
      if (e instanceof ErroJogo) throw new ForbiddenException(e.message);
      throw e;
    }
  }
}
