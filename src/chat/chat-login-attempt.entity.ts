import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

// cada código errado vira uma linha: a trava por conta sobrevive a deploy/restart
@Entity('chat_login_attempts')
@Index(['user', 'createdAt'])
export class ChatLoginAttempt {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ length: 10 })
  user: string;

  @Column({ type: 'varchar', length: 64, nullable: true })
  ip: string | null;

  // hora da app (não a do banco): a conta da trava usa o mesmo relógio
  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
