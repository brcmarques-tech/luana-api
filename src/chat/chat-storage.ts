import { Injectable, Logger } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';
import { promises as fs } from 'fs';
import { dirname, join, resolve, sep } from 'path';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { NodeHttpHandler } from '@smithy/node-http-handler';

// o presigner ignora o systemClockOffset do client: corrige a data na mão (dev, relógio +3h)
const signingNow = () => new Date(Date.now() + (Number(process.env.R2_CLOCK_OFFSET_MS) || 0));
import { ChatUserId } from './chat-auth';

export type MediaType = 'image' | 'video' | 'audio';

const MB = 1024 * 1024;

// mime aceito e tamanho máximo por tipo
export const MEDIA_RULES: Record<MediaType, { mimes: string[]; max: number; label: string }> = {
  image: { mimes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'], max: 15 * MB, label: 'Foto' },
  video: { mimes: ['video/mp4', 'video/webm', 'video/quicktime'], max: 200 * MB, label: 'Vídeo' },
  audio: { mimes: ['audio/webm', 'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac'], max: 20 * MB, label: 'Áudio' },
};

export const LOCAL_PUT_MAX = 200 * MB;

const EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
};

export const extOf = (mime: string) => EXT[mime] ?? 'bin';

// devolve a mensagem de erro (pt-BR) ou null se estiver tudo certo
export const validateMedia = (type: string, mime: string, size: number): string | null => {
  const rule = MEDIA_RULES[type as MediaType];
  if (!rule) return 'Tipo de mídia inválido (use image, video ou audio)';
  if (!rule.mimes.includes(mime)) return `Formato não suportado para ${rule.label.toLowerCase()}: ${mime || 'vazio'}`;
  if (!Number.isFinite(size) || size <= 0) return 'Tamanho do arquivo inválido';
  if (size > rule.max) return `${rule.label} grande demais: máximo ${rule.max / MB} MB`;
  return null;
};

export const mediaKeyFor = (author: ChatUserId, clientId: string, mime: string) =>
  `chat/${author}/${clientId}.${extOf(mime)}`;

export const CLIENT_ID_RE = /^[A-Za-z0-9_-]{6,80}$/;
export const validClientId = (id: unknown): id is string => typeof id === 'string' && CLIENT_ID_RE.test(id);

// chat/ = mídia (some em 7 dias) · avatar/ = foto de perfil (fica) · books/ = foto de trecho (fica) · nos/ = fotos e músicas do Nós (ficam)
const KEY_RE = /^(chat|avatar|books|nos)\/(bruno|luana)\/[A-Za-z0-9_-]{6,80}\.[a-z0-9]{2,5}$/;

// chat/<autor>/<clientId>.<ext> → clientId
export const clientIdOfKey = (key: string) => /^[a-z]+\/[a-z]+\/([A-Za-z0-9_-]{6,80})\.[a-z0-9]{2,5}$/.exec(key)?.[1] ?? null;

@Injectable()
export class ChatStorage {
  private readonly log = new Logger('ChatStorage');
  readonly driver: 'local' | 'r2' = process.env.STORAGE_DRIVER === 'r2' ? 'r2' : 'local';
  private readonly localDir = resolve(process.env.CHAT_UPLOADS_DIR ?? join(process.cwd(), 'uploads-chat'));
  private readonly bucket = process.env.R2_BUCKET;
  private readonly s3: S3Client | null = null;

  constructor() {
    if (this.driver === 'r2') {
      this.s3 = new S3Client({
        region: 'auto',
        endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
        credentials: {
          accessKeyId: process.env.R2_ACCESS_KEY_ID ?? '',
          secretAccessKey: process.env.R2_SECRET_ACCESS_KEY ?? '',
        },
        // sem checksum automático: senão a URL pré-assinada exige header que o navegador não manda
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
        // só em dev: o PC do Bruno nasce com o relógio +3h e a assinatura é recusada
        systemClockOffset: Number(process.env.R2_CLOCK_OFFSET_MS) || 0,
        // R2 travado não segura a requisição (nem a limpeza) pra sempre
        requestHandler: new NodeHttpHandler({ connectionTimeout: 5000, requestTimeout: 15000 }),
      });
    }
    this.log.log(`storage de mídia: ${this.driver}${this.driver === 'local' ? ` (${this.localDir})` : ''}`);
  }

  validKey(key: unknown, author?: ChatUserId): key is string {
    return typeof key === 'string' && KEY_RE.test(key) && (!author || key.startsWith(`chat/${author}/`));
  }

  publicApiUrl() {
    return (process.env.PUBLIC_API_URL ?? `http://localhost:${process.env.PORT ?? 3003}`).replace(/\/$/, '');
  }

  // ===== assinatura da rota local (HMAC com o token do autor) =====

  private sign(key: string, exp: number) {
    const author = key.split('/')[1];
    const secret = process.env[`CHAT_TOKEN_${author.toUpperCase()}`] ?? '';
    return createHmac('sha256', `chat-upload:${secret}`).update(`${key}:${exp}`).digest('base64url');
  }

  checkLocalSig(key: string, exp: string, sig: string) {
    const ts = Number(exp);
    if (!this.validKey(key) || !Number.isFinite(ts) || ts < Date.now()) return false;
    const a = Buffer.from(this.sign(key, ts));
    const b = Buffer.from(sig ?? '');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  // URL pra o celular fazer PUT do arquivo
  // o tamanho entra na assinatura: o R2 recusa arquivo maior que o declarado
  async uploadUrl(key: string, mime: string, size: number) {
    const ttl = 15 * 60;
    if (this.driver === 'r2') {
      return getSignedUrl(this.s3, new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: mime, ContentLength: size }), {
        expiresIn: ttl,
        signingDate: signingNow(),
      });
    }
    const exp = Date.now() + ttl * 1000;
    return `${this.publicApiUrl()}/chat/media/local/${encodeURIComponent(key)}?exp=${exp}&sig=${this.sign(key, exp)}`;
  }

  // ===== operações =====

  localPath(key: string) {
    const p = resolve(this.localDir, ...key.split('/'));
    if (!p.startsWith(this.localDir + sep)) throw new Error('caminho inválido');
    return p;
  }

  async prepareLocal(key: string) {
    const p = this.localPath(key);
    await fs.mkdir(dirname(p), { recursive: true });
    return p;
  }

  // tamanho do arquivo no storage, ou null se não existir
  async size(key: string): Promise<number | null> {
    try {
      if (this.driver === 'r2') {
        const head = await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
        return head.ContentLength ?? 0;
      }
      const st = await fs.stat(this.localPath(key));
      return st.isFile() ? st.size : null;
    } catch {
      return null;
    }
  }

  // apaga; arquivo que já não existe não é erro
  async remove(key: string) {
    if (this.driver === 'r2') {
      await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
      return;
    }
    try {
      await fs.unlink(this.localPath(key));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }

  // r2: URL pré-assinada de GET (1 h)
  downloadUrl(key: string, filename: string | null) {
    return getSignedUrl(
      this.s3,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ResponseContentDisposition: filename ? `attachment; filename="${filename}"` : undefined,
      }),
      { expiresIn: 3600, signingDate: signingNow() },
    );
  }
}
