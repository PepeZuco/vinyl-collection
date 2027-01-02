// Boot the real page in a DOM to check the phone-only wiring Task 2 adds:
// isPhone(), and the focusin handler that scrolls a field clear of the
// keyboard. Run by tests/test_phone_dom.py so `pytest` stays the single
// command.
//
// This is a SEPARATE file from tests/test_boot.js, not an addition to it.
// test_boot.js builds its JSDOM with pretendToBeVisual:true, which starts a
// requestAnimationFrame loop, and never calls window.close() on any of its
// boots — every one of them leaves a live timer pinning node's event loop
// open, so that file's own tests finish but the process never exits. This
// file's boot() is the same shape, but every test below calls win.close()
// when it is done with a window, which is what lets node's test runner exit
// instead of hanging. See .superpowers/sdd/2026-09-19-phone-add-edit-redraw/
// probe_close.js, which proved that a closed boot returns control in well
// under a second.
//
// visualViewport does not exist in jsdom, so syncViewportHeight() always
// takes its early return here — that IS the desktop code path, and passing
// through it without throwing is real coverage. What jsdom can see, and what
// these tests check, is: isPhone() reads the breakpoint through matchMedia,
// and the focusin handler only schedules its scroll on the phone side of it.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const JSDOM_PATH = process.env.VINYL_JSDOM_PATH;
Module.globalPaths.push(JSDOM_PATH);
const { JSDOM, VirtualConsole } = require(path.join(JSDOM_PATH, 'jsdom'));

const ROOT = path.join(__dirname, '..');
const PAGE = process.env.VINYL_PAGE_HTML;   // the rendered template, from Flask
const RECORDS = JSON.parse(fs.readFileSync(process.env.VINYL_RECORDS_JSON, 'utf8'));

let bootCount = 0;

/* Boot the page with the network stubbed and the CDN libraries replaced by
 * stand-ins, same as test_boot.js's boot(). The one addition is a steerable
 * matchMedia: boot({phone:true}) makes (max-width:760px) match from the
 * start, and the returned win.__setPhone(on) flips it later and fires
 * change on every listener registered against it — through EITHER listener
 * spelling, since isPhone() is built on whichever the app's own
 * feature-detection picks, and a stub answering only one would hide a break
 * in that detection. */
async function boot(opts) {
  const PHONE = !!(opts && opts.phone);

  let html = fs.readFileSync(PAGE, 'utf8');
  html = html.replace(/<script src="https:\/\/[^"]+"><\/script>/g, '');
  html = html.replace(/<script src="\/static\/([^"]+)"><\/script>/g, (_, file) =>
    '<script>' + fs.readFileSync(path.join(ROOT, 'static', file), 'utf8') + '</script>');

  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => errors.push(String((e && e.message) || e)));
  vc.on('error', (...a) => errors.push(a.map(String).join(' ')));

  const dom = new JSDOM(html, {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    url: 'http://d' + (++bootCount) + '.localhost/',
    virtualConsole: vc,
  });
  const win = dom.window;
  win.localStorage.setItem('vinyl-view-mode', 'grid');   // these are about the covers

  win.Chart = function () { return { destroy() {}, update() {}, data: {}, options: {} }; };
  win.Chart.prototype.destroy = function () {};
  const chain = new Proxy(function () { return chain; }, {
    get: (t, p) => {
      if (p === Symbol.toPrimitive) return () => '';
      if (p === 'then') return undefined;
      if (p === Symbol.iterator) return function* () {};
      return chain;
    },
    apply: () => chain,
  });
  win.d3 = chain;
  win.topojson = { feature: () => ({ features: [] }) };
  win.marked = {
    Renderer: function () {}, use() {}, setOptions() {}, parse: s => String(s),
  };
  win.HTMLCanvasElement.prototype.getContext = () => ({});

  const mqls = [];
  win.matchMedia = q => {
    const mql = {
      media: q,
      matches: PHONE && /max-width:\s*760px/.test(q),
      addEventListener(_t, fn) { this._fn = fn; },
      removeEventListener() { this._fn = null; },
      addListener(fn) { this._fn = fn; },
      removeListener() { this._fn = null; },
    };
    mqls.push(mql);
    return mql;
  };
  win.__setPhone = on => {                      // drive a breakpoint change
    for (const m of mqls) {
      const next = on && /max-width:\s*760px/.test(m.media);
      if (next !== m.matches) { m.matches = next; if (m._fn) m._fn(m); }
    }
  };

  win.confirm = () => true;
  win.scrollTo = () => {};
  win.Element.prototype.scrollIntoView = function () {};
  win.Element.prototype.scrollTo = function () {};
  win.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };

  win.fetch = async (url, opts2) => {
    const u = String(url);
    const json = (body) => ({ ok: true, status: 200, json: async () => body,
                              text: async () => JSON.stringify(body) });
    if (u.endsWith('/api/auth/status')) return json({ authed: true });
    if (u.endsWith('/api/places')) return json([]);
    if (u.includes('/api/records') && (!opts2 || !opts2.method || opts2.method === 'GET')) {
      return json(JSON.parse(JSON.stringify(RECORDS)));
    }
    if (u.includes('/api/scan/usage')) {
      return json({ month: '2026-08', month_usd: 0, month_scans: 0, total_usd: 0,
                    total_scans: 0, estimate: { photo: 0.006, spotify: 0.0004 } });
    }
    /* A save answers with the saved record, and saveQuiet splices what comes
     * back into `records`. Handing it {ok:true} draws a blank card where the
     * album was — the same failure the real submitForm guards against. */
    if (opts2 && (opts2.method === 'PUT' || opts2.method === 'POST')
              && u.includes('/api/records')) {
      const id = Number((u.match(/\/api\/records\/(\d+)/) || [])[1]) || 99;
      const sent = opts2.body ? JSON.parse(opts2.body) : {};
      const base = RECORDS.find(r => r.id === id) || RECORDS[0];
      return json(Object.assign({}, base, sent, { id }));
    }
    return json({ ok: true });
  };

  const source = [...win.document.querySelectorAll('script')]
    .map(el => el.textContent).filter(t => t.trim()).join('\n;\n')
    /* A reader built INSIDE that scope. FORM_STEPS and VinylPhoneForm are
     * top-level `const`s, which are lexical, so they never reach window and a
     * second eval gets its own fresh scope — only a closure created in here
     * can see them, the way a console opened on the page can. See
     * tests/test_boot.js's own __peek for the same pattern. Do not "simplify"
     * this back to win.FORM_STEPS; it will read undefined. */
    + '\n;window.__peek = function (expr) { return eval(expr); };';
  try { win.eval(source); } catch (e) { errors.push(String(e && e.message)); }
  for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0));

  const read = expr => win.__peek(expr);
  return { win, doc: win.document, errors, read };
}

const $ = (doc, sel) => doc.querySelector(sel);

/* jsdom has no Touch constructor, and the app only ever reads
 * e.touches[0].clientY / e.changedTouches[0].clientY — so a plain object
 * with that shape is enough. Ported from the shape task 9's brief gave for
 * tests/test_boot.js, which is off limits to edit; these two live here
 * instead, same as every other DOM test in this plan. */
function touch(win, el, type, y){
  const e = new win.Event(type, {bubbles: true, cancelable: true});
  e.touches = type === 'touchend' ? [] : [{clientY: y}];
  e.changedTouches = [{clientY: y}];
  el.dispatchEvent(e);
}

function dragHead(win, from, to){
  const head = win.document.querySelector('#formOverlay .modal-head');
  touch(win, head, 'touchstart', from);
  touch(win, head, 'touchmove', to);
  touch(win, head, 'touchend', to);
}

/* Press something the way a person would.
 *
 * jsdom does not compile inline handler attributes under
 * runScripts:'outside-only', and this app wires a great deal of its chrome
 * with onclick="...". So an element carrying one gets its attribute compiled
 * in the page's own scope and called; anything else gets a real click event.
 * Compiled on demand rather than up front, because most of this DOM is
 * replaced by innerHTML on every render. Ported from tests/test_boot.js's
 * own press() — that file is off limits to run or edit, but this helper is
 * plain data, not one of its leaking-window tests. */
function press(win, el) {
  const code = el.getAttribute && el.getAttribute('onclick');
  if (code) {
    win.__peek('(function(event){' + code + '})').call(el, new win.MouseEvent('click'));
    return;
  }
  el.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
}

