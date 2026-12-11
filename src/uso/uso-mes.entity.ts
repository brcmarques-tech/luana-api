import { Column, Entity, PrimaryColumn } from 'typeorm';

// uma linha por mês: operações do R2 contadas pelo próprio servidor (estimativa)
// e o dia do último alerta de espaço mandado ao Bruno
@Entity('uso_mes')
export class UsoMes {
  // 'YYYY-MM' (fuso de São Paulo)
  @PrimaryColumn({ type: 'varchar', length: 7 })
  mes: string;

  // escrita/listagem (PUT assinado, ListObjectsV2)
  @Column({ name: 'classe_a', type: 'bigint', default: 0 })
  classeA: string;

  // leitura (GET assinado, HEAD)
  @Column({ name: 'classe_b', type: 'bigint', default: 0 })
  classeB: string;

  // 'YYYY-MM-DD' do último push de "espaço quase no limite"
  @Column({ name: 'alerta_em', type: 'varchar', length: 10, nullable: true })
  alertaEm: string | null;
}
