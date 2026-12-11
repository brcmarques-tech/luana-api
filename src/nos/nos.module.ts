import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ChatModule } from '../chat/chat.module';
import { NosPhoto } from './nos-photo.entity';
import { NosPlace } from './nos-place.entity';
import { NosMoment } from './nos-moment.entity';
import { NosDream } from './nos-dream.entity';
import { NosLetter } from './nos-letter.entity';
import { NosDate } from './nos-date.entity';
import { NosFotosService } from './nos-fotos.service';
import { NosService } from './nos.service';
import { NosController } from './nos.controller';

// "Nós 2.0": fotos permanentes, mapa, linha do tempo, sonhos, cartas e datas (usa auth, storage, socket e push do chat)
@Module({
  imports: [ChatModule, TypeOrmModule.forFeature([NosPhoto, NosPlace, NosMoment, NosDream, NosLetter, NosDate])],
  providers: [NosFotosService, NosService],
  controllers: [NosController],
})
export class NosModule {}
