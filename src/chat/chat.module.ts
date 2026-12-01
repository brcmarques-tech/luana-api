import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ScheduleModule } from '@nestjs/schedule';
import { Message } from './message.entity';
import { ChatUser } from './chat-user.entity';
import { PushSub } from './push-sub.entity';
import { ChatService } from './chat.service';
import { ChatGateway } from './chat.gateway';
import { ChatController } from './chat.controller';
import { ChatMediaController } from './chat-media.controller';
import { ChatLoginController } from './chat-login.controller';
import { ChatAvatarController } from './chat-avatar.controller';
import { ChatStorage } from './chat-storage';
import { ChatPushService } from './chat-push.service';
import { ChatCleanupService } from './chat-cleanup.service';
import { ChatQueueService } from './chat-queue.service';

@Module({
  imports: [ScheduleModule.forRoot(), TypeOrmModule.forFeature([Message, ChatUser, PushSub])],
  providers: [ChatQueueService, ChatService, ChatGateway, ChatStorage, ChatPushService, ChatCleanupService],
  controllers: [ChatController, ChatMediaController, ChatLoginController, ChatAvatarController],
  exports: [ChatStorage, ChatGateway],
})
export class ChatModule {}
