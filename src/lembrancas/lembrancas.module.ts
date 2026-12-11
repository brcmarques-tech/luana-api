import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ChatModule } from '../chat/chat.module';
import { NosCapsula } from './capsula.entity';
import { NosLembrancaPush } from './lembranca-push.entity';
import { NesteDiaService } from './neste-dia.service';
import { CapsulasService } from './capsulas.service';
import { LembrancasPushService } from './lembrancas-push.service';
import { LembrancasController } from './lembrancas.controller';

// "Lembranças": Neste dia (agrega linha do tempo, fotos, conversa, livros e mapa) + cápsulas do tempo
// (usa auth, storage, socket, push e envios do chat; o agendador é o ScheduleModule do ChatModule)
@Module({
  imports: [ChatModule, TypeOrmModule.forFeature([NosCapsula, NosLembrancaPush])],
  providers: [NesteDiaService, CapsulasService, LembrancasPushService],
  controllers: [LembrancasController],
})
export class LembrancasModule {}
