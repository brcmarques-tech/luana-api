/*
 * "Jogos a dois" — namespace socket.io /adois (mesma autenticação do /chat: auth { token } → userFromToken).
 *
 * Cliente → servidor (todos com ack { ok, error? }, menos adois:traco):
 *   adois:convidar  { jogo }            chama o outro (push se ele não estiver na página)
 *   adois:responder { aceitar }         aceita/recusa o convite do outro
 *   adois:cancelar                      desiste do próprio convite
 *   adois:encerrar                      fecha a partida (os dois voltam pro lobby)
 *   adois:jogada    { casa }            jogo da velha (0..8, só na sua vez)
 *   adois:escolher  { valor }           provavel: 'bruno'|'luana' · isso: { meu: 0|1, palpite: 0|1 }
 *   adois:proxima   { de }              próxima rodada (de = rodada atual; idempotente)
 *   adois:denovo    { id }              revanche / jogar de novo (id = partida atual; idempotente)
 *   adois:traco     { id, cor, larg, pts:[x,y,…] 0..10000 }   pedaço de traço (só quem desenha)
 *   adois:limpar                        apaga o desenho
 *   adois:palpite   { texto }           chute de quem adivinha → ack { ok, certo, quase }
 *
 * Servidor → cliente:
 *   adois:estado   visão da sala para ESTA pessoa (segredos só depois da revelação; ao conectar vem com os traços)
 *   adois:traco    pedaço de traço do outro   ·   adois:limpar { rodada }
 *   adois:recusado { jogo }  o outro disse "agora não"
 *   adois:itens { id, user }  alguém criou/apagou uma frase própria (REST: GET/POST /adois/itens, DELETE /adois/itens/:id)
 * E no /chat: nos:update { kind: 'adois', id: <jogo>, user } quando o placar histórico muda.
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
import { CHAT_USERS, ChatUserId, otherUser, userFromToken } from '../chat/chat-auth';
import { CHAT_ORIGINS, ChatGateway } from '../chat/chat.gateway';
import { ChatPushService } from '../chat/chat-push.service';
import { JanelaFixa, overLimit } from '../chat/rate-limit';
import { AdoisService, ErroJogo, NOMES_JOGO, USUARIOS, ehJogo } from './adois.service';

const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const room = (id: ChatUserId) => `user:${id}`;
const PUSH_INTERVALO_MS = 20_000;

type Ack = { ok: boolean; error?: string; [k: string]: unknown };

@WebSocketGateway({
  namespace: '/adois',
  cors: {
    origin: (origin: string | undefined, cb: (err: Error | null, ok?: boolean) => void) =>
      cb(null, !origin || CHAT_ORIGINS.includes(origin) || LOCAL_ORIGIN.test(origin)),
  },
})
export class AdoisGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer() server: Namespace;
  private readonly log = new Logger('AdoisGateway');
  // rajada por segundo (ações e traços) — além do teto por hora do rate-limit do chat
  private readonly rajada = new JanelaFixa(1000, 100);
  private readonly ultimoPush = new Map<ChatUserId, number>();

  constructor(
    private readonly svc: AdoisService,
    private readonly push: ChatPushService,
    private readonly chat: ChatGateway,
  ) {
    svc.onMudou = () => this.difundir();
    svc.onPlacar = (jogo, user) => {
      for (const u of USUARIOS) this.chat.emitTo(u, 'nos:update', { kind: 'adois', id: jogo, user });
    };
  }

  private userOf(socket: Socket): ChatUserId {
    return socket.data.user;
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
    const mudou = this.svc.entrou(user, socket.id);
    // quem chega (ou volta) recebe tudo, inclusive os traços do desenho
    socket.emit('adois:estado', this.svc.estadoPara(user, true));
    if (mudou) this.difundir(socket.id);
  }

  handleDisconnect(socket: Socket) {
    const user = this.userOf(socket);
    if (!user) return;
    if (this.svc.saiu(user, socket.id)) this.difundir();
  }

  /** manda a visão de cada um para os aparelhos dele (menos `exceto`, que já recebeu a completa) */
  difundir(exceto?: string) {
    if (!this.server) return;
    for (const u of USUARIOS) {
      const alvo = exceto ? this.server.to(room(u)).except(exceto) : this.server.to(room(u));
      alvo.emit('adois:estado', this.svc.estadoPara(u, false));
    }
  }

  // frases do casal mudaram: a página recarrega a lista; o app inteiro fica sabendo pelo /chat
  itensMudaram(id: string, user: ChatUserId) {
    this.server?.emit('adois:itens', { id, user });
    for (const u of USUARIOS) this.chat.emitTo(u, 'nos:update', { kind: 'adois', id, user });
  }

  // trava comum das ações: rajada, teto por hora e erro virando ack
  private agir(socket: Socket, fn: (u: ChatUserId) => Record<string, unknown> | void, difundir = true): Ack {
    const u = this.userOf(socket);
    if (!u) return { ok: false, error: 'sem login' };
    if (this.rajada.hit(`acao:${u}`, 15) || overLimit(`adois:${u}`, 4000)) return { ok: false, error: 'devagar 😅' };
    try {
      const extra = fn(u) || {};
      if (difundir) this.difundir();
      return { ok: true, ...extra };
    } catch (e) {
      if (e instanceof ErroJogo) return { ok: false, error: e.message };
      this.log.warn(`ação falhou: ${(e as Error).message}`);
      return { ok: false, error: 'algo deu errado' };
    }
  }

  @SubscribeMessage('adois:convidar')
  onConvidar(@ConnectedSocket() socket: Socket, @MessageBody() body: { jogo: string }) {
    return this.agir(socket, (u) => {
      if (!ehJogo(body?.jogo)) throw new ErroJogo('jogo inválido');
      if (overLimit(`adois-convite:${u}`, 60)) throw new ErroJogo('convites demais por agora');
      const r = this.svc.convidar(u, body.jogo);
      if (r.push) this.avisar(u, body.jogo);
      return { comecou: r.comecou };
    });
  }

  private avisar(de: ChatUserId, jogo: string) {
    const para = otherUser(de);
    const agora = Date.now();
    if (agora - (this.ultimoPush.get(de) ?? 0) < PUSH_INTERVALO_MS) return;
    this.ultimoPush.set(de, agora);
    const artigo = de === 'luana' ? 'a' : 'o';
    void this.push.notifyText(para, {
      title: 'Bora jogar? 🕹️',
      body: `${artigo} ${CHAT_USERS[de].name} te chamou pra jogar 🎮 · ${NOMES_JOGO[jogo as keyof typeof NOMES_JOGO]}`,
      tag: 'adois',
      url: '/?aba=adois',
    });
  }

  @SubscribeMessage('adois:responder')
  onResponder(@ConnectedSocket() socket: Socket, @MessageBody() body: { aceitar: boolean }) {
    return this.agir(socket, (u) => {
      const r = this.svc.responder(u, !!body?.aceitar);
      if (!body?.aceitar) this.server.to(room(r.de)).emit('adois:recusado', { jogo: r.jogo, por: u });
    });
  }

  @SubscribeMessage('adois:cancelar')
  onCancelar(@ConnectedSocket() socket: Socket) {
    return this.agir(socket, (u) => this.svc.cancelar(u));
  }

  @SubscribeMessage('adois:encerrar')
  onEncerrar(@ConnectedSocket() socket: Socket) {
    return this.agir(socket, () => this.svc.encerrar());
  }

  @SubscribeMessage('adois:jogada')
  onJogada(@ConnectedSocket() socket: Socket, @MessageBody() body: { casa: number }) {
    return this.agir(socket, (u) => this.svc.jogada(u, body?.casa));
  }

  @SubscribeMessage('adois:escolher')
  onEscolher(@ConnectedSocket() socket: Socket, @MessageBody() body: { valor: unknown }) {
    return this.agir(socket, (u) => this.svc.escolher(u, body?.valor));
  }

  @SubscribeMessage('adois:proxima')
  onProxima(@ConnectedSocket() socket: Socket, @MessageBody() body: { de: number }) {
    return this.agir(socket, (u) => this.svc.proxima(u, body?.de));
  }

  @SubscribeMessage('adois:denovo')
  onDeNovo(@ConnectedSocket() socket: Socket, @MessageBody() body: { id: string }) {
    return this.agir(socket, (u) => this.svc.deNovo(u, String(body?.id ?? '')));
  }

  @SubscribeMessage('adois:palpite')
  onPalpite(@ConnectedSocket() socket: Socket, @MessageBody() body: { texto: string }) {
    return this.agir(socket, (u) => {
      if (overLimit(`adois-palpite:${u}`, 900)) throw new ErroJogo('palpites demais por agora');
      return this.svc.palpite(u, body?.texto);
    });
  }

  @SubscribeMessage('adois:limpar')
  onLimpar(@ConnectedSocket() socket: Socket) {
    return this.agir(
      socket,
      (u) => {
        const rodada = this.svc.limpar(u);
        for (const x of USUARIOS) this.server.to(room(x)).emit('adois:limpar', { rodada });
      },
      false,
    );
  }

  // traços: sem ack e sem estado inteiro — só repassa o pedaço para os outros aparelhos
  @SubscribeMessage('adois:traco')
  onTraco(@ConnectedSocket() socket: Socket, @MessageBody() body: unknown) {
    const u = this.userOf(socket);
    if (!u || this.rajada.hit(`traco:${u}`, 60)) return;
    const pedaco = this.svc.traco(u, body);
    if (!pedaco) return;
    socket.to(room(otherUser(u))).to(room(u)).emit('adois:traco', pedaco);
  }
}
