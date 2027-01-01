'use strict';

/* Dig: the collection as a box of sleeves you flip through.
 *
 * The first half is arithmetic — where each sleeve stands for a given position
 * in the box — kept free of the DOM so tests/test_dig.js can check it. The
 * second half, mount(), draws it and turns fingers, wheel and keys into that
 * position. It does not use the browser's own scrolling, which speeds up with
 * every flick in a row: a hand in a box does not.
 *
 * The box never sorts or groups anything. The page hands it the list the other
 * views draw and the crates grouping.js cut it into, so the order in the box
 * is always the order on the shelf.
 *
 * Positions: `p` is the sleeve facing you, and may be fractional mid-flip.
 * `x = i - p` is how far sleeve i is from it: above zero it stands behind,
 * below zero it has been tipped forward.
 *
 * Loaded as a plain script in the browser; required as a module by the tests. */

const VinylDig = (function () {

  const SLEEVE_MM = 315;        // a 12" sleeve, edge to edge
  const CARD_MM = 85.6;         // a bank card (ISO/IEC 7810 ID-1), the ruler everyone owns
  const DEFAULT_PX_PER_MM = 96 / 25.4;   // what a CSS inch claims, until the screen is measured
  const STEP = 76;              // how far a finger travels for one flip
  const BEHIND = 46, AHEAD = 6; // how many sleeves are drawn either side
  const FULL = 270;             // what the gaps of that many add up to, before plates
  const PACE = 11;              // flips a second, the most the box moves by itself
  const REACH = 3;              // flips one flick carries on for, at most
  const TILT = 77;              // degrees a tipped sleeve lies at

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  /* A stored scale is only believed inside what real screens are: about 50 to
   * 400 CSS pixels to the inch. */
  function cleanScale(v) {
    const n = Number(v);
    return n >= 2 && n <= 16 ? n : null;
  }

  /* The measurements of the box for a window of w by h.
   *
   * Fitted, the facing sleeve is as large as leaves room to see the ones
   * behind. At real size the sleeve is as wide as a real one and its base may
   * sit below the window, the way the bottom of a crate is out of sight; only
   * the width is ever held back, because a sleeve cut off at the sides cannot
   * be flipped. `held` says when that happened. */
  function boxFor(o) {
    const w = o.w || 0, h = o.h || 0, top = o.top, lip = o.lip;
    const under = Math.min(56, h * .07);
    let size = Math.min(w * .8, (h - lip - top) * .6), held = false;
    if (o.real) {
      const want = SLEEVE_MM * (o.pxPerMm || DEFAULT_PX_PER_MM);
      size = Math.min(want, w * .82);
      held = size < want - 1;
    }
    size = Math.max(1, size);
    const spare = h - lip - under - size - top - 8;
    const room = Math.max(40, spare, o.real ? (h - top - lip) * .28 : 0);
    const base = top + 8 + room + size;
    return { size, room, base, held,
             // Small sleeves stand on the floor of the box, unless the floor is out
             // of sight: a single would be lost down there, so it is held level
             // with the others' top edges instead.
             floor: base <= h - lip,
             // a tipped sleeve keeps its top edges in view even when the base is not
             fallen: Math.min(base, h - lip + size * .27 - 96),
             // how far a tipped sleeve has to slide to be gone behind the lip
             sink: h - lip - Math.min(base, h - lip + size * .27 - 96) + size * .28 + 10,
             width: Math.min(w, size / .8) };
  }

  /* How much thicker than a single sleeve one holding n discs is, seen edge on,
   * as a share of its side: a 315 mm sleeve gains some 3.5 mm with each disc. */
  function thickness(n) {
    n = Math.min(4, Math.max(1, Math.round(Number(n)) || 1));
    return n === 1 ? 0 : n * .0115;
  }

  /* Fits what the gaps add up to into the room there is: returns where a sleeve
   * goes for the sum of the gaps before it, and how much of an edge is left to
   * see there. The first gaps keep their size and the far ones give way, as they
   * would to the eye, so that the last sleeve drawn always reaches the back. */
  function fitInto(room, total) {
    const t = total / room;
    if (t <= 1.02) return { up: raw => raw / t, slope: () => 1 / t };
    let k = 1;
    for (let i = 0; i < 40; i++) k = 1 - Math.exp(-k * t);     // so that slope(0) is 1
    return { up: raw => room / k * (1 - Math.exp(-k * raw / room)), slope: raw => Math.exp(-k * raw / room) };
  }

  /* How high each sleeve behind the front one peeks out, from p outward.
   *
   * Gaps close with distance, and a crate's plate adds a little of its own. A
   * gap opens in step with its sleeve arriving at the front, and the furthest
   * ones in step with theirs arriving at the back, so nothing jumps between two
   * stops. The box is full to the back while there are sleeves to fill it, and
   * empties over the last of them.
   *
   * `thick(i)` is the height of sleeve i's top edge. What stands behind a thick
   * sleeve is pushed back by it, and what was tipped before it is pushed down.
   * `squash` is how much of an edge is left to see at that depth, and `tab` how
   * far a plate's tab has come up from behind the sleeves before it. */
  function stack(p, n, isStart, room, thick) {
    thick = thick || (() => 0);
    const out = [], base = Math.ceil(p);
    let raw = 0, down = 0;
    const first = Math.max(0, Math.floor(p) - AHEAD);
    for (let i = first; i < p; i++) down += thick(i) * Math.min(1, p - i);
    for (let i = first; i <= Math.min(n - 1, base + BEHIND); i++) {
      const x = i - p, plate = isStart(i);
      const row = { i, x, up: 0, squash: 1, down: 0 };
      if (x < 0) { row.down = down; down -= thick(i) * Math.min(1, -x); }
      const near = clamp((BEHIND - x) / 6, 0, 1);
      // The plate stands directly behind the sleeve before it.
      if (plate) row.plate = { x: x - 1, up: x - 1 >= 0 ? raw : 0, tab: near };
      if (i >= base) {
        raw += (14 * Math.exp(-Math.max(0, x - 1) / 10) + 3 + (plate ? 11 : 0) + (i ? thick(i - 1) : 0)) * Math.min(1, x) * near;
      }
      if (x >= 0) row.up = raw;
      out.push(row);
    }
    const fit = fitInto(room, Math.max(FULL, raw));
    out.forEach(row => {
      row.squash = fit.slope(row.up);
      row.up = fit.up(row.up);
      if (row.plate) row.plate.up = fit.up(row.plate.up);
    });
    return out;
  }

  /* How far a tipped sleeve has slid down the pile, `u` flips after it fell.
   * Slowly at first, then faster, so that by the time it is no longer drawn
   * (AHEAD + 1 flips) it has gone behind the lip rather than vanished. */
  function slide(u, box) {
    if (u <= 0) return 0;
    return 13 * u + Math.max(0, box.sink - 13 * AHEAD) * Math.pow(u / AHEAD, 2);
  }

  /* Where a sleeve of side `side` is drawn. `tilt` is zero while it stands. */
  function pose(x, up, box, side) {
    const rise = box.floor ? 0 : box.size - side;
    if (x >= 0) {
      const deep = up / box.room;
      return { y: box.base - rise - side - up, scale: 1 - .26 * deep, tilt: 0, dim: Math.min(.72, deep * .8) };
    }
    const t = -x, f = Math.min(t, 1), ease = 1 - (1 - f) * (1 - f);
    const base = box.base + (box.fallen - box.base) * ease;
    return { y: base - rise * (1 - ease) - side + 13 * f + slide(t - 1, box), scale: 1, tilt: TILT * ease, dim: .34 * f };
  }

  /* Where a flick let go at p, moving v flips a second, comes to rest. Only
   * this flick counts: nothing is added up from the ones before it. */
  function rest(p, v, n) {
    return clamp(Math.round(p + clamp(v * .2, -REACH, REACH)), 0, Math.max(0, n - 1));
  }

  /* One frame of moving from p towards `to`: the speed eases to the pace, holds
   * it, and eases off on arrival. Never overshoots. */
  function glide(p, v, to, dt, pace) {
    const want = clamp((to - p) * 8, -pace, pace);
    v += (want - v) * (1 - Math.exp(-dt * 34));
    const q = p + v * dt;
    if (Math.abs(to - q) < .004 || (to - p) * (to - q) < 0) return { p: to, v: 0 };
    return { p: q, v };
  }

  /* Which crate holds position i, and where in it. */
  function crateAt(crates, i) {
    let k = 0;
    while (k + 1 < crates.length && crates[k + 1].at <= i) k++;
    return k;
  }

  /* Crates as the box wants them: a name, where it starts, how many it holds. */
  function cratesFrom(groups) {
    let at = 0;
    return groups.map(g => {
      const c = { label: g.label, at, n: g.records.length,
                  letter: g.letter || '' };   // the letter an artist's own section is in
      at += c.n;
      return c;
    });
  }

  /* The list cut into n boxes of about the same size, each with its own crates.
   * A box starts where a crate does, even if that makes it up to half as big
   * again as its share. Only a crate too big for that is cut, and then each box
   * has its plate and counts its own part of it from one. */
  function split(list, groups, n) {
    const edges = [];
    if (groups) groups.reduce((at, g) => { edges.push(at); return at + g.records.length; }, 0);
    const slack = Math.max(0, Math.floor((list.length / n - 1) / 2));
    const cuts = [0];
    for (let k = 1; k < n; k++) {
      const even = Math.round(list.length * k / n);
      const near = edges.filter(e => Math.abs(e - even) <= slack).sort((a, b) => Math.abs(a - even) - Math.abs(b - even))[0];
      cuts.push(near === undefined ? even : near);
    }
    cuts.push(list.length);
    return cuts.slice(0, -1).map((from, k) => {
      const to = cuts[k + 1];
      if (!groups) return { list: list.slice(from, to), groups: null };
      const mine = [];
      groups.forEach((g, i) => {
        const a = Math.max(from, edges[i]), b = Math.min(to, edges[i] + g.records.length);
        if (a < b) mine.push({ label: g.label, records: g.records.slice(a - edges[i], b - edges[i]), letter: g.letter });
      });
      return { list: list.slice(from, to), groups: mine };
    });
  }

  const FACES = ["700 17px 'Courier Prime',monospace", "700 18px 'Zilla Slab',serif",
                 "700 16px Inter,sans-serif", "700 15px 'Space Mono',monospace"];
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');

  /* One box. `o`:
   *   sleeve(r)   { id, title, sub, cover, hue, blur, inches } for a record
   *   onPull(r)   the facing sleeve was tapped
   *   onLeave()   back to the covers
   *   calm()      whether motion should be skipped */
  function mount(o) {
    const root = document.createElement('div');
    root.className = 'dig-one';
    root.innerHTML = `
      <div class="dig-scroll" tabindex="0" aria-label="Box of records. Up and down arrows flip, left and right change crate, Enter pulls the record out.">
        <div class="dig-box"><div class="dig-rail l"></div><div class="dig-rail r"></div><div class="dig-bin"><i class="dig-shade"></i></div></div>
        <div class="dig-lip"></div>
        <p class="dig-hint"><span>Pull down to flip, tap a sleeve to pull it out</span></p>
        <div class="dig-cap" aria-live="polite"><b></b><span></span></div>
      </div>
      <div class="dig-head">
        <button type="button" class="dig-leave" aria-label="Back to covers" title="Back to covers"><i class="ti ti-layout-grid"></i></button>
        <button type="button" class="dig-prev" aria-label="Previous crate"><i class="ti ti-chevron-left"></i></button>
        <p class="dig-now"></p>
        <button type="button" class="dig-next" aria-label="Next crate"><i class="ti ti-chevron-right"></i></button>
      </div>`;
    const q = s => root.querySelector(s);
    const sc = q('.dig-scroll'), bin = q('.dig-bin'), shade = q('.dig-shade');

    let list = [], crates = [], starts = new Map(), plates = [];
    let box = boxFor({ w: 0, h: 0, top: 0, lip: 0 }), W = 0, H = 0;
    let p = 0, front = -1, outId = null, real = false, pxPerMm = null, flipped = false;
    let goal = null, v = 0, pace = PACE, raf = 0, clock = 0;   // the move under way, if any
    let edges = [];              // how thick each sleeve of the list is
    let moving = [];             // sleeves still changing places after a new order
    const nodes = new Map();     // record id -> its sleeve, only for what is near

    function sleeveNode(r) {
      let n = nodes.get(r.id);
      if (n) return n;
      const s = o.sleeve(r);
      const el = document.createElement('button');
      el.type = 'button'; el.className = 'dig-rec' + (s.discs > 1 ? ' d' + Math.min(4, s.discs) : ''); el.tabIndex = -1; el.dataset.digId = r.id;
      el.setAttribute('aria-label', s.title + ' by ' + s.sub);
      n = { el, key: JSON.stringify(s), cover: s.cover, blur: s.blur, side: real && s.inches ? s.inches / 12 : 1,
            thick: thickness(s.discs), discs: Math.min(4, s.discs || 1), img: null };
      if (!s.cover) blank(n, s);
      bin.append(el);
      nodes.set(r.id, n);
      return n;
    }

    // A record with no cover says what it is, on its genre's colour. One whose
    // cover is on its way stays a plain dark sleeve, so it can arrive quietly.
    function blank(n, s) {
      n.el.style.backgroundColor = s.hue;
      n.el.innerHTML = `<span class="dig-blank"><b>${esc(s.title)}</b>${esc(s.sub)}</span>`;
    }

    /* Covers are kept once loaded, so a sleeve coming back into view has its
     * picture from the first frame. Least recently wanted go first. */
    const KEEP = 160;
    const covers = new Map();    // url -> { img, ready }
    function cover(url) {
      let c = covers.get(url);
      if (c) { covers.delete(url); covers.set(url, c); return c; }
      const img = new Image();
      img.alt = ''; img.decoding = 'async'; img.draggable = false;
      c = { img, ready: false, failed: false, then: [] };
      const done = ok => () => {
        c.ready = ok; c.failed = !ok;
        // from here on it must be drawn with its sleeve, not a moment after
        img.decoding = 'sync';
        c.then.splice(0).forEach(f => f());
      };
      img.onload = () => (img.decode ? img.decode().then(done(true), done(true)) : done(true)());
      img.onerror = done(false);
      img.src = url;
      covers.set(url, c);
      for (const [k, old] of covers) {
        if (covers.size <= KEEP) break;
        if (!old.img.isConnected && !old.then.length) covers.delete(k);
      }
      return c;
    }

    function loadCover(n, r) {
      if (n.img || !n.cover) return;
      const c = cover(n.cover);
      n.img = c.img;
      const show = late => {
        if (nodes.get(r.id) !== n) return;
        if (c.failed) { covers.delete(n.cover); blank(n, o.sleeve(r)); return; }
        c.img.className = (n.blur ? 'blur' : '') + (late ? ' late' : '');
        n.el.append(c.img);
      };
      if (c.ready || c.failed) show(false); else c.then.push(() => show(true));
    }

    /* Writes a style only when it changed. Moving a sleeve is free, the phone
     * slides a picture it already has; anything else makes it paint the sleeve
     * again, and fifty of those in a frame is what drops frames. */
    const written = new WeakMap();
    function set(el, k, v) {
      let was = written.get(el);
      if (!was) written.set(el, was = {});
      if (was[k] === v) return;
      was[k] = v;
      if (k[0] === '-') el.style.setProperty(k, v); else el.style[k] = v;
    }

    function put(el, x, up, z, side, down, covered) {
      const s = box.size * side, at = pose(x, up, box, s);
      at.y += down || 0;
      const left = (box.width - s) / 2;
      set(el, 'width', s + 'px');
      // Behind another full sleeve only a top edge shows, so only that much is
      // kept as a picture. Three boxes of whole ones, or one at real size, are
      // more than a graphics card will hold, and it starts dropping pieces of the
      // page. `covered` is how high the sleeve in front reaches. In steps, since a
      // new height means painting the sleeve again.
      const shows = covered === null ? s : Math.ceil((up - covered + 50) / .74 / 96) * 96;
      set(el, 'height', Math.min(s, shows) + 'px');
      set(el, 'transformOrigin', at.tilt ? '50% 100%' : '50% 0');
      set(el, 'transform', `translate(${left}px,${at.y}px) ` +
        (at.tilt ? `perspective(${box.size * 5.4}px) rotateX(${-at.tilt}deg)` : `scale(${at.scale})`));
      // The dark at the back is one still shade over them all (.dig-shade); only
      // a sleeve being tipped carries its own, in steps too small to see.
      set(el, '--dim', x < 0 ? (Math.round(at.dim * 25) / 25).toFixed(2) : '0');
      set(el, 'zIndex', z);
      set(el, 'visibility', 'visible');
    }

    const edge = i => (list[i] ? edges[i] : 0) * box.size;
    const rows = () => stack(p, list.length, i => starts.has(i), box.room, edge);

    function draw() {
      if (!list.length) return;
      const near = new Set();
      const plated = new Set();
      let covered = null;              // how high the last full-size sleeve in front reaches
      rows().forEach(row => {
        const r = list[row.i], n = sleeveNode(r), z = 3 * (list.length - row.i);
        near.add(r.id);
        if (row.plate) {
          const plate = plates[starts.get(row.i)];
          plated.add(plate);
          put(plate, row.plate.x, row.plate.up, z + 1, 1, 34 * (1 - row.plate.tab), covered);
        }
        put(n.el, row.x, row.up, z, n.side, row.down, covered);
        if (row.x > 1 && n.side === 1) covered = row.up;
        // The edge is drawn lying in the plane of the cover, so once the sleeve
        // is tipped it takes more of it to look nearly as thick.
        if (n.thick) {
          const t = pose(row.x, row.up, box, box.size).tilt * Math.PI / 180;
          const e = n.thick * box.size * row.squash / Math.max(.45, Math.cos(t)) / n.discs;
          set(n.el, '--e', Math.max(1, Math.round(e * 2) / 2) + 'px');
        }
        n.el.classList.toggle('out', r.id === outId);
        // Everything drawn gets its cover, which is many flips before it faces
        // you. Only a long hop between crates passes too fast to ask for them.
        if (Math.abs(v) < 2 * PACE || Math.abs(row.i - goal) < 8) loadCover(n, r);
      });
      plates.forEach(el => { if (!plated.has(el)) set(el, 'visibility', 'hidden'); });
      nodes.forEach((n, id) => { if (!near.has(id)) { n.el.remove(); nodes.delete(id); } });
      // Over everything still standing behind, under the one facing you.
      set(shade, 'zIndex', 3 * (list.length - Math.floor(p)) - 1);
      name(Math.round(p));
    }

    function name(f) {
      if (f === front) return;
      if (front !== -1 && !flipped) { flipped = true; q('.dig-hint').classList.add('gone'); }
      front = f;
      const s = o.sleeve(list[f]), k = crateAt(crates, f), c = crates[k];
      q('.dig-cap b').textContent = s.title;
      q('.dig-cap span').textContent = s.sub + (s.year ? ', ' + s.year : '');
      q('.dig-now').innerHTML = c ? `${esc(c.label)}<small>${c.letter ? esc(c.letter) + ' · ' : ''}${f - c.at + 1} of ${c.n}</small>`
                                  : `All records<small>${f + 1} of ${list.length}</small>`;
      q('.dig-prev').disabled = f === 0;
      q('.dig-next').disabled = !c || k === crates.length - 1;
    }

    const last = () => list.length - 1;

    function stop() { cancelAnimationFrame(raf); raf = 0; goal = null; v = 0; }

    // Sleeves still trading places are put where they were going.
    function settle() { moving.splice(0).forEach(a => a.finish()); }

    function jump(i) {
      stop();
      p = clamp(i, 0, Math.max(0, last()));
      draw();
    }

    function tick(now) {
      // a frame that took too long moves a little, not a leap
      const at = glide(p, v, goal, Math.min(.034, Math.max(.001, (now - clock) / 1000)), pace);
      clock = now; p = at.p; v = at.v;
      const there = p === goal;
      if (there) { goal = null; raf = 0; v = 0; }
      draw();
      if (!there) raf = requestAnimationFrame(tick);
    }

    /* Move to sleeve i. Near ones are flipped to at the one steady pace; a far
     * crate is a rush through the box that takes about a second. */
    function go(i, hurry) {
      i = clamp(i, 0, Math.max(0, last()));
      settle();
      if (o.calm()) return jump(i);
      if (hurry && Math.abs(i - p) > 60) p = i - Math.sign(i - p) * 60;
      pace = hurry ? Math.max(PACE, Math.abs(i - p) * 1.5) : PACE;
      goal = i;
      if (raf) return;
      if (p === goal) { stop(); draw(); return; }
      clock = performance.now();
      raf = requestAnimationFrame(tick);
    }
    // One more from wherever it is heading, without letting a queue build up.
    function step(d) {
      const from = goal === null ? Math.round(p) : goal;
      if (Math.abs(from - p) < 1.5 || Math.sign(d) !== Math.sign(from - p)) go(from + d);
    }

    function hop(d) {
      if (!crates.length) return d < 0 ? go(0, true) : undefined;
      const k = crateAt(crates, front);
      if (d < 0 && front > crates[k].at) return go(crates[k].at, true);
      if (crates[k + d]) go(crates[k + d].at, true);
    }

    function measure() {
      W = sc.clientWidth; H = sc.clientHeight;
      const lip = clamp(H * .1, 62, 80), top = 100;
      box = boxFor({ w: W, h: H, top, lip, real, pxPerMm });
      q('.dig-lip').style.height = q('.dig-cap').style.height = lip + 'px';
      q('.dig-hint').style.bottom = lip + 10 + 'px';
      q('.dig-box').style.width = box.width + 'px';
      // The shade narrows towards the back exactly as the sleeves do in pose().
      const over = 34, inset = 13 * (1 + over / box.room);
      [['left', (box.width - box.size) / 2], ['width', box.size],
       ['top', box.base - box.size - box.room - over], ['height', box.room + over]]
        .forEach(([k, v]) => set(shade, k, v + 'px'));
      set(shade, 'clipPath', `polygon(${inset}% 0,${100 - inset}% 0,100% 100%,0 100%)`);
      if (o.onMeasure) o.onMeasure(box);
    }

    function dropNodes() { nodes.forEach(n => n.el.remove()); nodes.clear(); }

    /* After a new order, the sleeves go to their new places: what left the view
     * slides out to one side, what came in arrives from the other, and what
     * stayed crosses over. `was` is where each one stood. */
    function trade(was) {
      const away = W / 2 + box.size;
      const run = (el, frames, x, then) => {
        const a = el.animate(frames, { duration: 420, delay: Math.min(9, Math.abs(x)) * 16,
          easing: 'cubic-bezier(.3,0,.2,1)', fill: then ? 'both' : 'backwards' });
        moving.push(a);
        a.onfinish = () => { moving = moving.filter(m => m !== a); if (then) then(); };
      };
      const now = new Set();
      const arrive = (el, x) => {
        now.add(el);
        const to = el.style.transform, old = was.get(el);
        if (old) { if (old.at !== to) run(el, [{ transform: old.at }, { transform: to }], x); return; }
        run(el, [{ transform: `translate(${away}px,0px) ${to}` }, { transform: `translate(0px,0px) ${to}` }], x);
      };
      rows().forEach(row => {
                arrive(nodes.get(list[row.i].id).el, row.x);
        if (row.plate) arrive(plates[starts.get(row.i)], row.plate.x);
      });
      was.forEach((old, el) => {
        if (now.has(el) || el.isConnected) return;
        bin.append(el);
        run(el, [{ transform: `translate(0px,0px) ${old.at}` }, { transform: `translate(${-away}px,0px) ${old.at}` }],
          old.x, () => el.remove());
      });
    }

    /* A new list, or the same one with changed records. What faces you is
     * `face` if this box holds it, or else whatever did before; with neither
     * left, the same place in the box, or its start when `afresh`. */
    function update(next, groups, face, afresh) {
      const keep = list[front] && list[front].id;
      settle();
      const order = l => l.map(r => r.id).join() + '|' + crates.map(c => c.label + c.at).join();
      const before = order(list), was = new Map();
      if (list.length && root.isConnected && W && !o.calm() && root.animate) {
        nodes.forEach((n, id) => was.set(n.el, { at: n.el.style.transform, x: list.findIndex(r => r.id === id) - p }));
        plates.forEach((el, k) => { if (el.style.visibility === 'visible') was.set(el, { at: el.style.transform, x: crates[k].at - 1 - p }); });
      }
      list = next;
      edges = list.map(r => { const s = o.sleeve(r); return thickness(s.discs) * (real && s.inches ? s.inches / 12 : 1); });
      crates = groups ? cratesFrom(groups) : [];
      starts = new Map(crates.map((c, k) => [c.at, k]));
      // a sleeve that still says the same is kept, picture and all
      const same = new Map(list.map(r => [r.id, r]));
      nodes.forEach((n, id) => {
        if (same.has(id) && n.key === JSON.stringify(o.sleeve(same.get(id)))) return;
        n.el.remove(); nodes.delete(id);
      });
      plates.forEach(el => el.remove());
      plates = crates.map((c, k) => {
        const el = document.createElement('div');
        el.className = 'dig-plate';
        const face = FACES[k % 4], family = face.split('px ')[1];
        el.innerHTML = `<button type="button" tabindex="-1">${esc(c.label)}<small>${c.n}</small></button><b>${esc(c.label)}</b>`;
        const tab = el.firstChild, big = el.lastChild;
        tab.style.font = face; tab.style.lineHeight = '32px';
        tab.style[['left', 'right', 'left'][k % 3]] = ['5%', '4%', '30%'][k % 3];
        big.style.fontFamily = family;
        big.style.fontSize = `min(44px, ${(96 / Math.max(3, String(c.label).length)).toFixed(1)}cqw)`;
        tab.onclick = () => { if (!dragged) go(c.at, true); };
        bin.append(el);
        return el;
      });
      const asked = list.findIndex(r => r.id === face);
      const stays = asked !== -1 ? asked : list.findIndex(r => r.id === keep);
      const at = stays !== -1 ? stays : afresh ? 0 : clamp(front, 0, Math.max(0, last()));
      front = -1;
      measure();
      jump(at);
      if (was.size && before !== order(list)) trade(was);
    }

    bin.addEventListener('click', e => {
      const el = e.target.closest('.dig-rec');
      if (!el || dragged) return;
      const i = list.findIndex(r => String(r.id) === el.dataset.digId);
      if (i === front) o.onPull(list[i]); else if (i !== -1) go(i);
    });
    q('.dig-leave').onclick = () => o.onLeave();
    q('.dig-prev').onclick = () => hop(-1);
    q('.dig-next').onclick = () => hop(1);

    // The wheel turns one sleeve at a time at the same pace as everything else,
    // however hard it is spun and however long a trackpad coasts.
    let wheel = 0, dragged = false, grab = null;
    sc.addEventListener('wheel', e => {
      e.preventDefault();
      wheel += e.deltaMode ? e.deltaY * 40 : e.deltaY;
      if (Math.abs(wheel) < 40) return;
      step(Math.sign(wheel));
      wheel = 0;
    }, { passive: false });

    // A finger or a mouse holds the stack: it moves exactly as far as they do.
    sc.addEventListener('pointerdown', e => {
      if (!e.isPrimary || e.button > 0 || !list.length) return;
      dragged = Math.abs(v) > 1;       // a touch that stops a moving box only stops it
      settle();
      stop();
      grab = { id: e.pointerId, y: e.clientY, p, far: false, path: [[e.timeStamp, e.clientY]] };
    });
    window.addEventListener('pointermove', e => {
      if (!grab || e.pointerId !== grab.id) return;
      const d = e.clientY - grab.y;
      if (!grab.far) {
        if (Math.abs(d) < 6) return;
        grab.far = dragged = true;
        grab.y = e.clientY;            // or it would start with a little leap
        // the sleeve under the finger may leave the box before the finger does
        try { sc.setPointerCapture(e.pointerId); } catch (_) { /* already let go */ }
        return;
      }
      grab.path.push([e.timeStamp, e.clientY]);
      while (grab.path.length > 2 && e.timeStamp - grab.path[0][0] > 90) grab.path.shift();
      p = clamp(grab.p + d / STEP, 0, last());
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; draw(); });
    });
    const letGo = e => {
      if (!grab || e.pointerId !== grab.id) return;
      const [t, y] = grab.path[0], [t2, y2] = grab.path[grab.path.length - 1];
      const fresh = grab.far && e.timeStamp - t2 < 60 && t2 > t;
      grab = null;
      cancelAnimationFrame(raf); raf = 0;
      v = fresh ? clamp((y2 - y) / (t2 - t) * 1000 / STEP, -PACE, PACE) : 0;
      const flick = fresh ? (y2 - y) / (t2 - t) * 1000 / STEP : 0;
      go(rest(p, flick, list.length));
    };
    window.addEventListener('pointerup', letGo);
    window.addEventListener('pointercancel', letGo);

    sc.addEventListener('keydown', e => {
      const by = { ArrowDown: 1, ArrowUp: -1 }[e.key], page = { PageDown: 5, PageUp: -5 }[e.key];
      if (by) step(by);
      else if (page) go(Math.round(p) + page, true);
      else if (e.key === 'Home') go(0, true);
      else if (e.key === 'End') go(last(), true);
      else if (e.key === 'ArrowRight') hop(1);
      else if (e.key === 'ArrowLeft') hop(-1);
      else if (e.key === 'Enter' && list[front]) o.onPull(list[front]);
      else return;
      e.preventDefault();
    });

    const again = () => { if (root.isConnected && list.length) { const i = Math.max(0, front); measure(); jump(i); } };
    const watch = new ResizeObserver(() => {
      if (sc.clientWidth !== W || sc.clientHeight !== H) again();
    });
    watch.observe(sc);

    return {
      root, update, hop,
      focus: () => sc.focus({ preventScroll: true }),
      current: () => list[front] || null,
      crates: () => crates,
      /* Bring a record to the front at once. False when the box does not hold it. */
      show(id) {
        const i = list.findIndex(r => r.id === id);
        if (i === -1) return false;
        settle();
        jump(i);
        return true;
      },
      neighbour: d => list[front + d] || null,
      /* Leave a gap where a record was pulled from; null puts it back. */
      hold(id) { outId = id; draw(); },
      /* The edge the facing sleeve stands behind, in window coordinates: the top
       * of whatever is tipped in front of it, and the tab sticking up from it. */
      slot() {
        const before = list[front - 1] && nodes.get(list[front - 1].id);
        const plate = starts.has(front) ? plates[starts.get(front)] : null;
        const tops = [q('.dig-lip'), before && before.el, plate].filter(Boolean)
          .map(el => el.getBoundingClientRect().top);
        if (before) tops[1] -= edge(front - 1);
        return { y: Math.min(...tops), tab: plate ? plate.firstChild.getBoundingClientRect() : null };
      },
      nodeOf: id => (nodes.get(id) || {}).el || null,
      setScale(on, scale) {
        real = !!on; pxPerMm = cleanScale(scale);
        dropNodes();
        again();
      },
    };
  }

  /* One box, or several side by side with the list shared out between them. To
   * the page it is a single box: it asks for a record and the right one answers.
   * `active` is the box last touched, the one "the record facing you" is in. */
  function shelf(o) {
    const root = document.createElement('div');
    root.className = 'dig';
    root.innerHTML = '<div class="dig-cols"></div>';
    const cols = root.firstChild;
    const boxes = [];
    let parts = [], list = [], groups = null, want = 1, active = 0, scale = [false, null], held = null, asked;

    function add() {
      const box = mount(o), i = boxes.length;
      const touch = () => { active = i; };
      ['pointerdown', 'wheel', 'focusin'].forEach(e => box.root.addEventListener(e, touch, { passive: true, capture: true }));
      box.setScale(...scale);
      boxes.push(box);
    }
    const holder = id => parts.findIndex(p => p.list.some(r => r.id === id));

    /* `question` is what the list answers: the order, the crates, the filters.
     * Side by side, every box opens at its first record when it changes. The
     * same question again, after an edit say, leaves each box where it was, and
     * so does a single box always, on the record you were looking at. */
    function update(next, nextGroups, question) {
      const facing = (boxes[active] && boxes[active].current() || {}).id;
      list = next; groups = nextGroups;
      const n = list.length < want ? 1 : want, recount = n !== parts.length;
      const open = n > 1 && held === null && (recount || question !== asked);
      asked = question;
      parts = split(list, groups, n);
      while (boxes.length < n) add();
      boxes.forEach((b, i) => {
        if (i >= n) { b.root.remove(); return; }
        if (b.root.parentNode !== cols) cols.append(b.root);
      });
      cols.dataset.n = n;
      parts.forEach((p, i) => boxes[i].update(p.list, p.groups, open ? p.list[0].id : facing, n > 1 || recount));
      active = open ? 0 : Math.max(0, holder(facing));
    }

    return {
      root, update,
      /* How many boxes to share the list between. */
      columns(n) {
        if (n === want) return;
        want = n;
        if (list.length) update(list, groups, asked);
      },
      setScale(...s) { scale = s; boxes.forEach(b => b.setScale(...s)); },
      focus: () => boxes[active].focus(),
      current: () => boxes[active] ? boxes[active].current() : null,
      crates: () => parts.flatMap((p, i) => boxes[i].crates()),
      show(id) {
        const i = holder(id);
        if (i === -1) return false;
        active = i;
        return boxes[i].show(id);
      },
      neighbour(d) {
        const now = boxes[active].current();
        return now ? list[list.findIndex(r => r.id === now.id) + d] || null : null;
      },
      hold(id) { held = id; const i = holder(id); parts.forEach((p, k) => boxes[k].hold(k === i ? id : null)); },
      slot: () => boxes[active].slot(),
      nodeOf: id => { const i = holder(id); return i === -1 ? null : boxes[i].nodeOf(id); },
    };
  }

  return { SLEEVE_MM, CARD_MM, DEFAULT_PX_PER_MM, STEP, AHEAD, PACE, REACH, cleanScale, boxFor, thickness, rest, glide, stack, pose,
           crateAt, cratesFrom, split, mount, shelf };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = VinylDig;
