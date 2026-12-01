/*
 * Sinalização das chamadas de voz/vídeo do "Nós 💛" — namespace socket.io /calls.
 *
 * Por que um namespace próprio (e não o /chat)?
 *  - não encosta no ChatGateway (outro código, outras regras, outro ritmo de mudança);
 *  - a mesma autenticação do chat (auth { token } no handshake → userFromToken);
 *  - o call.js do front abre a própria conexão e pode ser plugado/desplugado sem mexer no app.
 *  O socket.io multiplexa namespaces na MESMA conexão WebSocket quando o front usa o mesmo
 *  Manager (io(API_URL + '/calls') reaproveita a conexão de io(API_URL + '/chat')).
 *
 * Eventos (cliente → servidor, todos com ack { ok, ... }):
 *   call:invite  { callId, kind:'voz'|'video' }   quem liga
 *   call:ringing { callId }                        o aparelho de quem recebe começou a tocar
 *   call:accept  { callId }                        atendeu (este socket vira o da chamada)
 *   call:reject  { callId }                        recusou
 *   call:cancel  { callId }                        quem ligou desistiu antes de atender
 *   call:end     { callId }                        desligou (qualquer lado, chamada em curso)
 *   call:offer   { callId, sdp }  call:answer { callId, sdp }  call:ice { callId, candidate }
 *   call:media   { callId, mic, cam }              mudo / câmera desligada
 *   call:resume  { callId }                        voltou depois de cair a conexão
 *   call:visibility { visible }                    aba visível? (decide se manda push)
 *
 * Eventos (servidor → cliente):
 *   call:invite {callId, from, kind, createdAt}   chamada recebida (também reenviado ao conectar)
 *   call:ringing, call:accept, call:reject, call:cancel, call:busy, call:missed {callId}
 *   call:end {callId, duration, reason}           o outro desligou / caiu de vez
 *   call:handled {callId, how}                    atendida/recusada em OUTRO aparelho seu
 *   call:offer/answer/ice/media                   repassados só para o socket do outro lado
 *   call:peer-away / call:peer-back {callId}      o outro caiu / voltou (o front faz ICE restart)
 *
 * Histórico no chat: CallsService.onCallLog(fn) recebe { from, to, kind, status, durationSec,
 * text:'📞 Chamada de voz · 3:12' } quando a chamada termina. Ver call.js (topo) para ligar.
 *
 * Envs: CALL_RING_TIMEOUT_MS (padrão 45000), CALL_GRACE_MS (padrão 30000).
 */
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Logger } from '@nestjs/common';
import { Namespace, Socket } from 'socket.io';
import { ChatUserId, otherUser, userFromToken } from '../chat/chat-auth';
import { CHAT_ORIGINS } from '../chat/chat.gateway';
import { Call, CallKind, CallStatus, CallsService } from './calls.service';
import { CallPushService } from './call-push.service';
import { IceService } from './ice.service';

const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const MAX_SDP = 200_000;
const MAX_CANDIDATE = 2_000;

const ringTimeoutMs = () => Number(process.env.CALL_RING_TIMEOUT_MS) || 45_000;
const graceMs = () => Number(process.env.CALL_GRACE_MS) || 30_000;

const room = (id: ChatUserId) => `user:${id}`;
const validId = (id: unknown): id is string => typeof id === 'string' && /^[\w-]{6,64}$/.test(id);

type Ack = { ok: boolean; error?: string; [k: string]: unknown };

