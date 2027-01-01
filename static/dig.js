'use strict';

/* Dig: the collection as a box of sleeves you flip through.
 *
 * The first half is arithmetic — where each sleeve stands for a given position
 * in the box — kept free of the DOM so tests/test_dig.js can check it. The
 * second half, mount(), draws it and turns scrolling into that position.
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
  const STEP = 76;              // scroll distance of one flip
  const BEHIND = 46, AHEAD = 7; // how many sleeves are drawn either side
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

  /* How high each sleeve behind the front one peeks out, from p outward.
   *
   * Gaps close with distance, and a crate's plate adds a little of its own. A
   * gap opens in step with its sleeve arriving, so nothing jumps between two
   * stops; the total is then squeezed into the room there is. */
  function stack(p, n, isStart, room) {
    const out = [], base = Math.ceil(p);
    const squeeze = raw => room * (1 - Math.exp(-raw / room));
    let raw = 0;
    for (let i = Math.max(0, Math.floor(p) - AHEAD); i <= Math.min(n - 1, base + BEHIND); i++) {
      const x = i - p, plate = isStart(i);
      const row = { i, x, up: 0 };
      // The plate stands directly behind the sleeve before it.
      if (plate) row.plate = { x: x - 1, up: x - 1 >= 0 ? squeeze(raw) : 0 };
      if (i >= base) {
        raw += (14 * Math.exp(-Math.max(0, x - 1) / 10) + 3 + (plate ? 11 : 0)) * Math.min(1, x);
      }
      if (x >= 0) row.up = squeeze(raw);
      out.push(row);
    }
    return out;
  }

  /* How far a tipped sleeve has slid down the pile, `u` flips after it fell.
   * Slowly at first, then faster, so that by the time it is no longer drawn
   * (AHEAD + 1 flips) it has gone behind the lip rather than vanished. */
  function slide(u, box) {
    if (u <= 0) return 0;
    return 11 * u + Math.max(0, box.sink - 11 * AHEAD) * Math.pow(u / AHEAD, 3);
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
      const c = { label: g.label, at, n: g.records.length };
      at += c.n;
      return c;
    });
  }

  const FACES = ["700 17px 'Courier Prime',monospace", "700 18px 'Zilla Slab',serif",
                 "700 16px Inter,sans-serif", "700 15px 'Space Mono',monospace"];
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');

  /* The box itself. `o`:
   *   sleeve(r)   { id, title, sub, cover, hue, blur, inches } for a record
   *   onPull(r)   the facing sleeve was tapped
   *   onLeave()   back to the covers
   *   calm()      whether motion should be skipped */
  function mount(o) {
    const root = document.createElement('div');
    root.className = 'dig';
    root.innerHTML = `
      <div class="dig-scroll" tabindex="0" aria-label="Box of records. Up and down arrows flip, left and right change crate, Enter pulls the record out.">
        <div class="dig-tall"><div class="dig-stage">
          <div class="dig-box"><div class="dig-rail l"></div><div class="dig-rail r"></div><div class="dig-bin"><i class="dig-shade"></i></div></div>
          <div class="dig-lip"></div>
          <p class="dig-hint"><span>Pull down to flip, tap a sleeve to pull it out</span></p>
          <div class="dig-cap"><div aria-live="polite"><b></b><span></span></div><button type="button" class="dig-pull">Pull out</button></div>
        </div></div>
      </div>
      <div class="dig-head">
        <button type="button" class="dig-leave" aria-label="Back to covers" title="Back to covers"><i class="ti ti-layout-grid"></i></button>
        <button type="button" class="dig-prev" aria-label="Previous crate"><i class="ti ti-chevron-left"></i></button>
        <p class="dig-now"></p>
        <button type="button" class="dig-next" aria-label="Next crate"><i class="ti ti-chevron-right"></i></button>
      </div>`;
    const q = s => root.querySelector(s);
    const sc = q('.dig-scroll'), tall = q('.dig-tall'), stage = q('.dig-stage'), bin = q('.dig-bin'), shade = q('.dig-shade');

    let list = [], crates = [], starts = new Map(), plates = [];
    let box = boxFor({ w: 0, h: 0, top: 0, lip: 0 }), W = 0, H = 0;
    let p = 0, front = -1, outId = null, real = false, pxPerMm = null, flipped = false;
    let queued = false, settle = null;
    const nodes = new Map();     // record id -> its sleeve, only for what is near

    function sleeveNode(r) {
      let n = nodes.get(r.id);
      if (n) return n;
      const s = o.sleeve(r);
      const el = document.createElement('button');
      el.type = 'button'; el.className = 'dig-rec'; el.tabIndex = -1; el.dataset.digId = r.id;
      el.setAttribute('aria-label', s.title + ' by ' + s.sub);
      el.style.backgroundColor = s.hue;
      el.innerHTML = `<span class="dig-blank"><b>${esc(s.title)}</b>${esc(s.sub)}</span>`;
      n = { el, cover: s.cover, blur: s.blur, side: real && s.inches ? s.inches / 12 : 1, img: null };
      bin.append(el);
      nodes.set(r.id, n);
      return n;
    }

    // The words under the picture are what shows with no cover, or until it lands.
    function loadCover(n) {
      if (n.img || !n.cover) return;
      const img = n.img = document.createElement('img');
      img.alt = ''; img.decoding = 'async'; img.draggable = false;
      if (n.blur) img.className = 'blur';
      img.onerror = () => img.remove();
      img.src = n.cover;
      n.el.append(img);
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
      if (k === '--dim') el.style.setProperty(k, v); else el.style[k] = v;
    }

    function put(el, x, up, z, side) {
      const s = box.size * side, at = pose(x, up, box, s);
      const left = (box.width - s) / 2;
      set(el, 'width', s + 'px');
      // Far back only a top edge shows, so only that much is kept as a picture.
      // Not at real size, where a single in front leaves more of it in view.
      set(el, 'height', (x > 6 && !real ? s * .3 : s) + 'px');
      set(el, 'transformOrigin', at.tilt ? '50% 100%' : '50% 0');
      set(el, 'transform', `translate(${left}px,${at.y}px) ` +
        (at.tilt ? `perspective(${box.size * 5.4}px) rotateX(${-at.tilt}deg)` : `scale(${at.scale})`));
      // The dark at the back is one still shade over them all (.dig-shade); only
      // a sleeve being tipped carries its own, in steps too small to see.
      set(el, '--dim', x < 0 ? (Math.round(at.dim * 25) / 25).toFixed(2) : '0');
      set(el, 'zIndex', z);
      set(el, 'visibility', 'visible');
    }

    function draw() {
      if (!list.length) return;
      const near = new Set();
      const plated = new Set();
      stack(p, list.length, i => starts.has(i), box.room).forEach(row => {
        const r = list[row.i], n = sleeveNode(r), z = 3 * (list.length - row.i);
        near.add(r.id);
        if (row.plate) {
          const plate = plates[starts.get(row.i)];
          plated.add(plate);
          put(plate, row.plate.x, row.plate.up, z + 1, 1);
        }
        put(n.el, row.x, row.up, z, n.side);
        n.el.classList.toggle('out', r.id === outId);
        if (Math.abs(row.x) <= 4) loadCover(n);
      });
      plates.forEach(el => { if (!plated.has(el)) set(el, 'visibility', 'hidden'); });
      nodes.forEach((n, id) => { if (!near.has(id)) { n.el.remove(); nodes.delete(id); } });
      // Over everything still standing behind, under the one facing you.
      set(shade, 'zIndex', 3 * (list.length - Math.floor(p)) - 1);
      // Flying past a hundred sleeves should not ask the server for all of them.
      clearTimeout(settle);
      settle = setTimeout(() => nodes.forEach(loadCover), 140);
      if (settle && settle.unref) settle.unref();
      name(Math.round(p));
    }

    function name(f) {
      if (f === front) return;
      if (front !== -1 && !flipped) { flipped = true; q('.dig-hint').classList.add('gone'); }
      front = f;
      const s = o.sleeve(list[f]), k = crateAt(crates, f), c = crates[k];
      q('.dig-cap b').textContent = s.title;
      q('.dig-cap span').textContent = s.sub + (s.year ? ', ' + s.year : '');
      q('.dig-now').innerHTML = c ? `${esc(c.label)}<small>${f - c.at + 1} of ${c.n}</small>`
                                  : `All records<small>${f + 1} of ${list.length}</small>`;
      q('.dig-prev').disabled = f === 0;
      q('.dig-next').disabled = !c || k === crates.length - 1;
    }

    const last = () => list.length - 1;

    /* The scroll runs backwards: pulling down goes deeper, the way a finger
     * tips sleeves towards you. */
    function jump(i) {
      p = clamp(i, 0, Math.max(0, last()));
      sc.scrollTop = (last() - p) * STEP;
      draw();
    }
    function go(i) {
      i = clamp(i, 0, last());
      if (o.calm() || Math.abs(i - p) > 40) return jump(i);
      sc.scrollTo({ top: (last() - i) * STEP, behavior: 'smooth' });
    }
    function hop(d) {
      if (!crates.length) return d < 0 ? go(0) : undefined;
      const k = crateAt(crates, front);
      if (d < 0 && front > crates[k].at) return go(crates[k].at);
      if (crates[k + d]) go(crates[k + d].at);
    }

    function measure() {
      W = sc.clientWidth; H = sc.clientHeight;
      const lip = clamp(H * .12, 68, 96), top = 56;
      box = boxFor({ w: W, h: H, top, lip, real, pxPerMm });
      stage.style.height = H + 'px';
      q('.dig-lip').style.height = q('.dig-cap').style.height = lip + 'px';
      q('.dig-hint').style.bottom = lip - 6 + 'px';
      q('.dig-box').style.width = box.width + 'px';
      // The shade narrows towards the back exactly as the sleeves do in pose().
      const over = 34, inset = 13 * (1 + over / box.room);
      [['left', (box.width - box.size) / 2], ['width', box.size],
       ['top', box.base - box.size - box.room - over], ['height', box.room + over]]
        .forEach(([k, v]) => set(shade, k, v + 'px'));
      set(shade, 'clipPath', `polygon(${inset}% 0,${100 - inset}% 0,100% 100%,0 100%)`);
      tall.style.height = H + Math.max(0, last()) * STEP + 'px';
      if (o.onMeasure) o.onMeasure(box);
    }

    function dropNodes() { nodes.forEach(n => n.el.remove()); nodes.clear(); }

    /* A new list, or the same one with changed records. Whatever faced you
     * still does, if it is still in the box. */
    function update(next, groups) {
      const keep = list[front] && list[front].id;
      list = next;
      crates = groups ? cratesFrom(groups) : [];
      starts = new Map(crates.map((c, k) => [c.at, k]));
      dropNodes();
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
        tab.onclick = () => { if (!dragged) go(c.at); };
        bin.append(el);
        return el;
      });
      tall.querySelectorAll('i.stop').forEach(e => e.remove());
      tall.insertAdjacentHTML('beforeend',
        list.map((_, i) => `<i class="stop" style="top:${i * STEP}px"></i>`).join(''));
      const was = list.findIndex(r => r.id === keep);
      const at = was !== -1 ? was : clamp(front, 0, Math.max(0, last()));
      front = -1;
      measure();
      jump(at);
    }

    sc.addEventListener('scroll', () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        p = clamp(last() - sc.scrollTop / STEP, 0, Math.max(0, last()));
        draw();
      });
    }, { passive: true });

    bin.addEventListener('click', e => {
      const el = e.target.closest('.dig-rec');
      if (!el || dragged) return;
      const i = list.findIndex(r => String(r.id) === el.dataset.digId);
      if (i === front) o.onPull(list[i]); else if (i !== -1) go(i);
    });
    q('.dig-pull').onclick = () => { if (list[front]) o.onPull(list[front]); };
    q('.dig-leave').onclick = () => o.onLeave();
    q('.dig-prev').onclick = () => hop(-1);
    q('.dig-next').onclick = () => hop(1);

    // A mouse gets a sleeve per notch of the wheel, and can drag the stack.
    let wheel = 0, dragged = false, grab = null;
    sc.addEventListener('wheel', e => {
      e.preventDefault();
      wheel += e.deltaY;
      if (Math.abs(wheel) < 40) return;
      go(Math.round(p) + Math.sign(wheel) * clamp(Math.floor(Math.abs(wheel) / 100), 1, 4));
      wheel = 0;
    }, { passive: false });
    sc.addEventListener('pointerdown', e => {
      dragged = false;
      if (e.pointerType === 'mouse' && e.button === 0) grab = { y: e.clientY, top: sc.scrollTop };
    });
    window.addEventListener('pointermove', e => {
      if (!grab) return;
      const d = e.clientY - grab.y;
      if (Math.abs(d) > 5) { dragged = true; sc.style.scrollSnapType = 'none'; }
      if (dragged) sc.scrollTop = grab.top - d;
    });
    window.addEventListener('pointerup', () => {
      if (!grab) return;
      grab = null;
      if (!dragged) return;
      go(Math.round(p));
      setTimeout(() => { sc.style.scrollSnapType = ''; dragged = false; }, 350);
    });
    sc.addEventListener('keydown', e => {
      const by = { ArrowDown: 1, ArrowUp: -1, PageDown: 5, PageUp: -5 }[e.key];
      if (by) go(Math.round(p) + by);
      else if (e.key === 'Home') go(0);
      else if (e.key === 'End') go(last());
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

  return { SLEEVE_MM, CARD_MM, DEFAULT_PX_PER_MM, STEP, AHEAD, cleanScale, boxFor, stack, pose,
           crateAt, cratesFrom, mount };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = VinylDig;
