import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

// foto permanente do casal: nos/<quem enviou>/<id>.jpg|webp (fora da regra de 7 dias do chat)
// lugares, momentos e sonhos guardam só a lista de ids (photo_ids), na ordem
@Entity('nos_photos')
@Index(['createdAt', 'id'])
export class NosPhoto {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ length: 120, unique: true })
  key: string;

  @Column({ name: 'created_by', length: 10 })
  createdBy: string;

  @Column({ type: 'int' })
  width: number;

  @Column({ type: 'int' })
  height: number;

  @Column({ type: 'bigint', transformer: { to: (v: number) => v, from: (v: string) => Number(v) } })
  size: number;

  // versão média (~400 px) gerada no CELULAR e enviada num 2º PUT (sem sharp no servidor): GET ?w=400
  @Column({ name: 'medium_key', type: 'varchar', length: 120, nullable: true, unique: true })
  mediumKey: string | null;

  @Column({ name: 'medium_size', type: 'int', nullable: true })
  mediumSize: number | null;

  // miniatura em data URL (≤ 12 KB): a lista aparece sem baixar a foto
  @Column({ type: 'text', nullable: true })
  thumb: string | null;

  @Column({ name: 'taken_at', type: 'timestamptz', nullable: true })
  takenAt: Date | null;

  // álbum ordena por aqui (mais novas primeiro)
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