// ── the breakpoint ───────────────────────────────────────────────────────────

// Every test below wraps its assertions in try/finally so win.close() always
// runs, even when an assertion throws. Without that, a failing assertion
// skips win.close(), the jsdom window's requestAnimationFrame loop keeps
// node's event loop alive, and the whole run hangs instead of reporting the
// one failure — see the file header for why that matters here.

test('isPhone follows the breakpoint', async () => {
  const { win } = await boot();
  try {
    assert.strictEqual(win.isPhone(), false);
    win.__setPhone(true);
    assert.strictEqual(win.isPhone(), true);
  } finally {
    win.close();
  }
});

test('the page boots on a phone without throwing', async () => {
  const { win, doc, errors } = await boot({ phone: true });
  try {
    assert.deepStrictEqual(errors, [], 'errors while booting:\n' + errors.join('\n'));
    assert.ok(win.isPhone(), 'phone mode should have taken on boot');
    assert.ok(doc.getElementById('formOverlay'), 'the form overlay should exist');
  } finally {
    win.close();
  }
});

// ── the keyboard-clearing scroll ─────────────────────────────────────────────
// The handler is wired unconditionally; isPhone() is what keeps it a no-op on
// desktop, where the layout viewport already shrinks for the keyboard and the
// extra scroll would just be a jump nobody asked for.

const box = (top, height) => () => ({ top, height, bottom: top + height });

test('a focused field is centred in the form, without scrolling the page behind it', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    win.skipLookup();
    const field = $(doc, '#fAlbum'), body = field.closest('.modal-body');
    let page = 0;
    win.Element.prototype.scrollIntoView = () => { page++; };
    body.getBoundingClientRect = box(100, 300);
    field.getBoundingClientRect = box(500, 50);
    field.focus();
    await new Promise(r => setTimeout(r, 350));    // past the 300ms keyboard wait

    assert.strictEqual(body.scrollTop, 275, '500 down, wanted at 225');
    assert.strictEqual(page, 0);
  } finally {
    win.close();
  }
});

test('the same focus does nothing on desktop', async () => {
  const { win, doc } = await boot({ phone: false });
  try {
    win.openAdd();
    const field = $(doc, '#fAlbum'), body = field.closest('.modal-body');
    body.getBoundingClientRect = box(100, 300);
    field.getBoundingClientRect = box(500, 50);
    field.focus();
    await new Promise(r => setTimeout(r, 350));
    assert.strictEqual(body.scrollTop, 0, 'the desktop layout does not need this scroll');
  } finally {
    win.close();
  }
});

const enter = (win, el) => el.dispatchEvent(
  new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));

test('Return walks the typed fields in order and lets go of the last one', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    win.skipLookup();
    $(doc, '#fArtist').focus();
    const walked = [];
    for (let i = 0; i < 12 && doc.activeElement !== doc.body; i++) {
      walked.push([doc.activeElement.id, doc.activeElement.enterKeyHint]);
      enter(win, doc.activeElement);
    }
    assert.deepStrictEqual(walked, [['fArtist', 'next'], ['fAlbum', 'next'], ['fYear', 'next'],
      ['fCountry', 'next'], ['fPlays', 'next'], ['fSpotifyUrl', 'done']]);
  } finally {
    win.close();
  }
});

test('Return still breaks the line in a note, and moves nothing on desktop', async () => {
  const phone = await boot({ phone: true });
  try {
    phone.win.openAdd();
    phone.win.setFormStep(3);
    const note = $(phone.doc, '#fNoteText');
    note.focus();
    assert.strictEqual(enter(phone.win, note), true, 'the key was swallowed');
    assert.strictEqual(phone.doc.activeElement, note);
  } finally {
    phone.win.close();
  }
  const desk = await boot({ phone: false });
  try {
    desk.win.openAdd();
    $(desk.doc, '#fArtist').focus();
    enter(desk.win, $(desk.doc, '#fArtist'));
    assert.strictEqual(desk.doc.activeElement.id, 'fArtist');
  } finally {
    desk.win.close();
  }
});

test('the keyboard gives the fields the rail and the footer, and gives them back', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    const sees = height => {
      win.visualViewport = { width: 393, height, offsetTop: 0 };
      win.syncViewportHeight();
      return doc.documentElement.classList.contains('kb-open');
    };
    win.openAdd();
    assert.strictEqual(sees(852), false);
    assert.strictEqual(sees(800), false, 'a toolbar is not a keyboard');
    assert.strictEqual(sees(434), true);
    assert.strictEqual(sees(852), false);
    win.visualViewport = { width: 852, height: 393, offsetTop: 0 };
    win.syncViewportHeight();
    assert.strictEqual(doc.documentElement.classList.contains('kb-open'), false,
      'turning the phone is not a keyboard either');
  } finally {
    win.close();
  }
});

test('the draft flag is on the rail line on a phone and in the footer on desktop', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    assert.ok($(doc, '#formRailLabelRow #draftFlag'));
    win.__setPhone(false);
    win.rebuildFormChrome();
    assert.ok($(doc, '#formOverlay .modal-foot #draftFlag'));
  } finally {
    win.close();
  }
});

// ── the nav bar, the rail and the footer ─────────────────────────────────────
// Task 4's rebuildFormChrome renders the desktop spine and the phone's rail
// from one function, branching on isPhone(). These check that the branch
// actually keeps the two modes apart, that the save button is moved rather
// than duplicated, and that a live breakpoint change re-renders the chrome.

test('desktop keeps the four-step spine', async () => {
  const { win, doc } = await boot({ phone: false });
  try {
    win.openAdd();
    const steps = doc.querySelectorAll('#formSpine .fstep');
    assert.strictEqual(steps.length, 4);
    assert.match(steps[0].textContent, /Identify/);
    assert.strictEqual(doc.querySelectorAll('#formRail .rail-seg').length, 0);
  } finally {
    win.close();
  }
});

test('the phone gets a rail instead of the spine', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    assert.strictEqual(doc.querySelectorAll('#formSpine .fstep').length, 0);
    assert.strictEqual(doc.querySelectorAll('#formRail .rail-seg').length, 4);
  } finally {
    win.close();
  }
});

test('the rail marks the steps behind the current one done', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    win.setFormStep(3);
    const cls = [...doc.querySelectorAll('#formRail .rail-seg')]
      .map(s => s.className.replace('rail-seg', '').trim());
    assert.deepStrictEqual(cls, ['done', 'done', 'now', 'ahead']);
  } finally {
    win.close();
  }
});

test('the rail names the step the phone is on', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    win.setFormStep(2);
    assert.match(doc.getElementById('formRailLabel').textContent, /The purchase/);
    assert.match(doc.getElementById('formRailCount').textContent, /2\s*\/\s*4/);
  } finally {
    win.close();
  }
});

test('rail segments are not reachable by a thumb or a tab', async () => {
  // A 3px strip is not a touch target; Back and the rail label carry navigation.
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    for (const seg of doc.querySelectorAll('#formRail .rail-seg')) {
      assert.strictEqual(seg.tagName, 'I');
      assert.strictEqual(seg.getAttribute('onclick'), null);
      assert.strictEqual(seg.getAttribute('tabindex'), null);
    }
  } finally {
    win.close();
  }
});

test('the save button exists exactly once in both modes', async () => {
  for (const phone of [false, true]) {
    const { win, doc } = await boot({ phone });
    try {
      win.openAdd();
      assert.strictEqual(doc.querySelectorAll('#formSaveBtn').length, 1,
        `#formSaveBtn duplicated on ${phone ? 'phone' : 'desktop'}`);
    } finally {
      win.close();
    }
  }
});

test('the phone moves save into the nav bar', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    assert.ok(doc.querySelector('.modal-head #formSaveBtn'),
              'save should live in the nav bar on a phone');
  } finally {
    win.close();
  }
});

// jsdom does not lay pages out, so this cannot check that the × actually
// renders on the right and the title actually renders centred — that was the
// review's Critical finding on task 4 (a third, empty flex child pushed both
// off their intended spot under space-between). What jsdom CAN check is the
// DOM structure the CSS fix depends on: the head's three children keep this
// fixed order, and the desktop save button really is in the foot, not just
// styled to look that way while still sitting in the head.
test('desktop keeps the head save slot empty and save in the foot', async () => {
  const { win, doc } = await boot({ phone: false });
  try {
    win.openAdd();
    const head = doc.querySelector('#formOverlay .modal-head');
    assert.deepStrictEqual([...head.children].map(el => el.id),
      ['formHeadCancel', 'formTitle', 'formHeadSaveSlot']);
    assert.strictEqual(doc.getElementById('formHeadSaveSlot').children.length, 0,
      'the head save slot should carry no content on desktop');
    assert.ok(doc.querySelector('#formFootSaveSlot #formSaveBtn'),
      'save should live in the foot slot on desktop');
  } finally {
    win.close();
  }
});

