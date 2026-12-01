import { Column, Entity, PrimaryColumn } from 'typeorm';

// meta de livros lidos no ano, por pessoa
@Entity('book_goals')
export class BookGoal {
  @PrimaryColumn({ length: 10 })
  user: string;

  @PrimaryColumn({ type: 'int' })
  year: number;

  @Column({ type: 'int' })
  target: number;
}
