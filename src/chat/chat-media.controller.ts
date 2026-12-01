import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { createReadStream, createWriteStream, promises as fs } from 'fs';
import { ChatAuthGuard, ChatUserId, userFromToken } from './chat-auth';
import { ChatService } from './chat.service';
import { ChatStorage, LOCAL_PUT_MAX, extOf, mediaKeyFor, validClientId, validateMedia } from './chat-storage';
import { ChatPushService } from './chat-push.service';

// token pelo header ou por ?k= (pra <img src>/<video src>, que não mandam header)
const userFromReq = (req: Request): ChatUserId | null => {
  const auth = String(req.headers['authorization'] ?? '').replace(/^Bearer /, '');
  return userFromToken(auth || (typeof req.query.k === 'string' ? req.query.k : undefined));
};

// ===== travas de custo (o R2 só cobra se passar do gratuito: 10 GB, 1M envios e 10M leituras por mês) =====

const GB = 1024 ** 3;
const STORAGE_CAP = (Number(process.env.CHAT_STORAGE_CAP_GB) || 8) * GB;
const UPLOADS_PER_HOUR = 120; // por pessoa
const READS_PER_HOUR = 3000; // por pessoa: no máximo ~4,5M leituras/mês pros dois

// janela fixa de 1 h em memória (instância única)
const hits = new Map<string, { start: number; n: number }>();
const overLimit = (bucket: string, max: number) => {
  const now = Date.now();
  const h = hits.get(bucket);
  if (!h || now - h.start > 3600_000) {
    hits.set(bucket, { start: now, n: 1 });
    return false;
  }
  return ++h.n > max;
};

const pad = (n: number) => String(n).padStart(2, '0');
const friendlyName = (d: Date, mime: string) =>
  `nos-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}.${extOf(mime)}`;

@Controller('chat')
export class ChatMediaController {
  constructor(
    private readonly chat: ChatService,
    private readonly storage: ChatStorage,
    private readonly push: ChatPushService,
  ) {}

  // 1) celular pede onde subir o arquivo
  @Post('media/upload-url')
  @UseGuards(ChatAuthGuard)
  async uploadUrl(@Req() req, @Body() body: { clientId: string; mime: string; size: number; type: string }) {
    const user: ChatUserId = req.chatUser;
    if (!validClientId(body?.clientId)) throw new BadRequestException('clientId inválido');
    const err = validateMedia(body?.type, body?.mime, Number(body?.size));
    if (err) throw new BadRequestException(err);
    if (overLimit(`up:${user}`, UPLOADS_PER_HOUR)) {
      throw new HttpException('Muitos envios em pouco tempo, espera um pouquinho', HttpStatus.TOO_MANY_REQUESTS);
    }
    const { usedBytes } = await this.chat.storageUsage();
    if (usedBytes + Number(body.size) > STORAGE_CAP) {
      throw new BadRequestException(
        `Espaço do chat cheio (${Math.round(STORAGE_CAP / GB)} GB). Espera algumas mídias expirarem ou apaga vídeos grandes.`,
      );
    }
    const key = mediaKeyFor(user, body.clientId, body.mime);
    return {
      uploadUrl: await this.storage.uploadUrl(key, body.mime, Number(body.size)),
      method: 'PUT',
      headers: { 'Content-Type': body.mime },
      key,
    };
  }

