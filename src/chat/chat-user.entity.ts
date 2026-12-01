import { Column, Entity, PrimaryColumn } from 'typeorm';

// só existem dois: 'bruno' e 'luana'
@Entity('chat_users')
export class ChatUser {
  @PrimaryColumn({ length: 10 })
  id: string;

  @Column({ length: 40 })
  name: string;

  @Column({ name: 'last_seen_at', type: 'timestamptz', nullable: true })
  lastSeenAt: Date | null;

  // ===== última localização ao vivo =====

  @Column({ name: 'last_lat', type: 'double precision', nullable: true })
  lastLat: number | null;

  @Column({ name: 'last_lng', type: 'double precision', nullable: true })
  lastLng: number | null;

  @Column({ name: 'last_accuracy', type: 'double precision', nullable: true })
  lastAccuracy: number | null;

  @Column({ name: 'last_loc_at', type: 'timestamptz', nullable: true })
  lastLocAt: Date | null;

  // ===== foto de perfil (fica no storage em avatar/, não expira) =====

  @Column({ name: 'avatar_key', type: 'varchar', nullable: true })
  avatarKey: string | null;

  @Column({ name: 'avatar_at', type: 'timestamptz', nullable: true })
  avatarAt: Date | null;
}
