import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

// catálogo compartilhado: um livro só, mesmo que os dois leiam
@Entity('books')
export class Book {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ length: 300 })
  title: string;

  @Column({ type: 'varchar', length: 300, nullable: true })
  subtitle: string | null;

  @Column({ type: 'text', array: true, default: () => "'{}'" })
  authors: string[];

  @Column({ name: 'cover_url', type: 'varchar', length: 500, nullable: true })
  coverUrl: string | null;

  @Column({ type: 'int', nullable: true })
  pages: number | null;

  // ===== chaves de deduplicação =====

  @Index({ unique: true, where: 'isbn13 IS NOT NULL' })
  @Column({ type: 'varchar', length: 13, nullable: true })
  isbn13: string | null;

  @Index({ unique: true, where: 'open_library_key IS NOT NULL' })
  @Column({ name: 'open_library_key', type: 'varchar', length: 40, nullable: true })
  openLibraryKey: string | null;

  @Index({ unique: true, where: 'google_id IS NOT NULL' })
  @Column({ name: 'google_id', type: 'varchar', length: 40, nullable: true })
  googleId: string | null;

  // título + sobrenome do 1º autor, sem acento e minúsculo (junta edições diferentes)
  @Index()
  @Column({ name: 'match_key', type: 'varchar', length: 340 })
  matchKey: string;

  // ===== resto =====

  @Column({ type: 'varchar', length: 200, nullable: true })
  publisher: string | null;

  @Column({ type: 'int', nullable: true })
  year: number | null;

  @Column({ type: 'text', nullable: true })
  description: string | null;

  @Column({ type: 'varchar', length: 10, nullable: true })
  language: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
