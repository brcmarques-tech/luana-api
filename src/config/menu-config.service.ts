import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { ChatGateway } from '../chat/chat.gateway';
import { ChatUserId, otherUser } from '../chat/chat-auth';
import { MenuCapa } from './menu-capa.entity';

// atalhos do "Mais" que podem ter a capa trocada
export const ITENS_MENU = ['lembrancas', 'jogamos', 'adois', 'livros', 'listas', 'datas', 'sonhos', 'cartas', 'videos', 'jogos', 'fotos', 'jogar'] as const;

export interface Foco { x: number; y: number }
export type Capas = Record<string, { photoId: string; foco: Foco }>;

@Injectable()
export class MenuConfigService {
  private readonly log = new Logger('MenuConfig');

  constructor(
    @InjectRepository(MenuCapa) private readonly capas: Repository<MenuCapa>,
    private readonly db: DataSource,
  ) {}

  /** só as capas cuja foto ainda existe (foto apagada do álbum = volta para a original) */
  async ler(): Promise<{ capas: Capas }> {
    const rows: { item: string; photo_id: string; foco_x: number; foco_y: number }[] = await this.db.query(
      `SELECT c.item, c.photo_id, c.foco_x, c.foco_y FROM nos_menu_capas c
         JOIN nos_photos p ON p.id = c.photo_id`,
    );
    const capas: Capas = {};
    for (const r of rows) capas[r.item] = { photoId: r.photo_id, foco: { x: Number(r.foco_x), y: Number(r.foco_y) } };
    return { capas };
  }

  async gravar(item: string, user: ChatUserId, photoId: string | null | undefined, foco: Foco | undefined) {
    if (photoId === null) {
      await this.capas.delete({ item });
    } else if (photoId === undefined) {
      if (!foco) throw new BadRequestException('mande photoId ou foco');
      const r = await this.capas.update({ item }, { focoX: foco.x, focoY: foco.y, updatedBy: user });
      if (!r.affected) throw new NotFoundException('esse atalho está com a capa original');
    } else {
      const [ok] = await this.db.query(`SELECT 1 FROM nos_photos WHERE id = $1`, [photoId]);
      if (!ok) throw new NotFoundException('foto não encontrada');
      const atual = await this.capas.findOne({ where: { item } });
      // foto nova sem foco: centro; mesma foto sem foco: mantém o que estava
      const f = foco ?? (atual && atual.photoId === photoId ? { x: atual.focoX, y: atual.focoY } : { x: 50, y: 50 });
      await this.capas.upsert({ item, photoId, focoX: f.x, focoY: f.y, updatedBy: user }, ['item']);
    }
    return this.ler();
  }
}

// avisa os dois depois da resposta (o Mais do outro repinta)
export function avisar(gateway: ChatGateway, item: string, user: ChatUserId, log = new Logger('MenuConfig')) {
  setImmediate(() => {
    try {
      const payload = { kind: 'menu', id: item, user };
      gateway.emitTo(user, 'nos:update', payload);
      gateway.emitTo(otherUser(user), 'nos:update', payload);
    } catch (e) {
      log.warn(`nos:update não saiu: ${(e as Error).message}`);
    }
  });
}
