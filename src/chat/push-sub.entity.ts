import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';

// inscrição de Web Push de um aparelho (um usuário pode ter vários)
@Entity('chat_push_subs')
export class PushSub {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'text', unique: true })
  endpoint: string;

  // 'bruno' | 'luana'
  @Column({ length: 10 })
  user: string;

  // { p256dh, auth }
  @Column({ type: 'jsonb' })
  keys: { p256dh: string; auth: string };

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
