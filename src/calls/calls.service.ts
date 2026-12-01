import { Injectable, Logger } from '@nestjs/common';
import { ChatUserId } from '../chat/chat-auth';

export type CallKind = 'voz' | 'video';

export interface Call {
  id: string;
  kind: CallKind;
  from: ChatUserId; // quem ligou
  to: ChatUserId; // quem recebe
  state: 'ringing' | 'active';
  createdAt: Date;
  answeredAt: Date | null;
  // socket de cada lado que está na chamada (o do callee só existe depois de atender);
  // null = caiu e tem alguns segundos pra voltar (call:resume)
  sockets: Partial<Record<ChatUserId, string | null>>;
  ringTimer: NodeJS.Timeout | null;
  graceTimers: Partial<Record<ChatUserId, NodeJS.Timeout>>;
}

export type CallStatus = 'completed' | 'missed' | 'rejected' | 'busy' | 'dropped';

// o que fica registrado quando uma chamada termina (para virar mensagem no chat)
export interface CallLogEntry {
  callId: string;
  kind: CallKind;
  from: ChatUserId;
  to: ChatUserId;
  status: CallStatus;
  startedAt: Date;
  answeredAt: Date | null;
  endedAt: Date;
  durationSec: number; // 0 se não foi atendida
  reason?: string;
  /** texto pronto no estilo WhatsApp: "📞 Chamada de voz · 3:12", "📞 Chamada perdida"… */
  text: string;
}

const pad = (n: number) => String(n).padStart(2, '0');
export const fmtDuration = (sec: number) => {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
};

export function callText(kind: CallKind, status: CallStatus, durationSec: number) {
  const icon = kind === 'video' ? '🎥' : '📞';
  const what = kind === 'video' ? 'Chamada de vídeo' : 'Chamada de voz';
  switch (status) {
    case 'completed':
    case 'dropped':
      return durationSec > 0 ? `${icon} ${what} · ${fmtDuration(durationSec)}` : `${icon} ${what}`;
    case 'rejected':
      return `${icon} ${what} recusada`;
    case 'busy':
      return `${icon} ${what} não atendida (ocupado)`;
    default:
      return `${icon} ${kind === 'video' ? 'Chamada de vídeo perdida' : 'Chamada perdida'}`;
  }
}

// estado das chamadas em memória (instância única no Render) + gancho para o histórico.
// Uma chamada por pessoa: quem já está em uma recebe "ocupado".
@Injectable()
export class CallsService {
  private readonly log = new Logger('Calls');
  readonly calls = new Map<string, Call>();
  readonly byUser = new Map<ChatUserId, string>();
  private readonly listeners: ((e: CallLogEntry) => void | Promise<void>)[] = [];

  /**
   * Gancho do histórico: chamado UMA vez quando cada chamada termina (ou quando dá ocupado).
   * Para gravar "📞 Chamada perdida" no chat, ligue aqui (ver README no topo do calls.gateway.ts).
   */
  onCallLog(fn: (e: CallLogEntry) => void | Promise<void>) {
    this.listeners.push(fn);
    return () => {
      const i = this.listeners.indexOf(fn);
      if (i >= 0) this.listeners.splice(i, 1);
    };
  }

  emitLog(entry: Omit<CallLogEntry, 'text'>) {
    const full: CallLogEntry = { ...entry, text: callText(entry.kind, entry.status, entry.durationSec) };
    this.log.log(`chamada ${full.callId} ${full.from}→${full.to} ${full.kind}: ${full.status} (${full.durationSec}s)`);
    for (const fn of this.listeners) {
      try {
        void Promise.resolve(fn(full)).catch((e) => this.log.warn(`gancho do histórico falhou: ${e?.message}`));
      } catch (e) {
        this.log.warn(`gancho do histórico falhou: ${(e as Error).message}`);
      }
    }
  }

  callOf(user: ChatUserId): Call | null {
    const id = this.byUser.get(user);
    return id ? this.calls.get(id) ?? null : null;
  }

  isBusy(user: ChatUserId) {
    return this.byUser.has(user);
  }
}
