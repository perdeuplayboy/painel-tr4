// Scanner OBD (só leitura): conecta no adaptador como o painel e pergunta à central tudo o que dá para perguntar.
// Tarefas: varredura completa, escuta passiva, procura de outras centrais, modo 22 inteiro (horas, retomável),
// gravação andando (velocidade crua, ou tudo o que respondeu). Aceita comandos de leitura enviados de longe
// pelo ntfy.sh (canal na URL: scanner.html?c=…; comandos chegam em <c>-cmd e as respostas saem em <c>-res).
import { ElmBleSource, State } from './obd.js';

const $ = id => document.getElementById(id);
const hex2 = n => n.toString(16).toUpperCase().padStart(2, '0');
const hex4 = n => n.toString(16).toUpperCase().padStart(4, '0');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const limpa = r => r.replace(/\s+/g, ' ').trim();
const guarda = (k, v) => { try { localStorage.setItem('scan.' + k, JSON.stringify(v)); } catch {} };
const pega = (k, d) => { try { const v = localStorage.getItem('scan.' + k); return v ? JSON.parse(v) : d; } catch { return d; } };

// ---------------------------------------------------------------------------
// o que pode ser enviado à central: só pedidos de leitura (nada que apague defeitos, grave, reinicie ou destrave)
const MODOS_LEITURA = new Set(['01', '02', '03', '05', '06', '07', '09', '0A', '12', '13', '17', '18', '19', '1A', '21', '22', '23', '3E', '81', '82']);   // 23 = ler memória por endereço (só leitura)
const AT_PROIBIDO = /^AT(PP|@3|BRD|BRT|LP)/;                         // grava na memória do adaptador, muda a velocidade, desliga
export function permitido(c) {
  const s = c.toUpperCase().replace(/\s+/g, '');
  if (s.startsWith('AT')) return !AT_PROIBIDO.test(s);
  return /^[0-9A-F]+$/.test(s) && s.length % 2 === 0 && s.length <= 14 && MODOS_LEITURA.has(s.slice(0, 2));
}

// resposta: 'ok' (dados), 'neg:31' (a central recusou, com o motivo), ou o texto do adaptador (NO DATA, ?…).
// Com o pedido c, só é 'ok' se começar pela resposta positiva (serviço + 40h): a central do TR4 recusa o modo 21
// mandando só "21 12" (serviço + motivo, sem o 7F).
export function tipo(r, c = '') {
  const h = r.replace(/\s/g, '').toUpperCase();
  if (!/^[0-9A-F]+$/.test(h)) return r.replace(/[\r\n]+/g, ' ').trim().slice(0, 30) || 'vazio';
  const m = /^7F[0-9A-F]{2}([0-9A-F]{2})/.exec(h);
  if (m) return 'neg:' + m[1];
  const sv = c.replace(/\s/g, '').slice(0, 2).toUpperCase();
  if (!/^[0-9A-F]{2}$/.test(sv)) return 'ok';
  if (h.startsWith((parseInt(sv, 16) + 0x40).toString(16).toUpperCase().padStart(2, '0'))) return 'ok';
  if (h.startsWith(sv)) return 'neg:' + (h.slice(2, 4) || '?');
  return 'estranho';
}
const morta = r => /UNABLE|BUS INIT|BUS ERROR|CAN ERROR|SEM CONEXAO|FB ERROR|DATA ERROR|LV RESET/i.test(r);   // central/adaptador fora: espera

// ---------------------------------------------------------------------------
// registro na tela (e para baixar)
const linhas = [];
const t0 = Date.now();
function log(m) {
  const l = `${((Date.now() - t0) / 1000).toFixed(1).padStart(7)}  ${m}`;
  linhas.push(l); if (linhas.length > 200000) linhas.splice(0, 50000);
  const el = $('log'), fim = el.scrollTop + el.clientHeight >= el.scrollHeight - 30;
  el.textContent += l + '\n';
  if (el.textContent.length > 300000) el.textContent = el.textContent.slice(-200000);
  if (fim) el.scrollTop = el.scrollHeight;
}
const prog = s => { $('prog').textContent = s; };
function baixar(nome, texto) {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([texto], { type: 'text/plain' })), download: nome });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
const agora = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
$('btnBaixar').onclick = () => baixar(`obd-registro-${agora()}.txt`, linhas.join('\n'));

