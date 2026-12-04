// Scanner OBD (só leitura): conecta no adaptador como o painel, faz uma varredura do que a central responde,
// grava a velocidade crua andando, e aceita comandos de leitura enviados de longe pelo ntfy.sh
// (canal na URL: scanner.html?c=…; comandos chegam em <c>-cmd e as respostas saem em <c>-res).
import { ElmBleSource, State } from './obd.js';

const $ = id => document.getElementById(id);
const hex2 = n => n.toString(16).toUpperCase().padStart(2, '0');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const limpa = r => r.replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------------------
// o que pode ser enviado à central: só pedidos de leitura
const MODOS_LEITURA = new Set(['01', '02', '03', '05', '06', '07', '09', '0A', '12', '13', '17', '18', '19', '1A', '21', '22', '3E', '81', '82']);
const AT_PROIBIDO = /^AT(PP|@3|BRD|BRT|LP)/;                     // grava na memória do adaptador, muda velocidade, desliga
export function permitido(c) {
  const s = c.toUpperCase().replace(/\s+/g, '');
  if (!s) return false;
  if (s.startsWith('AT') || s.startsWith('ST')) return s.startsWith('AT') && !AT_PROIBIDO.test(s);
  return /^[0-9A-F]+$/.test(s) && s.length % 2 === 0 && s.length <= 14 && MODOS_LEITURA.has(s.slice(0, 2));
}

// ---------------------------------------------------------------------------
// registro na tela (e para baixar)
const linhas = [];
const t0 = Date.now();
function log(m) {
  const l = `${((Date.now() - t0) / 1000).toFixed(1).padStart(7)}  ${m}`;
  linhas.push(l);
  const el = $('log'), fim = el.scrollTop + el.clientHeight >= el.scrollHeight - 30;
  el.textContent += l + '\n';
  if (el.textContent.length > 400000) el.textContent = el.textContent.slice(-300000);
  if (fim) el.scrollTop = el.scrollHeight;
}
function baixar(nome, texto) {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([texto], { type: 'text/plain' })), download: nome });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
$('btnBaixar').onclick = () => baixar(`obd-registro-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.txt`, linhas.join('\n'));

// ---------------------------------------------------------------------------
// conexão: a mesma do painel, mas sem o laço de leitura (aqui quem manda é a varredura ou o controle remoto)
class Scanner extends ElmBleSource { loop() {} }
const elm = new Scanner(m => log('obd: ' + m));
let ocupado = false;
function estado() {
  const ok = elm.device?.gatt.connected && elm.tx;
  $('st').textContent = !ok ? 'desconectado' : elm.state === State.CONNECTED ? 'conectado à central' : elm.state === State.WAIT_ECU ? 'adaptador ok, central não respondeu' : elm.state;
  $('st').className = 'st ' + (ok && elm.state === State.CONNECTED ? 'ok' : ok ? '' : 'bad');
  for (const b of ['btnScan', 'btnGrava', 'btnCmd']) $(b).disabled = !ok;
  $('btnScan').disabled ||= ocupado;
}
setInterval(estado, 1000);
$('btnCon').onclick = async () => {
  try {
    const dev = await elm.pick();
    log('adaptador escolhido: ' + (dev.name || dev.id));
    await elm.connect(dev);
    log(`pronto: estado=${elm.state} protocolo=${limpa(elm.protocol || '?')}`);
  } catch (e) { log('não conectou: ' + e.message); }
  estado();
};

// um comando, com tempo de resposta
async function envia(c, timeout = 2000) {
  if (!permitido(c)) { log(`RECUSADO (não é só leitura): ${c}`); return { c, r: 'RECUSADO', ms: 0 }; }
  if (!elm.tx || !elm.device?.gatt.connected) return { c, r: 'SEM CONEXAO', ms: 0 };
  const a = performance.now();
  const r = limpa(await elm.cmd(c.toUpperCase().replace(/\s+/g, ''), timeout));
  const ms = Math.round(performance.now() - a);
  return { c, r, ms };
}
$('btnCmd').onclick = async () => { const c = $('cmd').value.trim(); if (!c) return; const x = await envia(c); log(`${x.c} -> ${x.r}  (${x.ms} ms)`); };
$('cmd').addEventListener('keydown', e => { if (e.key === 'Enter') $('btnCmd').click(); });

