import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ChatModule } from '../chat/chat.module';
import { MenuCapa } from './menu-capa.entity';
import { MenuConfigService } from './menu-config.service';
import { MenuConfigController } from './menu-config.controller';

// configurações do casal: por enquanto as capas dos cartões do menu "Mais"
@Module({
  imports: [ChatModule, TypeOrmModule.forFeature([MenuCapa])],
  providers: [MenuConfigService],
  controllers: [MenuConfigController],
})
export class MenuConfigModule {}