// ---------------------------------------------------------------------------
// conexão: a mesma do painel, mas sem o laço de leitura (aqui quem manda são as tarefas e o controle remoto)
const PERFIS = [
  { service: 0xfff0, notify: 0xfff1, write: 0xfff2 },
  { service: 0xffe0, notify: 0xffe1, write: 0xffe1 },
  { service: 0x18f0, notify: 0x2af0, write: 0x2af1 },
];
const limite = (p, ms, oque) => Promise.race([p, sleep(ms).then(() => { throw new Error(`${oque}: sem resposta em ${ms / 1000} s`); })]);
class Scanner extends ElmBleSource {
  loop() {}
  // a mesma conexão do painel, mas com cada passo no registro e com limite de tempo (no Windows algum passo pode travar)
  async open() {
    this.state = State.CONNECTING; this.err = ''; this.ecuTried = false;
    const dec = new TextDecoder();
    try {
      this.log('passo 1: conectando ao Bluetooth (GATT)…');
      const server = await limite(this.device.gatt.connect(), 20000, 'conexão Bluetooth');
      this.log('passo 2: Bluetooth conectado; procurando o serviço do adaptador…');
      let rx = null, tx = null;
      for (const p of PERFIS) {
        try {
          const svc = await limite(server.getPrimaryService(p.service), 8000, 'serviço ' + p.service.toString(16));
          rx = await limite(svc.getCharacteristic(p.notify), 8000, 'leitura');
          tx = await limite(svc.getCharacteristic(p.write), 8000, 'escrita');
          this.log(`serviço ${p.service.toString(16)} encontrado (escrita: ${Object.entries(tx.properties).filter(([, v]) => v === true).map(([k]) => k).join(',') || '?'})`);
          break;
        } catch (e) { this.log(`   serviço ${p.service.toString(16)}: ${e.message}`); rx = tx = null; }
      }
      if (!rx || !tx) {
        try { const todos = await limite(server.getPrimaryServices(), 8000, 'lista de serviços'); this.log('serviços que o adaptador mostra: ' + todos.map(s => s.uuid).join(' ')); }
        catch (e) { this.log('lista de serviços: ' + e.message); }
        throw new Error('serviço do adaptador não encontrado');
      }
      rx.addEventListener('characteristicvaluechanged', e => this.onData(dec.decode(e.target.value)));
      this.log('passo 3: ligando o recebimento…');
      await limite(rx.startNotifications(), 10000, 'recebimento');
      this.tx = tx;
      this.log('passo 4: falando com o adaptador (ATZ…)');
      this.state = State.INIT;
      if (!await this.initAdapter()) throw new Error('adaptador não respondeu aos comandos AT');
      this.log('passo 5: procurando a central do motor (pode levar até 1 min)…');
      this.state = await this.initEcu() ? State.CONNECTED : State.WAIT_ECU;
      this.log(this.state === State.CONNECTED ? 'central do motor respondeu' : 'adaptador ok, mas a central não respondeu: ' + this.err);
    } catch (e) {
      this.state = State.ERROR; this.err = e.message;
      this.log('erro: ' + e.message);
      try { this.device.gatt.disconnect(); } catch {}
      throw e;
    }
  }
  // escuta passiva (ATMA): o adaptador mostra tudo o que passa no fio, até receber qualquer caractere
  monitor(ms) {
    const run = async () => {
      this.rxBuf = '';
      await this.write('ATMA\r');
      await sleep(ms);
      const done = new Promise(res => { this.waiter = res; setTimeout(() => { if (this.waiter === res) { this.waiter = null; res(); } }, 3000); });
      this.rxBuf += '\n';
      await this.write('\r');
      await done;
      return this.rxBuf.replace(/[>\0]/g, '').replace(/\r\n?/g, '\n').trim();
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }
}
const elm = new Scanner(m => log('obd: ' + m));
const conectado = () => !!(elm.tx && elm.device?.gatt.connected);

// Bluetooth clássico: pareado no Windows, o adaptador vira uma porta COM, e o Chrome fala com ela pela Web Serial
$('btnSerial').onclick = async () => {
  if (!navigator.serial) { log('este navegador não tem porta serial (use o Chrome no computador)'); return; }
  let porta;
  try { porta = await navigator.serial.requestPort(); } catch (e) { log('não escolheu a porta: ' + e.message); return; }
  const info = porta.getInfo?.() || {};
  log(`porta escolhida ${info.bluetoothServiceClassId ? '(Bluetooth)' : ''} ${JSON.stringify(info)}`);
  try {
    await limite(porta.open({ baudRate: 38400 }), 20000, 'abrir a porta');
  } catch (e) { log('não abriu a porta: ' + e.message + ' (adaptador ligado? aperte o botão dele e tente de novo)'); return; }
  const dec = new TextDecoder(), wr = porta.writable.getWriter();
  const dev = { name: 'porta serial', id: 'serial', gatt: { connected: true, disconnect() { this.connected = false; porta.close().catch(() => {}); } } };
  elm.device = dev; elm.wantConnected = false;
  elm.tx = { properties: { writeWithoutResponse: true }, writeValueWithoutResponse: b => wr.write(b) };
  (async () => {                                                       // tudo o que chega vai para o mesmo leitor do Bluetooth
    while (porta.readable && dev.gatt.connected) {
      const rd = porta.readable.getReader();
      try { for (;;) { const { value, done } = await rd.read(); if (done) break; elm.onData(dec.decode(value)); } }
      catch (e) { log('porta serial: ' + e.message); dev.gatt.connected = false; }
      finally { rd.releaseLock(); }
    }
    log('porta serial fechada');
  })();
  try {
    log('porta aberta; falando com o adaptador (ATZ…)');
    elm.state = State.INIT;
    if (!await elm.initAdapter()) { log('o adaptador não respondeu aos comandos AT pela porta serial'); return; }
    log('procurando a central do motor (pode levar até 1 min)…');
    elm.state = await elm.initEcu() ? State.CONNECTED : State.WAIT_ECU;
    log(elm.state === State.CONNECTED ? `central do motor respondeu (protocolo ${limpa(elm.protocol || '?')})` : 'adaptador ok, mas a central não respondeu: ' + elm.err);
  } catch (e) { log('erro na porta serial: ' + e.message); }
  estado();
};
let tarefa = '', parar = false;
function estado() {
  const ok = conectado();
  $('st').textContent = !ok ? 'desconectado' : elm.state === State.CONNECTED ? 'conectado à central' : elm.state === State.WAIT_ECU ? 'adaptador ok, central não respondeu' : elm.state;
  $('st').className = 'st ' + (ok && elm.state === State.CONNECTED ? 'ok' : ok ? '' : 'bad');
  for (const b of document.querySelectorAll('[data-tarefa]')) b.disabled = !ok || !!tarefa;
  $('btnCmd').disabled = !ok;
  $('btnParar').disabled = !tarefa;
  const r22 = pega('m22', null);
  $('b22').textContent = r22 && r22.i > 0 && r22.i < 65536 ? `Modo 22 (continuar de ${hex4(r22.i)})` : 'Modo 22 inteiro (horas)';
}
setInterval(estado, 1000);
$('btnCon').onclick = async () => {
  try {
    const dev = await elm.pick();
    log('adaptador escolhido: ' + (dev.name || dev.id));
    // no Chrome do Windows, conectar num adaptador dormindo fica esperando para sempre: desiste em 20 s e tenta de novo
    for (let n = 1; n <= 20; n++) {
      $('st').textContent = `conectando (tentativa ${n})…`;
      const p = elm.connect(dev).then(() => 'ok', e => 'erro: ' + e.message);
      let r = await Promise.race([p, (async () => { for (let i = 0; i < 40; i++) { await sleep(500); if (dev.gatt.connected) return null; } return 'tempo'; })()]);
      if (r === null) r = await p;                                     // o Bluetooth conectou: espera o adaptador e a central
      if (r === 'ok') { log(`pronto: estado=${elm.state} protocolo=${limpa(elm.protocol || '?')}`); break; }
      log(`tentativa ${n}: ${r === 'tempo' ? 'o adaptador não respondeu em 20 s' : r}. Aperte o botão do adaptador; tento de novo.`);
      elm.wantConnected = false;
      try { dev.gatt.disconnect(); } catch {}
      await sleep(2000);
    }
  } catch (e) { log('não conectou: ' + e.message); }
  estado();
};

// um comando, com tempo de resposta
async function envia(c, timeout = 2000) {
  if (!permitido(c)) { log(`RECUSADO (não é só leitura): ${c}`); return { c, r: 'RECUSADO', ms: 0 }; }
  if (!conectado()) return { c, r: 'SEM CONEXAO', ms: 0 };
  const a = performance.now();
  const r = limpa(await elm.cmd(c.toUpperCase().replace(/\s+/g, ''), timeout));
  return { c, r, ms: Math.round(performance.now() - a) };
}
// central caiu (ignição desligou, Bluetooth caiu): espera ela voltar a responder antes de seguir
async function aguardaCentral() {
  let n = 0;
  while (!parar) {
    if (conectado()) { const x = await envia('0100', 6000); if (x.r.includes('41 00') || x.r.includes('4100')) return true; }
    if (n++ % 6 === 0) { log('esperando a central voltar a responder (ignição ligada? adaptador conectado?)'); prog('esperando a central…'); }
    await sleep(5000);
  }
  return false;
}
// pergunta com nova tentativa se a central sumiu no meio
async function pergunta(c, timeout) {
  for (;;) {
    const x = await envia(c, timeout);
    if (!morta(x.r) || parar) return x;
    log(`${c} -> ${x.r} (central fora?)`);
    if (!await aguardaCentral()) return x;
  }
}
$('btnCmd').onclick = async () => { const c = $('cmd').value.trim(); if (!c) return; const x = await envia(c); log(`${x.c} -> ${x.r}  (${x.ms} ms)`); };
$('cmd').addEventListener('keydown', e => { if (e.key === 'Enter') $('btnCmd').click(); });

// ---------------------------------------------------------------------------
// envio para o Claude pelo ntfy (texto grande vai como arquivo)
const canal = new URLSearchParams(location.search).get('c') || '';
const remoto = /^[A-Za-z0-9_-]{12,64}$/.test(canal);
async function publica(titulo, corpo) {
  if (!remoto) return;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(`https://ntfy.sh/${canal}-res`, { method: 'POST', body: corpo, headers: { Title: titulo, ...(corpo.length > 3500 ? { Filename: titulo.replace(/\W+/g, '-') + '.txt' } : {}) } });
      if (r.ok) { log(`enviado ao Claude: ${titulo}`); return; }
      log(`não consegui enviar (${r.status}), tento de novo`);
    } catch (e) { log('não consegui enviar: ' + e.message); }
    await sleep(15000);
  }
}
// resultado que cresce aos poucos: vai mandando em partes (a cada 5 min) e guarda tudo para baixar no fim
function lote(nome) {
  const tudo = [], novo = [];
  let parte = 0, ultimo = Date.now();
  return {
    add(l) { tudo.push(l); novo.push(l); if (Date.now() - ultimo > 300000) this.envia(); },
    envia() { if (!novo.length) return; ultimo = Date.now(); publica(`${nome} parte ${++parte}`, novo.splice(0).join('\n')); },
    fim() { this.envia(); baixar(`obd-${nome}-${agora()}.txt`, tudo.join('\n')); },
  };
}
// o que respondeu com dados (para a gravação andando)
function descoberto(c) {
  if (!/^(01|21|22)/.test(c) || /^01(00|20|40|60|80|A0|C0|E0)$/.test(c)) return;
  const d = pega('descobertos', []);
  if (!d.includes(c)) { d.push(c); guarda('descobertos', d); }
}