test('the wishlist relabel still finds the button after the move', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    win.setHaveIt(false);
    assert.match(doc.getElementById('formSaveBtn').textContent, /wishlist/i);
  } finally {
    win.close();
  }
});

test('a breakpoint change while the form is open swaps the chrome', async () => {
  const { win, doc } = await boot({ phone: false });
  try {
    win.openAdd();
    assert.strictEqual(doc.querySelectorAll('#formSpine .fstep').length, 4);
    win.__setPhone(true);
    assert.strictEqual(doc.querySelectorAll('#formRail .rail-seg').length, 4);
    assert.strictEqual(doc.querySelectorAll('#formSpine .fstep').length, 0);
  } finally {
    win.close();
  }
});

test('the last step turns the next button into the save action', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    win.setFormStep(4);
    const next = doc.getElementById('formNextBtn');
    assert.strictEqual(next.disabled, false);
    assert.match(next.textContent, /save/i);
  } finally {
    win.close();
  }
});

test('the two step lists agree on how many steps there are', async () => {
  // rebuildFormChrome indexes VinylPhoneForm.STEPS by a step number that
  // setFormStep clamps to FORM_STEPS.length. A fifth step added to one list
  // and not the other reads undefined.phone and throws.
  const { win, read } = await boot({ phone: false });
  try {
    assert.strictEqual(read('FORM_STEPS').length, read('VinylPhoneForm.STEPS').length);
  } finally {
    win.close();
  }
});

// ── step 1: the lookup rows and the identity strip ──────────────────────────
// Every add actually starts with a lookup — camera, search, or a pasted
// Spotify link — and never with typing, so step 1 opens on those three as
// full-height rows rather than on an empty artist field. Once anything
// identifies the record (an artist, an album, or a cover) the lookup gives
// way to an 84px identity strip sitting above the fields.

test('step 1 opens on the four lookups, not on the fields', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    const rows = [...doc.querySelectorAll('#phoneLookup .frow')];
    assert.strictEqual(rows.length, 4);
    assert.deepStrictEqual(rows.map(r => r.dataset.lookup), ['camera', 'photo', 'search', 'spotify']);
  } finally {
    win.close();
  }
});

test('each lookup row calls the function that already does that job', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    const called = [];
    for (const fn of ['openCamera', 'pickCoverFile', 'openSearchOverlay', 'openSpotifyOverlay']) {
      win[fn] = () => called.push(fn);
    }
    for (const r of doc.querySelectorAll('#phoneLookup .frow')) press(win, r);
    assert.deepStrictEqual(called, ['openCamera', 'pickCoverFile', 'openSearchOverlay', 'openSpotifyOverlay']);
  } finally {
    win.close();
  }
});

test('filling artist and album replaces the lookups with the identity strip', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    doc.getElementById('fArtist').value = 'Tim Maia';
    doc.getElementById('fAlbum').value = 'Racional Vol. 1';
    win.renderStep1Phone();
    assert.strictEqual(doc.getElementById('phoneLookup').hidden, true);
    assert.strictEqual(doc.getElementById('phoneIdentity').hidden, false);
    assert.match(doc.getElementById('phoneIdentity').textContent, /Tim Maia/);
  } finally {
    win.close();
  }
});

test('fill it in myself reveals the fields with no match', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    press(win, doc.getElementById('phoneLookupSkip'));
    assert.strictEqual(doc.getElementById('phoneLookup').hidden, true);
    assert.strictEqual(doc.getElementById('fArtist').closest('.form-section').hidden, false);
  } finally {
    win.close();
  }
});

test('the identity strip follows the fields as they are typed', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    doc.getElementById('fArtist').value = 'Tim Maia';
    doc.getElementById('fAlbum').value = 'Racional';
    win.renderStep1Phone();
    doc.getElementById('fYear').value = '1975';
    win.renderStep1Phone();
    assert.match(doc.getElementById('phoneIdentity').textContent, /1975/);
  } finally {
    win.close();
  }
});

test('the sensitive-cover checkbox only appears once there is a cover', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    const row = doc.getElementById('fCensored').closest('.check-row');
    assert.strictEqual(row.hidden, true);
    win.showCover('data:image/png;base64,iVBORw0KGgo=');
    win.renderStep1Phone();
    assert.strictEqual(row.hidden, false);
  } finally {
    win.close();
  }
});

test('opening a fresh record forgets that the last one skipped the lookup', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    press(win, doc.getElementById('phoneLookupSkip'));
    win.openAdd();
    assert.strictEqual(doc.getElementById('phoneLookup').hidden, false);
  } finally {
    win.close();
  }
});

test('desktop never renders the lookup rows', async () => {
  const { win, doc } = await boot({ phone: false });
  try {
    win.openAdd();
    assert.strictEqual(doc.getElementById('phoneLookup').hidden, true);
  } finally {
    win.close();
  }
});

// ── step 2: bought-at chips ──────────────────────────────────────────────────
// Safari draws a <datalist> as a thin strip under the keyboard — unusable
// one-handed. renderPlaceChips offers the same places as chips instead,
// ranked by VinylPhoneForm.rankPlaces. The fixture (tests/test_phone_dom.py)
// carries 11 records at "Benedito Calixto" and one at "Amazon" so the
// ranking has something real to prove.

test('bought at offers the places you actually use, most-used first', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    win.setFormStep(2);
    const chips = [...doc.querySelectorAll('#wherePhoneChips .chip')].map(c => c.textContent);
    assert.strictEqual(chips[0], 'Benedito Calixto');
    assert.ok(chips.includes('Amazon'));
    assert.ok(chips.length <= 4);
  } finally {
    win.close();
  }
});

test('tapping a place chip writes the field', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    win.setFormStep(2);
    press(win, doc.querySelector('#wherePhoneChips .chip'));
    assert.strictEqual(doc.getElementById('fWhere').value, 'Benedito Calixto');
  } finally {
    win.close();
  }
});

test('the datalist is still there for desktop, and the chip box stays hidden', async () => {
  const { win, doc } = await boot({ phone: false });
  try {
    win.openAdd();
    assert.ok(doc.querySelectorAll('#whereList option').length > 0);
    assert.strictEqual(doc.getElementById('wherePhoneChips').hidden, true);
  } finally {
    win.close();
  }
});

// ── step 3: collapsed log sections ───────────────────────────────────────────
// Plays, cleanings and notes were three open cards on a step whose own lead
// text says it is almost always empty. On a phone they collapse to one row
// each; a section that already has entries opens expanded, so the collapse
// only ever hides what really is empty.

test('empty log sections start collapsed on a phone', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    win.setFormStep(3);
    assert.strictEqual(doc.getElementById('playDatesSection').dataset.collapsed, 'true');
    assert.match(doc.getElementById('playDatesCount').textContent, /none/);
  } finally {
    win.close();
  }
});

test('cleanings and notes also start collapsed when empty on a phone', async () => {
  // LOG_SECTIONS drives all three sections from the same loop; this is the
  // check that a bug specific to the other two would not hide behind
  // playDatesSection alone passing.
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    win.setFormStep(3);
    assert.strictEqual(doc.getElementById('cleanedDatesSection').dataset.collapsed, 'true');
    assert.strictEqual(doc.getElementById('notesSection').dataset.collapsed, 'true');
  } finally {
    win.close();
  }
});

test('a section with entries starts open, so the collapse never hides anything', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openEdit(1);                       // fixture record 1 has a play date
    win.setFormStep(3);
    assert.strictEqual(doc.getElementById('playDatesSection').dataset.collapsed, 'false');
  } finally {
    win.close();
  }
});

test('the plus on a collapsed section opens it rather than navigating', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    win.setFormStep(3);
    press(win, doc.querySelector('#playDatesSection .log-plus'));
    assert.strictEqual(doc.getElementById('playDatesSection').dataset.collapsed, 'false');
  } finally {
    win.close();
  }
});

