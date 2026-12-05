// Modo pesquisa do painel: durante as viagens normais, intercala uma pergunta de descoberta (a cada ~2 s) entre as
// leituras de sempre. Primeiro descobre o que a central responde (serviços de leitura, número por número); depois
// fica amostrando os blocos que responderam junto com velocidade, rotação etc., para descobrir o que cada byte é.
// Com o carro parado há mais de 1 min (ignição ligada), procura também as outras centrais (câmbio, ABS, painel de
// instrumentos…), um endereço por vez, e volta para a central do motor depois de cada tentativa.
// Só leitura. O progresso fica salvo de um dia para o outro; os achados saem pelo ntfy (canal da pesquisa).
const K = 'tr4.pesquisa';
const SERV = [                                                         // [serviço, de, até, pular]
  ['01', 0x00, 0xFF], ['09', 0x00, 0xFF, [0x02]], ['21', 0x00, 0xFF], ['1A', 0x00, 0xFF], ['06', 0x00, 0xFF],
  ['03'], ['07'], ['0A'], ['22', 0x0000, 0xFFFF],
];
// blocos que o painel já lê sempre (não precisam de amostra)
const JA_LIDOS = new Set(['010C', '010D', '0110', '010B', '0105', '0101', '010F', '0104', '0111', '0106', '0107', '010E', '0114', '0115', '0103', '0121']);
// endereços da linha K mais comuns primeiro (motor, câmbio, ABS, airbag, painel, ar…), depois todos
const PRIMEIRO = [0x10, 0x11, 0x12, 0x17, 0x18, 0x19, 0x1A, 0x20, 0x28, 0x29, 0x2A, 0x33, 0x40, 0x41, 0x50, 0x58, 0x60, 0x6A, 0x71, 0x72];
const ENDERECOS = [...PRIMEIRO, ...Array.from({ length: 256 }, (_, n) => n).filter(n => !PRIMEIRO.includes(n) && n !== 0xF1)];
// protocolo de cada rodada de endereços. O KW902 não aceita ATSI/ATFI (responde "?"): a conversa abre sozinha no
// primeiro pedido, com o adaptador zerado. No 5 (KWP rápido, o da central do motor) o endereço vai no cabeçalho;
// no 4 e no 3 (início lento) vai no ATIIA (se o adaptador não aceitar, a rodada é pulada).
const FORMAS = ['5', '4', '3'];
const POR_VEZ = 3;                                                     // endereços por parada (≈ 8 s cada)
const CENTRAIS_NO_PAINEL = false;
const SONDAS = ['3E', '1A80', '1A87', '1A90', '1A91', '1A9B', '2101', '2102', '2103', '2104', '2105', '0100', '010D', '03', '1802FF00'];
const hex = (n, w) => n.toString(16).toUpperCase().padStart(w, '0');
const hora = () => new Date().toLocaleTimeString('pt-BR');

// resposta: 'ok' (dados), 'neg:31' (a central recusou, com o motivo), ou o texto do adaptador (NO DATA, ?…).
// Com o pedido c, só é 'ok' se começar pela resposta positiva (serviço + 40h): a central do TR4 recusa o modo 21
// mandando só "21 12" (serviço + motivo, sem o 7F), o que antes passava por dado.
export function tipo(r, c = '') {
  const h = r.replace(/\s/g, '').toUpperCase();
  if (!/^[0-9A-F]+$/.test(h)) return r.replace(/[\r\n]+/g, ' ').trim().slice(0, 30) || 'vazio';
  const m = /^7F[0-9A-F]{2}([0-9A-F]{2})/.exec(h);
  if (m) return 'neg:' + m[1];
  const sv = c.replace(/\s/g, '').slice(0, 2).toUpperCase();
  if (!/^[0-9A-F]{2}$/.test(sv)) return 'ok';
  if (h.startsWith(hex(parseInt(sv, 16) + 0x40, 2))) return 'ok';
  if (h.startsWith(sv)) return 'neg:' + (h.slice(2, 4) || '?');
  return 'estranho';
}
export const morta = r => /UNABLE|BUS INIT|BUS ERROR|CAN ERROR|SEM CONEXAO|FB ERROR|DATA ERROR|LV RESET|STOPPED/i.test(r);

