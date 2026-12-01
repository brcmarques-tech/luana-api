import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { ChatAuthGuard, ChatUserId, otherUser } from './chat-auth';
import { ChatService, MEDIA_TTL_DAYS } from './chat.service';
import { ChatGateway } from './chat.gateway';

@Controller('chat')
@UseGuards(ChatAuthGuard)
export class ChatController {
  constructor(
    private readonly chat: ChatService,
    private readonly gateway: ChatGateway,
  ) {}

  // quem sou eu + estado do outro (cabeçalho do chat)
  @Get('me')
  async me(@Req() req) {
    const me: ChatUserId = req.chatUser;
    const other = await this.chat.getUser(otherUser(me));
    return {
      me,
      mediaTtlDays: MEDIA_TTL_DAYS,
      other: {
        id: other.id,
        name: other.name,
        online: this.gateway.isOnline(other.id as ChatUserId),
        lastSeenAt: other.lastSeenAt,
      },
    };
  }

  // histórico paginado: ?before=ISO&limit=40
  @Get('messages')
  messages(@Query('before') before?: string, @Query('limit') limit?: string) {
    const date = before ? new Date(before) : null;
    return this.chat.page(date && !Number.isNaN(date.getTime()) ? date : null, Number(limit) || 40);
  }
}
