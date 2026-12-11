import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export const ANOTACAO_TIPOS = ['lembranca', 'engracado', 'morte', 'conquista', 'livre'] as const;
export type AnotacaoTipo = (typeof ANOTACAO_TIPOS)[number];

// anotação de um jogo: lembrança, momento engraçado, como a gente morreu, conquista nossa ou livre
@Entity('jogamos_anotacoes')
@Index(['jogoId', 'createdAt'])
export class JogamosAnotacao {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'client_id', length: 80, unique: true })
  clientId: string;

  @Column({ name: 'jogo_id', type: 'uuid' })
  jogoId: string;

  @Column({ length: 10 })
  tipo: AnotacaoTipo;

  @Column({ type: 'text' })
  texto: string;

  @Column({ name: 'foto_id', type: 'uuid', nullable: true })
  fotoId: string | null;

  @Column({ length: 10 })
  autor: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
