import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { timingSafeEqual } from 'crypto';

export const CHAT_USERS = {
  bruno: { name: 'Bruno' },
  luana: { name: 'Luana' },
} as const;

export type ChatUserId = keyof typeof CHAT_USERS;

export const otherUser = (id: ChatUserId): ChatUserId => (id === 'bruno' ? 'luana' : 'bruno');

const safeEqual = (a: string, b: string) => {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
};

// cada um entra por um link pessoal com token longo (CHAT_TOKEN_BRUNO / CHAT_TOKEN_LUANA)
export const userFromToken = (token: string | undefined): ChatUserId | null => {
  if (!token) return null;
  for (const id of Object.keys(CHAT_USERS) as ChatUserId[]) {
    const expected = process.env[`CHAT_TOKEN_${id.toUpperCase()}`];
    if (expected && expected.length >= 24 && safeEqual(token, expected)) return id;
  }
  return null;
};

@Injectable()
export class ChatAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const auth: string = req.headers['authorization'] ?? '';
    const user = userFromToken(auth.replace(/^Bearer /, ''));
    if (!user) throw new UnauthorizedException('Link do chat inválido');
    req.chatUser = user;
    return true;
  }
}
