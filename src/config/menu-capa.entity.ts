import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

// capa escolhida para um cartão do menu "Mais" (vale para o casal): uma linha por item.
// Sem linha = capa original do app. A foto é permanente (nos_photos), então a limpeza de
// órfãos não apaga (toda linha de nos_photos conta como "em uso").
@Entity('nos_menu_capas')
export class MenuCapa {
  @PrimaryColumn({ length: 20 })
  item: string;

  @Column({ name: 'photo_id', type: 'uuid' })
  photoId: string;

  // ponto focal em % (background-position)
  @Column({ name: 'foco_x', type: 'smallint', default: 50 })
  focoX: number;

  @Column({ name: 'foco_y', type: 'smallint', default: 50 })
  focoY: number;

  @Column({ name: 'updated_by', length: 10 })
  updatedBy: string;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
