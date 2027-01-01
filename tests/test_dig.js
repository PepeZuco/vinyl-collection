// Tests for the arithmetic of the box of sleeves (static/dig.js).
// Run by tests/test_dig.py so `pytest` stays the single command.

const test = require('node:test');
const assert = require('node:assert');
const D = require('../static/dig.js');

const PHONE = { w: 390, h: 587, top: 56, lip: 70 };
const DESK = { w: 1440, h: 690, top: 56, lip: 82 };
const none = () => false;

test('a fitted sleeve stands wholly inside the window', () => {
  [PHONE, DESK].forEach(o => {
    const b = D.boxFor(o);
    assert.ok(b.size <= o.w * .8);
    assert.ok(b.base <= o.h - o.lip, 'the base is under the lip');
    assert.ok(b.base - b.size - b.room >= o.top);
  });
});

test('real size is 315 mm at the measured scale', () => {
  const b = D.boxFor(Object.assign({ real: true, pxPerMm: 3 }, DESK));
  assert.strictEqual(Math.round(b.size), 945);
  assert.strictEqual(b.held, false);
  assert.ok(b.room >= 40);
});

test('real size is held to the width of the window and says so', () => {
  const b = D.boxFor(Object.assign({ real: true, pxPerMm: 5 }, DESK));
  assert.ok(b.size <= DESK.w && b.held);
});

test('tipped sleeves stay in view even when the base is below the window', () => {
  const b = D.boxFor(Object.assign({ real: true, pxPerMm: 3.78 }, DESK));
  assert.ok(b.base > DESK.h);
  assert.ok(b.fallen - b.size * .27 < DESK.h - DESK.lip);
});

test('a box with no window yet has no NaN in it', () => {
  const b = D.boxFor({ w: 0, h: 0, top: 56, lip: 68 });
  Object.values(b).forEach(v => assert.ok(!Number.isNaN(v)));
  const at = D.pose(0, 0, b, b.size);
  assert.ok(Number.isFinite(at.y) && Number.isFinite(at.scale));
});

test('an absurd stored scale is ignored', () => {
  ['', null, 'x', 0, -4, 900].forEach(v => assert.strictEqual(D.cleanScale(v), null));
  assert.strictEqual(D.cleanScale('4.2'), 4.2);
});

test('sleeves behind peek out further the deeper they are, inside the room', () => {
  const ups = D.stack(0, 200, none, 120).map(r => r.up);
  // the very last one is only arriving, level with the one before it
  for (let i = 1; i < ups.length - 1; i++) assert.ok(ups[i] > ups[i - 1]);
  assert.ok(ups[ups.length - 1] <= 120.01);
});

test('the box is full to the back while there are sleeves for it, and empties over the last ones', () => {
  [120, 260, 420].forEach(room => [none, i => i % 4 === 0].forEach(starts => {
    const back = p => D.stack(p, 200, starts, room).pop().up / room;
    [0, 20.5, 90].forEach(p => assert.ok(back(p) > .97 && back(p) < 1.001, `${room} at ${p}: ${back(p)}`));
    assert.ok(back(192) < .7);
    assert.strictEqual(back(199), 0);
  }));
});

test('the first gaps stay as wide as they are however small the room', () => {
  const ups = D.stack(0, 200, none, 150).map(r => r.up);
  assert.ok(Math.abs(ups[1] - 17) < 1.5, 'first gap ' + ups[1]);
});

test('only what is near is drawn, however large the collection', () => {
  const rows = D.stack(500, 5000, none, 120);
  assert.ok(rows.length < 60);
  assert.ok(rows[0].i < 500 && rows[rows.length - 1].i > 500);
});

