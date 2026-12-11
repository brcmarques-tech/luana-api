import { Controller, Get, Header, HttpException, HttpStatus, Req } from '@nestjs/common';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { LANCAMENTO_2_0, lancou } from './lancamento';
import { authFromToken } from '../chat/chat-auth';

// A carta da virada mora AQUI (src/virada/carta-2027.txt), não no site: quem abre
// o código-fonte da página não lê antes da hora. Formato do arquivo:
//   titulo: …
//   assinatura: …
//   ---
//   texto (parágrafos separados por linha em branco)
interface Carta { titulo: string; texto: string; assinatura: string }

let carta: Carta | null = null;
function lerCarta(): Carta {
  if (carta) return carta;
  const caminho = [join(__dirname, 'carta-2027.txt'), join(process.cwd(), 'src', 'virada', 'carta-2027.txt')].find((p) => existsSync(p));
  if (!caminho) throw new HttpException({ erro: 'carta sumiu' }, HttpStatus.INTERNAL_SERVER_ERROR);
  const bruto = readFileSync(caminho, 'utf8').replace(/\r\n/g, '\n');
  const corte = bruto.indexOf('\n---\n');
  const cab = bruto.slice(0, corte);
  const campo = (nome: string) => cab.match(new RegExp(`^${nome}:\\s*(.*)$`, 'm'))?.[1].trim() ?? '';
  carta = { titulo: campo('titulo'), assinatura: campo('assinatura'), texto: bruto.slice(corte + 5).trim() };
  return carta;
}

@Controller()
export class ViradaController {
  // hora deste servidor: reserva do site para decidir o que libera (sem login, sem banco)
  @Get('hora')
  @Header('Cache-Control', 'no-store')
  hora() {
    return { agora: Date.now() };
  }

  // pública (sem login): só depois de 01/01/2027 00:00 BRT pela hora do servidor
  // (em dev, LANCAMENTO_FORCAR=ja também abre — ver lancamento.ts). Antes da hora,
  // só o BRUNO (token de aparelho dele no Authorization: a prévia do site) lê.
  @Get('virada/carta')
  @Header('Cache-Control', 'no-store')
  carta(@Req() req) {
    const falta = LANCAMENTO_2_0 - Date.now();
    const auth: string = req.headers?.['authorization'] ?? '';
    const ehBruno = !!auth && authFromToken(auth.replace(/^Bearer /, ''))?.user === 'bruno';
    if (falta > 0 && !lancou() && !ehBruno) throw new HttpException({ erro: 'ainda não', faltaMs: falta }, HttpStatus.FORBIDDEN);
    return lerCarta();
  }
}
