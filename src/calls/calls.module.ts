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
import { CallHistoryService } from './call-history.service';

// chamadas de voz/vídeo (WebRTC): sinalização no namespace /calls + GET /calls/ice
// + histórico no chat (CallHistoryService: cada chamada encerrada vira mensagem)
@Module({
  imports: [ChatModule, TypeOrmModule.forFeature([PushSub, CallUsage])],
  providers: [CallsService, CallsGateway, IceService, CallPushService, CallHistoryService],
  controllers: [CallsController],
  exports: [CallsService],
})
export class CallsModule {}
