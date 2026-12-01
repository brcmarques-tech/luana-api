// contador de janela fixa em memória (instância única no Render), com teto e faxina:
// chave nova não faz o Map crescer pra sempre (IP forjado, rajada de requisições...)
export class JanelaFixa {
  private readonly map = new Map<string, { start: number; n: number }>();

  constructor(
    private readonly windowMs: number,
    private readonly maxKeys = 10_000,
  ) {
    setInterval(() => this.sweep(), Math.min(windowMs, 10 * 60_000)).unref();
  }

  get size() {
    return this.map.size;
  }

  // quantas vezes contou dentro da janela atual
  count(key: string) {
    const h = this.map.get(key);
    return h && Date.now() - h.start <= this.windowMs ? h.n : 0;
  }

  // só olha, não conta
  over(key: string, max: number) {
    return this.count(key) >= max;
  }

  // conta mais uma e diz se passou do limite
  hit(key: string, max: number) {
    const now = Date.now();
    const h = this.map.get(key);
    if (!h || now - h.start > this.windowMs) {
      this.map.delete(key);
      if (this.map.size >= this.maxKeys) this.sweep();
      // ainda cheio: sai a mais antiga (ordem de inserção do Map)
      while (this.map.size >= this.maxKeys) this.map.delete(this.map.keys().next().value);
      this.map.set(key, { start: now, n: 1 });
      return 1 > max;
    }
    return ++h.n > max;
  }

  // limpa janelas vencidas
  sweep() {
    const now = Date.now();
    for (const [k, h] of this.map) if (now - h.start > this.windowMs) this.map.delete(k);
  }
}

// travas de custo por pessoa (envios, leituras, links de foto): janela de 1 h
const porPessoa = new JanelaFixa(3600_000, 1000);
export const overLimit = (bucket: string, max: number) => porPessoa.hit(bucket, max);
