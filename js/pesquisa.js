// Modo pesquisa do painel: durante as viagens normais, intercala uma pergunta de descoberta (a cada ~2 s) entre as
// leituras de sempre. Primeiro descobre o que a central responde (serviços de leitura, número por número); depois
// fica amostrando os blocos que responderam junto com velocidade, rotação etc., para descobrir o que cada byte é.
// Só leitura. O progresso fica salvo de um dia para o outro; os achados saem pelo ntfy (canal da pesquisa).
const K = 'tr4.pesquisa';
const SERV = [                                                         // [serviço, de, até, pular]
  ['01', 0x00, 0xFF], ['09', 0x00, 0xFF, [0x02]], ['21', 0x00, 0xFF], ['1A', 0x00, 0xFF], ['06', 0x00, 0xFF],
  ['03'], ['07'], ['0A'], ['22', 0x0000, 0xFFFF],
];
// blocos que o painel já lê sempre (não precisam de amostra)
const JA_LIDOS = new Set(['010C', '010D', '0110', '010B', '0105', '0101', '010F', '0104', '0111', '0106', '0107', '010E', '0114', '0115', '0103', '0121']);
const hex = (n, w) => n.toString(16).toUpperCase().padStart(w, '0');
const hora = () => new Date().toLocaleTimeString('pt-BR');

// resposta: 'ok' (dados), 'neg:31' (a central recusou, com o motivo), ou o texto do adaptador (NO DATA, ?…)
export function tipo(r) {
  const h = r.replace(/\s/g, '').toUpperCase();
  if (/^[0-9A-F]+$/.test(h)) { const m = /^7F[0-9A-F]{2}([0-9A-F]{2})/.exec(h); return m ? 'neg:' + m[1] : 'ok'; }
  return r.replace(/[\r\n]+/g, ' ').trim().slice(0, 30) || 'vazio';
}
export const morta = r => /UNABLE|BUS INIT|BUS ERROR|CAN ERROR|SEM CONEXAO|FB ERROR|DATA ERROR|LV RESET|STOPPED/i.test(r);

export class Pesquisa {
  // envia(titulo, texto): manda (ou guarda para mandar) ao Claude; log(msg): registro do painel
  constructor(envia, log) {
    Object.assign(this, { envia, log, buf: [], ultEnvio: Date.now() });
    try { this.st = JSON.parse(localStorage.getItem(K)) || null; } catch {}
    this.st ||= { s: 0, i: 0, seg: 0, cont: {}, achados: [], fim: false, amostra: 0, passos: 0 };
  }
  salva() { try { localStorage.setItem(K, JSON.stringify(this.st)); } catch {} }

  // próximo pedido da descoberta (ou null quando acabou)
  proximo() {
    const st = this.st;
    while (st.s < SERV.length) {
      const [sv, de, ate, pula = []] = SERV[st.s];
      if (de == null) { if (st.i === 0) return sv; }                   // serviço sem número (defeitos)
      else {
        const n = de + st.i;
        if (n <= ate) { if (pula.includes(n)) { st.i++; continue; } return sv + hex(n, ate > 0xFF ? 4 : 2); }
      }
      this.fimServico();
    }
    return null;
  }
  fimServico() {
    const st = this.st, sv = SERV[st.s][0], c = st.cont;
    this.log(`pesquisa: serviço ${sv} pronto (${Object.entries(c).map(([k, v]) => `${k}=${v}`).join(' ') || 'nada'})`);
    this.buf.push(`# ${hora()} serviço ${sv}: ${Object.entries(c).map(([k, v]) => `${k}=${v}`).join(' ')}`);
    Object.assign(st, { s: st.s + 1, i: 0, seg: 0, cont: {} });
    this.salva();
  }

  // um passo: chamado pelo laço do OBD com a central respondendo
  async passo(elm) {
    const st = this.st;
    if (!st.fim) {
      const c = this.proximo();
      if (!c) {
        st.fim = true; this.salva();
        this.log(`pesquisa: descoberta terminou (${st.achados.length} responderam); agora amostrando`);
        this.buf.push(`# ${hora()} descoberta terminou. Responderam:\n${st.achados.map(a => `${a.c}  ${a.r}`).join('\n')}`);
        this.descarrega('pesquisa-descoberta-completa');
        return;
      }
      const r = (await elm.cmd(c, 1200)).replace(/\s+/g, ' ').trim();
      if (morta(r) || !r) return;                                      // central fora: tenta o mesmo de novo depois
      const t = tipo(r);
      st.cont[t] = (st.cont[t] || 0) + 1;
      if (t === 'ok') {
        st.achados.push({ c, r });
        this.buf.push(`${hora()} ${c}  ${r}`);
        if (st.achados.length > 3000) st.achados.shift();
      }
      // serviço que a central não tem: recusa "11" ou "?" desde o começo → pula o resto
      st.seg = t === 'neg:11' || t === '?' ? st.seg + 1 : 0;
      st.i++;
      if (st.seg >= 12 && st.seg === st.i) { this.buf.push(`# serviço ${SERV[st.s][0]}: a central não tem`); this.fimServico(); }
      // serviço grande (22, 65 mil números) sem nenhuma resposta nos primeiros 256: confere só a faixa F1xx
      // (identificação, onde quase toda central responde) e, se nada, desiste (senão seriam dezenas de horas)
      else if (SERV[st.s][2] > 0xFF && !st.cont.ok) {
        if (st.i === 0x100) { st.i = 0xF100; this.buf.push(`# serviço ${SERV[st.s][0]}: nada em 0000-00FF, conferindo F100-F1FF`); }
        else if (st.i === 0xF200) { this.buf.push(`# serviço ${SERV[st.s][0]}: nada respondeu, desisti`); this.fimServico(); }
      }
      if (++st.passos % 20 === 0) this.salva();
      if (st.passos % 300 === 0) this.log(`pesquisa: em ${c}, ${st.achados.length} responderam até agora`);
    } else {
      // amostra: um bloco por vez, com o que o painel está lendo naquela hora (para cruzar depois)
      const lista = st.achados.map(a => a.c).filter(c => /^(01|21|22)/.test(c) && !JA_LIDOS.has(c) && !/^01(00|20|40|60|80|A0|C0|E0)$/.test(c));
      if (!lista.length) return;
      const c = lista[st.amostra++ % lista.length], d = elm.d;
      const r = (await elm.cmd(c, 1200)).replace(/\s+/g, ' ').trim();
      const f = v => Number.isFinite(v) ? Math.round(v * 10) / 10 : '-';
      this.buf.push(`${hora()} ${c} ${r} | v=${f(d.speedKmh)} rpm=${f(d.rpm)} agua=${f(d.coolantC)} ar=${f(d.intakeC)} acel=${f(d.throttlePct)} carga=${f(d.loadPct)} bat=${f(d.batteryV)}`);
      if (st.amostra % 50 === 0) this.salva();
    }
    if (Date.now() - this.ultEnvio > 600000) this.descarrega(st.fim ? 'pesquisa-amostras' : 'pesquisa-descoberta');
  }

  descarrega(titulo) {
    this.ultEnvio = Date.now();
    if (!this.buf.length) return;
    const st = this.st, onde = st.fim ? 'amostrando' : `em ${SERV[st.s]?.[0] || '?'} ${st.i}`;
    this.envia(titulo, `# painel ${new Date().toLocaleString('pt-BR')} · ${onde} · ${st.achados.length} responderam\n` + this.buf.splice(0).join('\n'));
  }
}