// executa uma tarefa por vez, com a tela acesa
async function roda(nome, fn) {
  if (tarefa) { log(`já está rodando: ${tarefa}`); return; }
  if (!conectado()) { log('conecte o adaptador primeiro'); return; }
  tarefa = nome; parar = false; estado();
  let tela = null; try { tela = await navigator.wakeLock?.request('screen'); } catch {}
  log(`== ${nome}: começou`);
  try { await fn(); log(`== ${nome}: ${parar ? 'parada' : 'terminou'}`); } catch (e) { log(`== ${nome} parou com erro: ${e.message}`); }
  finally { tarefa = ''; try { tela?.release(); } catch {} estado(); }
}
$('btnParar').onclick = () => { parar = true; log('parando…'); };

// ---------------------------------------------------------------------------
// 1) varredura completa da central do motor (uns 10 min): todos os números de cada serviço de leitura
const bits = (r, modo, pid) => {                                       // "41 00 BE 3E B8 11" → lista dos PIDs ligados
  const h = r.replace(/\s/g, ''), i = h.indexOf(hex2(0x40 + modo) + hex2(pid));
  if (i < 0) return null;
  const v = parseInt(h.substr(i + 4, 8), 16);
  if (!Number.isFinite(v)) return null;
  const out = [];
  for (let b = 0; b < 32; b++) if ((v >>> (31 - b)) & 1) out.push(pid + b + 1);
  return out;
};
async function servico(L, nome, cmds, timeout = 1500) {
  const cont = {};
  let seguidos = 0;
  for (const [i, c] of cmds.entries()) {
    if (parar) return;
    prog(`${nome}: ${i + 1}/${cmds.length}`);
    const x = await pergunta(c, timeout), t = tipo(x.r, c);
    cont[t] = (cont[t] || 0) + 1;
    if (t === 'ok') { L.add(`${c.padEnd(10)} ${x.r}  (${x.ms} ms)`); log(`${c} -> ${x.r}`); descoberto(c); }
    else L.add(`${c.padEnd(10)} ${x.r}`);
    // serviço que a central não tem (recusa "11"/"7F") ou adaptador que não entende ("?"): não insiste
    seguidos = t === 'neg:11' || t === '?' ? seguidos + 1 : 0;
    if (seguidos >= 12 && i === seguidos - 1) { L.add(`# ${nome}: a central não tem esse serviço, pulei o resto`); break; }
  }
  L.add(`# ${nome}: ${Object.entries(cont).map(([k, v]) => `${k}=${v}`).join(' ')}`);
}
const faixa = (pre, de, ate, fmt = hex2, pula = []) => { const o = []; for (let i = de; i <= ate; i++) if (!pula.includes(i)) o.push(pre + fmt(i)); return o; };
async function varredura() {
  const L = lote('varredura');
  L.add(`# varredura ${new Date().toLocaleString('pt-BR')}`);
  for (const c of ['ATI', 'AT@1', 'ATDP', 'ATDPN', 'ATKW', 'ATRV']) { const x = await envia(c, 2000); L.add(`${c.padEnd(10)} ${x.r}`); log(`${c} -> ${x.r}`); }
  // modo 01: o mapa do que existe e depois todos os 256 números (às vezes a central responde fora do mapa)
  const sup = [];
  for (let base = 0; base <= 0xE0; base += 0x20) {
    const x = await pergunta('01' + hex2(base), 4000), b = bits(x.r, 1, base);
    L.add(`${('01' + hex2(base)).padEnd(10)} ${x.r}`);
    if (!b) break;
    sup.push(...b.filter(p => p % 0x20));
    if (!b.includes(base + 0x20)) break;
  }
  L.add(`# modo 01 no mapa: ${sup.map(hex2).join(' ')}`);
  await servico(L, 'modo 01', faixa('01', 1, 0xFF, hex2, [0x20, 0x40, 0x60, 0x80, 0xA0, 0xC0, 0xE0]));
  for (const p of sup) { if (parar) return; const x = await pergunta('01' + hex2(p), 1500); L.add(`${('01' + hex2(p)).padEnd(10)} ${x.r}  (de novo)`); }
  await servico(L, 'retrato do defeito (02)', ['0200', '0202', ...sup.map(p => '02' + hex2(p) + '00')]);
  await servico(L, 'defeitos', ['03', '07', '0A', '1802FF00', '1800FF00', '1300', '12']);
  await servico(L, 'sondas (05)', faixa('05', 0, 0x0A).flatMap(c => [c + '01', c + '02', c + '05', c + '06']));
  await servico(L, 'testes (06)', faixa('06', 0, 0xFF));
  await servico(L, 'identificação (09, sem o chassi)', faixa('09', 0, 0xFF, hex2, [2]));
  await servico(L, 'identificação do fabricante (1A)', faixa('1A', 0, 0xFF));
  await servico(L, 'blocos do fabricante (21)', faixa('21', 0, 0xFF));
  await servico(L, 'manter (3E)', ['3E', '3E00', '3E01']);
  // modo 22: só uma amostra (o inteiro são 65 mil números; se a central tiver o serviço, o modo pesquisa do painel faz o resto)
  await servico(L, 'modo 22 (amostra)', [...faixa('2200', 0, 0x1F), ...faixa('2201', 0, 0x0F), ...faixa('22F1', 0x80, 0x9F), ...faixa('2210', 0, 0x0F)]);
  L.fim();
  prog('varredura pronta');
}

