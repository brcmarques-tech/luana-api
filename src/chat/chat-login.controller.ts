import { Body, Controller, HttpException, HttpStatus, Post, Req } from '@nestjs/common';
import { timingSafeEqual } from 'crypto';
import { CHAT_USERS, ChatUserId } from './chat-auth';

// erros de código por IP numa janela de 1 h (evita chutar os 4 dígitos)
const MAX_FAILS = 10;
const fails = new Map<string, { start: number; n: number }>();

const tooManyFails = (ip: string) => {
  const f = fails.get(ip);
  if (!f || Date.now() - f.start > 3600_000) return false;
  return f.n >= MAX_FAILS;
};

const addFail = (ip: string) => {
  const f = fails.get(ip);
  if (!f || Date.now() - f.start > 3600_000) fails.set(ip, { start: Date.now(), n: 1 });
  else f.n++;
};

const samePin = (a: string, b: string) => {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
};

// tela "quem é você?": escolhe Bruno ou Luana + o código de 6 dígitos de quem escolheu
@Controller('chat')
export class ChatLoginController {
  @Post('login')
  login(@Req() req, @Body() body: { user?: string; pin?: string }) {
    const user = body?.user as ChatUserId;
    if (!user || !(user in CHAT_USERS)) {
      throw new HttpException({ error: 'escolha Bruno ou Luana' }, HttpStatus.BAD_REQUEST);
    }

    const ip = String(req.headers['x-forwarded-for'] ?? req.ip ?? '').split(',')[0].trim();
    if (tooManyFails(ip)) {
      throw new HttpException({ error: 'muitas tentativas, tenta de novo daqui a 1 hora' }, HttpStatus.TOO_MANY_REQUESTS);
    }

    // cada um tem o seu código de 6 dígitos (CHAT_PIN_BRUNO / CHAT_PIN_LUANA)
    const pin = process.env[`CHAT_PIN_${user.toUpperCase()}`];
    if (pin) {
      if (!body.pin) throw new HttpException({ error: 'digite o seu código', needPin: true }, HttpStatus.UNAUTHORIZED);
      if (!samePin(String(body.pin), pin)) {
        addFail(ip);
        throw new HttpException({ error: 'código errado', needPin: true }, HttpStatus.UNAUTHORIZED);
      }
    }

    const token = process.env[`CHAT_TOKEN_${user.toUpperCase()}`];
    if (!token) throw new HttpException({ error: 'chat não configurado' }, HttpStatus.SERVICE_UNAVAILABLE);
    return { token };
  }
}
