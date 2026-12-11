import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ChatModule } from '../chat/chat.module';
import { AdoisPlacar } from './adois-placar.entity';
import { AdoisItem } from './adois-item.entity';
import { AdoisService } from './adois.service';
import { AdoisGateway } from './adois.gateway';
import { AdoisController } from './adois.controller';

// "Jogos a dois": sala em tempo real no namespace /adois + placar histórico (GET /adois/placar)
@Module({
  imports: [ChatModule, TypeOrmModule.forFeature([AdoisPlacar, AdoisItem])],
  providers: [AdoisService, AdoisGateway],
  controllers: [AdoisController],
})
export class AdoisModule {}
