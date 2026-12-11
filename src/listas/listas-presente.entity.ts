import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export const OCASIOES = ['aniversario', 'natal', 'namoro', 'sem-motivo'] as const;

// "Nossas listas" · ideia de presente SECRETA: só o dono (quem vai dar) vê. Toda consulta filtra por dono.
@Entity('listas_presentes')
@Index(['dono', 'createdAt'])
export class ListaPresente {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'client_id', length: 80, unique: true })
  clientId: string;

  // quem vai dar ('bruno' | 'luana'); o presente é para o outro
  @Column({ length: 10 })
  dono: string;

  @Column({ length: 120 })
  titulo: string;

  // preço aproximado em centavos
  @Column({ type: 'integer', nullable: true })
  preco: number | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  link: string | null;

  @Column({ length: 12, default: 'sem-motivo' })
  ocasiao: string;

  @Column({ type: 'text', nullable: true })
  texto: string | null;

  @Column({ default: false })
  dado: boolean;

  @Column({ name: 'dado_em', type: 'varchar', length: 10, nullable: true })
  dadoEm: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
