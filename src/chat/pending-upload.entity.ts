import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

// todo link de envio pedido (chat/, avatar/, books/): conta pro teto de espaço e,
// se ninguém usar a key em 2 h, a limpeza apaga o arquivo do storage
@Entity('pending_uploads')
@Index(['user', 'createdAt'])
export class PendingUpload {
  @PrimaryColumn({ type: 'varchar', length: 120 })
  key: string;

  @Column({ length: 10 })
  user: string;

  @Column({ type: 'bigint', transformer: { to: (v: number) => v, from: (v: string) => Number(v) } })
  size: number;

  @Index()
  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  // mensagem/nota/avatar usou a key
  @Column({ name: 'confirmed_at', type: 'timestamptz', nullable: true })
  confirmedAt: Date | null;

  // não foi usada e a limpeza apagou o arquivo
  @Column({ name: 'cleaned_at', type: 'timestamptz', nullable: true })
  cleanedAt: Date | null;
}