export class Pesquisa {
  // envia(titulo, texto): manda (ou guarda para mandar) ao Claude; log(msg): registro do painel
  constructor(envia, log) {
    Object.assign(this, { envia, log, buf: [], ultEnvio: Date.now() });
    try { this.buf = JSON.parse(localStorage.getItem(K + '.buf')) || []; } catch {}   // o que não saiu antes de fechar o painel
    try { this.st = JSON.parse(localStorage.getItem(K)) || null; } catch {}
    this.st ||= { s: 0, i: 0, seg: 0, cont: {}, achados: [], fim: false, amostra: 0, passos: 0 };
    if (this.st.cen?.v !== 2) this.st.cen = { v: 2, k: 0, f: 0, achadas: [], fim: false };   // v1 usava ATSI/ATFI, que o KW902 recusa
    this.st.achados = this.st.achados.filter(a => tipo(a.r, a.c) === 'ok');   // tira as recusas "21 12" guardadas antes da v115
    this.ultCentral = 0;
  }
  salva() {
    try { localStorage.setItem(K, JSON.stringify(this.st)); } catch {}
    try { localStorage.setItem(K + '.buf', JSON.stringify(this.buf.slice(-3000))); } catch {}
  }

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
    // parado: uma tentativa de outra central a cada 30 s
    // procura de outras centrais: desligada no painel (05/12: os ATZ e trocas de protocolo derrubavam o OBD a toda hora);
    // o código fica para o scanner, rodado de propósito com o carro parado
    if (CENTRAIS_NO_PAINEL && elm.parado && !st.cen.fim && Date.now() - this.ultCentral > 30000) { this.ultCentral = Date.now(); await this.passoCentral(elm); return; }
    // andando e já com blocos achados: 1 a cada 3 passos amostra um bloco (com a velocidade do GPS, para achar a de verdade)
    if (!st.fim && st.passos % 3 === 2 && this.amostraveis().length) { st.passos++; await this.amostra(elm); return; }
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
      const t = tipo(r, c);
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
    } else if (Date.now() - (this.ultAmostra || 0) > 10000) { this.ultAmostra = Date.now(); await this.amostra(elm); }   // descoberta acabou: 1 amostra a cada 10 s (sobra a linha para o painel)
    if (Date.now() - this.ultEnvio > 600000) this.descarrega(st.fim ? 'pesquisa-amostras' : 'pesquisa-descoberta');
  }

  amostraveis() {
    return this.st.achados.map(a => a.c).filter(c => /^(01|21|22)/.test(c) && !JA_LIDOS.has(c) && !/^01(00|20|40|60|80|A0|C0|E0)$/.test(c));
  }
  // amostra: um bloco por vez, com o que o painel está lendo naquela hora (para cruzar depois).
  // gps = velocidade do GPS; obd = resposta crua da velocidade da central (que zera na marcha lenta)
  async amostra(elm) {
    const st = this.st, lista = this.amostraveis();
    if (!lista.length) return;
    const c = lista[st.amostra++ % lista.length], d = elm.d;
    const r = (await elm.cmd(c, 1200)).replace(/\s+/g, ' ').trim();
    const f = v => Number.isFinite(v) ? Math.round(v * 10) / 10 : '-';
    this.buf.push(`${hora()} ${c} ${r} | gps=${f(elm.gpsKmh)} obd=${(elm.speedRaw || '-').replace(/\s/g, '')} rpm=${f(d.rpm)} agua=${f(d.coolantC)} ar=${f(d.intakeC)} acel=${f(d.throttlePct)} carga=${f(d.loadPct)} bat=${f(d.batteryV)}`);
    if (st.amostra % 50 === 0) this.salva();
  }

  // outra central: tenta abrir conversa num endereço (de um jeito), lê o que der e volta para a central do motor
  async passoCentral(elm) {
    const cen = this.st.cen;
    if (cen.f >= FORMAS.length) { cen.fim = true; this.salva(); this.buf.push(`# ${hora()} procura de centrais terminou: ${cen.achadas.join(', ') || 'nenhuma além do motor'}`); this.descarrega('pesquisa-centrais-fim'); return; }
    const cmd = async (c, t = 1500) => (await elm.cmd(c, t)).replace(/\s+/g, ' ').trim();
    try {
      for (let n = 0; n < POR_VEZ && cen.f < FORMAS.length; n++) {
        const a = hex(ENDERECOS[cen.k], 2), sp = FORMAS[cen.f];
        await cmd('ATZ', 4000);                                          // fecha a conversa com a central do motor
        await cmd('ATE0'); await cmd('ATS1'); await cmd('ATH1');         // cabeçalho ligado: mostra quem respondeu
        await cmd('ATSP' + sp);
        if (sp === '5') await cmd(`ATSH81${a}F1`);
        else if ((await cmd('ATIIA' + a)) === '?') {                     // sem início lento por endereço: pula a rodada
          this.buf.push(`# ${hora()} o adaptador não aceita ATIIA: protocolo ${sp} pulado`);
          cen.k = 0; cen.f++; continue;
        }
        const r = (await cmd('0100', 9000)).replace(/SEARCHING\.*|BUS INIT:?\s*\.*\s*(OK)?/gi, '').trim();
        const vivo = /^([0-9A-F]{2} ?)+$/i.test(r.replace(/\s+/g, ' ').trim());   // dados ou recusa 7F: tem central ali
        if (vivo) {
          const nome = `${a} (protocolo ${sp})`;
          cen.achadas.push(nome); this.log(`pesquisa: central respondeu no endereço ${nome}`);
          this.buf.push(`## ${hora()} CENTRAL RESPONDEU: endereço ${nome} · 0100 ${r}`);
          for (const c of SONDAS) this.buf.push(`   ${c.padEnd(10)} ${await cmd(c, 2500)}`);
          this.descarrega('pesquisa-central-achada');
        } else if (cen.k < PRIMEIRO.length) this.buf.push(`# ${hora()} ${a} p${sp}: ${r.slice(0, 40) || 'nada'}`);
        if (++cen.k >= ENDERECOS.length) { cen.k = 0; cen.f++; }
      }
    } finally {
      this.salva();
      await cmd('ATZ', 4000);                                          // volta ao normal: adaptador do zero e central do motor
      await elm.initAdapter();
      elm.staticDone = false;
      await elm.initEcu();                                             // se a central não voltar, o laço do painel percebe sozinho
    }
    this.log(`pesquisa: centrais ${cen.k}/${ENDERECOS.length} no protocolo ${FORMAS[cen.f] || '-'}`);
  }

  descarrega(titulo) {
    this.ultEnvio = Date.now();
    if (!this.buf.length) return;
    const st = this.st, onde = st.fim ? 'amostrando' : `em ${SERV[st.s]?.[0] || '?'} ${st.i}`;
    this.envia(titulo, `# painel ${new Date().toLocaleString('pt-BR')} · ${onde} · ${st.achados.length} responderam\n` + this.buf.splice(0).join('\n'));
    this.salva();
  }
}
