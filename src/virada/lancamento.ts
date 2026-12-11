// Lançamento do 2.0: 01/01/2027 00:00 em Brasília, pela hora DESTE servidor.
// Antes disso a Luana não entra em nada do app novo (chat, nós, lembranças,
// listas, jogos, livros, uso, config, chamadas e sockets); o Bruno (admin) entra
// para testar. Login e /health continuam abertos.
//
// Só em dev: LANCAMENTO_FORCAR=ja libera tudo (ignorado no Render, que define RENDER=true).
import { ForbiddenException } from '@nestjs/common';

export const LANCAMENTO_2_0 = Date.parse('2027-01-01T03:00:00Z'); // 00:00 BRT

const forcado = () => process.env.LANCAMENTO_FORCAR === 'ja' && !process.env.RENDER;

export const lancou = (agora = Date.now()) => forcado() || agora >= LANCAMENTO_2_0;

/** true se este usuário ainda não pode usar o 2.0. */
export const aindaNao = (user: string | null | undefined, agora = Date.now()) =>
  !!user && user !== 'bruno' && !lancou(agora);

export const erroAindaNao = () => new ForbiddenException({ erro: 'ainda não' });
