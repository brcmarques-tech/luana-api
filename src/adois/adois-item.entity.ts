import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export const TIPOS_ITEM = ['provavel', 'isso', 'desenho'] as const;
export type TipoItem = (typeof TIPOS_ITEM)[number];

// frases/pares/palavras que o casal escreveu ("＋ nossa frase") — entram no sorteio junto com os bancos
@Entity('adois_itens')
export class AdoisItem {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  // reenvio do mesmo POST não duplica
  @Column({ name: 'client_id', type: 'varchar', length: 80, nullable: true, unique: true })
  clientId: string | null;

  @Index()
  @Column({ length: 10 })
  tipo: TipoItem;

  // provavel: a frase ("…de …?") · desenho: a palavra · isso: a 1ª opção
  @Column({ length: 120 })
  texto: string;

  // isso: a 2ª opção
  @Column({ type: 'varchar', length: 60, nullable: true })
  b: string | null;

  @Column({ name: 'created_by', length: 10 })
  createdBy: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
