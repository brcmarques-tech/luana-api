import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ServeStaticModule } from '@nestjs/serve-static';
import { join } from 'path';
import { SessionModule } from './session/session.module';
import { AssetsModule } from './assets/assets.module';
import { ConstellationModule } from './constellation/constellation.module';
import { ContentModule } from './content/content.module';
import { ChatModule } from './chat/chat.module';
import { BooksModule } from './books/books.module';
import { CallsModule } from './calls/calls.module';
import { NosModule } from './nos/nos.module';
import { ListasModule } from './listas/listas.module';
import { LembrancasModule } from './lembrancas/lembrancas.module';
import { AdoisModule } from './adois/adois.module';
import { JogamosModule } from './jogamos/jogamos.module';
import { UsoModule } from './uso/uso.module';
import { MenuConfigModule } from './config/menu-config.module';
import { ViradaModule } from './virada/virada.module';
import { HealthController } from './health.controller';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),

    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        type: 'postgres',
        url: config.get('DATABASE_URL'),
        entities: [join(__dirname, '**', '*.entity.{ts,js}')],
        synchronize: true,
        ssl: /render\.com|neon\.tech/.test(config.get('DATABASE_URL') ?? '')
          ? { rejectUnauthorized: false }
          : false,
        // solta conexões paradas: o Neon grátis só dorme sem conexão aberta;
        // conexão presa vira erro em 15 s e a fila do chat tenta de novo
        extra: { idleTimeoutMillis: 10_000, connectionTimeoutMillis: 15_000 },
      }),
    }),

    ServeStaticModule.forRoot({
      rootPath: join(__dirname, '..', 'assets'),
      serveRoot: '/assets',
    }),

    SessionModule,
    AssetsModule,
    ConstellationModule,
    ContentModule,
    ChatModule,
    BooksModule,
    CallsModule,
    NosModule,
    JogamosModule,
    ListasModule,
    LembrancasModule,
    AdoisModule,
    UsoModule,
    MenuConfigModule,
    ViradaModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
