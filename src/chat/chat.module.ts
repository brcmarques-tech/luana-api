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
import { ChatDevice } from './chat-device.entity';
import { ChatLoginAttempt } from './chat-login-attempt.entity';
import { PendingUpload } from './pending-upload.entity';
import { ChatDevicesService } from './chat-devices.service';
import { ChatUploadsService } from './chat-uploads.service';

@Module({
  imports: [
    ScheduleModule.forRoot(),
    TypeOrmModule.forFeature([Message, ChatUser, PushSub, ChatDevice, ChatLoginAttempt, PendingUpload]),
  ],
  providers: [
    ChatQueueService,
    ChatService,
    ChatGateway,
    ChatStorage,
    ChatPushService,
    ChatCleanupService,
    ChatDevicesService,
    ChatUploadsService,
  ],
  controllers: [ChatController, ChatMediaController, ChatLoginController, ChatAvatarController],
  exports: [ChatService, ChatStorage, ChatGateway, ChatPushService, ChatUploadsService],
})
export class ChatModule {}
