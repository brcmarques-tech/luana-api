import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ChatModule } from '../chat/chat.module';
import { JogamosJogo } from './jogamos-jogo.entity';
import { JogamosAnotacao } from './jogamos-anotacao.entity';
import { JogamosSteamService } from './jogamos-steam.service';
import { JogamosService } from './jogamos.service';
import { JogamosController } from './jogamos.controller';

// "Jogos que jogamos": estante dos videogames do casal (usa auth e socket do chat; fotos do Nós)
@Module({
  imports: [ChatModule, TypeOrmModule.forFeature([JogamosJogo, JogamosAnotacao])],
  providers: [JogamosSteamService, JogamosService],
  controllers: [JogamosController],
})
export class JogamosModule {}
