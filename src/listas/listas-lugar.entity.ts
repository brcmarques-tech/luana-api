import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

// "Nossas listas" · lugar para ir / comer (compartilhado)
@Entity('listas_lugares')
export class ListaLugar {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'client_id', length: 80, unique: true })
  clientId: string;

  @Column({ length: 120 })
  nome: string;

  @Column({ type: 'varchar', length: 120, nullable: true })
  cidade: string | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  link: string | null;

  @Column({ type: 'text', nullable: true })
  texto: string | null;

  @Column({ name: 'foto_id', type: 'uuid', nullable: true })
  fotoId: string | null;

  @Column({ name: 'sugerido_por', length: 10 })
  sugeridoPor: string;

  @Index()
  @Column({ default: false })
  fomos: boolean;

  // 'YYYY-MM-DD'
  @Column({ name: 'fomos_em', type: 'varchar', length: 10, nullable: true })
  fomosEm: string | null;

  @Column({ name: 'foto_fomos_id', type: 'uuid', nullable: true })
  fotoFomosId: string | null;

  @Column({ name: 'nota_bruno', type: 'smallint', nullable: true })
  notaBruno: number | null;

  @Column({ name: 'nota_luana', type: 'smallint', nullable: true })
  notaLuana: number | null;

  @Column({ name: 'created_by', length: 10 })
  createdBy: string;

  @Index()
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
