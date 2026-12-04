// Toca a lista do standby e da página Vídeos, em ordem aleatória: vídeos (até acabar),
// GIF/WebP animados e animações retrô (ficam um tempo fixo, pois não têm fim).
import { ANIMS } from './anims.js';
import { TELA } from './cenas.js';

const BAG = 'tr4.baralho';                                            // o que ainda falta passar nesta rodada
const FALHA_MS = 3 * 60000;                                           // cena que pulou por falta de dados fica de lado esse tempo
const falhou = new Map();                                             // chave → quando pulou (vale para o standby e a página Vídeos)
const key = it => `${it.kind}|${it.anim || it.id || it.url}`;     // vídeos pelo id guardado (o endereço blob: muda a cada vez que o app abre)
const recente = k => Date.now() - (falhou.get(k) || 0) < FALHA_MS;

export class Player {
  // box: elemento onde as mídias entram; items(): [{ kind: 'video'|'image'|'anim', url?, anim?, weight? }] (weight: chance relativa, padrão 1)
  // opts: { clipMs(): tempo de GIF/animação, color(): cor das animações }
  constructor(box, items, opts) {
    Object.assign(this, { box, items, opts, on: false, cur: null, last: -1, timer: 0, raf: 0, t0: 0 });
    this.video = Object.assign(document.createElement('video'), { muted: true, playsInline: true });
    this.img = document.createElement('img');
    this.img.alt = '';
    this.canvas = document.createElement('canvas');
    for (const el of [this.canvas, this.img, this.video]) { el.className = 'media'; el.hidden = true; box.prepend(el); }
    this.video.addEventListener('ended', () => this.next());
    this.video.addEventListener('error', () => { if (this.on && this.cur?.kind === 'video') { clearTimeout(this.timer); this.timer = setTimeout(() => this.next(), 500); } });
  }

  get empty() { return !this.items().length; }

  // voltou logo depois de parar (standby saiu e entrou de novo): continua no mesmo item em vez de sortear outro
  start() {
    if (this.on) return;
    this.on = true;
    const volta = this.prev && performance.now() - this.stopAt < 30000 && this.items().find(x => key(x) === key(this.prev));
    this.next(volta || undefined);   // o item atual da lista (o antigo pode ter link de vídeo vencido)
  }

  // começa por um item escolhido (ex.: "ver" uma animação nas configurações)
  show(item) { this.on = true; this.next(item); }

  stop() {
    if (!this.on) return;
    this.on = false;
    this.clear();
    this.prev = this.cur; this.stopAt = performance.now();
    this.cur = null;
  }

  clear() {
    clearTimeout(this.timer);
    cancelAnimationFrame(this.raf);
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
    this.img.removeAttribute('src');
    this.video.hidden = this.img.hidden = this.canvas.hidden = true;
  }

  // Baralho: cada item passa uma vez, em ordem embaralhada, antes de algum repetir. Fica guardado no aparelho
  // (o painel reabre a cada vez que o carro liga) e é o mesmo para o standby e a página Vídeos.
  // weight < 1: entra só em parte das rodadas (o Johnny, que tem muitas cenas, entra em 1 de cada 4).
  pick(list, avoid) {
    if (list.length < 2) return 0;
    const keys = list.map(key), ex = keys[avoid];
    let bag = []; try { bag = JSON.parse(localStorage.getItem(BAG) || '[]'); } catch {}
    bag = bag.filter(k => keys.includes(k));
    if (bag.length > 1 && bag[0] === ex) bag.push(bag.shift());
    if (!bag.length) {                                                    // acabou a rodada: embaralha uma nova
      bag = keys.filter((k, j) => Math.random() < (list[j].weight ?? 1));
      if (bag.length < 2) bag = [...keys];
      for (let j = bag.length - 1; j > 0; j--) { const r = Math.floor(Math.random() * (j + 1)); [bag[j], bag[r]] = [bag[r], bag[j]]; }
      if (bag[0] === ex) bag.push(bag.shift());                         // o que acabou de passar não abre a rodada
    }
    // sem internet as cenas de dados pulam em 1 s: as que acabaram de pular esperam no fim do baralho
    const j = bag.findIndex(k => !recente(k));
    if (j < 0) {                                                      // só sobraram as que pularam: repete outra enquanto isso
      const livres = keys.filter(k => !recente(k) && k !== ex);
      if (livres.length) return keys.indexOf(livres[Math.floor(Math.random() * livres.length)]);
    }
    const k = bag.splice(j < 0 ? 0 : j, 1)[0];
    try { localStorage.setItem(BAG, JSON.stringify(bag)); } catch {}
    return keys.indexOf(k);
  }

