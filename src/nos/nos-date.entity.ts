import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export const DATE_KINDS = ['namoro', 'noivado', 'casamento', 'aniversario', 'outro'] as const;
export type DateKind = (typeof DATE_KINDS)[number];

// datas especiais / contadores
@Entity('nos_dates')
export class NosDate {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  // opcional: reenvio do mesmo POST não duplica (a semente usa "semente_namoro"/"semente_noivado")
  @Column({ name: 'client_id', type: 'varchar', length: 80, nullable: true, unique: true })
  clientId: string | null;

  @Column({ length: 120 })
  title: string;

  // 'YYYY-MM-DD' (texto: sem fuso nenhum mexendo no dia)
  @Index()
  @Column({ length: 10 })
  date: string;

  @Column({ length: 12 })
  kind: DateKind;

  @Column({ default: true })
  yearly: boolean;

  @Column({ type: 'varchar', length: 16, nullable: true })
  emoji: string | null;

  @Column({ name: 'created_by', length: 10 })
  createdBy: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
