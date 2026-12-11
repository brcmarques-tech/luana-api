import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export const LETTER_WHEN = ['triste', 'saudade', 'brigamos', 'feliz', 'nao-dormir', 'aniversario', 'outro'] as const;
export type LetterWhen = (typeof LETTER_WHEN)[number];

// carta "abra quando…": o texto só chega ao destinatário depois de aberta
@Entity('nos_letters')
@Index(['toUser', 'createdAt'])
@Index(['fromUser', 'createdAt'])
@Index(['opensAt'])
export class NosLetter {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'client_id', length: 80, unique: true })
  clientId: string;

  @Column({ name: 'from_user', length: 10 })
  fromUser: string;

  @Column({ name: 'to_user', length: 10 })
  toUser: string;

  @Column({ name: 'when_kind', length: 20 })
  when: LetterWhen;

  @Column({ name: 'when_text', type: 'varchar', length: 120, nullable: true })
  whenText: string | null;

  @Column({ length: 120 })
  title: string;

  @Column({ type: 'text' })
  text: string;

  // "só pode abrir a partir de…" (hora do servidor); null = abre quando quiser
  @Column({ name: 'abre_em', type: 'timestamptz', nullable: true })
  opensAt: Date | null;

  // quando o push "pode ser aberta agora" saiu (trava para nunca repetir)
  @Column({ name: 'aviso_abre_em', type: 'timestamptz', nullable: true })
  opensNotifiedAt: Date | null;

  @Column({ name: 'opened_at', type: 'timestamptz', nullable: true })
  openedAt: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
