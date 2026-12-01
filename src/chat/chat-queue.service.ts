import { BeforeApplicationShutdown, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Message } from './message.entity';

// fila de gravação em memória ("write-behind"): o chat responde na hora e o banco
// (Neon grátis, que dorme) recebe tudo depois, em ordem, com retry

const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 30_000;
const PERMANENT_MAX_TRIES = 5; // erro de SQL (não de conexão): desiste depois disso
const INSERT_BATCH = 50;
const SHUTDOWN_WAIT_MS = 25_000; // o Render dá ~30 s entre o SIGTERM e o kill

// leitura HTTP não espera o banco pra sempre: drain + consulta em até 10 s, senão 503
export const READ_WAIT_MS = 10_000;
export const withinOr503 = <T>(p: Promise<T>, ms = READ_WAIT_MS): Promise<T> => {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ServiceUnavailableException('servidor ocupado, tenta de novo')), ms);
  });
  // a consulta que perdeu a corrida não pode virar unhandled rejection
  p.catch(() => undefined);
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
};

type Job =
  | { seq: number; kind: 'insert'; msg: Message }
  | { seq: number; kind: 'run'; label: string; fn: () => Promise<unknown> };

// conexão caiu / banco dormindo / pausado: tenta pra sempre. Erro de SQL: é bug, desiste
const isTransient = (e: any) => {
  const code: unknown = e?.driverError?.code ?? e?.code;
  if (typeof code !== 'string' || !/^[0-9A-Z]{5}$/.test(code)) return true;
  return /^(08|53|57|58)/.test(code);
};

@Injectable()
export class ChatQueueService implements BeforeApplicationShutdown {
  private readonly log = new Logger('ChatQueue');
  private readonly jobs: Job[] = [];
  private seq = 0;
  private doneSeq = 0;
  private running = false;
  private shuttingDown = false;
  private wake: (() => void) | null = null;
  private waiters: { seq: number; resolve: () => void }[] = [];

  // insert ignorado por conflito de client_id (reenvio de mensagem que já estava no banco)
  onInsertConflict: ((msg: Message) => void) | null = null;

  // insert descartado por erro de SQL: a mensagem já tinha sido confirmada pro celular
  onInsertDiscarded: ((msg: Message) => void) | null = null;

  constructor(@InjectRepository(Message) private readonly messages: Repository<Message>) {}

  get pending() {
    return this.jobs.length;
  }

  // a linha é montada na hora de gravar: pega o estado mais novo da mensagem
  insert(msg: Message) {
    this.push({ seq: ++this.seq, kind: 'insert', msg });
  }

  run(label: string, fn: () => Promise<unknown>) {
    this.push({ seq: ++this.seq, kind: 'run', label, fn });
  }

  // espera gravar tudo que foi enfileirado até agora (não o que chegar depois)
  drain(): Promise<void> {
    const target = this.seq;
    if (this.doneSeq >= target) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push({ seq: target, resolve }));
  }

  private push(job: Job) {
    this.jobs.push(job);
    void this.pump();
  }

  private async pump() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.jobs.length) {
        const batch = this.take();
        await this.exec(batch);
        this.finish(batch[batch.length - 1].seq);
      }
    } finally {
      this.running = false;
    }
  }

  // inserts seguidos viram um INSERT só
  private take(): Job[] {
    const first = this.jobs[0];
    if (first.kind !== 'insert') return [this.jobs.shift()];
    let n = 1;
    while (n < this.jobs.length && n < INSERT_BATCH && this.jobs[n].kind === 'insert') n++;
    return this.jobs.splice(0, n);
  }

  private finish(seq: number) {
    this.doneSeq = seq;
    this.waiters = this.waiters.filter((w) => (w.seq <= seq ? (w.resolve(), false) : true));
  }

  private async exec(batch: Job[]) {
    const desc = batch[0].kind === 'insert' ? `insert x${batch.length}` : (batch[0] as any).label;
    for (let tries = 1; ; tries++) {
      try {
        if (batch[0].kind === 'insert') await this.insertMany(batch.map((j) => (j as any).msg as Message));
        else await (batch[0] as any).fn();
        if (tries > 1) this.log.log(`${desc}: gravado na tentativa ${tries}`);
        return;
      } catch (e) {
        const err = e as Error;
        if (!isTransient(e) && tries >= PERMANENT_MAX_TRIES) {
          if (batch.length > 1) {
            // lote com uma linha ruim: tenta uma por uma pra não perder as boas
            this.log.warn(`${desc}: erro permanente (${err.message}), separando o lote`);
            for (const j of batch) await this.exec([j]);
            return;
          }
          this.log.error(`${desc}: DESCARTADO depois de ${tries} tentativas: ${err.message} ${this.dump(batch[0])}`);
          if (batch[0].kind === 'insert') {
            try {
              this.onInsertDiscarded?.(batch[0].msg);
            } catch (cbErr) {
              this.log.warn(`aviso de descarte falhou: ${(cbErr as Error).message}`);
            }
          }
          return;
        }
        const wait = Math.min(RETRY_MIN_MS * 2 ** (tries - 1), this.shuttingDown ? RETRY_MIN_MS : RETRY_MAX_MS);
        this.log.warn(`${desc}: falhou (${err.message}), tentativa ${tries}, de novo em ${wait} ms (${this.jobs.length} na fila)`);
        await this.sleep(wait);
      }
    }
  }

  private async insertMany(msgs: Message[]) {
    const rows = msgs.map((m) => ({ ...m }));
    const r = await this.messages
      .createQueryBuilder()
      .insert()
      .into(Message)
      .values(rows)
      .orIgnore()
      .returning(['id'])
      .updateEntity(false)
      .execute();
    if (r.raw.length === msgs.length) return;
    const inserted = new Set((r.raw as { id: string }[]).map((x) => x.id));
    for (const m of msgs) if (!inserted.has(m.id)) this.onInsertConflict?.(m);
  }

  private sleep(ms: number) {
    return new Promise<void>((resolve) => {
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        resolve();
      }
      this.wake = done;
    }).finally(() => (this.wake = null));
  }

  private dump(job: Job) {
    if (job.kind === 'insert') return JSON.stringify(job.msg);
    return '';
  }

  // SIGTERM (deploy no Render): grava o que falta antes do TypeORM fechar a conexão
  async beforeApplicationShutdown(signal?: string) {
    this.shuttingDown = true;
    this.wake?.();
    if (!this.jobs.length && !this.running) return;
    this.log.log(`desligando (${signal ?? 'sem sinal'}): gravando ${this.jobs.length + (this.running ? 1 : 0)} pendência(s)`);
    const ok = await Promise.race([
      this.drain().then(() => true),
      new Promise<false>((r) => setTimeout(() => r(false), SHUTDOWN_WAIT_MS).unref()),
    ]);
    if (ok) {
      this.log.log('fila gravada, pode desligar');
      return;
    }
    // não deu tempo: deixa no log pra dar pra recuperar à mão
    this.log.error(`banco não respondeu em ${SHUTDOWN_WAIT_MS} ms: ${this.jobs.length} pendência(s) perdidas`);
    for (const j of this.jobs) this.log.error(`perdido: ${j.kind === 'insert' ? this.dump(j) : j.label}`);
  }
}
