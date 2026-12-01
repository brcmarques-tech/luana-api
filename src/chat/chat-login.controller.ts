import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Logger,
  NotFoundException,
  OnModuleInit,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, MoreThan, Repository } from 'typeorm';
import { Cron, CronExpression } from '@nestjs/schedule';
import { timingSafeEqual } from 'crypto';
import { CHAT_USERS, ChatAuthGuard, ChatUserId } from './chat-auth';
import { ChatDevicesService } from './chat-devices.service';
import { ChatLoginAttempt } from './chat-login-attempt.entity';
import { JanelaFixa } from './rate-limit';

// ===== travas contra chute do código de 6 dígitos =====
// por IP (memória): 10 erros/h. O IP é o req.ip com `trust proxy = 1` (main.ts):
// o último valor do X-Forwarded-For, que é o que o proxy do Render acrescenta —
// o primeiro qualquer um forja.
// por conta (banco, sobrevive a deploy): 10 erros em 1 h trava 1 h; 30 em 24 h trava 24 h
const IP_MAX_FAILS = 10;
const ipFails = new JanelaFixa(3600_000, 5000);
const HOUR = 3600_000;
const USER_HOUR_FAILS = 10;
const USER_DAY_FAILS = 30;
// toda resposta de código errado/travado demora o mesmo tanto
const FAIL_DELAY_MS = 800;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const samePin = (a: string, b: string) => {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
};

const uuid = new ParseUUIDPipe({ exceptionFactory: () => new NotFoundException('aparelho não encontrado') });

const pinOf = (user: ChatUserId) => process.env[`CHAT_PIN_${user.toUpperCase()}`];

// tela "quem é você?": escolhe Bruno ou Luana + o código de 6 dígitos de quem escolheu
@Controller('chat')
export class ChatLoginController implements OnModuleInit {
  private readonly log = new Logger('ChatLogin');

  constructor(
    @InjectRepository(ChatLoginAttempt) private readonly attempts: Repository<ChatLoginAttempt>,
    private readonly devices: ChatDevicesService,
  ) {}

  // sem código na env o login fica fechado (não libera sem código)
  onModuleInit() {
    for (const id of Object.keys(CHAT_USERS) as ChatUserId[]) {
      if (!pinOf(id)) this.log.warn(`CHAT_PIN_${id.toUpperCase()} ausente: login de ${id} fechado (503)`);
    }
  }

  // até quando a conta está travada (null = livre)
  private async lockedUntil(user: ChatUserId): Promise<number | null> {
    const now = Date.now();
    const rows = await this.attempts.find({
      where: { user, createdAt: MoreThan(new Date(now - 24 * HOUR)) },
      select: ['createdAt'],
      order: { createdAt: 'DESC' },
      take: USER_DAY_FAILS,
    });
    if (!rows.length) return null;
    // travada não grava erro novo: o mais recente é o que fechou a conta
    const last = rows[0].createdAt.getTime();
    let until = 0;
    if (rows.length >= USER_DAY_FAILS) until = last + 24 * HOUR;
    else if (rows.filter((r) => r.createdAt.getTime() > now - HOUR).length >= USER_HOUR_FAILS) until = last + HOUR;
    return until > now ? until : null;
  }

  @Post('login')
  async login(@Req() req, @Body() body: { user?: string; pin?: string }) {
    const user = body?.user as ChatUserId;
    if (!user || typeof user !== 'string' || !(user in CHAT_USERS)) {
      throw new HttpException({ error: 'escolha Bruno ou Luana' }, HttpStatus.BAD_REQUEST);
    }

    // cada um tem o seu código de 6 dígitos (CHAT_PIN_BRUNO / CHAT_PIN_LUANA)
    const pin = pinOf(user);
    if (!pin) throw new HttpException({ error: 'login não configurado' }, HttpStatus.SERVICE_UNAVAILABLE);

    const ip = String(req.ip ?? '').slice(0, 64);
    if (ipFails.over(ip, IP_MAX_FAILS)) {
      await sleep(FAIL_DELAY_MS);
      throw new HttpException({ error: 'muitas tentativas, tenta de novo daqui a 1 hora' }, HttpStatus.TOO_MANY_REQUESTS);
    }

    let until: number | null;
    try {
      until = await this.lockedUntil(user);
    } catch (e) {
      this.log.warn(`não consegui ler as tentativas: ${(e as Error).message}`);
      throw new HttpException({ error: 'servidor ocupado, tenta de novo' }, HttpStatus.SERVICE_UNAVAILABLE);
    }
    if (until) {
      await sleep(FAIL_DELAY_MS);
      const mins = Math.ceil((until - Date.now()) / 60_000);
      throw new HttpException(
        {
          error: `muitas tentativas erradas: entrada bloqueada por ${mins >= 90 ? `${Math.ceil(mins / 60)} horas` : `${mins} min`}`,
          retryAt: new Date(until),
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (!body.pin) throw new HttpException({ error: 'digite o seu código', needPin: true }, HttpStatus.UNAUTHORIZED);
    if (!samePin(String(body.pin), pin)) {
      ipFails.hit(ip, IP_MAX_FAILS);
      await Promise.all([
        sleep(FAIL_DELAY_MS),
        this.attempts
          .insert({ user, ip: ip || null, createdAt: new Date() })
          .catch((e) => this.log.error(`não gravei a tentativa errada: ${(e as Error).message}`)),
      ]);
      throw new HttpException({ error: 'código errado', needPin: true }, HttpStatus.UNAUTHORIZED);
    }

    // token novo por aparelho (o mestre da env não sai mais daqui)
    const { token } = await this.devices.create(user, req.headers['user-agent']);
    return { token };
  }

  // sai deste aparelho: o token dele para de valer na hora
  @Post('logout')
  @HttpCode(200)
  @UseGuards(ChatAuthGuard)
  async logout(@Req() req) {
    const id: string | null = req.chatDeviceId;
    if (!id) return { ok: true, revoked: false };
    await this.devices.revoke(req.chatUser, id);
    return { ok: true, revoked: true };
  }

  @Get('devices')
  @UseGuards(ChatAuthGuard)
  async list(@Req() req) {
    const rows = await this.devices.list(req.chatUser);
    return { devices: rows.map((d) => ({ ...d, current: d.id === req.chatDeviceId })) };
  }

  // tira outro aparelho (só os do próprio usuário)
  @Delete('devices/:id')
  @UseGuards(ChatAuthGuard)
  async revoke(@Req() req, @Param('id', uuid) id: string) {
    if (!(await this.devices.revoke(req.chatUser, id))) throw new NotFoundException('aparelho não encontrado');
    return { ok: true };
  }

  // tentativa com mais de 2 dias não serve pra trava nenhuma
  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  async purgeAttempts() {
    await this.attempts.delete({ createdAt: LessThan(new Date(Date.now() - 48 * HOUR)) }).catch(() => undefined);
  }
}