test('the plus itself hides once it opens its own section', async () => {
  // The plus's onclick used to set dataset.collapsed directly, which left
  // the plus visible over a section that had nothing left to expand.
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    win.setFormStep(3);
    press(win, doc.querySelector('#playDatesSection .log-plus'));
    assert.strictEqual(doc.querySelector('#playDatesSection .log-plus').hidden, true);
  } finally {
    win.close();
  }
});

test('opening an empty section by hand survives an unrelated re-render', async () => {
  // renderLogCollapse recomputes every section's collapsed state from
  // scratch on every call, driven by LOG_SECTIONS, not just the section
  // whose own entries changed. Opening notesSection by hand while it is
  // still empty used to get silently re-collapsed the next time ANY
  // section re-rendered (logging a play, here) — the plus's onclick set
  // dataset.collapsed = 'false' directly instead of going through a sticky
  // flag renderLogCollapse itself checks.
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    win.setFormStep(3);
    press(win, doc.querySelector('#notesSection .log-plus'));
    assert.strictEqual(doc.getElementById('notesSection').dataset.collapsed, 'false');
    win.addPlayDate();   // a different section's re-render, notesSection is still empty
    assert.strictEqual(doc.getElementById('notesSection').dataset.collapsed, 'false');
  } finally {
    win.close();
  }
});

test('adding the first play date expands the section it just went into', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    win.setFormStep(3);
    assert.strictEqual(doc.getElementById('playDatesSection').dataset.collapsed, 'true');
    win.addPlayDate();
    assert.strictEqual(doc.getElementById('playDatesSection').dataset.collapsed, 'false');
  } finally {
    win.close();
  }
});

test('desktop leaves every log section expanded', async () => {
  const { win, doc } = await boot({ phone: false });
  try {
    win.openAdd();
    win.setFormStep(3);
    assert.strictEqual(doc.getElementById('playDatesSection').dataset.collapsed, 'false');
  } finally {
    win.close();
  }
});

test('notes keep their static "markdown" label on desktop', async () => {
  // renderLogCollapse only overwrites a count's textContent on a phone;
  // desktop's notesCount has no other writer, so it should still read
  // exactly what the markup shipped it with.
  const { win, doc } = await boot({ phone: false });
  try {
    win.openAdd();
    assert.strictEqual(doc.getElementById('notesCount').textContent, 'markdown');
  } finally {
    win.close();
  }
});

test('crossing back to desktop restores notesCount after a phone count overwrote it', async () => {
  // The scenario the test above does NOT cover: playDatesCount and
  // cleanedDatesCount self-heal on the way back to desktop because their
  // own renderers (renderPlayDatesForm/renderCleanedDatesForm) always set
  // their count text before calling renderLogCollapse; notesCount has no
  // such writer, so renderLogCollapse itself has to know to restore its
  // static desktop label rather than passing through whatever a phone
  // render last wrote there.
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    win.setFormStep(3);
    assert.notStrictEqual(doc.getElementById('notesCount').textContent, 'markdown');
    win.__setPhone(false);
    assert.strictEqual(doc.getElementById('notesCount').textContent, 'markdown');
  } finally {
    win.close();
  }
});

// ── step 4: full-width pickers ───────────────────────────────────────────────

test('size and discs are full width on a phone', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    win.setFormStep(4);
    // the pickers come out of the 2-up grid; each sits in its own full-width row
    const grid = doc.querySelector('#fSizePick').closest('.form-grid');
    assert.ok(grid.classList.contains('stack-phone'));
  } finally {
    win.close();
  }
});

// ── task 7: saveQuiet / toastUndo ───────────────────────────────────────────
// No new UI here — saveQuiet is the network half of submitForm, split out so
// task 8's phone quick actions (log a play, log a clean) can save without
// closing the form, and toastUndo is what makes a silent one-tap write safe.

test('saveQuiet returns true and leaves the form open', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openEdit(1);
    const ok = await win.saveQuiet();
    assert.strictEqual(ok, true);
    assert.strictEqual(doc.getElementById('formOverlay').classList.contains('hidden'), false);
  } finally {
    win.close();
  }
});

test('saveQuiet returns false on a failed save and touches no form state', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openEdit(1);
    const before = doc.getElementById('fArtist').value;
    win.fetch = async () => ({ ok: false, status: 500, json: async () => ({ error: 'nope' }) });
    assert.strictEqual(await win.saveQuiet(), false);
    assert.strictEqual(doc.getElementById('fArtist').value, before);
  } finally {
    win.close();
  }
});

test('saveQuiet puts the saved record into the collection', async () => {
  const { win, doc, read } = await boot({ phone: true });
  try {
    win.openEdit(1);
    doc.getElementById('fArtist').value = 'Renamed';
    await win.saveQuiet();
    assert.strictEqual(read('records').find(r => r.id === 1).artist, 'Renamed');
  } finally {
    win.close();
  }
});

test('submitForm still closes the form', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openEdit(1);
    await win.submitForm();
    assert.strictEqual(doc.getElementById('formOverlay').classList.contains('hidden'), true);
  } finally {
    win.close();
  }
});

test('an undo toast offers a button and runs it', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    let undone = false;
    win.toastUndo('Play logged', () => { undone = true; });
    const btn = doc.querySelector('#toast .toast-undo');
    assert.ok(btn, 'the undo toast should carry a button');
    btn.click();
    assert.strictEqual(undone, true);
  } finally {
    win.close();
  }
});

test('a plain toast after an undo toast does not inherit the button', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.toastUndo('Play logged', () => {});
    win.toast('changes saved');
    assert.strictEqual(doc.querySelector('#toast .toast-undo'), null);
    assert.strictEqual(doc.getElementById('toast').textContent, 'changes saved');
  } finally {
    win.close();
  }
});

test('setPlayCount sets rather than nudges', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openEdit(1);
    win.setPlayCount(7);
    assert.strictEqual(Number(doc.getElementById('fPlays').value), 7);
  } finally {
    win.close();
  }
});

/* The ruling this task called out by name: saveQuiet sets editingId = rec.id
 * after a POST so a quick action fired right after creating a record updates
 * it instead of creating a second one. That write has to be gone by the time
 * the NEXT queued record is saved, or "add 2 records" silently overwrites
 * the first instead of adding a second. It works out — startQueuedRecord
 * always runs through openAdd(), which unconditionally sets editingId=null —
 * but that is exactly the kind of thing worth proving rather than assuming. */
test('advancing the add queue after a save does not turn the next record into an edit', async () => {
  const { win, doc, read } = await boot({ phone: true });
  try {
    win.__peek("addQueue = VinylQueue.create(["
      + "{artist:'Jorge Ben', album_name:'Forca Bruta', year:'1970'},"
      + "{artist:'Jorge Ben', album_name:'Negro e lindo', year:'1971'}])");
    win.startQueuedRecord();

    // /api/scan/usage is fired alongside each save (startQueuedRecord calls
    // refreshScanUsage); only the /api/records calls matter to this test.
    const calls = [];
    const saves = () => calls.filter(c => c.url.includes('/api/records'));
    win.fetch = async (url, opts) => {
      calls.push({ url: String(url), method: opts && opts.method });
      return { ok: true, json: async () => ({ id: 501, artist: 'Jorge Ben', album_name: 'Forca Bruta' }) };
    };
    await win.submitForm();   // saves record 1, then advances the queue

    assert.strictEqual(saves()[0].method, 'POST', 'the first queued record must be created');
    assert.strictEqual(read('editingId'), null,
      'starting the next queued record must not carry the previous save\'s id forward');
    assert.strictEqual(doc.getElementById('fAlbum').value, 'Negro e lindo');

    win.fetch = async (url, opts) => {
      calls.push({ url: String(url), method: opts && opts.method });
      return { ok: true, json: async () => ({ id: 502, artist: 'Jorge Ben', album_name: 'Negro e lindo' }) };
    };
    await win.submitForm();   // saves record 2 — the last one, so the form closes

    assert.strictEqual(saves()[1].method, 'POST',
      'the second queued record must be created too, not overwrite the first');
  } finally {
    win.close();
  }
});

// ── task 8: the edit root screen and its quick actions ─────────────────────
// Editing an existing record on a phone opens on The record (step 1); the
// header's "edit" button leads back to a section list: four rows previewing what each step already holds, plus the three
// things actually done most (log a play, log a cleaning, add a note) as
// one-tap actions with an Undo toast. Desktop is untouched — openEdit still
// lands on step 1 with no root screen ever in the DOM's hidden state.

