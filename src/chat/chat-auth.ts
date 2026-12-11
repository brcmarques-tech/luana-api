import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'crypto';
import { aindaNao, erroAindaNao } from '../virada/lancamento';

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

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

// token de aparelho: 32 bytes em base64url
const DEVICE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

// ===== aparelhos logados: índice sha256 → aparelho, em memória =====
// são poucos (dois usuários): o ChatDevicesService carrega tudo no boot e relê a
// cada 2 min; login/logout mexem aqui na hora. Assim a checagem segue síncrona
// (guard, handshake do socket do chat e das chamadas, ?k= das mídias)
export interface DeviceRef {
  id: string;
  user: ChatUserId;
  createdAt: number;
}

export const deviceIndex = new Map<string, DeviceRef>();

// avisado a cada uso (o service grava o last_used_at de tempos em tempos)
export const deviceUse: { onUse: ((id: string) => void) | null } = { onUse: null };

export interface ChatAuth {
  user: ChatUserId;
  // null = token mestre da env (CHAT_TOKEN_*), usado em dev e nos links antigos
  deviceId: string | null;
}

export const authFromToken = (token: string | undefined): ChatAuth | null => {
  if (!token || typeof token !== 'string') return null;
  if (DEVICE_TOKEN_RE.test(token)) {
    const d = deviceIndex.get(hashToken(token));
    if (d) {
      deviceUse.onUse?.(d.id);
      return { user: d.user, deviceId: d.id };
    }
  }
  for (const id of Object.keys(CHAT_USERS) as ChatUserId[]) {
    const expected = process.env[`CHAT_TOKEN_${id.toUpperCase()}`];
    if (expected && expected.length >= 24 && safeEqual(token, expected)) return { user: id, deviceId: null };
  }
  return null;
};

// token do aparelho (login) ou o mestre da env. Antes do lançamento do 2.0 a
// Luana não passa (sockets, ?k= das mídias): null = não autenticado.
export const userFromToken = (token: string | undefined): ChatUserId | null => {
  const user = authFromToken(token)?.user ?? null;
  return aindaNao(user) ? null : user;
};

@Injectable()
export class ChatAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const auth: string = req.headers['authorization'] ?? '';
    const found = authFromToken(auth.replace(/^Bearer /, ''));
    if (!found) throw new UnauthorizedException('Link do chat inválido');
    if (aindaNao(found.user)) throw erroAindaNao(); // 403 { erro: 'ainda não' } até 01/01/2027 00:00 BRT
    req.chatUser = found.user;
    req.chatDeviceId = found.deviceId;
    return true;
  }
}