// ---------------------------------------------------------------------------
// varredura: tudo o que a central sabe responder (padrão OBD e os pedidos próprios da Mitsubishi)
const bits = (r, modo, pid) => {                                       // "41 00 BE 3E B8 11" → lista dos PIDs ligados
  const h = r.replace(/\s/g, ''), i = h.indexOf(hex2(0x40 + modo) + hex2(pid));
  if (i < 0) return null;
  const v = parseInt(h.substr(i + 4, 8), 16);
  if (!Number.isFinite(v)) return null;
  const out = [];
  for (let b = 0; b < 32; b++) if ((v >>> (31 - b)) & 1) out.push(pid + b + 1);
  return out;
};
const responde = r => /^[0-9A-F ]+$/i.test(r) && !/^7F/i.test(r.replace(/\s/g, ''));

async function varredura() {
  if (ocupado) return null;
  ocupado = true; estado();
  const out = [], reg = x => { out.push(`${x.c.padEnd(8)} ${x.r}  (${x.ms} ms)`); log(`${x.c} -> ${x.r}  (${x.ms} ms)`); return x; };
  const prog = s => { $('prog').textContent = s; };
  try {
    out.push(`# varredura ${new Date().toLocaleString('pt-BR')}`);
    for (const c of ['ATI', 'AT@1', 'ATDP', 'ATDPN', 'ATRV']) reg(await envia(c, 2000));
    // modo 01: quais sensores existem, e o valor de cada um (duas vezes, para ver se muda)
    const pids = [];
    for (let base = 0; base <= 0xC0; base += 0x20) {
      const x = reg(await envia('01' + hex2(base), 4000)), b = bits(x.r, 1, base);
      if (!b) break;
      pids.push(...b.filter(p => p % 0x20));
      if (!b.includes(base + 0x20)) break;
    }
    out.push(`# modo 01 suportados: ${pids.map(hex2).join(' ')}`);
    for (const [i, p] of pids.entries()) { prog(`modo 01: ${i + 1}/${pids.length}`); reg(await envia('01' + hex2(p), 2000)); reg(await envia('01' + hex2(p), 2000)); }
    // modo 09 (identificação; o chassi/VIN fica de fora), defeitos gravados, pendentes e permanentes
    prog('identificação e defeitos');
    const m9 = bits(reg(await envia('0900', 4000)).r, 9, 0) || [];
    for (const p of m9.filter(p => p !== 2 && p !== 1 && p < 0x20)) reg(await envia('09' + hex2(p), 4000));
    for (const c of ['03', '07', '0A', '0200']) reg(await envia(c, 4000));
    // pedidos próprios do fabricante (KWP2000): identificação da central e blocos de dados
    for (let p = 0x80; p <= 0x9F; p++) { prog(`identificação 1A: ${hex2(p)}`); const x = await envia('1A' + hex2(p), 1500); if (responde(x.r)) reg(x); else out.push(`${x.c.padEnd(8)} ${x.r}`); }
    let blocos = 0;
    for (let p = 0x01; p <= 0xFF; p++) {
      prog(`blocos 21: ${hex2(p)} (${blocos} responderam)`);
      const x = await envia('21' + hex2(p), 1500);
      if (responde(x.r)) { blocos++; reg(x); } else out.push(`${x.c.padEnd(8)} ${x.r}`);
    }
    out.push(`# fim: ${blocos} blocos 21 responderam`);
    prog(`varredura pronta (${blocos} blocos do fabricante)`);
    log('varredura pronta');
    return out.join('\n');
  } catch (e) { log('varredura parou: ' + e.message); prog('varredura parou: ' + e.message); return out.join('\n'); }
  finally { ocupado = false; estado(); }
}
$('btnScan').onclick = async () => {
  const txt = await varredura();
  if (!txt) return;
  baixar('obd-varredura.txt', txt);
  await publica('varredura', txt);
};

