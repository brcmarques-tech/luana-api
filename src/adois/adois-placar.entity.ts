import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

// placar histórico dos "Jogos a dois": uma linha por jogo (velha | provavel | isso | desenho)
//  velha:    bruno/luana = vitórias, empates = deu velha, partidas = jogos terminados
//  provavel: partidas = frases reveladas, juntos = vezes que concordaram,
//            bruno/luana = vezes que os dois apontaram aquela pessoa
//  isso:     bruno/luana = palpites certos sobre o outro, partidas = pares revelados, juntos = escolheram igual
//  desenho:  bruno/luana = pontos, partidas = rodadas, juntos = rodadas adivinhadas
@Entity('adois_placar')
export class AdoisPlacar {
  @PrimaryColumn({ type: 'varchar', length: 16 })
  jogo: string;

  @Column({ type: 'int', default: 0 })
  bruno: number;

  @Column({ type: 'int', default: 0 })
  luana: number;

  @Column({ type: 'int', default: 0 })
  empates: number;

  @Column({ type: 'int', default: 0 })
  partidas: number;

  @Column({ type: 'int', default: 0 })
  juntos: number;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
