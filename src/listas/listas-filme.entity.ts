import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export const FILME_TIPOS = ['filme', 'serie'] as const;
export const FILME_STATUS = ['quero', 'vendo', 'visto'] as const;
export type FilmeStatus = (typeof FILME_STATUS)[number];

// "Nossas listas" · filme ou série para ver juntos (compartilhado; cada um tem a sua nota)
@Entity('listas_filmes')
@Index(['fonte', 'fonteId'])
export class ListaFilme {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'client_id', length: 80, unique: true })
  clientId: string;

  @Column({ length: 6 })
  tipo: string;

  @Column({ length: 120 })
  titulo: string;

  @Column({ type: 'smallint', nullable: true })
  ano: number | null;

  // capa de fonte aberta (Wikipedia / TVmaze) ou foto enviada (capaFotoId)
  @Column({ type: 'varchar', length: 500, nullable: true })
  capa: string | null;

  @Column({ name: 'capa_foto_id', type: 'uuid', nullable: true })
  capaFotoId: string | null;

  // 'wiki' | 'tvmaze' | 'manual'
  @Column({ length: 8, default: 'manual' })
  fonte: string;

  @Column({ name: 'fonte_id', type: 'varchar', length: 80, nullable: true })
  fonteId: string | null;

  @Column({ type: 'varchar', length: 600, nullable: true })
  sinopse: string | null;

  @Index()
  @Column({ length: 6, default: 'quero' })
  status: FilmeStatus;

  @Column({ type: 'smallint', nullable: true })
  temporada: number | null;

  @Column({ type: 'smallint', nullable: true })
  episodio: number | null;

  // 'YYYY-MM-DD'
  @Column({ name: 'visto_em', type: 'varchar', length: 10, nullable: true })
  vistoEm: string | null;

  @Column({ name: 'nota_bruno', type: 'smallint', nullable: true })
  notaBruno: number | null;

  @Column({ name: 'nota_luana', type: 'smallint', nullable: true })
  notaLuana: number | null;

  @Column({ name: 'coment_bruno', type: 'text', nullable: true })
  comentBruno: string | null;

  @Column({ name: 'coment_luana', type: 'text', nullable: true })
  comentLuana: string | null;

  @Column({ name: 'created_by', length: 10 })
  createdBy: string;

  @Index()
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
