/*
 * "Jogos a dois" — estado da sala e regras dos 4 jogos, em memória (instância única).
 * Só o placar histórico vai pro Postgres (tabela adois_placar, incremento atômico).
 *
 * A sala é uma só (o casal): um convite pendente + no máximo uma partida.
 * A partida sobrevive a quedas de conexão: quem volta recebe o estado inteiro de novo
 * (com os traços do desenho). O relógio do desenho pausa enquanto um dos dois está fora.
 *
 * Anti-trapaça: escolhas secretas e a palavra do desenho só saem do servidor na hora certa
 * (estadoPara(user) monta uma visão por pessoa); jogada fora da vez é recusada.
 */
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { randomInt, randomUUID } from 'crypto';
import { ChatUserId, otherUser } from '../chat/chat-auth';
import { semNulo } from '../chat/texto';
import { AdoisPlacar } from './adois-placar.entity';
import { AdoisItem, TIPOS_ITEM, TipoItem } from './adois-item.entity';
import { FRASES_PROVAVEL, PALAVRAS_DESENHO, PARES_ISSO } from './adois-bancos';

type U = ChatUserId;
export const USUARIOS: U[] = ['bruno', 'luana'];

export const JOGOS = ['velha', 'provavel', 'isso', 'desenho'] as const;
export type Jogo = (typeof JOGOS)[number];
export const NOMES_JOGO: Record<Jogo, string> = {
  velha: 'Jogo da velha',
  provavel: 'Quem é mais provável…',
  isso: 'Isso ou aquilo',
  desenho: 'Desenha e adivinha',
};
export const ehJogo = (j: unknown): j is Jogo => typeof j === 'string' && (JOGOS as readonly string[]).includes(j);

export const RODADAS_PERGUNTA = 8;
export const RODADAS_DESENHO = 4;
export const TEMPO_DESENHO_MS = () => Number(process.env.ADOIS_TEMPO_DESENHO_MS) || 60_000;
const CONVITE_VALE_MS = 10 * 60_000;
const ABANDONO_MS = 6 * 3600_000;

// paleta do desenho (o celular só pode mandar estas) e espessuras 1..4
export const CORES_DESENHO = ['#2a1448', '#ff5e8a', '#ffd93d', '#3ecf8e', '#4aa8ff', '#9b5de5', '#ff8c42', '#8b5a2b', 'borracha'];
const MAX_PTS_PEDACO = 400; // números (x,y,x,y…) por pedaço de traço
const MAX_PTS_RODADA = 40_000;
const MAX_TRACOS = 800;

const LINHAS = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
];

export class ErroJogo extends Error {}
const falha = (msg: string): never => {
  throw new ErroJogo(msg);
};

// sem acento, minúsculo, só letras e números (palpite "Pão-de-queijo" = "pao de queijo")
export const normalizar = (s: string) =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

const distancia = (a: string, b: string) => {
  if (Math.abs(a.length - b.length) > 1) return 2;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
};

type Placar = { bruno: number; luana: number; empates: number; partidas: number; juntos: number };
const placarZero = (): Placar => ({ bruno: 0, luana: 0, empates: 0, partidas: 0, juntos: 0 });

interface Velha {
  tab: (U | null)[];
  vez: U;
  primeiro: U;
  fim: null | { vencedor: U | null; linha: number[] | null };
}

// uma frase / par / palavra sorteada (do banco ou escrita por um dos dois)
export interface Conteudo {
  chave: string; // 'b:<i>' banco · 'c:<id>' nossa
  texto?: string;
  par?: [string, string];
  palavra?: string;
  por: U | null; // quem escreveu (null = banco)
}

interface Pergunta {
  deck: Conteudo[];
  i: number;
  escolhas: Partial<Record<U, any>>;
  revelado: boolean;
  hist: any[];
  fim: boolean;
}

interface Traco {
  id: string;
  cor: string;
  larg: number;
  pts: number[];
}

interface Desenho {
  rodada: number;
  primeiro: U;
  desenhista: U;
  palavra: string;
  por: U | null;
  fimEm: number | null; // relógio correndo
  resto: number | null; // pausado: quanto falta
  tracos: Traco[];
  nPts: number;
  palpites: { de: U; texto: string; certo: boolean; quase: boolean; em: number }[];
  acabou: null | { acertou: U | null; pontos: Partial<Record<U, number>>; palavra: string };
  hist: { desenhista: U; palavra: string; acertou: U | null }[];
  usadas: string[];
  fim: boolean;
}

