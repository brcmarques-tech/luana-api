import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { ChatAuthGuard, ChatUserId, otherUser } from './chat-auth';
import { ChatService, MEDIA_TTL_DAYS } from './chat.service';
import { ChatGateway } from './chat.gateway';
import { avatarVersion } from './chat-avatar.controller';
import { withinOr503 } from './chat-queue.service';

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
    const [mine, other] = await withinOr503(Promise.all([this.chat.getUser(me), this.chat.getUser(otherUser(me))]));
    return {
      me,
      myAvatarVersion: avatarVersion(mine),
      mediaTtlDays: MEDIA_TTL_DAYS,
      other: {
        id: other.id,
        name: other.name,
        online: this.gateway.isOnline(other.id as ChatUserId),
        lastSeenAt: other.lastSeenAt,
        avatarVersion: avatarVersion(other),
      },
    };
  }

  // histórico paginado: ?before=ISO&limit=40
  @Get('messages')
  messages(@Query('before') before?: string, @Query('limit') limit?: string) {
    const date = before ? new Date(before) : null;
    return withinOr503(this.chat.page(date && !Number.isNaN(date.getTime()) ? date : null, Number(limit) || 40));
  }
}
