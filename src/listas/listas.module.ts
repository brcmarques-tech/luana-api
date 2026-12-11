import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ChatModule } from '../chat/chat.module';
import { ListaFilme } from './listas-filme.entity';
import { ListaLugar } from './listas-lugar.entity';
import { ListaPresente } from './listas-presente.entity';
import { ListaItem, ListaLivre } from './listas-livre.entity';
import { ListasBuscaService } from './listas-busca.service';
import { ListasService } from './listas.service';
import { ListasController } from './listas.controller';

// "Nossas listas": filmes/séries, lugares, presentes secretos e listas livres (usa auth e socket do chat)
@Module({
  imports: [ChatModule, TypeOrmModule.forFeature([ListaFilme, ListaLugar, ListaPresente, ListaLivre, ListaItem])],
  providers: [ListasBuscaService, ListasService],
  controllers: [ListasController],
})
export class ListasModule {}
