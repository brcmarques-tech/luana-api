import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export type NosMusic = { kind: 'nossa'; id: string } | { kind: 'arquivo'; key: string; name: string } | null;

export type PlaceLevel = 'pais' | 'estado' | 'cidade';
// nível vem dos campos: só país · país+estado · com cidade
export const levelOf = (p: { admin1: string; city: string }): PlaceLevel => (p.city ? 'cidade' : p.admin1 ? 'estado' : 'pais');

// pino do mapa: um por país, estado ou cidade (country + admin1 ou '' + city ou '')
@Entity('nos_places')
@Index(['country', 'admin1', 'city'], { unique: true })
export class NosPlace {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  // ISO-3166 alpha-2
  @Column({ length: 2 })
  country: string;

  @Column({ name: 'country_name', length: 120 })
  countryName: string;

  @Column({ length: 120, default: '' })
  admin1: string;

  @Column({ name: 'admin1_name', length: 120, default: '' })
  admin1Name: string;

  @Column({ length: 120, default: '' })
  city: string;

  @Column({ type: 'double precision' })
  lat: number;

  @Column({ type: 'double precision' })
  lng: number;

  @Column({ type: 'varchar', length: 120, nullable: true })
  title: string | null;

  @Column({ type: 'text', nullable: true })
  text: string | null;

  @Column({ type: 'jsonb', nullable: true })
  music: NosMusic;

  @Column({ name: 'cover_photo_id', type: 'uuid', nullable: true })
  coverPhotoId: string | null;

  // fotos do lugar, na ordem
  @Column({ name: 'photo_ids', type: 'uuid', array: true, default: () => "'{}'" })
  photoIds: string[];

  @Column({ name: 'created_by', length: 10 })
  createdBy: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @Index()
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