test('editing on a phone opens on The record, with the section list one tap back', async () => {
  const { win, doc, read } = await boot({ phone: true });
  try {
    win.openEdit(1);
    assert.strictEqual(doc.getElementById('editRoot').hidden, true);
    assert.strictEqual(read('formStep'), 1);
    assert.match(doc.getElementById('formHeadCancel').textContent, /edit/i);
    win.backToEditRoot();
    assert.strictEqual(doc.getElementById('editRoot').hidden, false);
    assert.strictEqual(doc.querySelectorAll('#editRoot .srow').length, 4);
    assert.strictEqual(doc.getElementById('formRail').hidden, true);
  } finally {
    win.close();
  }
});

test('editing on desktop still goes straight to step 1', async () => {
  const { win, doc, read } = await boot({ phone: false });
  try {
    win.openEdit(1);
    assert.strictEqual(doc.getElementById('editRoot').hidden, true);
    assert.strictEqual(read('formStep'), 1);
  } finally {
    win.close();
  }
});

test('each section row previews what it already holds', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openEdit(1);
    win.backToEditRoot();
    const rows = [...doc.querySelectorAll('#editRoot .srow .stx span')];
    assert.match(rows[0].textContent, /Artist 1/);
    assert.match(rows[1].textContent, /Benedito Calixto/);
    assert.match(rows[2].textContent, /Pepe 3/);
  } finally {
    win.close();
  }
});

test('a wishlist record says so instead of showing a purchase it never had', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openEdit(9);                        // fixture record 9 is have_it:false
    win.backToEditRoot();
    const rows = [...doc.querySelectorAll('#editRoot .srow .stx span')];
    assert.strictEqual(rows[1].textContent, 'Wishlist');
  } finally {
    win.close();
  }
});

test('tapping a section goes to that step and offers a way back', async () => {
  // .srow is built through innerHTML with an onclick attribute, which jsdom
  // never compiles under runScripts:'outside-only' — press() evals it in the
  // page's own scope instead of relying on a plain .click().
  const { win, doc, read } = await boot({ phone: true });
  try {
    win.openEdit(1);
    win.backToEditRoot();
    press(win, doc.querySelectorAll('#editRoot .srow')[1]);
    assert.strictEqual(read('formStep'), 2);
    assert.strictEqual(doc.getElementById('editRoot').hidden, true);
    assert.match(doc.getElementById('formHeadCancel').textContent, /edit/i);
  } finally {
    win.close();
  }
});

test('back from a section returns to the root', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openEdit(1);
    win.openEditSection(3);
    win.backToEditRoot();
    assert.strictEqual(doc.getElementById('editRoot').hidden, false);
  } finally {
    win.close();
  }
});

test('delete takes two taps and closes the form, not the drawer', async () => {
  const { win, doc, read } = await boot({ phone: true });
  try {
    win.openEdit(1);
    win.backToEditRoot();
    const btn = doc.getElementById('editRootDelete');
    press(win, btn);                        // onclick="armEditDelete()" — needs press()
    assert.match(btn.textContent, /tap again/i);
    assert.ok(read('records').some(r => r.id === 1), 'one tap must not delete');
    press(win, btn);
    assert.strictEqual(doc.getElementById('formOverlay').classList.contains('hidden'), true);
  } finally {
    win.close();
  }
});

test('logging a play appends today and saves once', async () => {
  const { win, doc, read } = await boot({ phone: true });
  try {
    win.openEdit(1);
    const before = read('formPlayDates').length;
    let puts = 0;
    const real = win.fetch;
    win.fetch = async (u, o) => { if (o && o.method === 'PUT') puts++; return real(u, o); };
    await win.quickLog('play');
    assert.strictEqual(read('formPlayDates').length, before + 1);
    assert.strictEqual(puts, 1);
  } finally {
    win.close();
  }
});

test('logging a play bumps the count, like the card button does', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openEdit(1);
    const before = Number(doc.getElementById('fPlays').value);
    await win.quickLog('play');
    assert.strictEqual(Number(doc.getElementById('fPlays').value), before + 1);
  } finally {
    win.close();
  }
});

test('undo restores both the dates and the count, and saves again', async () => {
  const { win, doc, read } = await boot({ phone: true });
  try {
    win.openEdit(1);
    const dates = read('formPlayDates').length;
    const plays = Number(doc.getElementById('fPlays').value);
    let puts = 0;
    const real = win.fetch;
    win.fetch = async (u, o) => { if (o && o.method === 'PUT') puts++; return real(u, o); };
    await win.quickLog('play');
    // toastUndo's wrapper returns onUndo()'s promise (task 8 fix — see the
    // comment beside it), which is what makes this await mean anything: the
    // undo itself re-saves, and puts===2 below only holds if that second
    // save has actually finished by the time we get there.
    await doc.querySelector('#toast .toast-undo').onclick();
    assert.strictEqual(read('formPlayDates').length, dates);
    assert.strictEqual(Number(doc.getElementById('fPlays').value), plays);
    assert.strictEqual(puts, 2);
  } finally {
    win.close();
  }
});

test('a failed quick save leaves the record as it was', async () => {
  const { win, doc, read } = await boot({ phone: true });
  try {
    win.openEdit(1);
    const dates = read('formPlayDates').length;
    const plays = Number(doc.getElementById('fPlays').value);
    win.fetch = async () => ({ ok: false, status: 500, json: async () => ({ error: 'nope' }) });
    await win.quickLog('play');
    assert.strictEqual(read('formPlayDates').length, dates);
    assert.strictEqual(Number(doc.getElementById('fPlays').value), plays);
  } finally {
    win.close();
  }
});

test('a quick action updates the row it changed, without a reopen', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openEdit(4);                       // fixture record 4 has no play dates
    win.backToEditRoot();
    const row = () => doc.querySelectorAll('#editRoot .srow .stx span')[2].textContent;
    const before = row();
    await win.quickLog('play');
    assert.notStrictEqual(row(), before);
    assert.match(row(), /1 play/);
  } finally {
    win.close();
  }
});

test('logging a cleaning does not touch the play count', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openEdit(1);
    const plays = Number(doc.getElementById('fPlays').value);
    await win.quickLog('clean');
    assert.strictEqual(Number(doc.getElementById('fPlays').value), plays);
  } finally {
    win.close();
  }
});

// rebuildFormChrome's .form-step loop is also reached OUTSIDE setFormStep —
// backToEditRoot and a live breakpoint change both call it directly — so a
// version that only ever sets .hidden=true while the root is showing, and
// never restores it once the root goes away again, would leave every step
// body hidden after exactly this resize: nothing else in that path would
// ever turn one back on.
test('a breakpoint change back to desktop while the root is open restores the step content', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openEdit(1);
    win.backToEditRoot();
    assert.strictEqual(doc.getElementById('editRoot').hidden, false);
    win.__setPhone(false);
    assert.strictEqual(doc.getElementById('editRoot').hidden, true);
    assert.strictEqual(doc.querySelector('#formOverlay .form-step[data-step="1"]').hidden, false,
      'step 1 should be visible again on desktop, not left hidden from the root');
  } finally {
    win.close();
  }
});

// ── task 9: drag to dismiss ──────────────────────────────────────────────────
// initSheetDrag binds touch listeners to the grabber and the head only, never
// to .modal-body — a listener on the scrolling area would have to tell a
// dismissal apart from a scroll at the top of the list, and gets it wrong the
// moment the list is short enough not to scroll at all. The thresholds
// themselves (80px, or 0.5px/ms) are VinylPhoneForm.dragDismisses, already
// unit-tested in task 3; these only check the DOM wiring around it.

test('the phone form carries a grabber', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    assert.ok(doc.querySelector('#formOverlay .sheet-grab'));
  } finally {
    win.close();
  }
});

test('a long downward drag on the head closes the form', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    let closed = false;
    win.closeForm = () => { closed = true; };
    dragHead(win, 0, 140);
    assert.strictEqual(closed, true);
  } finally {
    win.close();
  }
});