@WebSocketGateway({
  namespace: '/calls',
  cors: {
    origin: (origin: string | undefined, cb: (err: Error | null, ok?: boolean) => void) =>
      cb(null, !origin || CHAT_ORIGINS.includes(origin) || LOCAL_ORIGIN.test(origin)),
  },
})
export class CallsGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer() server: Namespace; // gateway com namespace recebe o Namespace
  private readonly log = new Logger('CallsGateway');

  // sockets conectados neste namespace e se a aba está visível
  private readonly sockets = new Map<ChatUserId, Map<string, { visible: boolean }>>();

  constructor(
    private readonly calls: CallsService,
    private readonly push: CallPushService,
    private readonly ice: IceService,
  ) {}

  private userOf(socket: Socket): ChatUserId {
    return socket.data.user;
  }

  private emitTo(user: ChatUserId, event: string, payload: unknown, except?: string) {
    const op = this.server.to(room(user));
    (except ? op.except(except) : op).emit(event, payload);
  }

  private emitSocket(id: string | null | undefined, event: string, payload: unknown) {
    if (id) this.server.to(id).emit(event, payload);
  }

  private hasVisible(user: ChatUserId) {
    for (const s of this.sockets.get(user)?.values() ?? []) if (s.visible) return true;
    return false;
  }

  handleConnection(socket: Socket) {
    const user = userFromToken(socket.handshake.auth?.token);
    if (!user) {
      socket.emit('auth:error');
      socket.disconnect(true);
      return;
    }
    socket.data.user = user;
    socket.join(room(user));
    if (!this.sockets.has(user)) this.sockets.set(user, new Map());
    // sem informação, considera visível (abriu agora)
    this.sockets.get(user).set(socket.id, { visible: socket.handshake.auth?.visible !== false });

    // abriu o app pelo push (ou reconectou) com chamada tocando pra ele: toca aqui também
    const call = this.calls.callOf(user);
    if (call && call.state === 'ringing' && call.to === user) {
      socket.emit('call:invite', this.invitePayload(call));
    }
  }

  handleDisconnect(socket: Socket) {
    const user = this.userOf(socket);
    if (!user) return;
    this.sockets.get(user)?.delete(socket.id);
    const call = this.calls.callOf(user);
    if (!call || call.sockets[user] !== socket.id) return;
    // caiu o socket de quem está na chamada: espera um pouco pelo call:resume
    call.sockets[user] = null;
    this.emitSocket(call.sockets[otherUser(user)], 'call:peer-away', { callId: call.id });
    clearTimeout(call.graceTimers[user]);
    call.graceTimers[user] = setTimeout(() => {
      if (this.calls.calls.get(call.id) !== call || call.sockets[user]) return;
      const other = otherUser(user);
      if (call.state === 'ringing') {
        // quem ligou sumiu antes de atenderem: conta como perdida pra quem recebia
        this.emitTo(call.to, 'call:cancel', { callId: call.id });
        this.finish(call, 'missed', 'quem ligou caiu');
      } else {
        this.emitTo(other, 'call:end', { callId: call.id, duration: this.duration(call), reason: 'caiu' });
        this.finish(call, 'dropped', 'conexão caiu');
      }
    }, graceMs());
  }

  private invitePayload(call: Call) {
    return { callId: call.id, from: call.from, kind: call.kind, createdAt: call.createdAt };
  }

  private duration(call: Call) {
    return call.answeredAt ? Math.max(0, Math.round((Date.now() - call.answeredAt.getTime()) / 1000)) : 0;
  }

  private finish(call: Call, status: CallStatus, reason?: string) {
    if (this.calls.calls.get(call.id) !== call) return; // já encerrada
    clearTimeout(call.ringTimer);
    Object.values(call.graceTimers).forEach((t) => clearTimeout(t));
    this.calls.calls.delete(call.id);
    if (this.calls.byUser.get(call.from) === call.id) this.calls.byUser.delete(call.from);
    if (this.calls.byUser.get(call.to) === call.id) this.calls.byUser.delete(call.to);
    // teto de custo do TURN: conta o tempo de toda chamada atendida
    void this.ice.addUsage(this.duration(call));
    this.calls.emitLog({
      callId: call.id,
      kind: call.kind,
      from: call.from,
      to: call.to,
      status,
      startedAt: call.createdAt,
      answeredAt: call.answeredAt,
      endedAt: new Date(),
      durationSec: this.duration(call),
      reason,
    });
  }

  // chamada do usuário com esse id (ou null)
  private mine(user: ChatUserId, callId: unknown): Call | null {
    if (!validId(callId)) return null;
    const call = this.calls.calls.get(callId);
    return call && (call.from === user || call.to === user) ? call : null;
  }

  @SubscribeMessage('call:visibility')
  onVisibility(@ConnectedSocket() socket: Socket, @MessageBody() body: { visible?: boolean }): Ack {
    const s = this.sockets.get(this.userOf(socket))?.get(socket.id);
    if (s) s.visible = !!body?.visible;
    return { ok: true };
  }

  @SubscribeMessage('call:invite')
  onInvite(@ConnectedSocket() socket: Socket, @MessageBody() body: { callId: string; kind: CallKind }): Ack {
    const from = this.userOf(socket);
    const to = otherUser(from);
    const kind: CallKind = body?.kind === 'video' ? 'video' : 'voz';
    if (!validId(body?.callId)) return { ok: false, error: 'callId inválido' };

    // reenvio do mesmo convite (reconectou no meio): só rebinda
    const same = this.calls.calls.get(body.callId);
    if (same && same.from === from) {
      same.sockets[from] = socket.id;
      return { ok: true, state: same.state };
    }
    if (this.calls.isBusy(to)) {
      socket.emit('call:busy', { callId: body.callId });
      // só vira histórico se quem ligou não estava nessa mesma chamada (ex.: outro aparelho dele)
      if (!this.calls.isBusy(from)) {
        const now = new Date();
        this.calls.emitLog({
          callId: body.callId, kind, from, to, status: 'busy',
          startedAt: now, answeredAt: null, endedAt: now, durationSec: 0,
        });
      }
      return { ok: false, busy: true, error: 'ocupado' };
    }
    if (this.calls.isBusy(from)) return { ok: false, error: 'você já está em uma chamada' };

    const call: Call = {
      id: body.callId,
      kind,
      from,
      to,
      state: 'ringing',
      createdAt: new Date(),
      answeredAt: null,
      sockets: { [from]: socket.id },
      ringTimer: null,
      graceTimers: {},
    };
    this.calls.calls.set(call.id, call);
    this.calls.byUser.set(from, call.id);
    this.calls.byUser.set(to, call.id);

    call.ringTimer = setTimeout(() => {
      if (this.calls.calls.get(call.id) !== call || call.state !== 'ringing') return;
      this.emitTo(from, 'call:missed', { callId: call.id });
      this.emitTo(to, 'call:missed', { callId: call.id });
      this.finish(call, 'missed', 'ninguém atendeu');
    }, ringTimeoutMs());

    this.emitTo(to, 'call:invite', this.invitePayload(call));
    // nenhuma aba visível do outro lado: acorda o celular pelo push do chat
    const online = (this.sockets.get(to)?.size ?? 0) > 0;
    const pushed = !this.hasVisible(to);
    if (pushed) void this.push.incoming(to, from, call.id, kind);
    return { ok: true, state: 'ringing', calleeOnline: online, pushed, timeoutMs: ringTimeoutMs() };
  }

  @SubscribeMessage('call:ringing')
  onRinging(@ConnectedSocket() socket: Socket, @MessageBody() body: { callId: string }): Ack {
    const user = this.userOf(socket);
    const call = this.mine(user, body?.callId);
    if (!call || call.to !== user || call.state !== 'ringing') return { ok: false };
    this.emitSocket(call.sockets[call.from], 'call:ringing', { callId: call.id });
    return { ok: true };
  }

  @SubscribeMessage('call:accept')
  onAccept(@ConnectedSocket() socket: Socket, @MessageBody() body: { callId: string }): Ack {
    const user = this.userOf(socket);
    const call = this.mine(user, body?.callId);
    if (!call || call.to !== user) return { ok: false, error: 'chamada não existe mais' };
    if (call.state !== 'ringing') return { ok: false, error: 'já atendida' };
    clearTimeout(call.ringTimer);
    call.state = 'active';
    call.answeredAt = new Date();
    call.sockets[user] = socket.id;
    this.emitSocket(call.sockets[call.from], 'call:accept', { callId: call.id });
    // os outros aparelhos de quem atendeu param de tocar
    this.emitTo(user, 'call:handled', { callId: call.id, how: 'accepted' }, socket.id);
    return { ok: true, kind: call.kind, from: call.from };
  }

  @SubscribeMessage('call:reject')
  onReject(@ConnectedSocket() socket: Socket, @MessageBody() body: { callId: string }): Ack {
    const user = this.userOf(socket);
    const call = this.mine(user, body?.callId);
    if (!call || call.to !== user || call.state !== 'ringing') return { ok: false };
    this.emitTo(call.from, 'call:reject', { callId: call.id });
    this.emitTo(user, 'call:handled', { callId: call.id, how: 'rejected' }, socket.id);
    this.finish(call, 'rejected');
    return { ok: true };
  }

  @SubscribeMessage('call:cancel')
  onCancel(@ConnectedSocket() socket: Socket, @MessageBody() body: { callId: string }): Ack {
    const user = this.userOf(socket);
    const call = this.mine(user, body?.callId);
    if (!call || call.from !== user || call.state !== 'ringing') return { ok: false };
    this.emitTo(call.to, 'call:cancel', { callId: call.id });
    this.emitTo(user, 'call:cancel', { callId: call.id }, socket.id);
    this.finish(call, 'missed', 'cancelada');
    return { ok: true };
  }

  @SubscribeMessage('call:end')
  onEnd(@ConnectedSocket() socket: Socket, @MessageBody() body: { callId: string }): Ack {
    const user = this.userOf(socket);
    const call = this.mine(user, body?.callId);
    if (!call) return { ok: false };
    if (call.state === 'ringing') {
      // "end" durante o toque vale como cancelar/recusar
      return user === call.from ? this.onCancel(socket, body) : this.onReject(socket, body);
    }
    const duration = this.duration(call);
    this.emitTo(otherUser(user), 'call:end', { callId: call.id, duration, reason: 'desligou' });
    this.emitTo(user, 'call:end', { callId: call.id, duration, reason: 'desligou' }, socket.id);
    this.finish(call, 'completed');
    return { ok: true, duration };
  }

  @SubscribeMessage('call:resume')
  onResume(@ConnectedSocket() socket: Socket, @MessageBody() body: { callId: string }): Ack {
    const user = this.userOf(socket);
    const call = this.mine(user, body?.callId);
    if (!call) return { ok: false, error: 'chamada encerrada' };
    // o callee só "tem" a chamada depois de atender
    if (call.state === 'ringing' && user === call.to) return { ok: true, state: 'ringing' };
    const prev = call.sockets[user];
    if (prev && prev !== socket.id && this.server.sockets.get(prev)) {
      return { ok: false, error: 'chamada em outro aparelho' };
    }
    call.sockets[user] = socket.id;
    clearTimeout(call.graceTimers[user]);
    delete call.graceTimers[user];
    this.emitSocket(call.sockets[otherUser(user)], 'call:peer-back', { callId: call.id });
    return {
      ok: true,
      state: call.state,
      kind: call.kind,
      answeredAt: call.answeredAt,
      peerConnected: !!call.sockets[otherUser(user)],
    };
  }

  // ===== repasse do WebRTC: só para o socket do outro lado da chamada =====
  private relay(socket: Socket, event: string, callId: unknown, payload: object): Ack {
    const user = this.userOf(socket);
    const call = this.mine(user, callId);
    if (!call || call.state !== 'active' || call.sockets[user] !== socket.id) return { ok: false };
    const target = call.sockets[otherUser(user)];
    if (!target) return { ok: false, error: 'o outro lado está reconectando' };
    this.emitSocket(target, event, { callId: call.id, ...payload });
    return { ok: true };
  }

  @SubscribeMessage('call:offer')
  onOffer(@ConnectedSocket() socket: Socket, @MessageBody() body: { callId: string; sdp: any }): Ack {
    const sdp = body?.sdp;
    if (!sdp || typeof sdp.sdp !== 'string' || sdp.sdp.length > MAX_SDP) return { ok: false };
    return this.relay(socket, 'call:offer', body.callId, { sdp: { type: 'offer', sdp: sdp.sdp } });
  }

  @SubscribeMessage('call:answer')
  onAnswer(@ConnectedSocket() socket: Socket, @MessageBody() body: { callId: string; sdp: any }): Ack {
    const sdp = body?.sdp;
    if (!sdp || typeof sdp.sdp !== 'string' || sdp.sdp.length > MAX_SDP) return { ok: false };
    return this.relay(socket, 'call:answer', body.callId, { sdp: { type: 'answer', sdp: sdp.sdp } });
  }

  @SubscribeMessage('call:ice')
  onIce(@ConnectedSocket() socket: Socket, @MessageBody() body: { callId: string; candidate: any }): Ack {
    const c = body?.candidate;
    if (c != null && (typeof c !== 'object' || JSON.stringify(c).length > MAX_CANDIDATE)) return { ok: false };
    return this.relay(socket, 'call:ice', body?.callId, { candidate: c ?? null });
  }

  @SubscribeMessage('call:media')
  onMedia(@ConnectedSocket() socket: Socket, @MessageBody() body: { callId: string; mic?: boolean; cam?: boolean }): Ack {
    return this.relay(socket, 'call:media', body?.callId, { mic: body?.mic !== false, cam: body?.cam !== false });
  }
}