test('nothing jumps as one sleeve hands over to the next', () => {
  const box = D.boxFor(PHONE), starts = i => i % 3 === 0;
  const at = p => new Map(D.stack(p, 90, starts, box.room).map(r => [r.i, D.pose(r.x, r.up, box, box.size)]));
  [4, 5, 6].forEach(k => {
    const a = at(k - 1e-6), b = at(k + 1e-6);
    b.forEach((pose, i) => {
      if (!a.has(i)) return;
      assert.ok(Math.abs(pose.y - a.get(i).y) < .05, `sleeve ${i} jumped at ${k}`);
      assert.ok(Math.abs(pose.tilt - a.get(i).tilt) < .05);
    });
  });
});

test('crates keep their order, their starts and their counts', () => {
  const c = D.cratesFrom([{ label: 'A', records: [1, 2] }, { label: 'B', records: [3] }, { label: 'C', records: [4, 5] }]);
  assert.deepStrictEqual(c.map(x => [x.label, x.at, x.n]), [['A', 0, 2], ['B', 2, 1], ['C', 3, 2]]);
  assert.deepStrictEqual([0, 1, 2, 3, 4].map(i => D.crateAt(c, i)), [0, 0, 1, 2, 2]);
});

test('a single is never lost below the window at real size', () => {
  const b = D.boxFor(Object.assign({ real: true, pxPerMm: 3.78 }, DESK));
  const single = b.size * 7 / 12;
  assert.strictEqual(Math.round(D.pose(0, 0, b, single).y), Math.round(D.pose(0, 0, b, b.size).y));
  const roomy = D.boxFor(Object.assign({ real: true, pxPerMm: 1 }, DESK, { h: 1400 }));
  assert.strictEqual(D.pose(0, 0, roomy, roomy.size / 2).y + roomy.size / 2, roomy.base, 'it stands on the floor');
});

test('the last tipped sleeve slides out behind the lip before it is dropped', () => {
  [PHONE, DESK, Object.assign({ real: true, pxPerMm: 3.78 }, DESK)].forEach(o => {
    const b = D.boxFor(o), top = x => D.pose(x, 0, b, b.size).y + b.size - b.size * .28;
    assert.ok(top(-(D.AHEAD + 1)) >= o.h - o.lip, 'it is still in view when it goes');
    for (let t = 1; t <= D.AHEAD; t += .25) assert.ok(top(-t - .25) > top(-t), 'it stood still');
  });
});

// ── how it moves ────────────────────────────────────────────────────────────

const run = (from, v, to) => {
  let at = { p: from, v }, frames = 0, top = 0;
  const seen = [from];
  while (at.p !== to && frames++ < 2000) {
    at = D.glide(at.p, at.v, to, 1 / 60, D.PACE);
    top = Math.max(top, Math.abs(at.v)); seen.push(at.p);
  }
  return { frames, top, seen };
};

test('however hard it is flicked, it goes no further and no faster', () => {
  assert.strictEqual(D.rest(50, 20, 400), D.rest(50, 500, 400));
  assert.ok(D.rest(50, 500, 400) - 50 <= D.REACH);
  assert.ok(run(50, D.PACE, 54).top <= D.PACE + 1e-9);
});

test('a flick after many others is the same as the first', () => {
  const first = D.rest(10, 25, 400) - 10;
  for (let p = 10, i = 0; i < 20; i++) {
    const next = D.rest(p, 25, 400);
    assert.strictEqual(next - p, first);
    p = next;
  }
});

test('a move arrives exactly, without overshooting or turning back', () => {
  [[10, 0, 11], [10, 0, 9], [3.4, 11, 7], [3.4, -11, 1], [5.2, 9, 5]].forEach(([a, v, b]) => {
    const m = run(a, v, b);
    assert.strictEqual(m.seen[m.seen.length - 1], b);
    assert.ok(m.frames < 70, `${a} to ${b} took ${m.frames} frames`);
  });
  const up = run(10, 0, 14).seen;
  for (let i = 1; i < up.length; i++) assert.ok(up[i] >= up[i - 1]);
});

test('a flick stops at the ends of the box', () => {
  assert.strictEqual(D.rest(1, -40, 30), 0);
  assert.strictEqual(D.rest(28, 40, 30), 29);
  assert.strictEqual(D.rest(0, 40, 1), 0);
});