test('a short drag springs back instead of closing, and clears its own transform', async () => {
  // dragDismisses has two ways to qualify: 80px, or 0.5px/ms. 20px clears
  // neither on its own, but the touchstart/touchmove/touchend sequence below
  // fires synchronously with no awaits between them, and onStart/onEnd read
  // Date.now() around it — leaving the velocity arm's outcome pinned to
  // whatever the real clock's sub-millisecond jitter happens to be between
  // those two calls, which is flaky by construction: this failed outright in
  // a handful of runs while developing this test, well under the 40ms a 20px
  // drag needs to read as a flick. Stubbing win.Date.now pins dt to something
  // no flick could produce, so the assertion is about the distance branch,
  // not about how fast this process happened to run.
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    let calls = 0;
    win.Date.now = () => (calls++ === 0 ? 0 : 100000);
    let closed = false;
    win.closeForm = () => { closed = true; };
    dragHead(win, 0, 20);
    assert.strictEqual(closed, false);
    // onEnd resets both inline styles unconditionally, short drag or long —
    // a spring-back that left the transform sitting at translateY(20px)
    // would strand the sheet exactly where the thumb let go of it.
    const sheet = doc.querySelector('#formOverlay .modal.modal-wide');
    assert.strictEqual(sheet.style.transform, '');
  } finally {
    win.close();
  }
});

test('an upward drag never closes', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    let closed = false;
    win.closeForm = () => { closed = true; };
    dragHead(win, 0, -200);
    assert.strictEqual(closed, false);
  } finally {
    win.close();
  }
});

test('the body is not a drag surface, so scrolling is never a dismissal', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    let closed = false;
    win.closeForm = () => { closed = true; };
    const body = doc.querySelector('#formOverlay .modal-body');
    touch(win, body, 'touchstart', 0);
    touch(win, body, 'touchmove', 300);
    touch(win, body, 'touchend', 300);
    assert.strictEqual(closed, false);
  } finally {
    win.close();
  }
});

test('a drag started on a button presses the button, not the sheet', async () => {
  // Task 4 moved #formSaveBtn into .modal-head, one of the drag handles. A
  // drag begun on Save (or Cancel, ‹ edit's own button) must not be read as
  // the start of a sheet-move — e.target.closest('button') is what excludes
  // it in onStart.
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    let closed = false;
    win.closeForm = () => { closed = true; };
    const saveBtn = doc.getElementById('formSaveBtn');
    assert.ok(saveBtn, 'save should live in the head on a phone');
    touch(win, saveBtn, 'touchstart', 0);
    touch(win, saveBtn, 'touchmove', 300);
    touch(win, saveBtn, 'touchend', 300);
    assert.strictEqual(closed, false);
    const sheet = doc.querySelector('#formOverlay .modal.modal-wide');
    assert.strictEqual(sheet.style.transform, '', 'a button drag must never move the sheet');
  } finally {
    win.close();
  }
});

test('a downward drag closes even on an edit section, where the head reads "‹ edit"', async () => {
  // Task 8's edit root gives the head's left button a second meaning
  // ("‹ edit", back to the root) on a section screen. The drag GESTURE still
  // only ever means dismiss the whole sheet, one meaning for one gesture —
  // closeForm still gets the chance to prompt on a dirty form, the same as
  // every other way out of the sheet.
  const { win, doc } = await boot({ phone: true });
  try {
    win.openEdit(1);
    win.openEditSection(2);
    assert.match(doc.getElementById('formHeadCancel').textContent, /edit/i);
    let closed = false;
    win.closeForm = () => { closed = true; };
    dragHead(win, 0, 140);
    assert.strictEqual(closed, true);
  } finally {
    win.close();
  }
});

test('touchcancel still clears the transform it started', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    const head = doc.querySelector('#formOverlay .modal-head');
    const sheet = doc.querySelector('#formOverlay .modal.modal-wide');
    touch(win, head, 'touchstart', 0);
    touch(win, head, 'touchmove', 50);
    assert.notStrictEqual(sheet.style.transform, '', 'the move should have set a transform');
    touch(win, head, 'touchcancel', 50);
    assert.strictEqual(sheet.style.transform, '', 'touchcancel must clean up the same as touchend');
  } finally {
    win.close();
  }
});

test('reduced motion turns the whole gesture off, not just the CSS transition', async () => {
  // The shared matchMedia stub only steers the (max-width:760px) query —
  // every other query, including this one, always answers matches:false
  // regardless of boot({phone:true}) — so it cannot express reduced motion
  // on its own. initSheetDrag calls window.matchMedia fresh on every
  // touchstart rather than caching it at boot, so overriding it here, after
  // boot, before the drag, exercises the real branch: isPhone() still reads
  // the cached phoneMQ this override never touches, so phone detection stays
  // real while only the reduced-motion answer is forced.
  const { win, doc } = await boot({ phone: true });
  try {
    win.openAdd();
    win.matchMedia = q => ({ matches: /prefers-reduced-motion/.test(q) });
    let closed = false;
    win.closeForm = () => { closed = true; };
    const sheet = doc.querySelector('#formOverlay .modal.modal-wide');
    dragHead(win, 0, 140);
    assert.strictEqual(closed, false, 'a dismiss-sized drag must not dismiss under reduced motion');
    assert.strictEqual(sheet.style.transform, '', 'the sheet must never even start moving');
  } finally {
    win.close();
  }
});

// ── the full-screen cover ───────────────────────────────────────────────────
//
// Tapping the cover in the phone's drawer opens it on its own, as big as it
// fits, and it leans with the phone. A NEW record also catches a shrink-wrap
// glare. jsdom has no gyroscope, so
// these drive the page with hand-made deviceorientation events and read back
// the custom properties the stylesheet turns into the lean; how it feels is
// docs/cover-tilt-manual-verification.md.

function slideFor(doc, id) {
  return doc.querySelector(`#dmCarousel .dm-slide[data-id="${id}"]`);
}

function orient(win, beta, gamma) {
  const e = new win.Event('deviceorientation');
  e.beta = beta; e.gamma = gamma; e.alpha = 0;
  win.dispatchEvent(e);
}

const frames = n => new Promise(r => setTimeout(r, n * 20));

test('tapping the current cover opens it on its own', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openDetail(13);
    const view = doc.getElementById('coverView');
    assert.ok(view.classList.contains('hidden'), 'closed until tapped');
    press(win, slideFor(doc, 13).querySelector('img'));
    assert.ok(!view.classList.contains('hidden'), 'the tap opens it');
    assert.match(doc.getElementById('coverViewImg').getAttribute('src'), /\/api\/records\/13\/cover/);
  } finally {
    win.close();
  }
});

test('tapping a neighbouring cover does not open it', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openDetail(13);
    const other = [...doc.querySelectorAll('#dmCarousel .dm-slide')].find(s => !s.classList.contains('cur'));
    press(win, other);
    assert.ok(doc.getElementById('coverView').classList.contains('hidden'));
  } finally {
    win.close();
  }
});

test('a censored cover does not open until it is revealed', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openDetail(14);
    press(win, slideFor(doc, 14).querySelector('img'));
    assert.ok(doc.getElementById('coverView').classList.contains('hidden'), 'the blur is not a way around');
    press(win, slideFor(doc, 14).querySelector('.cover-censor-eye'));
    press(win, slideFor(doc, 14).querySelector('img'));
    assert.ok(!doc.getElementById('coverView').classList.contains('hidden'), 'revealed, it opens');
  } finally {
    win.close();
  }
});

test('a record with no artwork has nothing to open', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openDetail(15);
    press(win, slideFor(doc, 15).querySelector('.dm-slide-ph'));
    assert.ok(doc.getElementById('coverView').classList.contains('hidden'));
  } finally {
    win.close();
  }
});

test('tapping the open cover closes it', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openDetail(13);
    press(win, slideFor(doc, 13).querySelector('img'));
    press(win, doc.getElementById('coverView'));
    assert.ok(doc.getElementById('coverView').classList.contains('hidden'));
  } finally {
    win.close();
  }
});

test('a new record leans with the phone, measured from how it was held', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.DeviceOrientationEvent = function () {};
    win.openDetail(13);
    press(win, slideFor(doc, 13).querySelector('img'));
    const card = doc.getElementById('coverViewCard');
    assert.ok(card.classList.contains('tilt'), 'it leans');
    assert.ok(card.classList.contains('sealed'), 'a new record gets the shrink-wrap');
    await frames(2);                       // the permission answer
    orient(win, 55, 0);                    // how it was held: flat
    await frames(10);
    assert.strictEqual(Number(card.style.getPropertyValue('--ry') || 0), 0);
    orient(win, 55, 10);                   // right edge down
    await frames(30);
    assert.ok(Number(card.style.getPropertyValue('--ry')) > 0, 'the cover turns with the phone');
    assert.ok(Number(card.style.getPropertyValue('--gx')) < 50, 'the glare runs the other way');
  } finally {
    win.close();
  }
});

