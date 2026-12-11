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
import { ListasBuscaService } from './listas-busca.service';
import { ListasService } from './listas.service';

const uuid = new ParseUUIDPipe({ exceptionFactory: () => new BadRequestException('id inválido') });
const WRITES_PER_HOUR = 1500;
// busca nas fontes abertas: com o cache, o normal é bem menos que isso
const BUSCAS_PER_HOUR = 400;

// "Nossas listas": filmes/séries, lugares, presentes secretos e listas livres
@Controller('listas')
@UseGuards(ChatAuthGuard)
export class ListasController {
  constructor(
    private readonly listas: ListasService,
    private readonly busca: ListasBuscaService,
  ) {}

  private escrita(req: any): ChatUserId {
    const user: ChatUserId = req.chatUser;
    if (overLimit(`listas-w:${user}`, WRITES_PER_HOUR)) {
      throw new HttpException('Muitas mudanças em pouco tempo, espera um pouquinho', HttpStatus.TOO_MANY_REQUESTS);
    }
    return user;
  }

  // ===== busca de título (Wikipedia / TVmaze, sem chave) =====

  @Get('busca')
  async buscar(@Req() req, @Query('q') q: string, @Query('tipo') tipo: string) {
    const termo = typeof q === 'string' ? semNulo(q).trim().replace(/\s+/g, ' ').slice(0, 80) : '';
    if (termo.length < 2) return { resultados: [] };
    if (tipo !== 'filme' && tipo !== 'serie') throw new BadRequestException("tipo precisa ser 'filme' ou 'serie'");
    if (overLimit(`listas-busca:${req.chatUser}`, BUSCAS_PER_HOUR)) {
      throw new HttpException('Muitas buscas em pouco tempo, espera um pouquinho', HttpStatus.TOO_MANY_REQUESTS);
    }
    return this.busca.buscar(termo.toLowerCase(), tipo);
  }

  @Get('temporadas')
  async temporadas(@Req() req, @Query('tvmaze') id: string) {
    const n = Number(id);
    if (!Number.isInteger(n) || n < 1 || n > 10_000_000) throw new BadRequestException('tvmaze inválido');
    if (overLimit(`listas-busca:${req.chatUser}`, BUSCAS_PER_HOUR)) {
      throw new HttpException('Muitas buscas em pouco tempo, espera um pouquinho', HttpStatus.TOO_MANY_REQUESTS);
    }
    try {
      return { temporadas: await this.busca.temporadas(n) };
    } catch {
      return { temporadas: [] };
    }
  }

  // ===== filmes e séries =====

  @Get('filmes')
  filmes() {
    return this.listas.listFilmes();
  }

  @Post('filmes')
  createFilme(@Req() req, @Body() body: any) {
    return this.listas.createFilme(this.escrita(req), body);
  }

  @Put('filmes/:id')
  updateFilme(@Req() req, @Param('id', uuid) id: string, @Body() body: any) {
    return this.listas.updateFilme(this.escrita(req), id, body);
  }

  @Delete('filmes/:id')
  deleteFilme(@Req() req, @Param('id', uuid) id: string) {
    return this.listas.deleteFilme(this.escrita(req), id);
  }

  // ===== lugares =====

  @Get('lugares')
  lugares() {
    return this.listas.listLugares();
  }

  @Post('lugares')
  createLugar(@Req() req, @Body() body: any) {
    return this.listas.createLugar(this.escrita(req), body);
  }

  @Put('lugares/:id')
  updateLugar(@Req() req, @Param('id', uuid) id: string, @Body() body: any) {
    return this.listas.updateLugar(this.escrita(req), id, body);
  }

  @Delete('lugares/:id')
  deleteLugar(@Req() req, @Param('id', uuid) id: string) {
    return this.listas.deleteLugar(this.escrita(req), id);
  }

  // ===== presentes (só os do dono) =====

  @Get('presentes')
  presentes(@Req() req) {
    return this.listas.listPresentes(req.chatUser);
  }

  @Post('presentes')
  createPresente(@Req() req, @Body() body: any) {
    return this.listas.createPresente(this.escrita(req), body);
  }

  @Put('presentes/:id')
  updatePresente(@Req() req, @Param('id', uuid) id: string, @Body() body: any) {
    return this.listas.updatePresente(this.escrita(req), id, body);
  }

  @Delete('presentes/:id')
  deletePresente(@Req() req, @Param('id', uuid) id: string) {
    return this.listas.deletePresente(this.escrita(req), id);
  }

  // ===== listas livres =====

  @Get('livres')
  livres() {
    return this.listas.listLivres();
  }

  @Post('livres')
  createLivre(@Req() req, @Body() body: any) {
    return this.listas.createLivre(this.escrita(req), body);
  }

  @Put('livres/:id')
  updateLivre(@Req() req, @Param('id', uuid) id: string, @Body() body: any) {
    return this.listas.updateLivre(this.escrita(req), id, body);
  }

  @Delete('livres/:id')
  deleteLivre(@Req() req, @Param('id', uuid) id: string) {
    return this.listas.deleteLivre(this.escrita(req), id);
  }

  @Post('livres/:id/itens')
  createItem(@Req() req, @Param('id', uuid) id: string, @Body() body: any) {
    return this.listas.createItem(this.escrita(req), id, body);
  }

  @Delete('livres/:id/feitos')
  limparFeitos(@Req() req, @Param('id', uuid) id: string) {
    return this.listas.limparFeitos(this.escrita(req), id);
  }

  @Put('itens/:id')
  updateItem(@Req() req, @Param('id', uuid) id: string, @Body() body: any) {
    return this.listas.updateItem(this.escrita(req), id, body);
  }

  @Delete('itens/:id')
  deleteItem(@Req() req, @Param('id', uuid) id: string) {
    return this.listas.deleteItem(this.escrita(req), id);
  }
}