// ── sets of more than one disc ──────────────────────────────────────────────

test('a sleeve is thicker with each disc in it, up to four', () => {
  const t = [1, 2, 3, 4].map(D.thickness);
  assert.strictEqual(t[0], 0);
  assert.ok(t[1] > 0 && t[2] > t[1] && t[3] > t[2]);
  assert.strictEqual(D.thickness(9), t[3]);
  ['', null, undefined, 'x', -2].forEach(v => assert.strictEqual(D.thickness(v), 0));
});

test('a thick sleeve makes room for itself before and behind, without a jump', () => {
  const thick = i => i === 5 ? 12 : 0;
  const plain = D.stack(5, 40, none, 120), fat = D.stack(5, 40, none, 120, thick);
  const at = (rows, i) => rows.find(r => r.i === i);
  assert.strictEqual(at(fat, 5).up, at(plain, 5).up, 'the facing sleeve itself stays put');
  assert.ok(at(fat, 6).up > at(plain, 6).up + 8);
  assert.ok(at(D.stack(6, 40, none, 120, thick), 4).down >= 12);
  [5, 6].forEach(k => {
    const a = D.stack(k - 1e-6, 40, none, 120, thick), b = D.stack(k + 1e-6, 40, none, 120, thick);
    b.forEach(r => {
      const was = at(a, r.i);
      if (!was || r.i > k + 30) return;
      assert.ok(Math.abs(r.up - was.up) < .05 && Math.abs(r.down - was.down) < .05, `sleeve ${r.i} jumped at ${k}`);
    });
  });
});

// ── several boxes side by side ──────────────────────────────────────────────

const shelf = sizes => {
  let id = 0;
  const groups = sizes.map((n, k) => ({ label: 'c' + k, records: Array.from({ length: n }, () => ({ id: id++ })) }));
  return { groups, list: groups.flatMap(g => g.records) };
};

test('three boxes share every record, in order, and none is over half as big again', () => {
  [[180], [38, 7, 60, 75], [1, 1, 1], [5, 5], [3, 1], [90, 90], [89, 2, 89], [60, 1, 30, 89]].forEach(sizes => {
    const { list, groups } = shelf(sizes);
    const parts = D.split(list, groups, 3);
    assert.deepStrictEqual(parts.flatMap(p => p.list), list);
    parts.forEach(p => {
      assert.ok(p.list.length > 0 && p.list.length <= list.length / 2 + 1, sizes + ': ' + p.list.length);
      assert.deepStrictEqual(p.groups.flatMap(g => g.records), p.list);
    });
  });
});

test('every box starts where a crate does', () => {
  // the collection by month when this was asked for
  const { list, groups } = shelf([38, 7, 1, 5, 26, 14, 6, 10, 9, 11, 5, 13, 3, 5, 9, 1, 1, 13, 3]);
  const parts = D.split(list, groups, 3);
  assert.deepStrictEqual(parts.map(p => p.list.length), [51, 65, 64]);
  assert.deepStrictEqual(parts.map(p => p.groups[0].label), ['c0', 'c4', 'c9']);
  assert.strictEqual(parts.reduce((a, p) => a + p.groups.length, 0), groups.length, 'a crate was cut');
});

test('a crate too big for one box goes on in the next, counted from one again', () => {
  const { list, groups } = shelf([10, 80]);
  const parts = D.split(list, groups, 3);
  assert.deepStrictEqual(parts.map(p => D.cratesFrom(p.groups).map(c => [c.label, c.at, c.n])),
    [[['c0', 0, 10], ['c1', 10, 20]], [['c1', 0, 30]], [['c1', 0, 30]]]);
});

test('without crates the list is only cut', () => {
  const { list } = shelf([9]);
  assert.deepStrictEqual(D.split(list, null, 3).map(p => [p.list.length, p.groups]), [[3, null], [3, null], [3, null]]);
});
