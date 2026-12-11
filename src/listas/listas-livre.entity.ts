import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

// "Nossas listas" · lista livre (mercado, coisas para a casa…), compartilhada
@Entity('listas_livres')
export class ListaLivre {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'client_id', length: 80, unique: true })
  clientId: string;

  @Column({ length: 120 })
  titulo: string;

  @Column({ type: 'varchar', length: 16, nullable: true })
  emoji: string | null;

  @Column({ name: 'created_by', length: 10 })
  createdBy: string;

  @Index()
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}

// item marcável de uma lista livre
@Entity('listas_itens')
@Index(['listaId', 'createdAt'])
export class ListaItem {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'client_id', length: 80, unique: true })
  clientId: string;

  @Column({ name: 'lista_id', type: 'uuid' })
  listaId: string;

  @Column({ length: 200 })
  texto: string;

  @Column({ default: false })
  feito: boolean;

  @Column({ name: 'feito_por', type: 'varchar', length: 10, nullable: true })
  feitoPor: string | null;

  @Column({ name: 'feito_em', type: 'timestamptz', nullable: true })
  feitoEm: Date | null;

  @Column({ name: 'created_by', length: 10 })
  createdBy: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