interface Partida {
  id: string;
  jogo: Jogo;
  desde: number;
  sessao: Placar; // placar desta partida
  velha?: Velha;
  pergunta?: Pergunta;
  desenho?: Desenho;
}

interface Convite {
  de: U;
  jogo: Jogo;
  em: number;
}

@Injectable()
export class AdoisService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Adois');

  // avisos para o gateway
  onMudou: () => void = () => {};
  onPlacar: (jogo: Jogo, user: U) => void = () => {};

  private convite: Convite | null = null;
  private partida: Partida | null = null;
  private readonly presentes = new Map<U, Set<string>>();
  private ausenteDesde = Date.now();
  private timer: NodeJS.Timeout | null = null;
  private faxina: NodeJS.Timeout | null = null;

  // quem começou a última velha / o último desenho (alterna)
  private ultimoPrimeiro: Partial<Record<Jogo, U>> = {};
  // índices usados há pouco (não repete frase/par/palavra tão cedo)
  private recentes: Record<TipoItem, string[]> = { provavel: [], isso: [], desenho: [] };
  // as frases/pares/palavras do casal (poucas: ficam todas em memória)
  private itens: AdoisItem[] = [];

  private readonly placar = new Map<Jogo, Placar>(JOGOS.map((j) => [j, placarZero()]));
  private carregado = false;
  private linhasCriadas = false;
  private fila: Promise<unknown> = Promise.resolve();

  constructor(
    @InjectRepository(AdoisPlacar) private readonly repo: Repository<AdoisPlacar>,
    @InjectRepository(AdoisItem) private readonly itensRepo: Repository<AdoisItem>,
  ) {}

  onModuleInit() {
    void this.carregar();
    this.faxina = setInterval(() => this.varrer(), 10 * 60_000);
    this.faxina.unref();
  }

  onModuleDestroy() {
    if (this.faxina) clearInterval(this.faxina);
    if (this.timer) clearTimeout(this.timer);
  }

  // ===== placar (Postgres) =====
  private async carregar(tentativa = 0) {
    try {
      await this.garantirLinhas();
      const linhas = await this.repo.find();
      this.itens = await this.itensRepo.find({ order: { createdAt: 'ASC' }, take: 3000 });
      for (const l of linhas) {
        if (ehJogo(l.jogo)) {
          this.placar.set(l.jogo, { bruno: l.bruno, luana: l.luana, empates: l.empates, partidas: l.partidas, juntos: l.juntos });
        }
      }
      this.carregado = true;
      this.onMudou();
    } catch (e) {
      this.log.warn(`placar não carregou (${(e as Error).message}); tento de novo em 30 s`);
      if (tentativa < 20) setTimeout(() => void this.carregar(tentativa + 1), 30_000).unref();
    }
  }

  private async garantirLinhas() {
    if (this.linhasCriadas) return;
    await this.repo
      .createQueryBuilder()
      .insert()
      .into(AdoisPlacar)
      .values(JOGOS.map((jogo) => ({ jogo })))
      .orIgnore()
      .execute();
    this.linhasCriadas = true;
  }

  private somar(jogo: Jogo, d: Partial<Placar>, quem: U) {
    const p = this.placar.get(jogo);
    const set: Record<string, () => string> = {};
    for (const k of ['bruno', 'luana', 'empates', 'partidas', 'juntos'] as const) {
      const n = Math.round(d[k] ?? 0);
      if (!n) continue;
      p[k] += n;
      set[k] = () => `"${k}" + ${n}`;
    }
    if (!Object.keys(set).length) return;
    this.fila = this.fila
      .then(async () => {
        await this.garantirLinhas();
        await this.repo.createQueryBuilder().update(AdoisPlacar).set(set as any).where('jogo = :jogo', { jogo }).execute();
        this.onPlacar(jogo, quem);
      })
      .catch((e) => this.log.warn(`placar não gravou: ${(e as Error).message}`));
  }

  placarTodo() {
    return Object.fromEntries(JOGOS.map((j) => [j, { ...this.placar.get(j) }])) as Record<Jogo, Placar>;
  }

  // ===== presença =====
  presente(u: U) {
    return (this.presentes.get(u)?.size ?? 0) > 0;
  }

  /** devolve true se a presença dessa pessoa mudou */
  entrou(u: U, socketId: string) {
    const antes = this.presente(u);
    if (!this.presentes.has(u)) this.presentes.set(u, new Set());
    this.presentes.get(u).add(socketId);
    this.ajustarRelogio();
    return !antes;
  }

  saiu(u: U, socketId: string) {
    const set = this.presentes.get(u);
    set?.delete(socketId);
    const mudou = !this.presente(u);
    if (mudou) {
      if (!USUARIOS.some((x) => this.presente(x))) this.ausenteDesde = Date.now();
      this.ajustarRelogio();
    }
    return mudou;
  }

  private varrer() {
    if (this.convite && Date.now() - this.convite.em > CONVITE_VALE_MS) this.convite = null;
    if (this.partida && !USUARIOS.some((x) => this.presente(x)) && Date.now() - this.ausenteDesde > ABANDONO_MS) {
      this.partida = null;
      this.pararRelogio();
    }
  }

  // ===== convite =====
  /** devolve se precisa avisar o outro por push (ele não está na página) */
  convidar(u: U, jogo: Jogo) {
    if (!ehJogo(jogo)) falha('jogo inválido');
    this.varrer();
    // os dois chamaram o mesmo jogo ao mesmo tempo: já começa
    if (this.convite && this.convite.de !== u && this.convite.jogo === jogo) {
      this.convite = null;
      this.novaPartida(jogo);
      return { comecou: true, push: false };
    }
    this.convite = { de: u, jogo, em: Date.now() };
    return { comecou: false, push: !this.presente(otherUser(u)) };
  }

  responder(u: U, aceitar: boolean) {
    this.varrer();
    const c = this.convite;
    if (!c || c.de === u) falha('o convite não está mais valendo');
    this.convite = null;
    if (aceitar) this.novaPartida(c.jogo);
    return { de: c.de, jogo: c.jogo };
  }

  cancelar(u: U) {
    if (this.convite?.de === u) this.convite = null;
  }

  encerrar() {
    this.partida = null;
    this.pararRelogio();
  }

  // ===== partidas =====
  private pool(tipo: TipoItem): Conteudo[] {
    const banco: Conteudo[] =
      tipo === 'provavel'
        ? FRASES_PROVAVEL.map((texto, i) => ({ chave: 'b:' + i, texto, por: null }))
        : tipo === 'isso'
          ? PARES_ISSO.map((par, i) => ({ chave: 'b:' + i, par, por: null }))
          : PALAVRAS_DESENHO.map((palavra, i) => ({ chave: 'b:' + i, palavra, por: null }));
    const nossos: Conteudo[] = this.itens
      .filter((x) => x.tipo === tipo)
      .map((x) => {
        const c: Conteudo = { chave: 'c:' + x.id, por: x.createdBy as U };
        if (tipo === 'provavel') c.texto = x.texto;
        else if (tipo === 'isso') c.par = [x.texto, x.b ?? ''];
        else c.palavra = x.texto;
        return c;
      });
    return [...nossos, ...banco];
  }

  // sorteia n sem repetir o que saiu há pouco; as do casal têm vez garantida (até 40% da partida)
  private sortear(tipo: TipoItem, n: number, evitar: string[] = []) {
    const rec = this.recentes[tipo];
    const todos = this.pool(tipo).filter((c) => !evitar.includes(c.chave));
    const fora = new Set(rec);
    let livres = todos.filter((c) => !fora.has(c.chave));
    if (livres.length < n) livres = todos;
    const tira = (lista: Conteudo[]) => lista.splice(randomInt(lista.length), 1)[0];
    const out: Conteudo[] = [];
    const nossos = livres.filter((c) => c.por);
    const cota = Math.min(nossos.length, Math.ceil(n * 0.4));
    while (out.length < cota) out.push(tira(nossos));
    const resto = livres.filter((c) => !out.includes(c));
    while (out.length < n && resto.length) out.push(tira(resto));
    // embaralha (as nossas não ficam sempre no começo)
    for (let i = out.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [out[i], out[j]] = [out[j], out[i]];
    }
    rec.push(...out.map((c) => c.chave));
    const teto = Math.floor(todos.length * 0.6);
    if (rec.length > teto) rec.splice(0, rec.length - teto);
    return out;
  }

  private quemComeca(jogo: Jogo): U {
    const ult = this.ultimoPrimeiro[jogo];
    const p = ult ? otherUser(ult) : USUARIOS[randomInt(2)];
    this.ultimoPrimeiro[jogo] = p;
    return p;
  }

  private novaPartida(jogo: Jogo) {
    this.pararRelogio();
    const p: Partida = { id: randomUUID(), jogo, desde: Date.now(), sessao: placarZero() };
    if (jogo === 'velha') {
      const primeiro = this.quemComeca('velha');
      p.velha = { tab: Array(9).fill(null), vez: primeiro, primeiro, fim: null };
    } else if (jogo === 'provavel' || jogo === 'isso') {
      p.pergunta = { deck: this.sortear(jogo, RODADAS_PERGUNTA), i: 0, escolhas: {}, revelado: false, hist: [], fim: false };
    } else {
      const primeiro = this.quemComeca('desenho');
      p.desenho = {
        rodada: -1, primeiro, desenhista: primeiro, palavra: '', por: null, fimEm: null, resto: null,
        tracos: [], nPts: 0, palpites: [], acabou: null, hist: [], usadas: [], fim: false,
      };
    }
    this.partida = p;
    if (p.desenho) this.comecarRodada();
  }

  private exigir(jogo: Jogo | Jogo[]) {
    const p = this.partida;
    const ok = p && (Array.isArray(jogo) ? jogo.includes(p.jogo) : p.jogo === jogo);
    if (!ok) falha('essa partida já acabou');
    return p;
  }

  /** começa outra partida do mesmo jogo (revanche / jogar de novo). Idempotente pelo id da partida. */
  deNovo(u: U, id: string) {
    const p = this.partida;
    if (!p || p.id !== id) return; // o outro já apertou
    const acabou = p.velha?.fim || p.pergunta?.fim || p.desenho?.fim;
    if (!acabou) falha('termine esta partida primeiro');
    this.novaPartida(p.jogo);
  }

  // ----- jogo da velha -----
  jogada(u: U, casa: unknown) {
    const v = this.exigir('velha').velha;
    if (v.fim) falha('essa partida já acabou');
    if (v.vez !== u) falha('não é a sua vez');
    if (typeof casa !== 'number' || !Number.isInteger(casa) || casa < 0 || casa > 8) falha('casa inválida');
    if (v.tab[casa as number]) falha('casa ocupada');
    v.tab[casa as number] = u;
    const linha = LINHAS.find((l) => l.every((i) => v.tab[i] === u));
    if (linha) {
      v.fim = { vencedor: u, linha };
      this.partida.sessao[u] += 1;
      this.somar('velha', { [u]: 1, partidas: 1 }, u);
    } else if (v.tab.every(Boolean)) {
      v.fim = { vencedor: null, linha: null };
      this.partida.sessao.empates += 1;
      this.somar('velha', { empates: 1, partidas: 1 }, u);
    } else {
      v.vez = otherUser(u);
    }
  }

  // ----- quem é mais provável / isso ou aquilo -----
  escolher(u: U, valor: any) {
    const p = this.exigir(['provavel', 'isso']);
    const q = p.pergunta;
    if (q.fim || q.revelado) falha('essa rodada já foi revelada');
    if (p.jogo === 'provavel') {
      if (valor !== 'bruno' && valor !== 'luana') falha('escolha inválida');
      q.escolhas[u] = valor;
    } else {
      const meu = valor?.meu;
      const palpite = valor?.palpite;
      if ((meu !== 0 && meu !== 1) || (palpite !== 0 && palpite !== 1)) falha('escolha inválida');
      q.escolhas[u] = { meu, palpite };
    }
    if (USUARIOS.every((x) => q.escolhas[x] !== undefined)) this.revelar(p, u);
  }

  private revelar(p: Partida, u: U) {
    const q = p.pergunta;
    q.revelado = true;
    const e = q.escolhas;
    if (p.jogo === 'provavel') {
      const juntos = e.bruno === e.luana;
      q.hist.push({ texto: q.deck[q.i].texto, por: q.deck[q.i].por, escolhas: { ...e }, juntos });
      if (juntos) {
        p.sessao.juntos += 1;
        p.sessao[e.bruno as U] += 1;
      }
      this.somar('provavel', juntos ? { partidas: 1, juntos: 1, [e.bruno]: 1 } : { partidas: 1 }, u);
    } else {
      const acertos = { bruno: e.bruno.palpite === e.luana.meu, luana: e.luana.palpite === e.bruno.meu };
      const iguais = e.bruno.meu === e.luana.meu;
      q.hist.push({ par: q.deck[q.i].par, por: q.deck[q.i].por, escolhas: { bruno: { ...e.bruno }, luana: { ...e.luana } }, acertos, iguais });
      if (acertos.bruno) p.sessao.bruno += 1;
      if (acertos.luana) p.sessao.luana += 1;
      if (iguais) p.sessao.juntos += 1;
      this.somar('isso', { bruno: acertos.bruno ? 1 : 0, luana: acertos.luana ? 1 : 0, juntos: iguais ? 1 : 0, partidas: 1 }, u);
    }
  }

  /** próxima rodada (pergunta ou desenho). Idempotente pelo número da rodada. */
  proxima(u: U, de: unknown) {
    const p = this.exigir(['provavel', 'isso', 'desenho']);
    if (p.pergunta) {
      const q = p.pergunta;
      if (de !== q.i || q.fim) return; // o outro já passou
      if (!q.revelado) falha('esperem os dois escolherem');
      q.i += 1;
      q.escolhas = {};
      q.revelado = false;
      if (q.i >= q.deck.length) {
        q.fim = true;
        q.i = q.deck.length - 1;
      }
    } else {
      const d = p.desenho;
      if (de !== d.rodada || d.fim) return;
      if (!d.acabou) falha('a rodada ainda está valendo');
      if (d.rodada + 1 >= RODADAS_DESENHO) d.fim = true;
      else this.comecarRodada();
    }
  }

  // ----- desenha e adivinha -----
  private comecarRodada() {
    const d = this.partida.desenho;
    d.rodada += 1;
    d.desenhista = d.rodada % 2 === 0 ? d.primeiro : otherUser(d.primeiro);
    const [c] = this.sortear('desenho', 1, d.usadas);
    d.usadas.push(c.chave);
    d.palavra = c.palavra;
    d.por = c.por;
    d.tracos = [];
    d.nPts = 0;
    d.palpites = [];
    d.acabou = null;
    d.fimEm = null;
    d.resto = TEMPO_DESENHO_MS();
    this.ajustarRelogio();
  }

  private pararRelogio() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  // relógio do desenho só corre com os dois na página
  private ajustarRelogio() {
    const d = this.partida?.desenho;
    if (!d || d.acabou || d.fim) return this.pararRelogio();
    const juntos = USUARIOS.every((x) => this.presente(x));
    if (juntos && d.fimEm == null) {
      d.fimEm = Date.now() + (d.resto ?? TEMPO_DESENHO_MS());
      d.resto = null;
      this.pararRelogio();
      const id = this.partida.id;
      const rodada = d.rodada;
      this.timer = setTimeout(() => this.tempoAcabou(id, rodada), d.fimEm - Date.now());
    } else if (!juntos && d.fimEm != null) {
      d.resto = Math.max(0, d.fimEm - Date.now());
      d.fimEm = null;
      this.pararRelogio();
    }
  }

  private tempoAcabou(id: string, rodada: number) {
    this.timer = null;
    const d = this.partida?.desenho;
    if (!d || this.partida.id !== id || d.rodada !== rodada || d.acabou) return;
    this.fecharRodada(null, 0);
    this.onMudou();
  }

  private fecharRodada(acertou: U | null, restoMs: number) {
    const p = this.partida;
    const d = p.desenho;
    const pontos: Partial<Record<U, number>> = {};
    if (acertou) {
      pontos[acertou] = 1 + Math.min(2, Math.floor(restoMs / 20_000)); // rápido vale até 3
      pontos[d.desenhista] = 1;
      p.sessao[acertou] += pontos[acertou];
      p.sessao[d.desenhista] += 1;
      p.sessao.juntos += 1;
    }
    d.acabou = { acertou, pontos, palavra: d.palavra };
    d.hist.push({ desenhista: d.desenhista, palavra: d.palavra, acertou });
    d.fimEm = null;
    d.resto = null;
    this.pararRelogio();
    this.somar('desenho', { bruno: pontos.bruno ?? 0, luana: pontos.luana ?? 0, partidas: 1, juntos: acertou ? 1 : 0 }, acertou ?? d.desenhista);
  }

  private exigirDesenhista(u: U) {
    const d = this.exigir('desenho').desenho;
    if (d.fim || d.acabou) falha('a rodada acabou');
    if (d.desenhista !== u) falha('agora é a vez do outro desenhar');
    return d;
  }

  /** pedaço de traço; devolve o pedaço limpo para repassar ao outro (ou null se recusado) */
  traco(u: U, body: any) {
    let d: Desenho;
    try {
      d = this.exigirDesenhista(u);
    } catch {
      return null;
    }
    const id = body?.id;
    const cor = body?.cor;
    const larg = body?.larg;
    const pts = body?.pts;
    if (typeof id !== 'string' || !/^[\w-]{4,40}$/.test(id)) return null;
    if (!CORES_DESENHO.includes(cor) || ![1, 2, 3, 4].includes(larg)) return null;
    if (!Array.isArray(pts) || !pts.length || pts.length % 2 || pts.length > MAX_PTS_PEDACO) return null;
    if (!pts.every((n) => Number.isInteger(n) && n >= 0 && n <= 10_000)) return null;
    if (d.nPts + pts.length > MAX_PTS_RODADA) return null;
    let t = d.tracos.find((x) => x.id === id);
    if (!t) {
      if (d.tracos.length >= MAX_TRACOS) return null;
      t = { id, cor, larg, pts: [] };
      d.tracos.push(t);
    }
    t.pts.push(...pts);
    d.nPts += pts.length;
    return { id, cor: t.cor, larg: t.larg, pts, rodada: d.rodada };
  }

  limpar(u: U) {
    const d = this.exigirDesenhista(u);
    d.tracos = [];
    d.nPts = 0;
    return d.rodada;
  }

  palpite(u: U, texto: unknown) {
    const d = this.exigir('desenho').desenho;
    if (d.fim || d.acabou) falha('a rodada acabou');
    if (d.desenhista === u) falha('quem desenha não chuta 😄');
    if (typeof texto !== 'string') falha('palpite inválido');
    const t = semNulo(texto as string).trim().replace(/\s+/g, ' ').slice(0, 40);
    if (!t) falha('palpite vazio');
    const n = normalizar(t);
    const alvo = normalizar(d.palavra);
    const certo = n === alvo;
    const quase = !certo && alvo.length >= 4 && distancia(n, alvo) <= 1;
    d.palpites.push({ de: u, texto: certo ? d.palavra : t, certo, quase, em: Date.now() });
    if (d.palpites.length > 60) d.palpites.splice(0, d.palpites.length - 60);
    if (certo) {
      const resto = d.fimEm != null ? Math.max(0, d.fimEm - Date.now()) : d.resto ?? 0;
      this.fecharRodada(u, resto);
    }
    return { certo, quase };
  }

  // ===== frases/pares/palavras do casal =====
  listarItens() {
    return this.itens.map((x) => ({ id: x.id, tipo: x.tipo, texto: x.texto, b: x.b, createdBy: x.createdBy, createdAt: x.createdAt }));
  }

  async criarItem(u: U, body: any) {
    const tipo = body?.tipo;
    if (!(TIPOS_ITEM as readonly string[]).includes(tipo)) falha('tipo inválido');
    const limpa = (v: unknown, max: number) =>
      typeof v === 'string' ? semNulo(v).replace(/\s+/g, ' ').trim().slice(0, max) : '';
    let texto = limpa(body?.texto, 110);
    let b: string | null = null;
    if (tipo === 'provavel') {
      texto = texto.replace(/^(quem (é|e) (o )?mais prov(á|a)vel)\s*/i, '').replace(/^(\.\.\.|…)\s*/, '');
      if (texto.length < 3) falha('escreva a frase (ex.: "de dormir no meio do filme")');
      if (!/^d[eoa]s?\s/i.test(texto)) texto = 'de ' + texto;
      if (!/[?!]$/.test(texto)) texto += '?';
      texto = '…' + texto.charAt(0).toLowerCase() + texto.slice(1);
    } else if (tipo === 'isso') {
      texto = limpa(body?.texto, 60);
      b = limpa(body?.b, 60);
      if (!texto || !b) falha('escreva as duas opções');
      if (normalizar(texto) === normalizar(b)) falha('as duas opções estão iguais');
    } else {
      texto = limpa(body?.texto, 30);
      if (normalizar(texto).length < 2) falha('escreva a palavra');
      if (!/^[\p{L}\p{N} '\-]+$/u.test(texto)) falha('só letras, números, espaço e hífen');
    }
    const clientId = typeof body?.clientId === 'string' && /^[\w-]{6,80}$/.test(body.clientId) ? body.clientId : null;
    if (clientId) {
      const ja = this.itens.find((x) => x.clientId === clientId);
      if (ja) return ja;
    }
    const chave = (x: { tipo: string; texto: string; b: string | null }) => x.tipo + ':' + normalizar(x.texto) + ':' + normalizar(x.b ?? '');
    const repetido = this.itens.find((x) => chave(x) === chave({ tipo, texto, b }));
    if (repetido) falha('essa já está na lista 💛');
    if (this.itens.length >= 3000) falha('a lista está cheia');
    const salvo = await this.itensRepo.save(this.itensRepo.create({ clientId, tipo, texto, b, createdBy: u }));
    this.itens.push(salvo);
    return salvo;
  }

  async apagarItem(u: U, id: string) {
    const x = this.itens.find((i) => i.id === id);
    if (!x) return false;
    if (x.createdBy !== u) falha('só quem escreveu pode apagar');
    await this.itensRepo.delete({ id });
    this.itens = this.itens.filter((i) => i.id !== id);
    return true;
  }

  // ===== visão de cada um =====
  estadoPara(u: U, comTracos: boolean) {
    this.varrer();
    const c = this.convite;
    return {
      eu: u,
      agora: Date.now(),
      presentes: { bruno: this.presente('bruno'), luana: this.presente('luana') },
      convite: c ? { de: c.de, jogo: c.jogo, nome: NOMES_JOGO[c.jogo], em: c.em } : null,
      placar: this.placarTodo(),
      placarCarregado: this.carregado,
      partida: this.partida ? this.visaoPartida(u, comTracos) : null,
    };
  }

  private visaoPartida(u: U, comTracos: boolean) {
    const p = this.partida;
    const base = { id: p.id, jogo: p.jogo, nome: NOMES_JOGO[p.jogo], sessao: { ...p.sessao } };
    if (p.velha) {
      const v = p.velha;
      return { ...base, velha: { tab: [...v.tab], vez: v.vez, primeiro: v.primeiro, fim: v.fim } };
    }
    if (p.pergunta) {
      const q = p.pergunta;
      const item = q.deck[q.i];
      return {
        ...base,
        pergunta: {
          i: q.i,
          total: q.deck.length,
          texto: item.texto ?? null,
          par: item.par ?? null,
          por: item.por,
          escolheu: { bruno: q.escolhas.bruno !== undefined, luana: q.escolhas.luana !== undefined },
          minha: q.escolhas[u] ?? null,
          // segredo: a escolha do outro só sai depois que os dois escolheram
          revelado: q.revelado,
          resultado: q.revelado ? q.hist[q.hist.length - 1] : null,
          hist: q.fim ? q.hist : null,
          fim: q.fim,
        },
      };
    }
    const d = p.desenho;
    const mostra = d.desenhista === u || !!d.acabou || d.fim;
    return {
      ...base,
      desenho: {
        rodada: d.rodada,
        total: RODADAS_DESENHO,
        desenhista: d.desenhista,
        palavra: mostra ? d.palavra : null,
        por: mostra ? d.por : null,
        dica: d.palavra.replace(/[^\s-]/g, '_'),
        fimEm: d.fimEm,
        resto: d.resto,
        duracao: TEMPO_DESENHO_MS(),
        palpites: d.palpites.map((x) => ({ ...x })),
        acabou: d.acabou,
        hist: d.fim ? d.hist : null,
        fim: d.fim,
        ...(comTracos ? { tracos: d.tracos } : {}),
      },
    };
  }

  // para testes/diagnóstico
  get temPartida() {
    return !!this.partida;
  }
}
