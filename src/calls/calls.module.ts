import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ChatModule } from '../chat/chat.module';
import { PushSub } from '../chat/push-sub.entity';
import { CallsGateway } from './calls.gateway';
import { CallsService } from './calls.service';
import { CallsController } from './calls.controller';
import { IceService } from './ice.service';
import { CallPushService } from './call-push.service';
import { CallUsage } from './call-usage.entity';

// chamadas de voz/vídeo (WebRTC): sinalização no namespace /calls + GET /calls/ice
@Module({
  imports: [ChatModule, TypeOrmModule.forFeature([PushSub, CallUsage])],
  providers: [CallsService, CallsGateway, IceService, CallPushService],
  controllers: [CallsController],
  exports: [CallsService],
})
export class CallsModule {}