  sorteia(list) {
    const same = (a, b) => !!a && !!b && key(a) === key(b);
    let i = this.up && !recente(key(this.up)) ? list.findIndex(x => same(x, this.up)) : -1;           // o que já tinha sido sorteado como o próximo
    if (i < 0 || (i === this.last && list.length > 1)) i = this.pick(list, this.last);
    this.last = i;
    return list[i];
  }

  next(chosen) {
    if (!this.on) return;
    this.clear();
    const list = this.items();
    if (!chosen && !list.length) { this.cur = null; return; }
    const same = (a, b) => !!a && !!b && key(a) === key(b);
    const it = this.cur = chosen || this.sorteia(list);
    // já sorteia o seguinte e pede o que ele precisa da internet, para ele abrir pronto quando chegar a vez
    // (com um item escolhido, o próximo sorteado continua o mesmo, se já tinha um)
    if (!chosen || !this.up) this.up = list.length > 1 ? list[this.pick(list, Math.max(0, list.findIndex(x => same(x, it))))] : null;
    if (this.up?.kind === 'anim') { try { ANIMS[this.up.anim]?.prep?.(); } catch {} }
    if (it.kind === 'video') {
      this.video.hidden = false;
      this.video.muted = !this.opts.sound?.();                          // som dos vídeos: botão no standby
      this.video.volume = this.opts.volume?.() ?? 1;
      this.video.src = it.url;
      // sem toque na tela o Chrome pode bloquear vídeo com som: toca mudo em vez de ficar parado
      this.video.play().catch(() => { if (this.cur === it && !this.video.muted) { this.video.muted = true; this.video.play().catch(() => {}); } });
      this.timer = setTimeout(() => this.next(), 40 * 60000);        // garantia, se o vídeo travar sem acabar
      return;
    }
    if (it.kind === 'image') { this.img.hidden = false; this.img.src = it.url; }
    else { this.canvas.hidden = false; this.t0 = performance.now(); this.animate(ANIMS[it.anim]); }
    const whole = it.kind === 'anim' && ANIMS[it.anim].untilDone;    // algumas animações vão até o fim (com limite)
    this.timer = setTimeout(() => this.next(), whole ? ANIMS[it.anim].maxMs || 4 * 60000 : this.opts.clipMs());
  }

  // a animação terminou; se foi logo no começo, ela não tinha o que mostrar (sem internet ou sem dados)
  acabou() {
    const it = this.cur;
    if (it?.kind === 'anim' && performance.now() - this.t0 < 4000) {
      const k = key(it);
      if (recente(k)) {                                               // já tinha falhado e voltou (não sobrou outra): espera em vez de piscar
        cancelAnimationFrame(this.raf); clearTimeout(this.timer);
        this.timer = setTimeout(() => this.next(), 5000);
        return;
      }
      falhou.set(k, Date.now());
      try {                                                           // volta para o baralho, para passar mais tarde nesta rodada
        const bag = JSON.parse(localStorage.getItem(BAG) || '[]');
        if (!bag.includes(k)) { bag.push(k); localStorage.setItem(BAG, JSON.stringify(bag)); }
      } catch {}
      this.opts.log?.(`cena pulada (sem dados agora): ${it.anim}`);
    }
    this.next();
  }

  animate(draw) {
    const c = this.canvas, ctx = c.getContext('2d'), t0 = performance.now();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);                               // sem sobra da animação anterior
    let lastFrame = 0;
    const frame = now => {
      this.raf = requestAnimationFrame(frame);
      if (now - lastFrame < 30) return;                                   // ~30 quadros/s bastam
      lastFrame = now;
      const dpr = Math.min(devicePixelRatio || 1, 2), w = c.clientWidth, h = c.clientHeight;
      if (!w || !h) return;
      if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
        c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      TELA.canvas = c;                                                     // para o texto da cena saber onde estão os cantos da moldura
      const rel = this.opts.relogio; TELA.relogio = !!(typeof rel === 'function' ? rel() : rel);   // standby: relógio no canto da cena
      if (draw(ctx, w, h, (now - t0) / 1000, this.opts.color()) === true) this.acabou();   // a animação terminou
    };
    this.raf = requestAnimationFrame(frame);
  }
}