// 2) escuta passiva: o que passa no fio sem ninguém perguntar
async function escuta() {
  const L = lote('escuta');
  await envia('ATH1'); await envia('ATS1');
  for (let i = 0; i < 3 && !parar; i++) {
    prog(`escutando ${i + 1}/3 (20 s)`);
    const r = await elm.monitor(20000);
    L.add(`# escuta ${i + 1} (20 s):\n${r}`);
    log(`escuta ${i + 1}: ${r.split(/\r|\n/).filter(Boolean).length} linhas`);
  }
  await envia('ATS0'); await envia('ATH0');
  L.fim(); prog('escuta pronta');
}

// 3) outras centrais (câmbio, ABS, airbag…): tenta abrir conversa em cada endereço, pelas três formas da linha K
// (ou pelos endereços do CAN, se o carro for CAN). Leva de 30 min a 1h30; dá para parar e retomar.
const PRIMEIRO = [0x10, 0x11, 0x12, 0x17, 0x18, 0x19, 0x1A, 0x20, 0x28, 0x29, 0x2A, 0x33, 0x40, 0x41, 0x50, 0x58, 0x60, 0x6A, 0x71, 0x72];
async function restaura() { await envia('ATZ', 4000); await elm.initAdapter(); if (await elm.initEcu()) elm.state = State.CONNECTED; }
async function centrais(principais = false) {
  const L = lote('centrais');
  const dpn = (await envia('ATDPN')).r, can = /A?[6-9]\s*$/i.test(dpn);
  L.add(`# protocolo da central do motor: ${dpn} (${can ? 'CAN' : 'linha K'})`);
  const sondas = ['3E', '1A80', '1A87', '1A90', '1A91', '1A9B', '2101', '2102', '0100', '03', '1802FF00'];
  const achou = async (nome) => {
    L.add(`## RESPONDEU: ${nome}`); log(`>>> central encontrada: ${nome}`);
    for (const c of sondas) { const x = await envia(c, 2500); L.add(`   ${c.padEnd(10)} ${x.r}`); }
    L.envia();
  };
  await envia('ATH1');
  if (can) {
    for (let id = 0x700; id <= 0x7FF && !parar; id++) {
      if (id % 8 === 0) prog(`CAN ${id.toString(16)}`);
      await envia('ATSH' + id.toString(16).toUpperCase());
      const x = await envia('3E00', 600);
      if (tipo(x.r) === 'ok' || /^7F/.test(x.r.replace(/\s/g, '').slice(3))) await achou(`CAN ${id.toString(16)} (${x.r})`);
    }
  } else {
    // o KW902 não aceita ATSI/ATFI: adaptador zerado e a conversa abre sozinha no primeiro pedido. No 5 (KWP rápido,
    // o da central do motor) o endereço vai no cabeçalho; no 4 e no 3 (início lento) vai no ATIIA.
    // Depois do ATZ a linha precisa ficar quieta uns segundos (a central anterior ainda acha que a conversa está aberta):
    // sem essa pausa todo endereço dá "BUS INIT: ERROR" (05/12: a do motor, endereço 10, só respondeu com a pausa).
    const feitos = principais ? [] : pega('centrais', []);             // "protocolo:endereço" já tentados
    let semIIA = false;
    const ordem = principais ? PRIMEIRO : [...PRIMEIRO, ...Array.from({ length: 256 }, (_, n) => n).filter(n => !PRIMEIRO.includes(n) && n !== 0xF1)];
    for (const sp of ['5', '4', '3']) {
      for (const [k, a] of ordem.entries()) {
        if (parar || (sp !== '5' && semIIA)) break;
        const ad = hex2(a), chave = `${sp}:${ad}`;
        if (feitos.includes(chave)) continue;
        prog(`linha K, protocolo ${sp}: endereço ${ad} (${k + 1}/${ordem.length})`);
        await envia('ATZ', 4000); await envia('ATE0'); await envia('ATS1'); await envia('ATH1');
        await envia('ATSP' + sp);
        if (sp === '5') await envia(`ATSH81${ad}F1`);
        else if ((await envia('ATIIA' + ad)).r.trim() === '?') { semIIA = true; L.add('# o adaptador não aceita ATIIA: só o protocolo 5'); break; }
        await sleep(6000);
        const x = await envia('3E', 9000);
        const r = x.r.replace(/SEARCHING\.*|BUS INIT:?\s*\.*\s*(OK)?/gi, '').replace(/\s+/g, ' ').trim();
        L.add(`${ad} p${sp}: ${x.r.replace(/\s+/g, ' ').trim()}`);
        // início aceito (BUS INIT OK), dados ou recusa: tem central ali
        if (/BUS INIT:?\s*\.*\s*OK/i.test(x.r) || /^([0-9A-F]{2} ?)+$/i.test(r)) await achou(`endereço ${ad} pelo protocolo ${sp}`);
        feitos.push(chave); if (!principais) guarda('centrais', feitos);
      }
    }
    if (!parar && !principais) guarda('centrais', []);                              // terminou: a próxima vez começa do zero
  }
  await restaura();
  L.fim(); prog('procura de centrais pronta');
}

