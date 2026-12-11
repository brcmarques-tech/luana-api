import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

// foto da cápsula: arquivo próprio (nos/<quem>/cap_<id>.jpg|webp), FORA do álbum "Nossas fotos"
// — se fosse foto permanente comum, aparecia no álbum antes da data e estragava a surpresa
export type CapsulaFoto = { key: string; width: number; height: number; thumb: string | null };

// cápsula do tempo: o conteúdo só sai do servidor a partir do dia `abreEm` (horário de Brasília)
@Entity('nos_capsulas')
export class NosCapsula {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  // id gerado no celular: reenvio não duplica
  @Column({ name: 'client_id', length: 80, unique: true })
  clientId: string;

  @Column({ name: 'created_by', length: 10 })
  createdBy: string;

  // 'nos' (os dois) | 'bruno' | 'luana' (para o outro)
  @Column({ length: 10 })
  para: string;

  @Column({ type: 'varchar', length: 120, nullable: true })
  titulo: string | null;

  @Column({ type: 'text', nullable: true })
  texto: string | null;

  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  fotos: CapsulaFoto[];

  // 'YYYY-MM-DD' (dia de Brasília em que abre)
  @Index()
  @Column({ name: 'abre_em', type: 'date' })
  abreEm: string;

  // push "abriu hoje" já saiu (o cron marca antes de mandar: nunca duas vezes)
  @Column({ name: 'notified_at', type: 'timestamptz', nullable: true })
  notifiedAt: Date | null;

  // quando cada um viu a animação de abrir: { luana: ISO }
  @Column({ name: 'aberta_por', type: 'jsonb', default: () => "'{}'::jsonb" })
  abertaPor: Record<string, string>;

  @Index()
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
