import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ChatModule } from '../chat/chat.module';
import { UsoMes } from './uso-mes.entity';
import { UsoService } from './uso.service';
import { UsoController } from './uso.controller';

// uso do armazenamento (R2) para o Bruno: listagem do bucket com cache, operações estimadas e alerta de espaço
@Module({
  imports: [ChatModule, TypeOrmModule.forFeature([UsoMes])],
  providers: [UsoService],
  controllers: [UsoController],
})
export class UsoModule {}
