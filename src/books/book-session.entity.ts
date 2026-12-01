import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

// sessão de leitura cronometrada
@Entity('book_sessions')
@Index(['bookId', 'startedAt'])
@Index(['user', 'startedAt'])
export class BookSession {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'book_id', type: 'uuid' })
  bookId: string;

  @Column({ length: 10 })
  user: string;

  @Column({ name: 'started_at', type: 'timestamptz' })
  startedAt: Date;

  @Column({ name: 'ended_at', type: 'timestamptz' })
  endedAt: Date;

  @Column({ type: 'int' })
  minutes: number;

  @Column({ name: 'from_page', type: 'int', nullable: true })
  fromPage: number | null;

  @Column({ name: 'to_page', type: 'int', nullable: true })
  toPage: number | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
