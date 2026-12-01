import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

// tempo de chamada atendida por mês (teto de custo do TURN)
@Entity('call_usage')
export class CallUsage {
  // 'AAAA-MM' (UTC)
  @PrimaryColumn({ length: 7 })
  month: string;

  @Column({ type: 'integer', default: 0 })
  seconds: number;

  @Column({ type: 'integer', default: 0 })
  calls: number;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