test('a used record leans too, but with no shrink-wrap on it', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    let asked = 0;
    win.DeviceOrientationEvent = function () {};
    win.DeviceOrientationEvent.requestPermission = async () => { asked++; return 'granted'; };
    win.openDetail(1);
    press(win, slideFor(doc, 1).querySelector('img'));
    const card = doc.getElementById('coverViewCard');
    assert.ok(card.classList.contains('tilt'), 'it leans');
    assert.ok(!card.classList.contains('sealed'), 'no glare on a used sleeve');
    assert.strictEqual(asked, 1, 'iOS is asked, inside the tap');
    await frames(2);
    orient(win, 55, 0); orient(win, 55, 20);
    await frames(30);
    assert.ok(Number(card.style.getPropertyValue('--ry')) > 0, 'the cover turns with the phone');
  } finally {
    win.close();
  }
});

test('closing stops listening to the phone', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.DeviceOrientationEvent = function () {};
    win.openDetail(13);
    press(win, slideFor(doc, 13).querySelector('img'));
    await frames(2);
    win.closeCoverView();
    const card = doc.getElementById('coverViewCard');
    orient(win, 55, 0); orient(win, 55, 20);
    await frames(10);
    assert.strictEqual(card.style.getPropertyValue('--ry'), '', 'a closed cover does not move');
  } finally {
    win.close();
  }
});

test('reduced motion opens the cover flat', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.DeviceOrientationEvent = function () {};
    win.openDetail(13);
    const mm = win.matchMedia;
    win.matchMedia = q => /prefers-reduced-motion/.test(q) ? { matches: true } : mm(q);
    press(win, slideFor(doc, 13).querySelector('img'));
    assert.ok(!doc.getElementById('coverViewCard').classList.contains('tilt'));
  } finally {
    win.close();
  }
});

test('Escape shuts the cover, not the record behind it', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openDetail(13);
    press(win, slideFor(doc, 13).querySelector('img'));
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.ok(doc.getElementById('coverView').classList.contains('hidden'), 'the cover closed');
    assert.ok(!doc.getElementById('detailOverlay').classList.contains('hidden'), 'the record is still open');
  } finally {
    win.close();
  }
});

test('opening the cover is counted, with whether it is sealed', async () => {
  const { win, doc, read } = await boot({ phone: true });
  try {
    const seen = [];
    read('VinylAnalytics').track = (name, data) => seen.push([name, data]);
    win.openDetail(13);
    press(win, slideFor(doc, 13).querySelector('img'));
    const ev = seen.find(([n]) => n === 'cover-open');
    assert.ok(ev, 'cover-open was sent');
    assert.strictEqual(ev[1].sealed, true);
    assert.match(ev[1].record, /Artist 13/);
  } finally {
    win.close();
  }
});

// ── the phone's fixed record screen ─────────────────────────────────────────
const listIds = read => read('detailNavRecords().map(r => r.id)');
// jsdom lays nothing out, so the sheet's threshold (a third of the cover) is 0
// and any scroll past the top counts as scrolled "a third of the way".
const scrollTo = (win, doc, y) => {
  const sc = doc.getElementById('dmScroll');
  sc.scrollTop = y;
  sc.dispatchEvent(new win.Event('scroll'));
};

test('there is no previous/next row and no handle under the cover', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openDetail(13);
    assert.strictEqual(doc.getElementById('dmNav'), null);
    assert.strictEqual(doc.querySelector('.dm-nav-btn'), null);
    assert.strictEqual(doc.querySelector('.dm-handle'), null);
  } finally { win.close(); }
});

test('the sheet starts closed and follows the scroll past a third of the cover', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openDetail(13);
    const lay = doc.getElementById('dmLayout');
    assert.ok(!lay.classList.contains('sheet-open'));
    scrollTo(win, doc, 40);
    assert.ok(lay.classList.contains('sheet-open'));
    scrollTo(win, doc, 0);
    assert.ok(!lay.classList.contains('sheet-open'));
  } finally { win.close(); }
});

test('only the cover is sticky; the details are not', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openDetail(13);
    const sc = doc.getElementById('dmScroll');
    assert.ok(sc.contains(doc.getElementById('dmCarousel')));
    assert.ok(sc.contains(doc.getElementById('dmInfo')));
    const css = fs.readFileSync(path.join(ROOT, 'templates', 'index.html'), 'utf8');
    assert.match(css, /\.dm-carousel\{[^}]*position:sticky;top:0/);
    assert.doesNotMatch(css, /\.dm-info\{[^}]*position:sticky/);
  } finally { win.close(); }
});

test('the phone sheet reads Tracks, then Info, then Timeline', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openDetail(13);
    assert.deepStrictEqual(
      [...doc.querySelectorAll('#dmSecs > .dd-sec')].map(s => s.id),
      ['dmSec-tracks', 'dmSec-info', 'dmSec-timeline']);
    assert.deepStrictEqual(
      [...doc.querySelectorAll('#dmTabs .dm-tab')].map(b => b.dataset.ddsec),
      ['tracks', 'info', 'timeline']);
    // the desktop column is untouched
    assert.deepStrictEqual(
      [...doc.querySelectorAll('#ddInfo > .dd-sec')].map(s => s.id),
      ['ddSec-info', 'ddSec-tracks', 'ddSec-timeline']);
  } finally { win.close(); }
});

test('an open sheet survives a re-render of the same record, not a change of record', async () => {
  const { win, doc, read } = await boot({ phone: true });
  try {
    const ids = listIds(read);
    win.openDetail(ids[1]);
    scrollTo(win, doc, 40);
    win.__peek(`renderDetailContent(records.find(r => r.id === ${ids[1]}))`);   // what a like does
    assert.ok(doc.getElementById('dmLayout').classList.contains('sheet-open'), 'still open');
    win.__peek('dmSetCurrent(dmIdx + 1)');
    assert.ok(!doc.getElementById('dmLayout').classList.contains('sheet-open'), 'a new record starts closed');
    assert.strictEqual(doc.getElementById('dmScroll').scrollTop, 0);
  } finally { win.close(); }
});

test('a single record does not throw', async () => {
  const { win, errors } = await boot({ phone: true });
  try {
    win.__peek('filtered = () => records.slice(0, 1)');
    win.openDetail(win.__peek('records[0].id'));
    assert.deepStrictEqual(errors, []);
  } finally { win.close(); }
});

test('scrolled past the threshold, Tracks is highlighted and a tab press moves the highlight', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openDetail(13);
    const on = () => [...doc.querySelectorAll('#dmTabs .dm-tab.on')].map(b => b.dataset.ddsec);
    scrollTo(win, doc, 40);
    assert.deepStrictEqual(on(), ['tracks']);
    press(win, doc.querySelector('#dmTabs .dm-tab[data-ddsec="timeline"]'));
    assert.deepStrictEqual(on(), ['timeline']);
  } finally { win.close(); }
});

test('a timeline link raises the sheet', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openDetail(13);
    win.__peek('dmSetSheet(true)');
    assert.ok(doc.getElementById('dmLayout').classList.contains('sheet-open'));
    assert.ok(doc.getElementById('dmScroll').scrollTop > 0, 'scroll and class agree');
  } finally { win.close(); }
});

test('the record\'s dice is the collection\'s die, and a visitor gets no furniture button', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openDetail(13);
    const dice = doc.querySelector('#dmInfo .dm-album-btns .dice-btn');
    assert.ok(dice, 'the same die markup as the collection page');
    assert.ok(dice.querySelector('.dice-die .dice-face .dice-pip.on'));
    assert.ok(doc.querySelector('#dmInfo .dm-album-btns .shelf-btn'), 'the admin has it');
    win.__peek('authed = false; renderDetailContent(records.find(r => r.id === 13))');
    assert.strictEqual(doc.querySelector('#dmInfo .shelf-btn'), null, 'a visitor does not');
    assert.ok(doc.querySelector('#dmInfo .dice-btn'));
  } finally { win.close(); }
});

// ── the cover tilts as soon as the record is open ───────────────────────────
const curSlide = doc => doc.querySelector('#dmCarousel .dm-slide.cur');
const ry = el => Number(el.style.getPropertyValue('--ry') || 0);

