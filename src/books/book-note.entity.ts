import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

// ficou / personagem / conversa: anotações de memória de um livro já lido
export type NoteKind = 'nota' | 'citacao' | 'destaque' | 'pergunta' | 'ficou' | 'personagem' | 'conversa';
export const NOTE_KINDS: NoteKind[] = ['nota', 'citacao', 'destaque', 'pergunta', 'ficou', 'personagem', 'conversa'];

@Entity('book_notes')
@Index(['bookId', 'createdAt'])
@Index(['user', 'createdAt'])
export class BookNote {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  // id gerado no celular: reenvio depois de queda de rede não duplica a nota
  @Column({ name: 'client_id', length: 80, unique: true })
  clientId: string;

  @Column({ name: 'book_id', type: 'uuid' })
  bookId: string;

  @Column({ length: 10 })
  user: string;

  @Column({ type: 'int', nullable: true })
  page: number | null;

  @Column({ length: 10, default: 'nota' })
  kind: NoteKind;

  @Column({ type: 'text' })
  text: string;

  @Column({ default: false })
  spoiler: boolean;

  // foto do trecho: books/<autor>/<id>.jpg (fica para sempre)
  @Index({ unique: true, where: 'photo_key IS NOT NULL' })
  @Column({ name: 'photo_key', type: 'varchar', nullable: true })
  photoKey: string | null;

  // { luana: '❤️' }
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  reactions: Record<string, string>;

  // feed dos dois ordena só por aqui
  @Index()
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
