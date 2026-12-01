import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ChatService } from '../chat/chat.service';
import { ChatGateway } from '../chat/chat.gateway';
import { CallLogEntry, CallsService } from './calls.service';

// Histórico das chamadas no chat: cada chamada que termina vira uma mensagem de texto
// ("📞 Chamada perdida", "📞 Chamada de voz · 3:12", "🎥 Chamada de vídeo · 1:05") com autor =
// quem ligou. Vai pela mesma fila write-behind do chat (ChatService.send) e sai em message:new
// para os dois. clientId determinístico (call-<callId>): o mesmo término nunca duplica.
@Injectable()
export class CallHistoryService implements OnModuleInit {
  private readonly log = new Logger('CallHistory');

  constructor(
    private readonly calls: CallsService,
    private readonly chat: ChatService,
    private readonly gateway: ChatGateway,
  ) {}

  onModuleInit() {
    this.calls.onCallLog((e) => this.record(e));
  }

  async record(e: CallLogEntry) {
    const { message, created } = await this.chat.send(
      e.from,
      { type: 'text', text: e.text, clientId: `call-${e.callId}` },
      this.gateway.isOnline(e.to),
    );
    if (created) this.gateway.broadcastMessage(e.from, message);
    this.log.debug(`histórico ${e.callId}: ${e.text}${created ? '' : ' (já existia)'}`);
  }
}
