import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpException,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ChatAuthGuard, ChatUserId } from '../chat/chat-auth';
import { overLimit } from '../chat/rate-limit';
import { semNulo } from '../chat/texto';
import { JogamosSteamService } from './jogamos-steam.service';
import { JogamosService } from './jogamos.service';

const uuid = new ParseUUIDPipe({ exceptionFactory: () => new BadRequestException('id inválido') });
const WRITES_PER_HOUR = 1500;
// busca na Steam: com o cache, o normal é bem menos que isso
const BUSCAS_PER_HOUR = 400;

// "Jogos que jogamos": a estante dos videogames do casal
@Controller('jogamos')
@UseGuards(ChatAuthGuard)
export class JogamosController {
  constructor(
    private readonly jogamos: JogamosService,
    private readonly steam: JogamosSteamService,
  ) {}

  private escrita(req: any): ChatUserId {
    const user: ChatUserId = req.chatUser;
    if (overLimit(`jogamos-w:${user}`, WRITES_PER_HOUR)) {
      throw new HttpException('Muitas mudanças em pouco tempo, espera um pouquinho', HttpStatus.TOO_MANY_REQUESTS);
    }
    return user;
  }

  // ===== busca na Steam (sem chave) =====
  @Get('busca')
  buscar(@Req() req, @Query('q') q: string) {
    const termo = typeof q === 'string' ? semNulo(q).trim().replace(/\s+/g, ' ').slice(0, 80) : '';
    if (termo.length < 2) return { resultados: [], falhou: false };
    if (overLimit(`jogamos-busca:${req.chatUser}`, BUSCAS_PER_HOUR)) {
      throw new HttpException('Muitas buscas em pouco tempo, espera um pouquinho', HttpStatus.TOO_MANY_REQUESTS);
    }
    return this.steam.buscar(termo.toLowerCase());
  }

  // ===== jogos =====
  @Get()
  list() {
    return this.jogamos.list();
  }

  @Post()
  create(@Req() req, @Body() body: any) {
    return this.jogamos.create(this.escrita(req), body);
  }

  // ===== anotações (antes de :id para não confundir as rotas) =====
  @Put('anotacoes/:id')
  updateAnotacao(@Req() req, @Param('id', uuid) id: string, @Body() body: any) {
    return this.jogamos.updateAnotacao(this.escrita(req), id, body);
  }

  @Delete('anotacoes/:id')
  removeAnotacao(@Req() req, @Param('id', uuid) id: string) {
    return this.jogamos.removeAnotacao(this.escrita(req), id);
  }

  @Get(':id')
  get(@Param('id', uuid) id: string) {
    return this.jogamos.get(id);
  }

  @Put(':id')
  update(@Req() req, @Param('id', uuid) id: string, @Body() body: any) {
    return this.jogamos.update(this.escrita(req), id, body);
  }

  @Delete(':id')
  remove(@Req() req, @Param('id', uuid) id: string) {
    return this.jogamos.remove(this.escrita(req), id);
  }

  @Post(':id/fotos')
  addFotos(@Req() req, @Param('id', uuid) id: string, @Body() body: any) {
    return this.jogamos.addFotos(this.escrita(req), id, body);
  }

  @Delete(':id/fotos/:photoId')
  removeFoto(@Req() req, @Param('id', uuid) id: string, @Param('photoId', uuid) photoId: string) {
    return this.jogamos.removeFoto(this.escrita(req), id, photoId.toLowerCase());
  }

  @Post(':id/anotacoes')
  createAnotacao(@Req() req, @Param('id', uuid) id: string, @Body() body: any) {
    return this.jogamos.createAnotacao(this.escrita(req), id, body);
  }
}
