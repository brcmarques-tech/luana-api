import { Column, Entity, Index, PrimaryColumn, UpdateDateColumn } from 'typeorm';

export type ShelfStatus = 'quero' | 'lendo' | 'lido' | 'abandonei';
export const SHELF_STATUSES: ShelfStatus[] = ['quero', 'lendo', 'lido', 'abandonei'];

// estante de UMA pessoa para UM livro
@Entity('book_entries')
@Index(['user', 'status'])
export class BookEntry {
  @PrimaryColumn({ name: 'book_id', type: 'uuid' })
  bookId: string;

  // 'bruno' | 'luana'
  @PrimaryColumn({ length: 10 })
  user: string;

  @Column({ length: 12, default: 'quero' })
  status: ShelfStatus;

  @Column({ name: 'current_page', type: 'int', default: 0 })
  currentPage: number;

  @Column({ name: 'started_at', type: 'timestamptz', nullable: true })
  startedAt: Date | null;

  @Index()
  @Column({ name: 'finished_at', type: 'timestamptz', nullable: true })
  finishedAt: Date | null;

  // 0.5 a 5, passo 0.5
  @Column({ type: 'real', nullable: true })
  rating: number | null;

  @Column({ type: 'text', nullable: true })
  review: string | null;

  @Column({ default: false })
  favorite: boolean;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