test('the open record\'s cover leans with the phone, no tap needed', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.DeviceOrientationEvent = function () {};
    win.openDetail(13);
    await frames(2);
    orient(win, 55, 0); orient(win, 55, 15);
    await frames(30);
    assert.ok(ry(curSlide(doc)) > 0, 'it turns with the phone');
    assert.ok(curSlide(doc).classList.contains('sealed'), 'a NEW record carries the shrink-wrap');
  } finally { win.close(); }
});

test('iOS is asked inside the tap that opens the record, and only once', async () => {
  const { win } = await boot({ phone: true });
  try {
    let asked = 0;
    win.DeviceOrientationEvent = function () {};
    win.DeviceOrientationEvent.requestPermission = async () => { asked++; return 'granted'; };
    win.openDetail(1);
    assert.strictEqual(asked, 1, 'asked synchronously');
    await frames(2);
    win.openDetail(13);
    await frames(2);
    assert.strictEqual(asked, 1, 'a granted answer is remembered');
  } finally { win.close(); }
});

test('a refused or rejected permission leaves the cover flat without an error', async () => {
  const { win, doc, errors } = await boot({ phone: true });
  try {
    win.DeviceOrientationEvent = function () {};
    win.DeviceOrientationEvent.requestPermission = async () => { throw new Error('nope'); };
    win.openDetail(13);
    await frames(2);
    orient(win, 55, 0); orient(win, 55, 20);
    await frames(10);
    assert.strictEqual(ry(curSlide(doc)), 0);
    assert.deepStrictEqual(errors, []);
  } finally { win.close(); }
});

test('reduced motion keeps the record\'s cover flat', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.DeviceOrientationEvent = function () {};
    const mm = win.matchMedia;
    win.matchMedia = q => /prefers-reduced-motion/.test(q) ? { matches: true } : mm(q);
    win.openDetail(13);
    await frames(2);
    orient(win, 55, 0); orient(win, 55, 20);
    await frames(10);
    assert.strictEqual(ry(curSlide(doc)), 0);
  } finally { win.close(); }
});

test('desktop does not tilt anything', async () => {
  const { win, doc } = await boot({ phone: false });
  try {
    win.DeviceOrientationEvent = function () {};
    win.openDetail(13);
    await frames(2);
    orient(win, 55, 0); orient(win, 55, 20);
    await frames(10);
    assert.strictEqual(ry(curSlide(doc)), 0);
  } finally { win.close(); }
});

test('swiping to another record starts that cover flat', async () => {
  const { win, doc, read } = await boot({ phone: true });
  try {
    win.DeviceOrientationEvent = function () {};
    const ids = read('detailNavRecords().map(r => r.id)');
    win.openDetail(ids[1]);
    await frames(2);
    orient(win, 55, 0); orient(win, 55, 20);
    await frames(30);
    assert.ok(ry(curSlide(doc)) > 0);
    win.__peek('dmSetCurrent(dmIdx + 1)');
    assert.strictEqual(ry(curSlide(doc)), 0, 'the new cover is not left mid-lean');
    assert.strictEqual(
      [...doc.querySelectorAll('#dmCarousel .dm-slide')].filter(s => ry(s) !== 0).length, 0);
  } finally { win.close(); }
});

test('the zoomed cover takes over the tilt and gives it back', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.DeviceOrientationEvent = function () {};
    win.openDetail(13);
    await frames(2);
    press(win, curSlide(doc).querySelector('img'));          // zoom
    await frames(2);
    orient(win, 55, 0); orient(win, 55, 20);
    await frames(30);
    assert.strictEqual(ry(curSlide(doc)), 0, 'the small cover rests while the big one leans');
    assert.ok(Number(doc.getElementById('coverViewCard').style.getPropertyValue('--ry')) > 0);
    win.closeCoverView();
    await frames(2);
    orient(win, 55, 0); orient(win, 55, 20);
    await frames(30);
    assert.ok(ry(curSlide(doc)) > 0, 'back on the record, it leans again');
  } finally { win.close(); }
});

test('closing the record stops listening to the phone', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.DeviceOrientationEvent = function () {};
    win.openDetail(13);
    await frames(2);
    const slide = curSlide(doc);
    win.closeDetail();
    orient(win, 55, 0); orient(win, 55, 20);
    await frames(10);
    assert.strictEqual(ry(slide), 0);
  } finally { win.close(); }
});

test('admin gets a small edit button on the record, a visitor does not', async () => {
  const { win, doc, read } = await boot({ phone: true });
  try {
    win.openDetail(13);
    const btn = doc.getElementById('dmEdit');
    assert.strictEqual(read('authed'), true, 'the fixture session is the admin');
    assert.strictEqual(btn.hidden, false);
    assert.ok(doc.querySelector('#dmTop .dm-top-left #dmEdit'), 'top left, beside close');
    win.__peek('authed = false; renderDetailFoot(currentDetailId)');
    assert.strictEqual(btn.hidden, true);
  } finally { win.close(); }
});

test('the edit button opens this record\'s edit form', async () => {
  const { win, doc, read } = await boot({ phone: true });
  try {
    win.openDetail(13);
    press(win, doc.getElementById('dmEdit'));
    assert.strictEqual(read('editingId'), 13);
    assert.ok(doc.getElementById('detailOverlay').classList.contains('hidden'), 'the record closed behind it');
  } finally { win.close(); }
});

test('the phone record screen has no delete button', async () => {
  const { win, doc } = await boot({ phone: true });
  try {
    win.openDetail(13);
    assert.strictEqual(doc.querySelector('#dmLayout .btn-danger'), null);
    const layout = doc.getElementById('dmLayout');
    const deleting = [...layout.querySelectorAll('[onclick]')]
      .filter(el => /confirmDeleteId|doDelete/.test(el.getAttribute('onclick')));
    assert.strictEqual(deleting.length, 0, 'no delete action is wired inside the record layout');
  } finally { win.close(); }
});

test('the edit form on the phone still carries delete', async () => {
  const { win, doc, read } = await boot({ phone: true });
  try {
    win.openDetail(13);
    press(win, doc.getElementById('dmEdit'));
    assert.strictEqual(read('editingId'), 13);
    // The edit button opens step 1; the section list (edit root, which holds
    // delete) is one tap away via the header's "‹ edit" button.
    assert.strictEqual(doc.getElementById('editRoot').hidden, true, 'opens on step 1, not the root');
    // Dispatched directly, not through press(): this button carries a static
    // onclick="closeForm()" attribute, which rebuildFormChrome replaces with a
    // property handler (backToEditRoot) on a phone. press() would run the
    // stale attribute, so a real click is the only way to hit the live one.
    doc.getElementById('formHeadCancel').dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
    const root = doc.getElementById('editRoot');
    assert.strictEqual(root.hidden, false, 'the phone edit root is showing for the record');
    const del = doc.getElementById('editRootDelete');
    assert.ok(del && root.contains(del), 'delete lives inside the shown edit root');
    assert.strictEqual(del.hidden, false, 'delete is not hidden');
  } finally { win.close(); }
});

// ── final review fixes ──────────────────────────────────────────────────────
test('a re-render of the same record puts its cover back in the middle', async () => {
  const { win, doc, read } = await boot({ phone: true });
  try {
    const ids = listIds(read);
    win.openDetail(ids[2]);
    const calls = [];
    win.Element.prototype.scrollTo = function (o) { calls.push([this.id, o]); };
    win.__peek(`renderDetailContent(records.find(r => r.id === ${ids[2]}))`);   // what a like does
    const c = calls.find(([id]) => id === 'dmCarousel');
    assert.ok(c, 'the rebuilt carousel was re-centred');
    assert.strictEqual(c[1].behavior, 'auto');
    assert.strictEqual(read('dmIdx'), 2);
  } finally { win.close(); }
});

test('liking keeps the phone sheet scroll for the same record, a new record starts at the top', async () => {
  const { win, doc, read } = await boot({ phone: true });
  try {
    const ids = listIds(read);
    win.openDetail(ids[1]);
    doc.getElementById('dmScroll').scrollTop = 420;
    win.__peek(`renderDetailContent(records.find(r => r.id === ${ids[1]}))`);
    assert.strictEqual(doc.getElementById('dmScroll').scrollTop, 420);
    doc.getElementById('dmScroll').scrollTop = 420;
    win.openDetail(ids[2]);
    assert.strictEqual(doc.getElementById('dmScroll').scrollTop, 0);
  } finally { win.close(); }
});
