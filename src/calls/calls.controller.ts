import { Controller, Get, Header, UseGuards } from '@nestjs/common';
import { ChatAuthGuard } from '../chat/chat-auth';
import { IceService } from './ice.service';

@Controller('calls')
@UseGuards(ChatAuthGuard)
export class CallsController {
  constructor(private readonly ice: IceService) {}

  // { iceServers, turn, ttl } — credencial efêmera, não pode ir pra cache compartilhado
  @Get('ice')
  @Header('Cache-Control', 'private, no-store')
  iceServers() {
    return this.ice.iceServers();
  }
}
