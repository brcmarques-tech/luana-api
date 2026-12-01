import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type MessageType = 'text' | 'image' | 'video' | 'audio' | 'location';

@Entity('chat_messages')
export class Message {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  // id gerado no celular: reenvio depois de queda de rede não duplica a mensagem
  @Column({ name: 'client_id', unique: true })
  clientId: string;

  // 'bruno' | 'luana'
  @Column({ length: 10 })
  author: string;

  @Column({ length: 10, default: 'text' })
  type: MessageType;

  @Column({ type: 'text', nullable: true })
  text: string | null;

  @Column({ name: 'reply_to_id', type: 'uuid', nullable: true })
  replyToId: string | null;

  // ===== mídia (some do servidor em 7 dias; a miniatura fica pra sempre) =====

  // uma key = uma mensagem (nada de reaproveitar o arquivo de outra)
  @Index({ unique: true, where: 'media_key IS NOT NULL' })
  @Column({ name: 'media_key', type: 'varchar', nullable: true })
  mediaKey: string | null;

  @Column({ name: 'media_mime', type: 'varchar', nullable: true })
  mediaMime: string | null;

  @Column({ name: 'media_size', type: 'int', nullable: true })
  mediaSize: number | null;

  @Column({ name: 'media_width', type: 'int', nullable: true })
  mediaWidth: number | null;

  @Column({ name: 'media_height', type: 'int', nullable: true })
  mediaHeight: number | null;

  @Column({ name: 'media_duration', type: 'float', nullable: true })
  mediaDuration: number | null;

  // data URL minúscula e borrada, mostrada depois que a mídia expira
  @Column({ name: 'media_thumb', type: 'text', nullable: true })
  mediaThumb: string | null;

  @Column({ name: 'media_expires_at', type: 'timestamptz', nullable: true })
  mediaExpiresAt: Date | null;

  @Column({ name: 'media_expired', default: false })
  mediaExpired: boolean;

  // ===== localização =====

  @Column({ type: 'double precision', nullable: true })
  lat: number | null;

  @Column({ type: 'double precision', nullable: true })
  lng: number | null;

  // ===== reações: { luana: '❤️' } =====

  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  reactions: Record<string, string>;

  // ===== status =====

  @Index()
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @Column({ name: 'delivered_at', type: 'timestamptz', nullable: true })
  deliveredAt: Date | null;

  @Column({ name: 'read_at', type: 'timestamptz', nullable: true })
  readAt: Date | null;

  @Column({ name: 'deleted_at', type: 'timestamptz', nullable: true })
  deletedAt: Date | null;
}
