import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export const JOGO_STATUS = ['jogando', 'zeramos', 'largamos', 'queremos'] as const;
export type JogoStatus = (typeof JOGO_STATUS)[number];

// "Jogos que jogamos": um videogame que o casal jogou junto (compartilhado; cada um tem a sua nota)
@Entity('jogamos_jogos')
@Index(['steamId'])
export class JogamosJogo {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'client_id', length: 80, unique: true })
  clientId: string;

  @Column({ length: 120 })
  titulo: string;

  // 'steam' | 'manual'
  @Column({ length: 8, default: 'manual' })
  fonte: string;

  @Column({ name: 'steam_id', type: 'int', nullable: true })
  steamId: number | null;

  // capa da Steam (URL guardada, não re-hospedada): vertical 600x900 e a larga (header) de reserva
  @Column({ type: 'varchar', length: 500, nullable: true })
  capa: string | null;

  @Column({ name: 'capa_larga', type: 'varchar', length: 500, nullable: true })
  capaLarga: string | null;

  // capa por foto nossa (foto permanente do Nós)
  @Column({ name: 'capa_foto_id', type: 'uuid', nullable: true })
  capaFotoId: string | null;

  @Index()
  @Column({ length: 8, default: 'jogando' })
  status: JogoStatus;

  // quando jogamos: 'YYYY-MM' (opcionais)
  @Column({ name: 'de_mes', type: 'varchar', length: 7, nullable: true })
  deMes: string | null;

  @Column({ name: 'ate_mes', type: 'varchar', length: 7, nullable: true })
  ateMes: string | null;

  @Column({ type: 'int', nullable: true })
  horas: number | null;

  @Column({ type: 'varchar', length: 40, nullable: true })
  plataforma: string | null;

  // nome do mundo / save / servidor (ex.: "Extinction-Limpo")
  @Column({ type: 'varchar', length: 120, nullable: true })
  mundo: string | null;

  @Column({ name: 'nota_bruno', type: 'smallint', nullable: true })
  notaBruno: number | null;

  @Column({ name: 'nota_luana', type: 'smallint', nullable: true })
  notaLuana: number | null;

  // galeria de prints/fotos nossas do jogo (ids de nos_photos, na ordem)
  @Column({ name: 'foto_ids', type: 'uuid', array: true, default: () => "'{}'" })
  fotoIds: string[];

  @Column({ name: 'created_by', length: 10 })
  createdBy: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