// ---------------------------------------------------------------------------
// gravação: velocidade, rotação, acelerador e carga crus, o mais rápido possível, para ver o que a central
// responde quando você solta o acelerador (o painel às vezes mostra 0 nessa hora)
let gravando = false, grav = [];
async function gravar() {
  if (gravando) { gravando = false; return; }
  gravando = true; grav = ['# t(s) | 010D velocidade | 010C rpm | 0111 acelerador | 0104 carga   (resposta crua e ms)'];
  $('btnGrava').textContent = 'Parar gravação';
  log('gravando… ande normalmente, acelere e solte algumas vezes');
  const a = performance.now();
  let ultimoEnvio = Date.now(), n = 0;
  while (gravando && elm.device?.gatt.connected) {
    const v = [];
    for (const c of ['010D', '010C', '0111', '0104']) { const x = await envia(c, 1000); v.push(`${x.r} (${x.ms})`); }
    const kmh = (/410D([0-9A-F]{2})/i.exec(v[0].replace(/\s/g, '')) || [])[1];
    grav.push(`${((performance.now() - a) / 1000).toFixed(2)} | ${v.join(' | ')}`);
    if (++n % 10 === 0) $('prog').textContent = `gravando: ${n} leituras · ${kmh ? parseInt(kmh, 16) + ' km/h' : 'sem velocidade'}`;
    if (Date.now() - ultimoEnvio > 120000) { ultimoEnvio = Date.now(); publica('gravacao-parcial', grav.join('\n')); }   // vai mandando, caso a página feche
  }
  gravando = false;
  $('btnGrava').textContent = 'Gravar velocidade';
  log(`gravação parada: ${n} leituras`);
  baixar('obd-gravacao.txt', grav.join('\n'));
  await publica('gravacao', grav.join('\n'));
}
$('btnGrava').onclick = gravar;

// ---------------------------------------------------------------------------
// controle remoto pelo ntfy.sh (só se a página foi aberta com ?c=…)
const canal = new URLSearchParams(location.search).get('c') || '';
async function publica(titulo, corpo) {
  if (!canal) return;
  try {
    const r = await fetch(`https://ntfy.sh/${canal}-res`, { method: 'POST', body: corpo, headers: { Title: titulo, ...(corpo.length > 3500 ? { Filename: titulo + '.txt' } : {}) } });
    log(r.ok ? `enviado ao Claude: ${titulo}` : `não consegui enviar (${r.status})`);
  } catch (e) { log('não consegui enviar: ' + e.message); }
}
if (/^[A-Za-z0-9_-]{12,64}$/.test(canal)) {
  $('remoto').textContent = 'controle remoto: ligado'; $('remoto').className = 'st ok';
  const es = new EventSource(`https://ntfy.sh/${canal}-cmd/sse`);
  es.onopen = () => log('controle remoto conectado');
  es.onmessage = async e => {
    let m, p;
    try { m = JSON.parse(e.data); p = JSON.parse(m.message); } catch { return; }
    if (m.event !== 'message') return;
    if (p.acao === 'varredura') { const t = await varredura(); if (t) publica('varredura', t); return; }
    if (p.acao === 'gravar') { if (!gravando) gravar(); return; }
    if (p.acao === 'parar') { gravando = false; return; }
    if (p.acao === 'estado') { publica('estado', JSON.stringify({ conectado: !!elm.device?.gatt.connected, estado: elm.state, protocolo: limpa(elm.protocol || ''), ocupado, gravando, erro: elm.err })); return; }
    const lista = Array.isArray(p.lista) ? p.lista.slice(0, 300) : p.c ? [p.c] : [];
    if (!lista.length) return;
    const res = [];
    for (const c of lista) { const x = await envia(String(c), Math.min(30000, p.t || 2000)); res.push(x); log(`(remoto) ${x.c} -> ${x.r}  (${x.ms} ms)`); }
    publica('resp ' + (p.id || ''), JSON.stringify({ id: p.id, res }));
  };
  es.onerror = () => {};
}
log('página pronta. Toque em "Conectar ao adaptador" e escolha o KONNWEI (aperte o botão dele se não aparecer).');
estado();
