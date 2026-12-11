import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

// momento da linha do tempo (mês obrigatório, dia opcional)
@Entity('nos_moments')
@Index(['month', 'day', 'createdAt'])
export class NosMoment {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  // id gerado no celular (sonho cumprido usa "sonho_<id do sonho>"): reenvio não duplica
  @Column({ name: 'client_id', length: 80, unique: true })
  clientId: string;

  // 'YYYY-MM'
  @Column({ length: 7 })
  month: string;

  @Column({ type: 'smallint', nullable: true })
  day: number | null;

  @Column({ length: 120 })
  title: string;

  @Column({ type: 'text', nullable: true })
  text: string | null;

  @Column({ name: 'photo_ids', type: 'uuid', array: true, default: () => "'{}'" })
  photoIds: string[];

  @Index()
  @Column({ name: 'place_id', type: 'uuid', nullable: true })
  placeId: string | null;

  @Column({ name: 'created_by', length: 10 })
  createdBy: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