// 4) modo 22 inteiro (0000 a FFFF) na central do motor: umas 4 a 6 horas. Guarda onde parou e continua depois.
async function modo22() {
  const L = lote('modo22');
  const st = pega('m22', { i: 0, achados: 0, cont: {} });
  if (st.i >= 65536) Object.assign(st, { i: 0, achados: 0, cont: {} });
  L.add(`# modo 22 a partir de ${hex4(st.i)} (${new Date().toLocaleString('pt-BR')})`);
  const a0 = performance.now(), i0 = st.i;
  let seguidos = 0;
  for (; st.i < 65536 && !parar; st.i++) {
    const c = '22' + hex4(st.i), x = await pergunta(c, 1500), t = tipo(x.r, c);
    if (morta(x.r)) break;                                             // parou de esperar (botão Parar)
    st.cont[t] = (st.cont[t] || 0) + 1;
    if (t === 'ok') { st.achados++; L.add(`${c}  ${x.r}  (${x.ms} ms)`); log(`${c} -> ${x.r}`); descoberto(c); }
    seguidos = t === 'neg:11' || t === '?' ? seguidos + 1 : 0;
    if (seguidos >= 32 && st.i - seguidos < i0 + 1) { L.add('# a central não tem o serviço 22: parei'); st.i = 65536; break; }
    if (st.i % 64 === 0) {
      guarda('m22', st);
      const vel = (st.i - i0 + 1) / ((performance.now() - a0) / 1000), falta = (65536 - st.i) / Math.max(vel, 0.01);
      prog(`modo 22: ${hex4(st.i)} · ${st.achados} responderam · faltam ~${Math.round(falta / 60)} min`);
    }
  }
  guarda('m22', st);
  L.add(`# modo 22 até ${hex4(Math.min(st.i, 65535))}: ${Object.entries(st.cont).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  L.fim();
}

// 5) gravação andando: a velocidade crua (para achar por que zera ao soltar o acelerador), ou tudo o que já respondeu
async function grava(tudo) {
  const L = lote(tudo ? 'gravacao-tudo' : 'gravacao');
  const extra = tudo ? pega('descobertos', []).filter(c => !['010D', '010C', '0111', '0104'].includes(c)) : [];
  const cmds = ['010D', '010C', '0111', '0104', ...extra];
  L.add(`# t(s) | ${cmds.join(' | ')}   (resposta crua e ms)`);
  log(`gravando ${cmds.length} leituras por volta… ande normalmente, acelere e solte algumas vezes`);
  const a = performance.now();
  let n = 0;
  while (!parar) {
    const v = [];
    for (const c of cmds) { const x = await envia(c, 1000); v.push(`${x.r} (${x.ms})`); if (parar) break; }
    if (!conectado()) { log('conexão caiu; esperando voltar'); await sleep(3000); continue; }
    L.add(`${((performance.now() - a) / 1000).toFixed(2)} | ${v.join(' | ')}`);
    const kmh = (/410D([0-9A-F]{2})/i.exec(v[0].replace(/\s/g, '')) || [])[1];
    if (++n % 5 === 0) prog(`gravando: ${n} voltas · ${kmh ? parseInt(kmh, 16) + ' km/h' : 'sem velocidade'}`);
  }
  L.fim();
}

const TAREFAS = {
  sessao: ['Sessão curta (~20 min): varredura, escuta e centrais principais', async () => { await varredura(); if (!parar) await escuta(); if (!parar) await centrais(true); }],
  varredura: ['Varredura completa (~10 min)', varredura],
  escuta: ['Escuta passiva (1 min)', escuta],
  centraisprincipais: ['Centrais principais (~5 min)', () => centrais(true)],
  centrais: ['Todas as centrais (até 1h30)', () => centrais(false)],
  modo22: ['Modo 22 inteiro (horas)', modo22],
  gravar: ['Gravar velocidade (andando)', () => grava(false)],
  gravartudo: ['Gravar tudo o que respondeu (andando)', () => grava(true)],
};
for (const [k, [nome, fn]] of Object.entries(TAREFAS)) {
  const b = Object.assign(document.createElement('button'), { textContent: nome, disabled: true });
  b.dataset.tarefa = k; if (k === 'modo22') b.id = 'b22';
  b.onclick = () => roda(nome, fn);
  $('tarefas').append(b);
}

// ---------------------------------------------------------------------------
// controle remoto: comandos de leitura e tarefas chegam pelo ntfy
if (remoto) {
  $('remoto').textContent = 'controle remoto: ligado'; $('remoto').className = 'st ok';
  const es = new EventSource(`https://ntfy.sh/${canal}-cmd/sse`);
  es.onopen = () => log('controle remoto conectado');
  es.onmessage = async e => {
    let m, p;
    try { m = JSON.parse(e.data); p = JSON.parse(m.message); } catch { return; }
    if (m.event !== 'message') return;
    if (p.acao === 'parar') { parar = true; log('(remoto) parar'); return; }
    if (p.acao === 'estado') {
      publica('estado', JSON.stringify({ conectado: conectado(), estado: elm.state, tela: $('st').textContent, protocolo: limpa(elm.protocol || ''), tarefa, prog: $('prog').textContent, m22: pega('m22', null)?.i, descobertos: pega('descobertos', []).length, erro: elm.err }));
      return;
    }
    if (p.acao === 'log') { publica('log', linhas.slice(-(p.n || 80)).join('\n')); return; }
    if (p.acao === 'zerar' && !tarefa) { for (const k of ['m22', 'centrais', 'descobertos']) localStorage.removeItem('scan.' + k); log('(remoto) progresso zerado'); return; }
    if (TAREFAS[p.acao]) { roda(TAREFAS[p.acao][0], TAREFAS[p.acao][1]); return; }
    const lista = Array.isArray(p.lista) ? p.lista.slice(0, 500) : p.c ? [p.c] : [];
    if (!lista.length) return;
    const res = [];
    for (const c of lista) {
      const x = String(c).toUpperCase().startsWith('ATMA') ? { c, r: await elm.monitor(Math.min(60000, p.t || 10000)), ms: 0 } : await envia(String(c), Math.min(30000, p.t || 2000));
      res.push(x); log(`(remoto) ${x.c} -> ${x.r.slice(0, 200)}  (${x.ms} ms)`);
    }
    publica('resp ' + (p.id || ''), JSON.stringify({ id: p.id, res }));
  };
  es.onerror = () => {};
}
log('página pronta. Clique em "Conectar ao adaptador" e escolha o KONNWEI (aperte o botão dele se não aparecer).');
estado();

// volta ao painel trocando a página (sem somar ao histórico): o "Sair do app" do painel só fecha com uma página só
document.querySelector('a.volta')?.addEventListener('click', e => { e.preventDefault(); location.replace('./'); });

// tela sempre acesa enquanto o scanner está aberto: com a tela apagada o Android pausa a página e a tarefa para no meio
let trava = null;
async function acesa() {
  if (document.visibilityState !== 'visible' || (trava && !trava.released)) return;
  try { trava = await navigator.wakeLock?.request('screen'); } catch {}
}
document.addEventListener('visibilitychange', acesa);
document.addEventListener('click', acesa);
acesa();