  // 2) driver local: recebe o corpo cru do PUT (URL assinada, sem header de auth)
  @Put('media/local/:key')
  async localPut(@Param('key') key: string, @Query('exp') exp: string, @Query('sig') sig: string, @Req() req: Request, @Res() res: Response) {
    if (this.storage.driver !== 'local') return res.status(404).json({ error: 'storage local desligado' });
    if (!this.storage.checkLocalSig(key, exp, sig)) return res.status(403).json({ error: 'link de envio inválido ou vencido' });
    if (Number(req.headers['content-length'] ?? 0) > LOCAL_PUT_MAX) {
      return res.status(413).json({ error: 'Arquivo grande demais: máximo 200 MB' });
    }

    const dest = await this.storage.prepareLocal(key);
    const tmp = `${dest}.${process.pid}.${Date.now()}.part`;
    const out = createWriteStream(tmp);
    let size = 0;
    let failed = false;
    const fail = async (status: number, error: string) => {
      if (failed) return;
      failed = true;
      req.unpipe(out);
      out.destroy();
      await fs.unlink(tmp).catch(() => undefined);
      if (!res.headersSent) res.status(status).json({ error });
      req.resume();
    };

    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > LOCAL_PUT_MAX) void fail(413, 'Arquivo grande demais: máximo 200 MB');
    });
    req.on('aborted', () => void fail(400, 'envio interrompido'));
    out.on('error', (e) => void fail(500, `falha ao gravar: ${e.message}`));
    out.on('finish', async () => {
      if (failed) return;
      if (size === 0) return fail(400, 'arquivo vazio');
      try {
        await fs.rename(tmp, dest);
        res.status(200).json({ ok: true, key, size });
      } catch (e) {
        await fail(500, `falha ao gravar: ${(e as Error).message}`);
      }
    });
    req.pipe(out);
  }

  // 3) ver/baixar a mídia de uma mensagem
  @Get('media/:messageId')
  async get(@Param('messageId') id: string, @Query('download') download: string, @Req() req: Request, @Res() res: Response) {
    const reader = userFromReq(req);
    if (!reader) throw new UnauthorizedException('Link do chat inválido');
    if (overLimit(`get:${reader}`, READS_PER_HOUR)) return res.status(429).json({ error: 'muitas leituras, tenta daqui a pouco' });
    if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(404).json({ error: 'não encontrada' });
    const msg = await this.chat.findOne(id);
    if (!msg || !msg.mediaKey) return res.status(404).json({ error: 'não encontrada' });
    if (msg.deletedAt || msg.mediaExpired) return res.status(410).json({ error: 'expirou' });

    const wantsDownload = download === '1';
    const filename = friendlyName(msg.createdAt, msg.mediaMime);

    if (this.storage.driver === 'r2') {
      // a URL assinada vale 1 h: o navegador reaproveita o redirect e não gasta leitura de novo
      res.setHeader('Cache-Control', 'private, max-age=3000');
      return res.redirect(302, await this.storage.downloadUrl(msg.mediaKey, wantsDownload ? filename : null));
    }

    const path = this.storage.localPath(msg.mediaKey);
    const stat = await fs.stat(path).catch(() => null);
    if (!stat) return res.status(410).json({ error: 'expirou' });

    const total = stat.size;
    res.setHeader('Content-Type', msg.mediaMime);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    if (wantsDownload) res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (range && (range[1] || range[2])) {
      let start: number;
      let end: number;
      if (range[1]) {
        start = Number(range[1]);
        end = range[2] ? Math.min(Number(range[2]), total - 1) : total - 1;
      } else {
        // bytes=-N: os N últimos
        start = Math.max(total - Number(range[2]), 0);
        end = total - 1;
      }
      if (start >= total || start > end) {
        res.setHeader('Content-Range', `bytes */${total}`);
        return res.status(416).end();
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      res.setHeader('Content-Length', String(end - start + 1));
      return createReadStream(path, { start, end }).pipe(res);
    }

    res.setHeader('Content-Length', String(total));
    createReadStream(path).pipe(res);
  }

  // quanto o servidor está guardando agora
  @Get('storage')
  @UseGuards(ChatAuthGuard)
  storageUsage() {
    return this.chat.storageUsage();
  }

  @Get('locations')
  @UseGuards(ChatAuthGuard)
  locations() {
    return this.chat.locations();
  }

  // ===== Web Push =====

  @Get('push/key')
  @UseGuards(ChatAuthGuard)
  pushKey() {
    return { publicKey: this.push.publicKey };
  }

  @Post('push/subscribe')
  @UseGuards(ChatAuthGuard)
  async subscribe(@Req() req, @Body() body: unknown) {
    if (!(await this.push.subscribe(req.chatUser, body))) throw new BadRequestException('inscrição de push inválida');
    return { ok: true };
  }

  @Post('push/unsubscribe')
  @UseGuards(ChatAuthGuard)
  async unsubscribe(@Body() body: { endpoint: string }) {
    await this.push.unsubscribe(body?.endpoint);
    return { ok: true };
  }
}
