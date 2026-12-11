import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

// diário do push "Neste dia": uma linha por pessoa por dia (a chave primária garante no máximo 1 push/dia)
@Entity('nos_lembranca_push')
export class NosLembrancaPush {
  @PrimaryColumn({ length: 10 })
  user: string;

  @PrimaryColumn({ type: 'date' })
  dia: string;

  // false = não havia lembrança nesse dia (a linha existe só para não recalcular)
  @Column({ default: false })
  enviado: boolean;

  @Column({ type: 'varchar', length: 300, nullable: true })
  texto: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
