import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

// um aparelho logado: o token só existe no celular, aqui fica o sha256 dele
@Entity('chat_devices')
export class ChatDevice {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  // 'bruno' | 'luana'
  @Index()
  @Column({ length: 10 })
  user: string;

  @Column({ name: 'token_hash', length: 64, unique: true })
  tokenHash: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @Column({ name: 'last_used_at', type: 'timestamptz', nullable: true })
  lastUsedAt: Date | null;

  // só pra lista de aparelhos ("Chrome no Android"...)
  @Column({ name: 'user_agent', type: 'varchar', length: 160, nullable: true })
  userAgent: string | null;
}
