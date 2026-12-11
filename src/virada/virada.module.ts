import { Module } from '@nestjs/common';
import { ViradaController } from './virada.controller';

@Module({ controllers: [ViradaController] })
export class ViradaModule {}
