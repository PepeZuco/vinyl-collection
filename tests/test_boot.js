// Boots the real page in a DOM and drives it.
// Run by tests/test_boot.py so `pytest` stays the single command.
//
// Everything else in this suite tests a model in isolation. Nothing tested
// that the page actually RUNS — and the app is one 6,000-line template where a
// deleted function leaves a call site behind, a renamed id leaves a
// getElementById returning null, and neither shows up until the browser hits
// it. That has already happened once: init() kept calling buildConditionList
// after the filter rework deleted it, which would have thrown on every load.
//
// This is not a browser. There is no layout, no paint and no real event loop,
// so it proves the code runs and the DOM comes out right — not that anything
// looks right or is reachable with a mouse.

process.env.TZ = 'America/Sao_Paulo';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

// jsdom lives outside the repo, installed by tests/test_boot.py into a scratch
// directory — the project has no npm setup and this must not give it one.
const JSDOM_PATH = process.env.VINYL_JSDOM_PATH;
if (!JSDOM_PATH) {
  console.error('VINYL_JSDOM_PATH is not set; run this through tests/test_boot.py');
  process.exit(2);
}
Module.globalPaths.push(JSDOM_PATH);
const { JSDOM, VirtualConsole } = require(path.join(JSDOM_PATH, 'jsdom'));

const ROOT = path.join(__dirname, '..');
const PAGE = process.env.VINYL_PAGE_HTML;   // the rendered template, from Flask
const RECORDS = JSON.parse(fs.readFileSync(process.env.VINYL_RECORDS_JSON, 'utf8'));

/* Every boot gets its own origin. localStorage is keyed by origin, and the app
 * persists the view mode and which crates are collapsed — so without this one
 * test's leftovers decide what the next one opens on, and a test that passes
 * alone fails in company. */
let bootCount = 0;

/* Boot the page with the network stubbed and the CDN libraries replaced by
 * stand-ins. Returns the window plus anything that went wrong on the way. */
async function boot(hash, fresh) {
  let html = fs.readFileSync(PAGE, 'utf8');

  // The CDN scripts cannot load here and are not what is under test. Chart.js,
  // d3 and marked get stand-ins below; the tag removal keeps jsdom from trying.
  html = html.replace(/<script src="https:\/\/[^"]+"><\/script>/g, '');
  // Local modules are inlined so no fetch is needed for them either.
  html = html.replace(/<script src="\/static\/([^"]+)"><\/script>/g, (_, file) =>
    '<script>' + fs.readFileSync(path.join(ROOT, 'static', file), 'utf8') + '</script>');

  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => errors.push(String(e && e.message || e)));
  vc.on('error', (...a) => errors.push(a.map(String).join(' ')));

  const dom = new JSDOM(html, {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    url: 'http://t' + (++bootCount) + '.localhost/' + (hash || ''),
    virtualConsole: vc,
  });
  const win = dom.window;
  // Most of these tests are about the shelf of covers, so that is what a boot
  // opens on, as it would for someone who chose it. `fresh` is a first visit.
  if (!fresh) win.localStorage.setItem('vinyl-view-mode', 'grid');

  // Stand-ins for the drawing libraries: the charts are Chart.js's business,
  // not this test's, and a stub keeps a missing canvas from masking a real
  // reference error elsewhere in renderStats.
  win.Chart = function () { return { destroy() {}, update() {}, data: {}, options: {} }; };
  win.Chart.prototype.destroy = function () {};
  // d3 is used fluently (d3.select(...).attr(...).data(...)), so the stub has
  // to answer anything and stay chainable — including the coercions the map
  // code performs on what it gets back.
  const chain = new Proxy(function () { return chain; }, {
    get: (t, prop) => {
      if (prop === Symbol.toPrimitive) return () => '';
      if (prop === 'then') return undefined;          // not a thenable
      if (prop === Symbol.iterator) return function* () {};
      return chain;
    },
    apply: () => chain,
  });
  win.d3 = chain;
  win.topojson = { feature: () => ({ features: [] }) };
  /* marked, in as much as the app asks of it: a Renderer whose link() the page
   * overrides so a note's links open in a new tab, and a parse that puts a
   * markdown link through whichever renderer is in force. Everything else is
   * markdown's business and passes through as its own text. */
  win.marked = (function () {
    const Renderer = function () {};
    Renderer.prototype.link = (href, title, text) => `<a href="${href}">${text}</a>`;
    let link = Renderer.prototype.link;
    return {
      Renderer,
      use(cfg) { if (cfg && cfg.renderer && cfg.renderer.link) link = cfg.renderer.link; },
      parse: s => String(s).replace(/\[([^\]]*)\]\(([^)]*)\)/g,
                                   (_, text, href) => link.call(Renderer.prototype, href, null, text)),
      setOptions() {},
    };
  })();
  win.HTMLCanvasElement.prototype.getContext = () => ({});
  win.matchMedia = win.matchMedia || (q => ({ matches: false, addListener() {}, removeListener() {} }));
  win.confirm = () => true;
  win.scrollTo = () => {};
  win.Element.prototype.scrollIntoView = function () {};
  win.Element.prototype.scrollTo = function () {};
  // jsdom implements neither; both exist in every browser the app runs in, so
  // stubbing them keeps a harness gap from reading as an application error.
  win.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };

  win.fetch = async (url, opts) => {
    const u = String(url);
    const json = (body, ok = true) => ({
      ok, status: ok ? 200 : 500, json: async () => body, text: async () => JSON.stringify(body),
    });
    if (u.endsWith('/api/auth/status')) return json({ authed: true });
    // /api/places answers with a LIST. Without this the fallback below hands
    // back an object, sortPlaces calls .slice on it, and init() throws before
    // the page has drawn anything — which fails every test in this file, not
    // just the ones that care about places.
    if (u.endsWith('/api/places')) return json([]);
    if (u.includes('/api/records') && (!opts || !opts.method || opts.method === 'GET')) {
      // A fresh copy: the app mutates records in place, and handing it the
      // fixture's own objects let one test's edit rewrite every later one's
      // expectations.
      return json(JSON.parse(JSON.stringify(RECORDS)));
    }
    if (u.includes('/api/scan/usage')) return json({ month: '2026-08', month_usd: 0, month_scans: 0,
      total_usd: 0, total_scans: 0, estimate: { photo: 0.006, spotify: 0.0004 } });
    if (opts && opts.method === 'PUT') return json({ ok: true });
    return json({ ok: true });
  };

  /* Run the page's own scripts, in order, as ONE unit.
   *
   * They have to share a scope. In a browser every classic script puts its
   * top-level const into the same global lexical environment, so the inline
   * script can see VinylGrouping and the rest; an indirect eval instead scopes
   * each one to itself, and the modules would be invisible to each other. */
  const source = [...win.document.querySelectorAll('script')]
    .map(el => el.textContent)
    .filter(t => t.trim())
    .join('\n;\n')
    /* A reader built INSIDE that scope. The template's top-level `let`s are
     * lexical, so they never reach window and a second eval gets its own fresh
     * scope — only a closure created in here can see them, the way a console
     * opened on the page can. */
    + '\n;window.__peek = function (expr) { return eval(expr); };';
  try {
    win.eval(source);
  } catch (e) {
    errors.push(e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e));
  }

  // init() is async and fetches; give its microtasks a chance to settle.
  for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0));

  /* The template's top-level `let`s are lexical, so they never land on window
   * — reading them means evaluating in the page's own scope, exactly as a
   * console would. */
  const read = expr => win.__peek(expr);
  return { win, doc: win.document, errors, read };
}

/* Press something the way a person would.
 *
 * jsdom does not compile inline handler attributes under
 * runScripts:'outside-only', and this app wires a great deal of its chrome
 * with onclick="...". So an element carrying one gets its attribute compiled
 * in the page's own scope and called; anything else gets a real click event.
 * Compiled on demand rather than up front, because most of this DOM is
 * replaced by innerHTML on every render. */
function press(win, el) {
  const code = el.getAttribute && el.getAttribute('onclick');
  if (code) {
    win.__peek('(function(event){' + code + '})').call(el, new win.MouseEvent('click'));
    return;
  }
  el.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
}

/* The detail drawer changes record on animationend, which jsdom never fires —
 * it has no CSS animations to end. Driving them by hand is what a browser does
 * a frame later. */
function settleAnimations(win, doc) {
  for (let i = 0; i < 4; i++) {
    doc.querySelectorAll('#detailBody').forEach(el =>
      el.dispatchEvent(new win.Event('animationend', { bubbles: true })));
  }
}

const $ = (doc, sel) => doc.querySelector(sel);
const count = (doc, sel) => doc.querySelectorAll(sel).length;

// ── it runs at all ──────────────────────────────────────────────────────────

test('the page boots without throwing', async () => {
  const { errors } = await boot();
  assert.deepStrictEqual(errors, [], 'errors while booting:\n' + errors.join('\n'));
});

test('the collection renders its records', async () => {
  const { doc } = await boot();
  assert.ok(count(doc, '#recordsContainer .vcard') > 0, 'no cards were drawn');
});

/* One count, in the header. The filter bar used to carry a second one saying
 * the same thing a few pixels lower. */
test('the record count agrees with the data', async () => {
  const { doc } = await boot();
  const owned = RECORDS.filter(r => r.have_it).length;
  assert.match($(doc, '#recordCount').textContent, new RegExp('^— ' + owned + '\\b'));
  assert.strictEqual($(doc, '#matchCount'), null, 'the filter bar counts again');
});

// ── the filter bar ──────────────────────────────────────────────────────────

test('the bar shows both ownership options', async () => {
  const { doc } = await boot();
  const opts = [...doc.querySelectorAll('#ownSeg .own-opt')];
  assert.deepStrictEqual(opts.map(o => o.querySelector('.own-label').textContent.trim()),
    ['Owned', 'Wishlist']);
  assert.ok(opts.every(o => o.querySelector('i.ti')), 'an option is missing its icon');
});

/* Every filter is a button on the bar rather than an entry behind "+ filter":
 * a dimension you cannot see is one you never think to use. */
test('every filter dimension has its own button on the bar', async () => {
  const { doc, read } = await boot();
  const ids = [...doc.querySelectorAll('#filterChips [data-facet-btn]')].map(b => b.dataset.facetBtn);
  assert.deepStrictEqual(ids, JSON.parse(read('JSON.stringify(VinylFilters.FACETS.map(f => f.id))')));
  assert.strictEqual(count(doc, '#filterChips .facet-btn.on'), 0, 'a filter reads as set on a fresh shelf');
});

test('the saved views sit on the bar with the count each would show', async () => {
  const { doc, read } = await boot();
  const pills = [...doc.querySelectorAll('#savedViews .view-pill')];
  assert.strictEqual(pills.length, read('SAVED_VIEWS.length'));
  const cleaning = pills.find(p => /Needs cleaning/.test(p.textContent));
  const expected = RECORDS.filter(r =>
    r.have_it && !(JSON.parse(r.cleaned_dates || '[]') || []).some(Boolean)).length;
  assert.strictEqual(cleaning.querySelector('.view-n').textContent.trim(), String(expected));
});

test('the tracks filter narrows the shelf and names itself in words', async () => {
  const { doc } = await boot('#f.tracks=without');
  const named = r => { try { return JSON.parse(r.tracks || '[]').some(t => t.title); } catch (e) { return false; } };
  assert.strictEqual(count(doc, '#recordsContainer .vcard'),
    RECORDS.filter(r => r.have_it && !named(r)).length);
  assert.match($(doc, '#filterChips [data-facet-btn="tracks"]').textContent, /Without tracks/);
});

test('the toggle moves the shelf to the wishlist and marks which side is on', async () => {
  const { win, doc, read } = await boot();
  // Re-queried every time: choosing a side re-renders the whole bar.
  const opt = value => $(doc, `#ownSeg .own-opt.${value}`);
  assert.strictEqual(read('filterState.ownership'), 'owned');
  assert.strictEqual(opt('owned').getAttribute('aria-pressed'), 'true');

  press(win, opt('wishlist'));

  assert.strictEqual(read('filterState.ownership'), 'wishlist');
  assert.strictEqual(opt('wishlist').getAttribute('aria-pressed'), 'true');
  assert.strictEqual(opt('owned').getAttribute('aria-pressed'), 'false');
  // The exact count, not merely a different one: a before/after diff would
  // also pass if the shelf emptied for the wrong reason.
  assert.strictEqual(count(doc, '#recordsContainer .vcard'),
    RECORDS.filter(r => !r.have_it).length);
});

test('the filter sheet lists the saved views and every dimension at once', async () => {
  const { win, doc, read } = await boot();
  win.openFilterSheet();
  const text = $(doc, '#facetPop').textContent;
  assert.match(text, /Needs cleaning/, 'no saved views');
  read('VinylFilters.FACETS.map(f => f.label)').forEach(label =>
    assert.ok(text.includes(label), 'the sheet leaves out ' + label));
  // Values are right there to tick, not one level down.
  assert.ok(count(doc, '#facetPop [data-facet="genre"]') > 0, 'no genre values in the sheet');
});

test('a facet button opens only that facet, nothing ticked until you pick', async () => {
  const { win, doc, read } = await boot();
  press(win, $(doc, '#filterChips [data-facet-btn="genre"] .facet-open'));
  assert.strictEqual(read('facetPopFor'), 'genre');
  assert.ok(count(doc, '#facetPop .facet-item[data-facet="genre"]') > 0);
  assert.strictEqual(count(doc, '#facetPop .facet-item.on'), 0,
    'an untouched facet showed every value as ticked');
  press(win, $(doc, '#facetPop .facet-item[data-value="Jazz"]'));
  assert.strictEqual(read('JSON.stringify(filterState.facets.genre)'), '["Jazz"]');
  assert.ok($(doc, '#filterChips [data-facet-btn="genre"]').classList.contains('on'));
  assert.match($(doc, '#filterChips [data-facet-btn="genre"]').textContent, /Jazz/);
});

test('a saved view narrows the shelf and leaves a chip explaining it', async () => {
  const { win, doc } = await boot();
  win.applySavedView('needs-cleaning');
  const expected = RECORDS.filter(r =>
    r.have_it && !(JSON.parse(r.cleaned_dates || '[]') || []).some(Boolean)).length;
  assert.match($(doc, '#recordCount').textContent, new RegExp('^— ' + expected + '\\b'));
  const btn = $(doc, '#filterChips [data-facet-btn="cleaning"]');
  assert.ok(btn.classList.contains('on'), 'the view left no filter showing');
  assert.match(btn.textContent, /never cleaned/i);
  const pill = $(doc, '#savedViews [data-view="needs-cleaning"]');
  assert.strictEqual(pill.getAttribute('aria-pressed'), 'true', 'the view does not show as on');
});

test('pressing the view that is on goes back to the whole shelf', async () => {
  const { win, doc, read } = await boot();
  const before = count(doc, '#recordsContainer .vcard');
  win.applySavedView('needs-cleaning');
  press(win, $(doc, '#savedViews [data-view="needs-cleaning"]'));
  assert.strictEqual(read('JSON.stringify(filterState.facets)'), '{}');
  assert.strictEqual(count(doc, '#recordsContainer .vcard'), before);
});

test('the summary line reads the shelf back as a sentence', async () => {
  const { win, doc } = await boot();
  win.applySavedView('needs-cleaning');
  win.setSortBy('artist');
  const line = $(doc, '#shelfSummary').textContent;
  assert.match(line, /never cleaned/i, 'the filter is missing from the summary');
  assert.match(line, /artist, A → Z/, 'the sort is missing from the summary');
  assert.match(line, /crate per letter/, 'the crates are missing from the summary');
});

test('dropping a facet chip puts the records back', async () => {
  const { win, doc } = await boot();
  const before = count(doc, '#recordsContainer .vcard');
  win.applySavedView('needs-cleaning');
  win.dropFacet('cleaning');
  assert.strictEqual(count(doc, '#recordsContainer .vcard'), before);
});

// ── the tabs ────────────────────────────────────────────────────────────────

test('every tab renders without throwing', async () => {
  const { win, doc, errors } = await boot();
  for (const tab of ['timeline', 'stats', 'collection']) {
    win.switchTab(tab);
    assert.deepStrictEqual(errors, [], `${tab} threw:\n` + errors.join('\n'));
  }
  assert.ok($(doc, '#collectionPage'), 'the shelf went missing');
});

test('the timeline switches between its three scales', async () => {
  const { win, doc, errors } = await boot();
  win.switchTab('timeline');
  const offered = [...doc.querySelectorAll('#calScaleBar .cal-scale-btn')].map(b => b.dataset.scale);
  assert.deepStrictEqual(offered, ['month', 'week', 'replay'], 'the scale switch changed shape');
  for (const scale of offered) {
    win.setCalScale(scale);
    assert.deepStrictEqual(errors, [], `scale ${scale} threw:\n` + errors.join('\n'));
  }
  assert.strictEqual($(doc, '#replayBody').hidden, false, 'replay did not show');
  assert.strictEqual($(doc, '#calBody').hidden, true, 'the calendar did not step aside');
});

/* Each scale chip is an icon, so the only thing that says what it does is the
 * tooltip. A chip that lost it is a button with no name at all. */
test('every scale chip names itself', async () => {
  const { doc } = await boot();
  for (const b of doc.querySelectorAll('#calScaleBar .cal-scale-btn')) {
    assert.ok(b.querySelector('i.ti'), `the ${b.dataset.scale} chip has no icon`);
    assert.strictEqual(b.getAttribute('title'), b.dataset.scale);
    assert.strictEqual(b.getAttribute('aria-label'), b.dataset.scale);
  }
});

/* The statistics page is two views of the records themselves: the piles and
 * the country map. The KPI tiles, the rating radar and the year ridgeline are
 * parked in #statsLegacy (hidden) — drawn by nothing, so a render of the tab
 * must not build them. jsdom has no layout (clientWidth is 0), so what is
 * asserted here is the page's shape and state, not the pixels. */
test('the statistics page is the piles and the map, nothing else showing', async () => {
  const { win, doc, errors } = await boot();
  win.switchTab('stats');
  assert.deepStrictEqual(errors, [], 'rendering the stats tab threw:\n' + errors.join('\n'));
  assert.ok($(doc, '#pileWrap'), 'the piles are missing');
  assert.ok($(doc, '#worldMapWrap'), 'the map is missing');
  assert.strictEqual($(doc, '#statsLegacy').hidden, true, 'the parked charts are showing');
  assert.strictEqual(doc.querySelector('#countryRank'), null,
    'the country list below the map came back');
  assert.strictEqual(doc.querySelectorAll('#statsCards .kpi-tile').length, 0,
    'the KPI tiles were drawn although they are parked');
});

test('the statistics page has no filter bar, and reads the owned collection', async () => {
  const { win, doc, read } = await boot();
  // a search left over from the collection tab must not shape the charts
  const box = $(doc, '#searchInput');
  box.value = 'zzzz';
  box.dispatchEvent(new win.Event('input', { bubbles: true }));
  win.switchTab('stats');
  assert.strictEqual($(doc, '#filterBar').style.display, 'none');
  assert.strictEqual(read('statsRecords.length'), RECORDS.filter(r => r.have_it).length);
});

test('the pile toggles switch what is stacked and how it is coloured', async () => {
  const { win, doc, read } = await boot();
  win.switchTab('stats');
  assert.strictEqual(read('pileX'), 'genre');
  assert.strictEqual(read('pileC'), 'genre');
  $(doc, '#pileSegX button[data-v=decade]').click();
  $(doc, '#pileSegC button[data-v=decade]').click();
  assert.strictEqual(read('pileX'), 'decade');
  assert.strictEqual(read('pileC'), 'decade');
  const on = id => [...doc.querySelectorAll(id + ' button.on')].map(b => b.dataset.v);
  assert.deepStrictEqual(on('#pileSegX'), ['decade']);
  assert.deepStrictEqual(on('#pileSegC'), ['decade']);
});

test('a pile opens the list of its records, and a record opens its detail', async () => {
  const { win, doc, read } = await boot();
  win.switchTab('stats');
  const owned = read('statsRecords.slice(0, 3)');
  win.openStatsGroup('Test pile', owned);
  assert.ok($(doc, '#statsSheetOv').classList.contains('on'), 'the sheet did not open');
  const rows = doc.querySelectorAll('#statsSheet .ss-row');
  assert.strictEqual(rows.length, 3);
  assert.match($(doc, '#statsSheet header h3').textContent, /Test pile/);
  rows[0].click();
  assert.ok(!$(doc, '#statsSheetOv').classList.contains('on'), 'the sheet stayed open over the detail');
  assert.ok(!$(doc, '#detailOverlay').classList.contains('hidden'), 'the record did not open');
});

// ── the address bar ─────────────────────────────────────────────────────────

test('a link to a filter arrives already filtered', async () => {
  const { doc } = await boot('#f.cleaning=never');
  const expected = RECORDS.filter(r =>
    r.have_it && !(JSON.parse(r.cleaned_dates || '[]') || []).some(Boolean)).length;
  assert.match($(doc, '#recordCount').textContent, new RegExp('^— ' + expected + '\\b'));
});

test('a link to a tab arrives on it', async () => {
  const { read } = await boot('#tab=timeline');
  assert.strictEqual(read('currentTab'), 'timeline');
});

test('filtering writes itself into the address bar', async () => {
  const { win } = await boot();
  win.applySavedView('needs-cleaning');
  assert.match(win.location.hash, /f\.cleaning=never/);
});

// ── the record drawer ───────────────────────────────────────────────────────

test('opening a record shows it, and says so in the address bar', async () => {
  const { win, doc } = await boot();
  const id = RECORDS.find(r => r.have_it).id;
  win.openDetail(id);
  assert.ok(!$(doc, '#detailOverlay').classList.contains('hidden'), 'the drawer stayed shut');
  assert.match(win.location.hash, new RegExp('rec=' + id));
});

test('the rating segments are the control when you can edit', async () => {
  const { win, doc, read } = await boot();
  const rec = RECORDS.find(r => r.have_it);
  win.openDetail(rec.id);
  const seg = $(doc, '#detailBody [data-rate="my_rating"][data-val="4"]');
  assert.ok(seg, 'the rating bars are not pressable');
  seg.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
  assert.strictEqual(read('records').find(r => r.id === rec.id).my_rating, 4);
});

test('cleaned today adds a cleaning to the record', async () => {
  const { win, read } = await boot();
  const rec = RECORDS.find(r => r.have_it);
  const before = (JSON.parse(rec.cleaned_dates || '[]') || []).length;
  win.openDetail(rec.id);
  win.logCleaned(rec.id);
  const after = JSON.parse(read('records').find(r => r.id === rec.id).cleaned_dates || '[]');
  assert.strictEqual(after.length, before + 1);
});

/* A record you do not own has not been played and has not been cleaned — the
 * form already refuses to take either for one, and the insight tiles refuse to
 * count it. The drawer was the one place still offering both. */
test('the drawer offers played and cleaned today for a record on the shelf', async () => {
  const { win, doc } = await boot();
  win.openDetail(RECORDS.find(r => r.have_it).id);
  assert.ok($(doc, '#ddInfo .dm-qbtn.play'), 'no way to log a play on an owned record');
  assert.ok($(doc, '#ddInfo .dm-qbtn.clean'), 'no way to log a cleaning on an owned record');
});

test('the drawer offers neither for a wishlist record, on both layouts', async () => {
  const { win, doc } = await boot();
  win.openDetail(RECORDS.find(r => !r.have_it).id);
  assert.strictEqual(count(doc, '#detailBody .dm-qbtn'), 0,
    'a record nobody owns was offered a play and a cleaning');
});

// The carousel re-renders both panes on its own, without reopening the drawer,
// so it is a second place the decision has to hold.
test('walking the wishlist shelf never brings the buttons back', async () => {
  const { win, doc, read } = await boot();
  press(win, $(doc, '#ownSeg .own-opt.wishlist'));
  const shelf = read('filtered()').map(r => r.id);
  assert.ok(shelf.length > 1, 'the wishlist shelf is too short to walk');
  win.openDetail(shelf[0]);
  win.dmSetCurrent(1);
  assert.strictEqual(read('currentDetailId'), shelf[1], 'the carousel did not move');
  assert.strictEqual(count(doc, '#detailBody .dm-qbtn'), 0,
    'the buttons came back on a record nobody owns');
});

// ── the add form ────────────────────────────────────────────────────────────

test('the add form opens on step one with all three steps offered', async () => {
  const { win, doc } = await boot();
  win.openAdd();
  assert.strictEqual(count(doc, '#formSpine .fstep'), 3);
  assert.strictEqual($(doc, '.form-step[data-step="1"]').hidden, false);
  assert.strictEqual($(doc, '.form-step[data-step="2"]').hidden, true);
});

test('stepping through the form shows one step at a time', async () => {
  const { win, doc } = await boot();
  win.openAdd();
  win.setFormStep(3);
  assert.strictEqual($(doc, '.form-step[data-step="1"]').hidden, true);
  assert.strictEqual($(doc, '.form-step[data-step="3"]').hidden, false);
  assert.ok($(doc, '#formNextBtn').disabled, 'next should stop at the last step');
});

test('an untouched form closes without asking', async () => {
  const { win, doc } = await boot();
  win.openAdd();
  let asked = false;
  win.confirm = () => { asked = true; return true; };
  win.closeForm();
  assert.strictEqual(asked, false, 'it asked about a form nobody touched');
  assert.ok($(doc, '#formOverlay').classList.contains('hidden'));
});

test('a form with something in it asks before throwing it away', async () => {
  const { win, doc } = await boot();
  win.openAdd();
  $(doc, '#fAlbum').value = 'Racional';
  let asked = false;
  win.confirm = () => { asked = true; return false; };
  win.closeForm();
  assert.strictEqual(asked, true, 'it discarded typed work silently');
  assert.ok(!$(doc, '#formOverlay').classList.contains('hidden'), 'it closed anyway');
});

// ── arranging the shelf ─────────────────────────────────────────────────────

test('changing the crate regroups the shelf', async () => {
  const { win, doc, read } = await boot();
  win.setCrates('genre');
  assert.strictEqual(read('groupBy'), 'genre');
  const heads = [...doc.querySelectorAll('#recordsContainer .crate-head')];
  assert.ok(heads.length > 0, 'no crates were drawn');
  assert.match($(doc, '#crateLabel').textContent, /genre/i);
});

/* The bug this bar exists to fix: sorting by artist used to leave the shelf in
 * month-added crates, A→Z inside each month, which read as no order at all. */
test('picking a sort brings the crates that go with it', async () => {
  const { win, doc, read } = await boot();
  win.openArrangePanel();
  const item = $(doc, '#arrangePanel [data-sort="artist"]');
  assert.ok(item, 'the sort list offers no artist option');
  press(win, item);
  assert.strictEqual(read('sortBy'), 'artist');
  assert.strictEqual(read('groupBy'), 'artist_initial');
  const labels = [...doc.querySelectorAll('#recordsContainer .crate-label')].map(e => e.textContent.trim());
  assert.ok(labels.length && labels.every(l => /^[A-Z#]$|^Various artists$/.test(l)),
    'crates were not letters: ' + labels.join(', '));
  assert.match($(doc, '#crateLabel').textContent, /letter/i);
});

test('a crate picked on purpose survives a change of sort', async () => {
  const { win, read } = await boot();
  win.setCrates('genre');
  win.setSortBy('artist');
  assert.strictEqual(read('groupBy'), 'genre');
});

test('each sort starts in the direction it reads naturally', async () => {
  const { win, doc, read } = await boot();
  const firstArtist = () => read('records').find(r =>
    r.id === Number($(doc, '#recordsContainer .vcard').dataset.id)).artist;
  win.setSortBy('artist');
  assert.strictEqual(read('sortDir'), 'asc', 'artist did not start A → Z');
  assert.strictEqual(firstArtist(), 'Artist 1');
  win.setSortDir('desc');
  assert.strictEqual(firstArtist(), 'Artist 8', 'Z → A did not reverse the shelf');
  win.setSortBy('bought_date');
  assert.strictEqual(read('sortDir'), 'desc', 'date added did not start newest first');
});

test('no crates draws one flat grid', async () => {
  const { win, doc } = await boot();
  win.setCrates('none');
  assert.strictEqual(count(doc, '#recordsContainer .crate-head'), 0);
  assert.ok(count(doc, '#recordsContainer .vcard') > 0);
});

test('changing the sort keeps every record on the shelf', async () => {
  const { win, doc, read } = await boot();
  const before = count(doc, '#recordsContainer .vcard');
  win.setSortBy('artist');
  assert.strictEqual(read('sortBy'), 'artist');
  assert.strictEqual(count(doc, '#recordsContainer .vcard'), before);
});

test('flipping the sort direction keeps every record on the shelf', async () => {
  const { win, doc, read } = await boot();
  const before = count(doc, '#recordsContainer .vcard');
  win.toggleSortDir();
  assert.strictEqual(read('sortDir'), 'asc');
  assert.strictEqual(count(doc, '#recordsContainer .vcard'), before);
});

test('the list view draws rows instead of cards', async () => {
  const { win, doc } = await boot();
  win.setViewMode('list');
  assert.ok(count(doc, '#recordsContainer .list-row') > 0, 'no rows');
  assert.strictEqual(count(doc, '#recordsContainer .vcard'), 0);
});

test('collapsing a crate hides its records but keeps its header', async () => {
  const { win, doc } = await boot();
  win.setCrates('genre');
  const head = $(doc, '#recordsContainer .crate-head');
  const id = head.dataset.crate;
  win.toggleCrate(id);
  assert.ok($(doc, `[data-crate="${id}"]`).closest('.crate').classList.contains('collapsed'));
});

// ── the record drawer ───────────────────────────────────────────────────────

test('prev and next walk the filtered shelf', async () => {
  const { win, doc, read } = await boot();
  const shelf = read('filtered()').map(r => r.id);
  win.openDetail(shelf[0]);
  win.navigateDetail(1);
  settleAnimations(win, doc);
  assert.strictEqual(read('currentDetailId'), shelf[1], 'next did not reach the next record');
  win.navigateDetail(-1);
  settleAnimations(win, doc);
  assert.strictEqual(read('currentDetailId'), shelf[0], 'prev did not come back');
});

test('closing the drawer clears the record from the address bar', async () => {
  const { win, doc } = await boot();
  win.openDetail(RECORDS.find(r => r.have_it).id);
  win.closeDetail();
  assert.ok(!/rec=/.test(win.location.hash), 'the record stayed in the url');
  assert.ok($(doc, '#detailOverlay').classList.contains('hidden'));
});

// ── the add and edit form ───────────────────────────────────────────────────

test('editing an existing record fills the form from it', async () => {
  const { win, doc, read } = await boot();
  const rec = RECORDS.find(r => r.have_it && r.album_name);
  win.openEdit(rec.id);
  assert.strictEqual(read('editingId'), rec.id);
  assert.strictEqual($(doc, '#fAlbum').value, rec.album_name);
  assert.strictEqual($(doc, '#fArtist').value, rec.artist);
});

// ── a color per disc ────────────────────────────────────────────────────────
// Every disc wears the record's one vinyl/label pair unless "each disc its
// own color" is on, which gives one pair per disc, seeded from the shared one.

test('a single-disc record offers no per-disc colors', async () => {
  const { win, doc } = await boot();
  win.openAdd();
  assert.strictEqual($(doc, '#fPaintEachWrap').style.display, 'none');
  assert.strictEqual(count(doc, '#fPaintDiscs .paint-disc'), 0);
});

test('giving each disc its own color adds a row per disc, starting from the shared colors', async () => {
  const { win, doc, read } = await boot();
  win.openAdd();
  win.setFormVinylColor('#ff0000');
  win.setFormDiscCount(3);
  assert.notStrictEqual($(doc, '#fPaintEachWrap').style.display, 'none');
  assert.deepStrictEqual(JSON.parse(read('JSON.stringify(formValues().disc_colors)')), [],
    'the discs stopped sharing before anyone asked');

  win.setFormPaintEach(true);
  assert.strictEqual(count(doc, '#fPaintDiscs .paint-disc'), 3);
  assert.strictEqual($(doc, '#fPaintShared').style.display, 'none');
  win.setDiscPaintHex(2, 'vinyl', '0000FF');
  assert.deepStrictEqual(JSON.parse(read('JSON.stringify(formValues().disc_colors)')), [
    { vinyl: '#ff0000', label: '' }, { vinyl: '#ff0000', label: '' }, { vinyl: '#0000ff', label: '' }]);

  win.setFormPaintEach(false);
  assert.deepStrictEqual(JSON.parse(read('JSON.stringify(formValues().disc_colors)')), []);
  assert.strictEqual(read('formVinylColor'), '#ff0000', 'turning it off lost the shared color');
});

test('changing the disc count keeps one color row per disc', async () => {
  const { win, doc, read } = await boot();
  win.openAdd();
  win.setFormDiscCount(2);
  win.setFormPaintEach(true);
  win.setFormDiscCount(4);
  assert.strictEqual(count(doc, '#fPaintDiscs .paint-disc'), 4);
  win.setFormDiscCount(3);
  assert.strictEqual(count(doc, '#fPaintDiscs .paint-disc'), 3);
  win.setFormDiscCount(1);
  assert.strictEqual($(doc, '#fPaintEachWrap').style.display, 'none');
  assert.deepStrictEqual(JSON.parse(read('JSON.stringify(formValues().disc_colors)')), []);
});

test('editing a record whose discs differ fills a row for each', async () => {
  const { win, doc, read } = await boot();
  const rec = RECORDS.find(r => r.have_it);
  read(`Object.assign(records.find(r => r.id === ${rec.id}), { disc_count: 2,
    disc_colors: [{ vinyl: '#ff0000', label: '#ffffff' }, { vinyl: '#0000ff', label: '#000000' }] })`);
  win.openEdit(rec.id);
  assert.strictEqual($(doc, '#fPaintEach').checked, true);
  const hexes = [...doc.querySelectorAll('#fPaintDiscs .paint-hex')].map(i => i.value);
  assert.deepStrictEqual(hexes, ['#ff0000', '#ffffff', '#0000ff', '#000000']);
  assert.strictEqual(win.formIsDirty(), false);
});

test('the card draws each disc in its own color', async () => {
  const { doc, read } = await boot();
  const rec = RECORDS.find(r => r.have_it);
  read(`Object.assign(records.find(r => r.id === ${rec.id}), { disc_count: 2, size: '12',
    disc_colors: [{ vinyl: '#ff0000', label: '' }, { vinyl: '#0000ff', label: '' }] }); render()`);
  const styles = [...doc.querySelectorAll(`.vcard[data-id="${rec.id}"] .vcard-rec`)]
    .map(el => el.getAttribute('style'));
  // back to front: disc 2 sits behind disc 1
  assert.match(styles[0], /--vinyl:#0000ff/);
  assert.match(styles[1], /--vinyl:#ff0000/);
});

test('the genre dropdown offers the whole genre list, not just the genres on the shelf', async () => {
  const { win, doc, read } = await boot();
  win.openAdd();
  const offered = [...doc.querySelectorAll('#fGenre option')].map(o => o.value).filter(Boolean);
  assert.deepStrictEqual(offered, JSON.parse(read('JSON.stringify(GENRES)')));
  assert.strictEqual(offered.length, 19);
  assert.ok(offered.includes('Salsa'), 'a genre no fixture record has is still offered');
  assert.ok(!offered.includes('MPB & Samba'));
});

test('editing a record still on a retired genre shows that genre, not a blank', async () => {
  const { win, doc, read } = await boot();
  const rec = RECORDS.find(r => r.have_it);
  read(`records.find(r => r.id === ${rec.id}).genre = 'MPB & Samba'`);
  win.openEdit(rec.id);
  assert.strictEqual($(doc, '#fGenre').value, 'MPB & Samba');
  win.openAdd();
  const offered = [...doc.querySelectorAll('#fGenre option')].map(o => o.value);
  assert.ok(!offered.includes('MPB & Samba'), 'the retired genre leaked into the add form');
});

test('an untouched edit form is not dirty, so it will not nag on close', async () => {
  const { win } = await boot();
  win.openEdit(RECORDS.find(r => r.have_it).id);
  assert.strictEqual(win.formIsDirty(), false,
    'opening a record for editing already counts as an edit');
});

test('saving sends what the form holds and closes', async () => {
  const { win, doc } = await boot();
  const rec = RECORDS.find(r => r.have_it);
  win.openEdit(rec.id);
  $(doc, '#fAlbum').value = 'Renamed By The Test';
  let sent = null;
  const realFetch = win.fetch;
  win.fetch = async (url, opts) => {
    if (opts && opts.method === 'PUT') sent = JSON.parse(opts.body);
    return realFetch(url, opts);
  };
  await win.submitForm();
  assert.ok(sent, 'nothing was sent');
  assert.strictEqual(sent.album_name, 'Renamed By The Test');
  assert.ok(!('cover_data' in sent), 'an untouched cover must not be sent, it would wipe it');
  assert.ok($(doc, '#formOverlay').classList.contains('hidden'), 'the form stayed open');
});

test('a draft is kept while typing and offered back on the next add', async () => {
  const { win, doc } = await boot();
  win.openAdd();
  $(doc, '#fAlbum').value = 'Half Typed';
  win.rememberDraft();
  assert.ok(win.localStorage.getItem('vinyl-form-draft'), 'nothing was kept');
  win.closeForm(true);
  win.localStorage.setItem('vinyl-form-draft', JSON.stringify({
    savedAt: Date.now(), editingId: null, draft: { album_name: 'Half Typed', artist: 'Someone' },
  }));
  win.confirm = () => true;
  win.openAdd();
  assert.strictEqual($(doc, '#fAlbum').value, 'Half Typed', 'the draft was not restored');
});

test('declining a draft throws it away rather than asking again', async () => {
  const { win, doc } = await boot();
  win.localStorage.setItem('vinyl-form-draft', JSON.stringify({
    savedAt: Date.now(), editingId: null, draft: { album_name: 'Unwanted' },
  }));
  win.confirm = () => false;
  win.openAdd();
  assert.strictEqual($(doc, '#fAlbum').value, '');
  assert.strictEqual(win.localStorage.getItem('vinyl-form-draft'), null);
});

test('the form records a play date and a cleaning without the modal fighting back', async () => {
  const { win, doc, read } = await boot();
  win.openAdd();
  win.addPlayDate();
  win.addCleanedDate();
  assert.strictEqual(read('formPlayDates').length, 1);
  assert.strictEqual(read('formCleanedDates').length, 1);
  assert.ok(count(doc, '#fPlayDatesList .playdate-row') > 0 ||
            $(doc, '#fPlayDatesList').children.length > 0, 'no play date row drawn');
});

// ── the rest of the chrome ──────────────────────────────────────────────────

test('the theme toggle redraws whatever is on screen', async () => {
  const { win, doc, errors } = await boot();
  win.applyTheme('light');
  assert.strictEqual(doc.documentElement.getAttribute('data-theme'), 'light');
  win.switchTab('stats');
  win.applyTheme('dark');
  assert.deepStrictEqual(errors, [], 'toggling the theme threw:\n' + errors.join('\n'));
});

/* The walnut trim and gold accent — a palette taken from the photo of the
 * actual setup: the cabinet's border colour and the AT-LP70XBT's own gold.
 * These tests pin the sampled values and their readability, independent of
 * the light/dark tone the rest of the page is on. */

test('the tone still switches genre colours, dark then light', async () => {
  const { win, read } = await boot();
  win.applyTheme('dark');
  assert.strictEqual(read('isDark()'), true);
  assert.strictEqual(read("genreColor('Rock')"), '#E0453C');
  win.applyTheme('light');
  assert.strictEqual(read('isDark()'), false);
  assert.strictEqual(read("genreColor('Rock')"), '#C0271F',
    'light got the dark-theme genre hue');
});

/* token name -> value for one palette block in the template's <style>. */
function palette(tone) {
  const css = fs.readFileSync(PAGE, 'utf8');
  const selector = '[data-theme="' + tone + '"]';
  const m = css.match(new RegExp(selector.replace(/[[\]"]/g, '\\$&') + '\\{([^}]*)\\}'));
  assert.ok(m, 'no ' + tone + ' palette block in the template');
  return new Map([...m[1].matchAll(/(--[\w-]+)\s*:\s*([^;}]+)/g)].map(x => [x[1], x[2].trim()]));
}

// WCAG relative luminance, so the accent checks below are real numbers rather
// than someone's opinion about whether a colour "looks readable".
function contrast(a, b) {
  const lum = hex => {
    const c = i => {
      const v = parseInt(hex.slice(i, i + 2), 16) / 255;
      return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * c(1) + 0.7152 * c(3) + 0.0722 * c(5);
  };
  const [x, y] = [lum(a), lum(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

test('the accent is the gold, dark and light', async () => {
  assert.strictEqual(palette('dark').get('--accent'), '#f1c23f');
  // the light one has to be deepened to stay readable, but must stay gold:
  // hue in the 30-60 degree band
  const hex = palette('light').get('--accent');
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const hue = max === min ? 0
    : 60 * (max === r ? (((g - b) / (max - min)) % 6)
    : max === g ? ((b - r) / (max - min)) + 2 : ((r - g) / (max - min)) + 4);
  assert.ok(hue >= 30 && hue <= 60,
    'the light accent ' + hex + ' is at hue ' + hue.toFixed(0) + ', outside gold');
});

test('one palette answers for the four activities, dark and light', () => {
  for (const tone of ['dark', 'light']) {
    const p = palette(tone);
    for (const t of ['bought', 'cleaned', 'played', 'note']) {
      const v = p.get('--ev-' + t) || '';
      assert.match(v, /^#[0-9a-fA-F]{6}$/, `--ev-${t} is not a colour in ${tone}: "${v}"`);
    }
    // bought used to BE the accent, which in light mode is a dark olive —
    // not what "gold means bought" is trying to say.
    assert.notStrictEqual(p.get('--ev-bought'), p.get('--accent'),
      `bought is still riding the accent in ${tone}`);
  }
});

test('nothing in the timeline paints an activity colour by hand', () => {
  // Two palettes for one set of four facts is how they drifted apart the first
  // time. The literals live in the theme blocks now, and only there.
  const html = fs.readFileSync(PAGE, 'utf8');
  const style = html.slice(html.indexOf('<style'), html.indexOf('</style>'));
  const typed = [...style.matchAll(/(\.(?:cal|dm-hist)-[^{}]*)\{([^}]*)\}/g)]
    .filter(m => /\b(bought|cleaned|played|note)\b/.test(m[1]));
  assert.ok(typed.length >= 12,
    'the scan matched too little of the stylesheet to mean anything: ' + typed.length);
  const stray = typed.filter(m => /#[0-9a-f]{3,6}\b|rgba?\(|var\(--accent\)/i.test(m[2]));
  assert.deepStrictEqual(stray.map(m => m[1].trim()), [],
    'these still paint an activity colour by hand');
});

test('the accent stays readable on its own ground, dark and light', async () => {
  for (const tone of ['dark', 'light']) {
    const p = palette(tone);
    const ratio = contrast(p.get('--accent'), p.get('--bg'));
    assert.ok(ratio >= 4.5,
      tone + ' accent ' + p.get('--accent') + ' on ' + p.get('--bg') +
      ' is only ' + ratio.toFixed(2) + ':1');
  }
});


test('the dice opens some record from the current filter', async () => {
  const { win, doc, read } = await boot();
  $(doc, '#randomBtn').dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
  // the record opens once the thrown die lands
  assert.ok($(doc, '#randomBtn').classList.contains('rolling'), 'the die was not thrown');
  await new Promise(r => setTimeout(r, read('DICE_ROLL_MS') + 50));
  const shown = read('currentDetailId');
  assert.ok(shown !== null, 'the dice opened nothing');
  assert.ok(read('filtered()').some(r => r.id === shown), 'it opened something filtered out');
});

test('with reduced motion the dice opens its record without the throw', async () => {
  const { win, doc, read } = await boot();
  win.matchMedia = q => ({ matches: /reduce/.test(q), addListener() {}, removeListener() {} });
  $(doc, '#randomBtn').dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
  assert.ok(!$(doc, '#randomBtn').classList.contains('rolling'), 'the die was thrown anyway');
  assert.ok(read('currentDetailId') !== null, 'the dice opened nothing');
});

test('a calendar day with events opens its agenda', async () => {
  const { win, doc, errors } = await boot();
  win.switchTab('timeline');
  const day = $(doc, '#calBody .cal-cell.has-ev');
  if (!day) return;                      // this month may be empty in a small sample
  press(win, day);
  assert.ok(!$(doc, '#calDayOverlay').classList.contains('hidden'), 'the day did not open');
  assert.deepStrictEqual(errors, []);
});

test('the replay controls run without throwing', async () => {
  const { win, errors } = await boot();
  win.switchTab('timeline');
  win.setCalScale('replay');
  win.histPlay();
  win.histPause();
  win.histReplay();
  win.histPause();
  assert.deepStrictEqual(errors, [], 'the replay threw:\n' + errors.join('\n'));
});

/* ── one transport for the whole replay ─────────────────────────────────────
 *
 * The replay is two panels driven by one clock, but it used to carry two sets
 * of transport controls — and the activity panel's set was inert: nothing ever
 * bound #actPlayBtn or wrote to #actScrub, so it sat there looking like a
 * second player that had never worked. These pin the single bar in its place.
 */

test('the replay has one transport, not one per panel', async () => {
  const { doc } = await boot();
  assert.strictEqual(doc.querySelectorAll('#replayBody .replay-transport').length, 1,
    'the replay should carry exactly one transport');
  for (const dead of ['#actPlayBtn', '#actScrub', '#actReplayBtn']) {
    assert.strictEqual($(doc, dead), null, dead + ' is a control nothing drives');
  }
  assert.strictEqual(doc.querySelectorAll('.act-speed-btn').length, 0,
    'the activity panel still has speed buttons nothing listens to');
});

test('the transport sits outside both panels, so it can follow the page', async () => {
  const { doc } = await boot();
  const bar = $(doc, '.replay-transport');
  assert.ok(bar, 'there is no transport at all');
  assert.strictEqual(bar.closest('.chart-box'), null,
    'the transport is inside one panel, so it cannot span both');
  assert.ok(bar.closest('#replayBody'), 'the transport is outside the replay');
  const css = [...doc.querySelectorAll('style')].map(s => s.textContent).join('\n');
  assert.match(css, /\.replay-transport-slot\s*\{[^}]*position:\s*sticky/,
    'the transport does not stick, so it scrolls away from the panel you are watching');
});

test('the transport shows the day the playhead is on', async () => {
  const { win, doc, read } = await boot();
  win.switchTab('timeline');
  win.setCalScale('replay');

  win.histSeek(0, true);
  const first = $(doc, '#replayDate').textContent;
  assert.match(first, /^\d{4}-\d{2}-\d{2}$/, 'the transport is not showing a date');

  win.histSeek(read('actLast()'), true);
  assert.notStrictEqual($(doc, '#replayDate').textContent, first,
    'the date did not move with the playhead');
});

test('the transport keeps play and restart visible at every position', async () => {
  const { win, doc, read } = await boot();
  win.switchTab('timeline');
  win.setCalScale('replay');

  for (const at of [0, read('actLast()')]) {
    win.histSeek(at, true);
    for (const id of ['#racePlayBtn', '#raceReplayBtn']) {
      assert.ok(!$(doc, id).classList.contains('hidden'),
        id + ' vanished at day ' + at + '; the transport must not change shape as it plays');
    }
  }
});

test('restart returns the playhead to the beginning', async () => {
  const { win, read } = await boot();
  win.switchTab('timeline');
  win.setCalScale('replay');

  win.histSeek(read('actLast()') / 2, true);
  assert.ok(read('actPos') > 0, 'the seek that sets this test up did nothing');

  win.histReplay();
  win.histPause();
  assert.strictEqual(read('Math.floor(actPos)'), 0, 'restart did not go back to the start');
});

// ── what the review found ───────────────────────────────────────────────────

test('reading the address bar never writes to it', async () => {
  // The Back loop: applyUrl closed the record on its way through, but the
  // query sync fired first and stamped the still-open record onto the entry
  // just navigated to. Back reopened it, and you were stuck between two
  // entries. Nothing applyUrl does may touch history.
  const { win, read } = await boot();
  win.openDetail(RECORDS.find(r => r.have_it).id);

  let writes = 0;
  const realPush = win.history.pushState.bind(win.history);
  const realReplace = win.history.replaceState.bind(win.history);
  win.history.pushState = (...a) => { writes++; return realPush(...a); };
  win.history.replaceState = (...a) => { writes++; return realReplace(...a); };

  win.applyUrl('');                       // what the hashchange handler does
  assert.strictEqual(writes, 0, `applyUrl wrote history ${writes} time(s)`);
  assert.strictEqual(read('currentDetailId'), null, 'the record stayed open');
});

test('a plain reload keeps the saved list-view preference', async () => {
  const { win, read } = await boot();
  win.setViewMode('list');
  assert.strictEqual(win.localStorage.getItem('vinyl-view-mode'), 'list');
  win.applyUrl('');                       // no view parameter, as on a reload
  assert.strictEqual(win.localStorage.getItem('vinyl-view-mode'), 'list',
    'applying a url with no view parameter destroyed the stored preference');
  assert.strictEqual(read('viewMode'), 'list');
});

test('a link that names a view still wins', async () => {
  const { read } = await boot('#view=list');
  assert.strictEqual(read('viewMode'), 'list');
});

test('the arrange controls write themselves into the address bar', async () => {
  const { win } = await boot();
  win.setCrates('genre');
  assert.match(win.location.hash, /crate=genre/);
  win.toggleSortDir();
  assert.match(win.location.hash, /dir=asc/);
});

test('a dir=asc link says oldest first on the sort button', async () => {
  const { doc } = await boot('#dir=asc');
  assert.match($(doc, '#sortLabel').textContent, /oldest first/i,
    'the button disagreed with the sort it is describing');
});

test('an old link naming the month crates lands on crates that follow the sort', async () => {
  const { read } = await boot('#crate=bought_date&sort=artist');
  assert.strictEqual(read('crateBy'), 'sort');
  assert.strictEqual(read('groupBy'), 'artist_initial');
});

// ── setup mode ───────────────────────────────────────────────────────────

test('the stylesheet actually hides .setup-banner.hidden', async () => {
  // getComputedStyle is avoided here — jsdom's CSS matching is painfully slow
  // against this template's few-thousand-rule sheet. A direct text check on
  // the <style> block is what actually caught the bug this test guards:
  // .setup-banner had a display rule but no .hidden{display:none} pair, so
  // toggling the class did nothing and the banner showed outside setup mode.
  const { doc } = await boot();
  const css = [...doc.querySelectorAll('style')].map(s => s.textContent).join('\n');
  assert.match(css, /\.setup-banner\.hidden\s*\{[^}]*display:\s*none/);
});

test('clicking the vinyl logo enters setup mode: banner shown, bar hidden', async () => {
  const { win, doc } = await boot();
  assert.ok($(doc, '#setupBanner').classList.contains('hidden'));

  press(win, $(doc, '#vinylLogo'));

  assert.ok(!$(doc, '#setupBanner').classList.contains('hidden'));
  assert.ok(doc.body.classList.contains('setup-mode'));
  assert.ok($(doc, '#vinylLogo').classList.contains('active'));

  press(win, $(doc, '#vinylLogo'));
  assert.ok($(doc, '#setupBanner').classList.contains('hidden'));
});

test('setup mode switches to the Collection tab', async () => {
  const { win, doc } = await boot();
  win.switchTab('timeline');
  press(win, $(doc, '#vinylLogo'));
  assert.ok($(doc, '#tabCollection').classList.contains('active'));
  assert.ok($(doc, '#collectionPage').classList.contains('hidden') === false);
});

test('setup mode splits the owned collection into two artist-ordered blocks', async () => {
  const { win, doc } = await boot();
  press(win, $(doc, '#vinylLogo'));

  const labels = [...doc.querySelectorAll('#recordsContainer .crate-label')].map(el => el.textContent);
  assert.ok(labels[0].startsWith('Block 1'));
  assert.ok(labels[1].startsWith('Block 2'));

  const owned = RECORDS.filter(r => r.have_it).length;
  assert.strictEqual(count(doc, '#recordsContainer .vcard'), owned);
});

test('setup mode leaves out wishlist records — there is no physical copy to place', async () => {
  const { win, doc } = await boot();
  press(win, $(doc, '#vinylLogo'));
  const shownIds = [...doc.querySelectorAll('#recordsContainer [data-id]')].map(el => Number(el.dataset.id));
  const wishlistIds = RECORDS.filter(r => !r.have_it).map(r => r.id);
  assert.ok(wishlistIds.every(id => !shownIds.includes(id)));
});

test('clicking the vinyl logo again exits setup mode and restores the normal view', async () => {
  const { win, doc } = await boot();
  press(win, $(doc, '#vinylLogo'));
  press(win, $(doc, '#vinylLogo'));

  assert.ok($(doc, '#setupBanner').classList.contains('hidden'));
  assert.ok(!doc.body.classList.contains('setup-mode'));
  assert.ok(!$(doc, '#vinylLogo').classList.contains('active'));
  assert.strictEqual(count(doc, '#recordsContainer .vcard'), RECORDS.filter(r => r.have_it).length);
});

test('in setup mode, detail prev/next walks the shelf order, not the normal sort', async () => {
  const { win, doc, read } = await boot();
  const owned = RECORDS.filter(r => r.have_it);
  const shelfOrder = [...owned].sort((a, b) =>
    (a.artist || '').trim().toLowerCase().localeCompare((b.artist || '').trim().toLowerCase()));
  // The fixture's own bought_date order (the default sort) differs from
  // artist order, or this test would pass by accident.
  assert.notDeepStrictEqual(shelfOrder.map(r => r.id), owned.map(r => r.id).slice().sort((a, b) => a - b));

  press(win, $(doc, '#vinylLogo'));
  win.openDetail(shelfOrder[0].id);

  // Spread first: an array read out of jsdom's realm carries jsdom's own
  // Array constructor, and .map() on it inherits that species — comparing it
  // straight against a main-realm array fails deepStrictEqual on identical
  // content. Spreading into a plain array here sidesteps that.
  assert.deepStrictEqual([...read('detailNavRecords()')].map(r => r.id), shelfOrder.map(r => r.id));

  win.navigateDetail(1);
  settleAnimations(win, doc);   // the record swap completes on animationend, which jsdom never fires on its own
  assert.strictEqual(read('currentDetailId'), shelfOrder[1].id);
});

test('outside setup mode, detail prev/next still walks the normal filtered order', async () => {
  const { win, doc, read } = await boot();
  win.openDetail(RECORDS.find(r => r.have_it).id);
  assert.deepStrictEqual(read('detailNavRecords()').map(r => r.id), read('filtered()').map(r => r.id));
});

// setup search narrows which cards show inside each block without moving the
// block boundary — the fixture's artist/album fields ("Artist 12", "Album 12")
// make "12" match only record 12, which sorts into block 1 alongside 1-4.
test('the setup search narrows a block to matching artist/album, without moving its boundary', async () => {
  const { win, doc } = await boot();
  press(win, $(doc, '#vinylLogo'));

  const box = $(doc, '#setupSearchInput');
  box.value = '12';
  box.dispatchEvent(new win.Event('input', { bubbles: true }));

  const crates = [...doc.querySelectorAll('#recordsContainer .crate')];
  assert.strictEqual(crates.length, 2, 'searching should not add or remove blocks');
  assert.ok(crates[0].querySelector('.crate-label').textContent.startsWith('Block 1'));
  assert.ok(crates[1].querySelector('.crate-label').textContent.startsWith('Block 2'));

  assert.strictEqual(count(doc, '#recordsContainer .vcard'), 1);
  assert.deepStrictEqual(
    [...doc.querySelectorAll('#recordsContainer [data-id]')].map(el => Number(el.dataset.id)),
    [12]
  );
  assert.match(crates[1].textContent, /no matches in this block/);
});

test('the setup search matches on album name too, case-insensitively', async () => {
  const { win, doc } = await boot();
  press(win, $(doc, '#vinylLogo'));

  const box = $(doc, '#setupSearchInput');
  box.value = 'ALBUM 3';
  box.dispatchEvent(new win.Event('input', { bubbles: true }));

  assert.deepStrictEqual(
    [...doc.querySelectorAll('#recordsContainer [data-id]')].map(el => Number(el.dataset.id)),
    [3]
  );
});

test('exiting and re-entering setup mode clears the search', async () => {
  const { win, doc } = await boot();
  press(win, $(doc, '#vinylLogo'));
  const box = $(doc, '#setupSearchInput');
  box.value = '12';
  box.dispatchEvent(new win.Event('input', { bubbles: true }));

  press(win, $(doc, '#vinylLogo'));  // exit
  press(win, $(doc, '#vinylLogo'));  // re-enter

  assert.strictEqual($(doc, '#setupSearchInput').value, '');
  assert.strictEqual(count(doc, '#recordsContainer .vcard'), RECORDS.filter(r => r.have_it).length);
});

test('replay describes the same records the calendar scales do', async () => {
  const { win, read } = await boot();
  win.applySavedView('needs-cleaning');
  const shown = read('filtered()').length;
  win.switchTab('timeline');
  win.setCalScale('replay');
  const replayed = read('raceFrames.length ? raceFrames[raceFrames.length - 1].total : 0');
  assert.ok(replayed <= shown,
    `replay covered ${replayed} records while the tab is filtered to ${shown}`);
  assert.ok(replayed > 0, 'replay covered nothing at all');
});

test('plays, cleanings and notes live on the last step, not on all three', async () => {
  const { win, doc } = await boot();
  win.openAdd();
  const step3 = $(doc, '.form-step[data-step="3"]');
  assert.ok(step3.contains($(doc, '#playDatesSection')), 'play dates escaped step 3');
  assert.ok(step3.contains($(doc, '#cleanedDatesSection')), 'cleanings escaped step 3');
  assert.ok(step3.contains($(doc, '#fNotesList')), 'notes escaped step 3');
  assert.strictEqual(step3.hidden, true, 'step 3 shows on step 1');
});

test('the replay lanes get real cover urls, not empty ones', async () => {
  // activity.js kept reading cover_data after covers moved to their own
  // endpoint, so every lane rendered <img src=""> — which re-requests the
  // document and paints a broken image.
  const { win, read } = await boot();
  win.switchTab('timeline');
  win.setCalScale('replay');
  const covers = read('act ? act.lanes.map(function (l) { return l.cover; }) : []');
  assert.ok(covers.length > 0, 'no lanes were built');
  assert.ok(covers.some(c => /\/api\/records\/\d+\/cover/.test(c)),
    'no lane carries a cover url — they are reading a field the API no longer sends');
});

test('a scan filling the form is kept as a draft, not just typing', async () => {
  // The case draft.js exists for: a scan has already been billed by the time
  // it fills the form, and it writes fields with el.value = …, which fires no
  // input event. Listening for typing alone left it unprotected.
  const { win, doc } = await boot();
  win.openAdd();
  win.localStorage.removeItem('vinyl-form-draft');
  win.applyScanResult({ source: 'photo', artist: 'Scanned Artist',
    album_name: 'Scanned Album', genre: '', candidates: [], duplicate_of: null,
    search_string: '' });
  assert.ok(win.localStorage.getItem('vinyl-form-draft'),
    'a completed scan left nothing in the draft');
});


test('the draft flag does not carry over to the next form', async () => {
  const { win, doc } = await boot();
  win.openAdd();
  $(doc, '#fAlbum').value = 'Something';
  win.formChanged();
  assert.strictEqual($(doc, '#draftFlag').hidden, false, 'the flag never lit');
  win.confirm = () => true;
  win.closeForm();
  win.openAdd();
  assert.strictEqual($(doc, '#draftFlag').hidden, true,
    'it still read "draft kept" over an empty form');
});

test('clicking away closes the facet popover on a desktop', async () => {
  // The backdrop that carries the close is display:none above 760px, and the
  // dropdowns this replaced each had an outside-click closer of their own.
  const { win, doc, read } = await boot();
  win.openFilterSheet();
  assert.strictEqual(read('facetPopFor'), 'all');
  $(doc, '#recordsContainer').dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
  assert.strictEqual(read('facetPopFor'), null, 'the popover would not go away');
});

test('escape closes the facet popover', async () => {
  const { win, doc, read } = await boot();
  win.openFilterSheet();
  doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.strictEqual(read('facetPopFor'), null);
});

test('the card play buttons and Played today write the same way', async () => {
  const { win, read } = await boot();
  const rec = RECORDS.find(r => r.have_it);
  const held = () => read('records').find(r => r.id === rec.id);
  const beforeCount = held().play_count;
  const beforeDates = JSON.parse(held().play_dates || '[]').length;
  await win.adjustPlayCount(rec.id, 1);
  assert.strictEqual(held().play_count, beforeCount + 1);
  assert.strictEqual(JSON.parse(held().play_dates || '[]').length, beforeDates + 1,
    'the card button did not stamp a play date');
});

test('typing redraws the shelf at once but makes the charts wait', async () => {
  // Insights rebuilds three Chart.js instances, the country map and the year
  // distribution; Replay rebuilds every frame and drops playback to day one.
  // Per keystroke that was a full rebuild per character.
  const { win, doc, read } = await boot();
  win.switchTab('stats');
  assert.strictEqual(read('heavyRenderTimer'), null, 'something was already queued');

  const box = $(doc, '#searchInput');
  box.value = 'zzzz';
  box.dispatchEvent(new win.Event('input', { bubbles: true }));

  assert.notStrictEqual(read('heavyRenderTimer'), null,
    'the charts rebuilt synchronously on a keystroke');
  // the shelf still keeps up: nothing matches 'zzzz'
  assert.match($(doc, '#recordCount').textContent, /^— 0\b/);
});

test('a queued rebuild does not fire into a tab you have left', async () => {
  const { win, doc, read } = await boot();
  win.switchTab('stats');
  const box = $(doc, '#searchInput');
  box.value = 'zz';
  box.dispatchEvent(new win.Event('input', { bubbles: true }));
  assert.notStrictEqual(read('heavyRenderTimer'), null);
  win.switchTab('collection');
  assert.strictEqual(read('heavyRenderTimer'), null,
    'a stats rebuild was still queued after leaving stats');
});

test('every other control still redraws immediately', async () => {
  const { win, read } = await boot();
  win.switchTab('stats');
  win.applySavedView('needs-cleaning');
  assert.strictEqual(read('heavyRenderTimer'), null,
    'a saved view deferred its redraw, which only the search box should do');
});

// ── searching songs turns the covers into tracklists ───────────────────────
//
// The overlay is the only part of the card that exists because of what is in
// the SEARCH BOX rather than what is on the record, so all of these drive the
// real box and read the real grid. jsdom has no layout and no hover, so what
// is checked here is the markup the CSS hangs off — which rows are marked, and
// which side headers carry has-hit, since that class is what survives on the
// cover when the artwork is uncovered.

/* Type into the real box with the song field on, the way the panel does. */
async function songSearch(text) {
  const { win, doc, errors } = await boot();
  win.toggleSearchField('song');
  const box = $(doc, '#searchInput');
  box.value = text;
  box.dispatchEvent(new win.Event('input', { bubbles: true }));
  const card = id => $(doc, '#recordsContainer .vcard[data-id="' + id + '"]');
  return { win, doc, errors, card };
}

test('a record whose tracklist matches draws it over the cover', async () => {
  const { card } = await songSearch('love');
  const overlay = card(1).querySelector('.vcard-tracks');
  assert.ok(overlay, 'no tracklist was drawn on the matching record');
  assert.deepStrictEqual(
    [...overlay.querySelectorAll('.vct-row.hit')].map(r => r.textContent.trim()),
    ['1First Love']);
});

test('the whole tracklist is drawn, not only the songs that matched', async () => {
  const { card } = await songSearch('love');
  const rows = card(1).querySelectorAll('.vcard-tracks .vct-row');
  assert.strictEqual(rows.length, 3, 'the sides around the match were dropped');
});

test('a record that matched on its album alone keeps its cover', async () => {
  const { card } = await songSearch('love');
  assert.ok(card(4), 'A Love Supreme fell out of the shelf');
  assert.strictEqual(card(4).querySelector('.vcard-tracks'), null,
    'a record with no matching song drew a tracklist anyway');
  assert.strictEqual(card(4).classList.contains('song-hit'), false);
});

test('only the sides holding a match are marked to survive the hover', async () => {
  const { card } = await songSearch('love');
  const sides = [...card(2).querySelectorAll('.vcard-tracks .vct-side')];
  assert.deepStrictEqual(sides.map(s => s.textContent.trim()),
    ['Disc 1 · Side A', 'Disc 2 · Side C', 'Disc 2 · Side D']);
  assert.deepStrictEqual(sides.map(s => s.classList.contains('has-hit')),
    [false, true, false]);
});

test('the card says how many of its songs matched', async () => {
  const { card } = await songSearch('love');
  assert.strictEqual(card(2).querySelector('.vct-count').textContent.trim(), '2 songs');
  assert.strictEqual(card(1).querySelector('.vct-count').textContent.trim(), '1 song');
});

test('with the song field off the covers stay covers', async () => {
  const { doc, win } = await boot();
  const box = $(doc, '#searchInput');
  box.value = 'love';
  box.dispatchEvent(new win.Event('input', { bubbles: true }));
  assert.strictEqual(count(doc, '.vcard-tracks'), 0,
    'a tracklist was drawn without the song field being on');
});

test('clearing the box puts every cover back', async () => {
  const { doc, win } = await songSearch('love');
  const box = $(doc, '#searchInput');
  box.value = '';
  box.dispatchEvent(new win.Event('input', { bubbles: true }));
  assert.strictEqual(count(doc, '.vcard-tracks'), 0,
    'an empty query left the tracklists on screen');
});

test('searching songs does not throw on the records that have none', async () => {
  const { errors } = await songSearch('love');
  assert.deepStrictEqual(errors, [], errors.join('\n'));
});

/* One SSE response, the way app.py sends it. */
function streamOf(win, data) {
  const bytes = new TextEncoder().encode(`event: done\ndata: ${JSON.stringify(data)}\n\n`);
  let sent = false;
  win.TextDecoder = win.TextDecoder || TextDecoder;
  return { ok: true, body: { getReader: () => ({ read: async () =>
    sent ? { done: true } : (sent = true, { done: false, value: bytes }) }) } };
}

// ── the scan results screen tells the truth about an empty result ───────────

/* What Claude named is always a card, so an empty list means one thing only:
 * it could not tell what the photo shows. MusicBrainz being down is a footnote
 * to the cards now — but still one that must be there, since it is the user's
 * cue that the year has had no second opinion. */
const NAMED = {
  mbid: null, artist: 'Tim Maia', album_name: 'Racional', year: '1975', country: 'BR',
  genre: 'Soul & Funk', type: null, vinyl: 'likely', confidence: 'sure', identified: true,
  cover_data: null, duplicate_of: null,
};
const SCAN_MISS = {
  source: 'photo', artist: 'Tim Maia', album_name: 'Racional', genre: 'Soul & Funk',
  confidence: 'sure', candidates: [NAMED], duplicate_of: null, lookup_failed: false,
  search_string: 'Tim Maia Racional 1975 vinyl cover',
};
const UNSURE = {
  ...SCAN_MISS, confidence: 'likely', note: 'The title is cut off.',
  spotify_url: 'https://open.spotify.com/album/racional',
  candidates: [
    { ...NAMED, confidence: 'likely' },
    { ...NAMED, album_name: 'Tim Maia Disco Club', year: '1978', confidence: 'guess' },
    { ...NAMED, mbid: 'm3', artist: 'Tim Maia (BR)', album_name: 'Racional, Vol. 2',
      year: '1976', identified: undefined, genre: undefined, confidence: undefined },
  ],
};

test('a record MusicBrainz does not have is a card like any other', async () => {
  const { win, doc } = await boot();
  win.openAdd();
  win.applyScanResult(SCAN_MISS);

  assert.strictEqual(doc.querySelectorAll('#scanBody .scan-card').length, 1);
  assert.match($(doc, '#scanBody').textContent, /tap it to use it/);
  assert.doesNotMatch($(doc, '#scanBody').textContent, /couldn't reach/i);

  win.pickCandidate(0);
  assert.strictEqual($(doc, '#fYear').value, '1975');
  assert.match($(doc, '#fCountry').value, /Brazil/);
});

test('a MusicBrainz outage is said beside the cards, and not kept for the next scan', async () => {
  const { win, doc } = await boot();
  win.openAdd();
  win.applyScanResult({ ...SCAN_MISS, lookup_failed: true });
  assert.match($(doc, '#scanBody').textContent, /couldn't reach MusicBrainz/i);
  assert.strictEqual($(doc, '#fArtist').value, 'Tim Maia');

  win.applyScanResult(SCAN_MISS);
  assert.doesNotMatch($(doc, '#scanBody').textContent, /couldn't reach/i);
});

test('a photo nothing was recognised in says so and offers another look', async () => {
  const { win, doc } = await boot();
  win.openAdd();
  win.fetch = async () => streamOf(win, { ...SCAN_MISS, artist: '', album_name: '', candidates: [] });
  await win.runScan({ image: 'data:image/jpeg;base64,x' });

  assert.match($(doc, '#scanBody').textContent, /couldn't tell which record/);
  assert.strictEqual($(doc, '#scanRefine').hidden, false);
  assert.strictEqual($(doc, '#scanCoverSearch').hidden, true);   // nothing to search for
});

test('an uncertain scan asks instead of claiming a best match', async () => {
  const { win, doc } = await boot();
  win.openAdd();
  win.applyScanResult(UNSURE);

  assert.match($(doc, '#scanBody').textContent, /not certain/);
  assert.match($(doc, '#scanReadoutNote').textContent, /title is cut off/);
  const badges = [...doc.querySelectorAll('#scanBody .scan-badge-best')].map(b => b.textContent);
  assert.deepStrictEqual(badges, ['maybe', 'maybe']);
});

test('picking another record brings its own names, and back again', async () => {
  const { win, doc } = await boot();
  win.openAdd();
  win.applyScanResult(UNSURE);
  assert.strictEqual($(doc, '#fSpotifyUrl').value, UNSURE.spotify_url);

  win.pickCandidate(1);
  assert.strictEqual($(doc, '#fAlbum').value, 'Tim Maia Disco Club');
  assert.strictEqual($(doc, '#fYear').value, '1978');
  assert.strictEqual($(doc, '#fSpotifyUrl').value, '', 'the link is the other record\'s');

  // One of MusicBrainz's: the best match's names, in the sleeve's spelling.
  win.pickCandidate(2);
  assert.strictEqual($(doc, '#fArtist').value, 'Tim Maia');
  assert.strictEqual($(doc, '#fAlbum').value, 'Racional');
  assert.strictEqual($(doc, '#fYear').value, '1976');
  assert.strictEqual($(doc, '#fSpotifyUrl').value, UNSURE.spotify_url);
});

test('a name corrected by hand survives choosing between pressings', async () => {
  const { win, doc } = await boot();
  win.openAdd();
  win.applyScanResult(UNSURE);
  $(doc, '#fAlbum').value = 'Racional Vol. 1';
  win.pickCandidate(2);
  assert.strictEqual($(doc, '#fAlbum').value, 'Racional Vol. 1');
});

test('the words to find a cover with are on the results, ready to copy', async () => {
  const { win, doc } = await boot();
  win.openAdd();
  win.applyScanResult(SCAN_MISS);

  assert.strictEqual($(doc, '#scanSearchText').textContent, 'Tim Maia Racional 1975 vinyl cover');
  assert.match($(doc, '#scanGoogleLink').href, /udm=2&q=Tim%20Maia%20Racional%201975/);
  let copied = null;
  Object.defineProperty(win.navigator, 'clipboard',
    { configurable: true, value: { writeText: async t => { copied = t; } } });
  await win.copyCoverSearch();
  assert.strictEqual(copied, 'Tim Maia Racional 1975 vinyl cover');
});

test('"not the one?" sends the same photo, the words, and every record turned down', async () => {
  const { win, doc } = await boot();
  win.openAdd();
  const asked = [];
  win.fetch = async (url, opts) => {
    if (url !== '/api/scan') return { ok: false, json: async () => ({}) };
    asked.push(JSON.parse(opts.body));
    return streamOf(win, UNSURE);
  };
  win.applyCover('data:image/jpeg;base64,COVER');
  assert.strictEqual($(doc, '#scanWords').hidden, false);
  $(doc, '#scanWordsInput').value = 'the live one';
  await win.runPendingScan();
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(asked[0].hint, 'the live one');

  win.applyCover('data:image/jpeg;base64,PICKED', false);   // a picked cover replaces it
  $(doc, '#scanRefineInput').value = 'from the 70s';
  win.lookAgain();
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(asked[1].image, 'data:image/jpeg;base64,COVER');
  assert.strictEqual(asked[1].hint, 'from the 70s');
  assert.deepStrictEqual(asked[1].rejected.map(r => r.album_name),
    ['Racional', 'Tim Maia Disco Club']);

  win.lookAgain();
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(asked[2].rejected.length, 4, 'what the first look got wrong still counts');
});

test('a record opened afterwards does not inherit the hint', async () => {
  const { win, doc } = await boot();
  win.openAdd();
  $(doc, '#scanWordsInput').value = 'the live one';
  win.openAdd();
  assert.strictEqual($(doc, '#scanWordsInput').value, '');
  assert.strictEqual($(doc, '#scanWords').hidden, true, 'no photo, nothing to hint about');
});

test('a candidate that is not an album says which kind it is', async () => {
  const { win, doc } = await boot();
  win.openAdd();
  win.applyScanResult({
    ...SCAN_MISS, artist: 'AC/DC', album_name: 'Back in Black',
    candidates: [
      {mbid: 'a', year: '1980', country: 'AU', artist: 'AC/DC',
       album_name: 'Back in Black', type: 'Album', cover_data: null},
      {mbid: 'b', year: '1980', country: 'AU', artist: 'AC/DC',
       album_name: 'Back in Black', type: 'Single', cover_data: null},
    ],
  });

  const cards = [...doc.querySelectorAll('.scan-card')].map(c => c.textContent);
  assert.strictEqual(cards.length, 2);
  assert.doesNotMatch(cards[0], /album$|· album/i);   // the LP needs no label
  assert.match(cards[1], /single/i);
});

// ── the desktop cover carousel ──────────────────────────────────────────────
//
// The drawer's vertical strip of covers, driven through the real page. The
// maths is unit-tested in tests/test_carousel.js; what these check is that the
// page is actually wired to it — that a wheel event and a swipe reach the
// handlers, that the strip reads the POWER of the gesture and not only its
// length, and that the ladder JS owns is the one the stylesheet is given.
//
// jsdom lays nothing out, so there is no scroll position to assert on here.
// The record these move to is the observable part, and it is the part that was
// wrong: hard and soft gestures used to be indistinguishable.

/* A wheel event carrying a real delta. jsdom's Event has no wheel fields and
 * timeStamp is read-only, so both are defined onto the instance. */
function wheelAt(win, el, deltaY, t, deltaMode) {
  const e = new win.Event('wheel', { bubbles: true, cancelable: true });
  Object.defineProperty(e, 'deltaY', { value: deltaY });
  Object.defineProperty(e, 'deltaMode', { value: deltaMode || 0 });
  Object.defineProperty(e, 'timeStamp', { value: t });
  el.dispatchEvent(e);
}

/* One touch point at `y`, `t` milliseconds in. touchend reports its point in
 * changedTouches and leaves touches empty, exactly as a browser does. */
function touchAt(win, el, type, y, t) {
  const e = new win.Event(type, { bubbles: true, cancelable: true });
  const points = [{ clientX: 0, clientY: y }];
  Object.defineProperty(e, 'touches', { value: type === 'touchend' ? [] : points });
  Object.defineProperty(e, 'changedTouches', { value: points });
  Object.defineProperty(e, 'timeStamp', { value: t });
  el.dispatchEvent(e);
}

/* Drag `dy` pixels up (so, forward through the collection) over `ms`, in even
 * steps, and lift. Returns the index it left the carousel on. */
function swipe(win, read, car, dy, ms, steps = 6) {
  const y0 = 500;
  touchAt(win, car, 'touchstart', y0, 0);
  for (let i = 1; i <= steps; i++) {
    touchAt(win, car, 'touchmove', y0 - (dy * i) / steps, (ms * i) / steps);
  }
  touchAt(win, car, 'touchend', y0 - dy, ms);
  return read('dmIdx');
}

/* The drawer, opened on the first record of the shelf, and its carousel. */
async function openCarousel() {
  const ctx = await boot();
  const shelf = ctx.read('filtered()').map(r => r.id);
  ctx.win.openDetail(shelf[0]);
  ctx.car = $(ctx.doc, '#ddCarousel');
  ctx.shelf = shelf;
  assert.ok(ctx.car, 'the desktop carousel is not in the drawer');
  assert.ok(shelf.length >= 6, 'the fixture is too short to scroll through');
  return ctx;
}

test('the carousel hands the stylesheet the ladder JS centres on', async () => {
  // The sizes have to agree or centring is computed for a strip that is not the
  // one on screen — the slides would settle off-centre by the difference.
  const { read, car } = await openCarousel();
  // read(), not win.VinylCarousel: the module is a top-level const in a classic
  // script, so it lives in the global lexical scope and never lands on window.
  const ladder = [...read('VinylCarousel.LADDER')];
  assert.ok(ladder.length, 'the carousel module did not load');
  ladder.forEach((px, i) => {
    assert.strictEqual(car.style.getPropertyValue('--dd-s' + i), px + 'px',
      `--dd-s${i} does not match the ladder centring uses`);
  });
});

test('the carousel sets its own centring padding rather than a fixed guess', async () => {
  // A fixed 280px only centres the ends in a 560px-tall drawer; anywhere else
  // the first record cannot reach the middle at all.
  const { car } = await openCarousel();
  assert.notStrictEqual(car.style.getPropertyValue('--dd-pad'), '',
    'the padding was never computed, so the ends cannot centre');
});

test('one wheel notch moves one record', async () => {
  const { read, car, win } = await openCarousel();
  assert.strictEqual(read('dmIdx'), 0);
  wheelAt(win, car, 100, 0);
  assert.strictEqual(read('dmIdx'), 1, 'a notch did not move exactly one record');
});

test('a hard spin of the wheel moves further than a soft one', async () => {
  // The whole complaint: this used to be capped at one record per event and
  // then locked out for 260ms, so spinning hard did no more than nudging.
  const soft = await openCarousel();
  wheelAt(soft.win, soft.car, 100, 0);

  const hard = await openCarousel();
  wheelAt(hard.win, hard.car, 500, 0);

  assert.ok(hard.read('dmIdx') > soft.read('dmIdx'),
    `a hard spin reached record ${hard.read('dmIdx')}, a soft one ${soft.read('dmIdx')}`);
});

test('spinning hard is no longer rate-limited to one record per event', async () => {
  const { read, car, win } = await openCarousel();
  for (let i = 0; i < 4; i++) wheelAt(win, car, 100, i * 10);   // inside the old lockout
  assert.strictEqual(read('dmIdx'), 4, 'events arriving quickly were dropped');
});

test('the wheel stops at the ends instead of running off the list', async () => {
  const { read, car, win, shelf } = await openCarousel();
  wheelAt(win, car, 100000, 0);
  assert.strictEqual(read('dmIdx'), shelf.length - 1);
  wheelAt(win, car, -100000, 1000);
  assert.strictEqual(read('dmIdx'), 0);
});

test('the strip follows the finger during the drag, not only on release', async () => {
  // It used to sit still until the finger lifted, which reads as a dead
  // carousel on a touchscreen.
  const { read, car, win } = await openCarousel();
  touchAt(win, car, 'touchstart', 500, 0);
  touchAt(win, car, 'touchmove', 430, 100);       // one slide-pitch up
  assert.strictEqual(read('dmIdx'), 1, 'nothing moved while the finger was down');
});

test('a soft, deliberate swipe of one pitch lands on the next record', async () => {
  const { read, car, win } = await openCarousel();
  assert.strictEqual(swipe(win, read, car, 70, 700), 1,
    'a gentle one-record swipe did not stop on the next record');
});

test('a hard flick travels further than the same swipe done slowly', async () => {
  // Same distance, different speed. Distance alone cannot tell these apart —
  // which is exactly what the old handler did.
  const slow = await openCarousel();
  const slowIdx = swipe(slow.win, slow.read, slow.car, 140, 900);

  const fast = await openCarousel();
  const fastIdx = swipe(fast.win, fast.read, fast.car, 140, 90);

  assert.ok(fastIdx > slowIdx,
    `the flick reached record ${fastIdx}, the slow drag of the same length ${slowIdx}`);
});

test('a swipe the other way walks back up the collection', async () => {
  const { read, car, win } = await openCarousel();
  swipe(win, read, car, 210, 600);
  const forward = read('dmIdx');
  assert.ok(forward >= 3, 'the forward swipe did not get far enough to come back from');
  swipe(win, read, car, -140, 600);
  assert.ok(read('dmIdx') < forward, 'swiping back did not move back');
});

test('a finger that rests before lifting is not treated as a flick', async () => {
  // The last two move samples still report speed; the pause after them is what
  // says the gesture was over. Without that a slow, careful placement would
  // fling on release.
  const { read, car, win } = await openCarousel();
  touchAt(win, car, 'touchstart', 500, 0);
  touchAt(win, car, 'touchmove', 460, 40);
  touchAt(win, car, 'touchmove', 430, 70);        // still travelling fast
  touchAt(win, car, 'touchend', 430, 900);        // ...then held for most of a second
  assert.strictEqual(read('dmIdx'), 1, 'a rested finger flung the strip anyway');
});

// ── the timeline sends you to an event, not just a record ───────────────────

/* A record with a whole Sunday on it: bought, cleaned, played twice, noted.
 * Built here rather than in the fixture so the sibling tests' counts stand. */
function busySunday(read) {
  const r = read('records').find(x => x.have_it);
  r.bought_date = '2026-08-09';
  r.cleaned_dates = JSON.stringify(['2026-08-09T18:20:11']);
  r.play_dates = JSON.stringify(['2026-08-09T19:04:33', '2026-08-09T21:47:02']);
  r.notes = JSON.stringify([{ date: '2026-08-09', text: 'seam split' }]);
  return r;
}

// The drawer renders its history twice — #dmInfo (mobile) and #ddInfo
// (desktop) both live inside #detailBody. The harness's matchMedia reports
// matches:false, so openDetail takes the desktop branch; scope to #ddInfo so
// counts are not doubled.
const litKeys = doc => [...doc.querySelectorAll('#ddInfo .dm-hist-entry.hit')]
  .map(el => el.dataset.ev);

test('a focused note lights that note and its date, and nothing else', async () => {
  const { win, doc, read } = await boot();
  const r = busySunday(read);
  win.openDetail(r.id, 'note:2026-08-09:0');
  assert.deepStrictEqual(litKeys(doc), ['note:2026-08-09:0']);
  const heads = [...doc.querySelectorAll('#ddInfo .hd.hit')].map(el => el.dataset.day);
  assert.deepStrictEqual(heads, ['2026-08-09']);
});

test('a repeated action lights its own kind, not the whole day', async () => {
  // Two plays cannot resolve to one play — but they should not drag the
  // cleaning and the purchase in with them either.
  const { win, doc, read } = await boot();
  const r = busySunday(read);
  win.openDetail(r.id, '2026-08-09~played');
  assert.deepStrictEqual(litKeys(doc).sort(),
    ['played:2026-08-09T19:04:33:0', 'played:2026-08-09T21:47:02:1']);
});

test('a focused day lights all five of its entries', async () => {
  const { win, doc, read } = await boot();
  const r = busySunday(read);
  win.openDetail(r.id, '2026-08-09');
  assert.strictEqual(litKeys(doc).length, 5);
});

test('the whole history is still there, with one entry lit', async () => {
  // The highlight is additive. The surrounding history is usually why the
  // click was worth making.
  const { win, doc, read } = await boot();
  const r = busySunday(read);
  r.play_dates = JSON.stringify(['2026-08-01T10:00:00', '2026-08-09T19:04:33']);
  win.openDetail(r.id, 'played:2026-08-01T10:00:00:0');
  assert.strictEqual(doc.querySelectorAll('#ddInfo .dm-hist-entry').length, 5);
  assert.deepStrictEqual(litKeys(doc), ['played:2026-08-01T10:00:00:0']);
});

test('opening a record with no focus lights nothing', async () => {
  const { win, doc, read } = await boot();
  const r = busySunday(read);
  win.openDetail(r.id);
  assert.deepStrictEqual(litKeys(doc), []);
});

test('the highlight survives the re-render the carousel triggers', async () => {
  // openDetail centres the carousel; its scroll handler calls dmSetCurrent,
  // which rewrites #dmInfo and #ddInfo wholesale a frame later. A class
  // stamped on after render would be gone.
  const { win, doc, read } = await boot();
  const r = busySunday(read);
  win.openDetail(r.id, 'note:2026-08-09:0');
  win.dmSetCurrent(read('dmIdx'));
  assert.deepStrictEqual(litKeys(doc), ['note:2026-08-09:0']);
});

test('walking to another record drops the highlight', async () => {
  const { win, doc, read } = await boot();
  const r = busySunday(read);
  win.openDetail(r.id, 'note:2026-08-09:0');
  win.navigateDetail(1);
  settleAnimations(win, doc);
  assert.deepStrictEqual(litKeys(doc), []);
  assert.strictEqual(read('detailFocus'), null);
});

test('closing the drawer clears the focus', async () => {
  const { win, read } = await boot();
  const r = busySunday(read);
  win.openDetail(r.id, '2026-08-09');
  win.closeDetail();
  assert.strictEqual(read('detailFocus'), null);
});

test('the highlight lets go after five seconds', async () => {
  const { win, doc, read } = await boot();
  const r = busySunday(read);
  win.openDetail(r.id, 'note:2026-08-09:0');
  assert.strictEqual(litKeys(doc).length, 1);

  // 4.2s held, then 800ms fading. Driven by hand: jsdom has no clock of its own
  // worth waiting on, and a real five-second sleep in a unit test is a tax.
  read('focusLetGo()');
  assert.strictEqual(read('detailFocus'), null,
    'the focus outlived its hold, so a later re-render would light it again');
  assert.strictEqual(doc.querySelectorAll('#ddInfo .letting-go').length, 2,
    'the entry and its date header both let go together');

  read('focusForget()');
  assert.deepStrictEqual(litKeys(doc), []);
});

test('a closed drawer leaves no timer pointing at a detached node', async () => {
  const { win, read } = await boot();
  const r = busySunday(read);
  win.openDetail(r.id, '2026-08-09');
  win.closeDetail();
  assert.strictEqual(read('detailFocusTimer'), null);
  assert.strictEqual(read('detailFadeTimer'), null);
});

test('the per-activity header override beats the base .hd.hit rule on specificity, not just source order', () => {
  // dmHistoryGroupHTML emits class="hd hit hit-bought" — the base
  // ".dm-hist-group .hd.hit" rule and a "hit-<type>" override both match
  // that one element at once, so CSS specificity decides which wins, never
  // which rule comes later in the stylesheet. If an override selector is
  // less specific than the base arm it must beat, the base rule always
  // wins the cascade and a single-kind day's date header stays gold
  // instead of wearing that activity's colour.
  const html = fs.readFileSync(PAGE, 'utf8');
  const style = html.slice(html.indexOf('<style'), html.indexOf('</style>'))
    .replace(/\/\*[\s\S]*?\*\//g, '');

  const rules = [...style.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => m[1].trim());
  const arms = rules.flatMap(sel => sel.split(',').map(s => s.trim()));
  const classCount = sel => (sel.match(/\.[\w-]+/g) || []).length;

  const baseArm = arms.find(a => a === '.dm-hist-group .hd.hit');
  assert.ok(baseArm, 'could not find the base ".dm-hist-group .hd.hit" rule to compare against');
  const baseSpecificity = classCount(baseArm);

  for (const type of ['bought', 'cleaned', 'played', 'note']) {
    const overrideArm = arms.find(a => a === '.dm-hist-group .hd.hit-' + type
      || a === '.hd.hit-' + type);
    assert.ok(overrideArm, `no header override rule found for hit-${type}`);
    assert.ok(classCount(overrideArm) >= baseSpecificity,
      `"${overrideArm}" (specificity ${classCount(overrideArm)} class selector(s)) loses to ` +
      `the base ".dm-hist-group .hd.hit" rule (specificity ${baseSpecificity}) whenever both ` +
      `match the same header — the date header for a single-kind day would stay gold instead ` +
      `of wearing its activity's colour`);
    // Specificity alone is not enough: the override only ties the base arm, so
    // it wins on source order. Reorder the stylesheet and the bug is back.
    assert.ok(arms.indexOf(overrideArm) > arms.indexOf(baseArm),
      `"${overrideArm}" is only as specific as the base ".dm-hist-group .hd.hit" rule, ` +
      `so it has to come after it to win the cascade — but it appears before it in the ` +
      `stylesheet, which puts the date header back to gold`);
  }
});

// ── the week grid: one cover per record per day, with an icon rail ──────────

/* The Sunday is the first column of the week busyWeek jumps to. Scoped,
 * because the fixture also buys record 12 on the Wednesday of that week — a
 * whole-grid count would be measuring that too. */
const sundayChips = doc =>
  [...doc.querySelectorAll('#calBody .cal-week-col:first-child .cal-week-chip')];

async function busyWeek() {
  const b = await boot();
  busySunday(b.read);
  b.win.switchTab('timeline');
  b.win.setCalScale('week');
  b.win.calJumpToDate('2026-08-09');   // the Sunday itself
  return b;
}

test('a record with five events on one day draws one chip', async () => {
  const { doc } = await busyWeek();
  assert.strictEqual(sundayChips(doc).length, 1);
});

test('the chip rails the day in bought-cleaned-played-note order', async () => {
  const { doc } = await busyWeek();
  const rail = [...sundayChips(doc)[0].querySelectorAll('.cal-act')];
  assert.deepStrictEqual(rail.map(b => b.dataset.type),
    ['bought', 'cleaned', 'played', 'note']);
});

test('a numeral appears only where the action happened more than once', async () => {
  const { doc } = await busyWeek();
  const rail = [...sundayChips(doc)[0].querySelectorAll('.cal-act')];
  assert.deepStrictEqual(rail.map(b => b.querySelector('b') ? b.querySelector('b').textContent : ''),
    ['', '', '2', '']);
});

test('nothing in the grid ever prints a 1', async () => {
  const { doc } = await busyWeek();
  const ones = [...doc.querySelectorAll('#calBody .cal-act b')]
    .filter(b => b.textContent.trim() === '1');
  assert.deepStrictEqual(ones, []);
});

test('every rail icon is one of the four the type bar draws', async () => {
  const { doc } = await busyWeek();
  const bar = [...doc.querySelectorAll('#calTypesBar .cal-type-btn i')]
    .map(i => [...i.classList].find(c => c.startsWith('ti-')));
  const rail = [...doc.querySelectorAll('#calBody .cal-act i')]
    .map(i => [...i.classList].find(c => c.startsWith('ti-')));
  rail.forEach(c => assert.ok(bar.includes(c), `${c} is not on the type bar`));
});

test('the cover opens the record on the whole day', async () => {
  const { win, doc, read } = await busyWeek();
  press(win, sundayChips(doc)[0].querySelector('.cal-week-chip-art'));
  assert.strictEqual(read('detailFocus'), '2026-08-09');
});

test('a once-only icon opens the record on that one event', async () => {
  const { win, doc, read } = await busyWeek();
  const clean = [...sundayChips(doc)[0].querySelectorAll('.cal-act')]
    .find(b => b.dataset.type === 'cleaned');
  press(win, clean);
  assert.strictEqual(read('detailFocus'), 'cleaned:2026-08-09T18:20:11:0');
});

test('a numeral icon opens the record on that day of that kind', async () => {
  const { win, doc, read } = await busyWeek();
  const played = [...sundayChips(doc)[0].querySelectorAll('.cal-act')]
    .find(b => b.dataset.type === 'played');
  press(win, played);
  assert.strictEqual(read('detailFocus'), '2026-08-09~played');
});

// ── the idle screensaver ────────────────────────────────────────────────────
//
// The spotlight is the one screen you arrive at by doing nothing, so no other
// test in this file ever reaches it. What matters here is how you leave it:
// pressing the record opens that record, pressing the dark around it just
// dismisses, and moving the mouse does neither — dismissing on movement would
// take the card away before the pointer could ever land on it.

async function spotlight() {
  const ctx = await boot();
  ctx.win.fireIdleSpotlight();
  assert.ok(!$(ctx.doc, '#idleOverlay').classList.contains('hidden'),
    'the screensaver never came up');
  return ctx;
}

function pressDown(win, el) {
  el.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true }));
}

test('pressing the spotlighted record opens that record', async () => {
  const { win, doc, read } = await spotlight();
  const shown = read('idleQueue')[0];
  pressDown(win, $(doc, '#idleCard'));
  assert.ok($(doc, '#idleOverlay').classList.contains('hidden'),
    'the screensaver stayed up over the drawer');
  assert.ok(!$(doc, '#detailOverlay').classList.contains('hidden'), 'the drawer stayed shut');
  assert.strictEqual(read('currentDetailId'), shown.id);
});

test('tapping the spotlighted record opens that record', async () => {
  const { win, doc, read } = await spotlight();
  const shown = read('idleQueue')[0];
  $(doc, '#idleCard').dispatchEvent(new win.Event('touchstart', { bubbles: true }));
  assert.ok($(doc, '#idleOverlay').classList.contains('hidden'), 'the screensaver stayed up');
  assert.strictEqual(read('currentDetailId'), shown.id);
});

test('pressing the dark around the record dismisses without opening anything', async () => {
  const { win, doc } = await spotlight();
  pressDown(win, $(doc, '#idleOverlay'));
  assert.ok($(doc, '#idleOverlay').classList.contains('hidden'), 'the screensaver stayed up');
  assert.ok($(doc, '#detailOverlay').classList.contains('hidden'), 'the drawer opened anyway');
});

test('moving the mouse leaves the spotlight up, so the record stays reachable', async () => {
  const { win, doc } = await spotlight();
  [[10, 10], [300, 220]].forEach(([clientX, clientY]) =>
    doc.dispatchEvent(new win.MouseEvent('mousemove', { bubbles: true, clientX, clientY })));
  assert.ok(!$(doc, '#idleOverlay').classList.contains('hidden'),
    'movement dismissed the screensaver');
});

/* The screensaver is edit-mode only: a visitor is never offered the preview
 * and the idle clock never brings it up for them. */
test('a visitor gets no screensaver, on demand or idle', async () => {
  const { win, doc } = await boot();
  win.setAuthed(false);
  assert.strictEqual($(doc, '#idleTriggerBtn').style.display, 'none',
    'a visitor is offered the screensaver preview');
  win.fireIdleSpotlight();
  assert.ok($(doc, '#idleOverlay').classList.contains('hidden'),
    'the screensaver came up for a visitor');
  win.setAuthed(true);
  assert.notStrictEqual($(doc, '#idleTriggerBtn').style.display, 'none');
});

test('locking takes down a screensaver that is already up', async () => {
  const { win, doc } = await spotlight();
  win.setAuthed(false);
  assert.ok($(doc, '#idleOverlay').classList.contains('hidden'),
    'the screensaver stayed up after locking');
});

test('the form offers a third way in, and it needs nothing handed over', async () => {
  const { win } = await boot();
  win.openAdd();

  const btn = win.document.getElementById('searchNameBtn');
  assert.ok(btn, 'the search button is in the form');
  // Analyse is dead until a cover or a link is handed in; search never is,
  // because needing nothing is the whole point of it.
  assert.ok(win.document.getElementById('analyseBtn').disabled);
  assert.ok(!btn.disabled);
  assert.ok(btn.closest('.scan-actions'), 'it sits in the scan-actions row');
});

test('the search popup opens with the price on it and closes again', async () => {
  const { win } = await boot();
  win.openAdd();
  win.openSearchOverlay();

  const overlay = win.document.getElementById('searchOverlay');
  assert.ok(!overlay.classList.contains('hidden'));
  assert.match(win.document.getElementById('searchHint').textContent,
               /nothing is sent/);

  win.closeSearchOverlay();
  assert.ok(overlay.classList.contains('hidden'));
});

test('a search fills the results screen from what the server sent', async () => {
  const { win } = await boot();
  win.openAdd();
  win.fetch = async () => streamOf(win, {
      query: 'jorge ben', artist: 'Jorge Ben Jor', album: null,
      results: [
        { mbid: 'm1', artist: 'Jorge Ben', album_name: 'Força bruta',
          year: '1970', country: 'BR', type: 'Album',
          cover_data: null, duplicate_of: null },
        { mbid: 'm2', artist: 'Jorge Ben', album_name: 'África Brasil',
          year: '1976', country: 'BR', type: 'Album',
          cover_data: null,
          duplicate_of: { id: 7, artist: 'Jorge Ben',
                          album_name: 'África Brasil' } },
      ],
  });
  await win.runSearch('jorge ben');
  win.toggleSearchArtOnly(false);   // neither has a cover

  assert.ok(!win.document.getElementById('scanOverlay').classList.contains('hidden'));
  assert.strictEqual(win.document.querySelectorAll('#scanBody .scan-card').length, 2);
  // The one already in the collection wears the same red bar the scan uses.
  assert.strictEqual(win.document.querySelectorAll('#scanBody .scan-badge-dup').length, 1);
});

async function searched(win) {
  win.openAdd();
  win.fetch = async () => streamOf(win, {
      query: 'jorge ben', artist: 'Jorge Ben Jor', album: null,
      results: [
        { mbid: 'm1', artist: 'Jorge Ben', album_name: 'Força bruta',
          year: '1970', country: 'BR', type: 'Album', cover_data: null,
          duplicate_of: null },
        { mbid: 'm2', artist: 'Jorge Ben', album_name: 'Negro é lindo',
          year: '1971', country: 'BR', type: 'Album', cover_data: null,
          duplicate_of: null },
        { mbid: 'm3', artist: 'Jorge Ben', album_name: 'África Brasil',
          year: '1976', country: 'BR', type: 'Album', cover_data: null,
          duplicate_of: { id: 7, artist: 'Jorge Ben', album_name: 'África Brasil' } },
      ],
  });
  await win.runSearch('jorge ben');
  // None of these has a cover, and the grid hides those until told not to.
  win.toggleSearchArtOnly(false);
  return win;
}

test('nothing is selected until you tick something', async () => {
  const { win } = await boot();
  await searched(win);

  assert.strictEqual(win.document.querySelectorAll('#scanBody .scan-pick.on').length, 0);
  assert.match(win.document.getElementById('searchSelected').textContent, /nothing selected/);
  assert.ok(win.document.getElementById('searchAddBtn').disabled);
});

test('ticking cards moves the count and the button label', async () => {
  const { win } = await boot();
  await searched(win);

  win.toggleSearchPick(0);
  assert.match(win.document.getElementById('searchAddBtn').textContent,
               /add 1 record\b/);

  win.toggleSearchPick(1);
  assert.strictEqual(win.document.querySelectorAll('#scanBody .scan-pick.on').length, 2);
  assert.match(win.document.getElementById('searchSelected').textContent, /2 selected/);
  assert.match(win.document.getElementById('searchAddBtn').textContent,
               /add 2 records/);

  win.toggleSearchPick(0);   // untick
  assert.strictEqual(win.document.querySelectorAll('#scanBody .scan-pick.on').length, 1);
  assert.match(win.document.getElementById('searchAddBtn').textContent, /add 1 record\b/);
});

test('a record already in the collection is badged, not hidden', async () => {
  const { win } = await boot();
  await searched(win);

  assert.strictEqual(win.document.querySelectorAll('#scanBody .scan-card').length, 3);
  assert.strictEqual(win.document.querySelectorAll('#scanBody .scan-badge-dup').length, 1);
});

test('the search grid is wider than the scan grid', async () => {
  const { win } = await boot();
  await searched(win);
  // Three columns suit a scan's four alternates; a discography is twelve to
  // thirty and wants four.
  assert.ok(win.document.querySelector('#scanBody .scan-grid.wide'));
});

// The server sorts pressings to the front and stamps each row, so the grid
// arrives in display order. These build that shape by hand.
async function searchedWithVinyl(win, results) {
  win.openAdd();
  win.fetch = async () => streamOf(win, { query: 'jorge ben', artist: 'Jorge Ben Jor',
                         album: null, results });
  await win.runSearch('jorge ben');
  // None of these has a cover, and the grid hides those until told not to.
  win.toggleSearchArtOnly(false);
  return win;
}

function release(mbid, album, vinyl) {
  return { mbid, artist: 'Jorge Ben', album_name: album, year: '1970',
           country: 'BR', type: 'Album', cover_data: null,
           duplicate_of: null, vinyl };
}

const PRESSED_AND_NOT = [
  release('m1', 'Força bruta', 'confirmed'),
  release('m2', 'Negro é lindo', 'likely'),
  release('m3', 'Stream Only', 'none'),
];

test('a release that was never pressed is badged and dimmed', async () => {
  const { win } = await boot();
  await searchedWithVinyl(win, PRESSED_AND_NOT);

  const cards = win.document.querySelectorAll('#scanBody .scan-card');
  assert.strictEqual(cards.length, 3, 'nothing is hidden by default');
  assert.strictEqual(win.document.querySelectorAll('#scanBody .scan-badge-vinyl.confirmed').length, 1);
  assert.strictEqual(win.document.querySelectorAll('#scanBody .scan-badge-vinyl.likely').length, 1);
  assert.strictEqual(win.document.querySelectorAll('#scanBody .scan-badge-vinyl.none').length, 1);
  // Only the unpressed one is dimmed — "likely" covers most Brazilian
  // pressings and must not be treated as a negative.
  const dimmed = win.document.querySelectorAll('#scanBody .scan-card.no-vinyl');
  assert.strictEqual(dimmed.length, 1);
  assert.match(dimmed[0].textContent, /Stream Only/);
});

test('the count line says how many of the releases are records', async () => {
  const { win } = await boot();
  await searchedWithVinyl(win, PRESSED_AND_NOT);

  assert.match(win.document.querySelector('#scanBody .scan-count').textContent,
               /3 releases · 2 on vinyl/);
});

test('vinyl only hides the unpressed releases and says so', async () => {
  const { win } = await boot();
  await searchedWithVinyl(win, PRESSED_AND_NOT);

  win.toggleSearchVinylOnly(true);
  assert.strictEqual(win.document.querySelectorAll('#scanBody .scan-card').length, 2);
  assert.match(win.document.querySelector('#scanBody .scan-count').textContent,
               /1 hidden/);

  win.toggleSearchVinylOnly(false);
  assert.strictEqual(win.document.querySelectorAll('#scanBody .scan-card').length, 3);
});

test('a filtered grid still ticks the record that was ticked', async () => {
  // searchPicked holds indices into searchResults and addPickedRecords reads
  // them back by index, so a card must carry its index in the FULL list, not
  // its position in the filtered view. Ordered unpressed-first here on purpose:
  // that is what makes the two differ.
  const { win } = await boot();
  await searchedWithVinyl(win, [
    release('m1', 'Stream Only', 'none'),
    release('m2', 'Força bruta', 'confirmed'),
    release('m3', 'Negro é lindo', 'confirmed'),
  ]);

  win.toggleSearchVinylOnly(true);
  const cards = win.document.querySelectorAll('#scanBody .scan-card');
  assert.strictEqual(cards.length, 2);

  // The first VISIBLE card is index 1 of searchResults, not 0. jsdom does not
  // compile inline handlers, so the attribute is what there is to read — and
  // it is exactly what a real click would run.
  assert.strictEqual(cards[0].getAttribute('onclick'), 'toggleSearchPick(1)');
  assert.strictEqual(cards[1].getAttribute('onclick'), 'toggleSearchPick(2)');

  win.toggleSearchPick(1);
  const ticked = win.document.querySelectorAll('#scanBody .scan-card.picked');
  assert.strictEqual(ticked.length, 1);
  assert.match(ticked[0].textContent, /Força bruta/);
});

test('filtering everything out explains itself rather than going blank', async () => {
  const { win } = await boot();
  await searchedWithVinyl(win, [release('m1', 'Stream Only', 'none')]);

  win.toggleSearchVinylOnly(true);
  assert.strictEqual(win.document.querySelectorAll('#scanBody .scan-card').length, 0);
  assert.match(win.document.getElementById('scanBody').textContent,
               /nothing here was pressed/i);
});

test('a scan of an album that was never pressed warns on the form', async () => {
  const { win } = await boot();
  win.openAdd();
  win.applyScanResult({
    source: 'spotify', artist: 'Some Band', album_name: 'Streaming Only',
    genre: 'Rock', vinyl: 'none', candidates: [], lookup_failed: false,
    duplicate_of: null, search_string: 'Some Band Streaming Only vinyl cover',
  });

  const warning = win.document.getElementById('scanVinylWarning');
  assert.notStrictEqual(warning.style.display, 'none');
  assert.match(warning.textContent, /No vinyl pressing found/i);
  assert.match(warning.textContent, /Streaming Only/);
});

test('a scan of a real pressing says nothing about vinyl', async () => {
  const { win } = await boot();
  win.openAdd();
  win.applyScanResult({
    source: 'photo', artist: 'Jorge Ben', album_name: 'Força bruta',
    genre: 'Samba', vinyl: 'confirmed', candidates: [], lookup_failed: false,
    duplicate_of: null, search_string: 'Jorge Ben Força bruta vinyl cover',
  });

  assert.strictEqual(
    win.document.getElementById('scanVinylWarning').style.display, 'none');
});

test('a record the search named shows without a cover, and is what Google is asked for', async () => {
  const { win, doc } = await boot();
  win.openAdd();
  win.fetch = async () => streamOf(win, {
    query: 'jimmy cliff in concert', artist: 'Jimmy Cliff', album: 'In Concert', results: [
      { ...release('m1', 'In Concert', 'likely'), artist: 'Jimmy Cliff', year: '1976', identified: true },
      { ...release('m2', 'Wonderful World', 'likely'), artist: 'Jimmy Cliff' },
    ] });
  await win.runSearch('jimmy cliff in concert');

  const cards = doc.querySelectorAll('#scanBody .scan-card');
  assert.strictEqual(cards.length, 1, 'the other one has no cover and was not asked for');
  assert.match(cards[0].textContent, /In Concert/);
  assert.strictEqual($(doc, '#scanSearchText').textContent, 'Jimmy Cliff In Concert 1976 vinyl cover');
});

test('a search that matched no artist explains itself', async () => {
  const { win } = await boot();
  win.openAdd();
  win.fetch = async () => streamOf(win, { query: 'zzz', artist: null, album: null, results: [] });
  await win.runSearch('zzz');

  assert.match(win.document.getElementById('scanBody').textContent, /no artist/i);
});

async function queued(win) {
  await searched(win);
  win.toggleSearchPick(0);
  win.toggleSearchPick(1);
  win.fetch = async () => ({ ok: true, json: async () => ({ genres: ['Samba', 'Samba'] }) });
  await win.addPickedRecords();
  return win;
}

test('picking two records opens the form on the first, counting', async () => {
  const { win } = await boot();
  await queued(win);

  assert.strictEqual(win.document.getElementById('formOverlay').classList.contains('hidden'), false);
  assert.strictEqual(win.document.getElementById('queueCounter').textContent, '1 of 2');
  assert.strictEqual(win.document.getElementById('fAlbum').value, 'Força bruta');
  assert.strictEqual(win.document.getElementById('fArtist').value, 'Jorge Ben');
  assert.strictEqual(win.document.getElementById('fYear').value, '1970');
});

test('the save button says save and next until the last record', async () => {
  const { win } = await boot();
  await queued(win);
  assert.strictEqual(win.document.getElementById('formSaveBtn').textContent, 'save & next');
});

test('the ownership switch does not clobber the queue save label', async () => {
  // setHaveIt -> renderOwnSwitch -> applyOwnershipMode resets formSaveBtn
  // .textContent on every toggle.
  const { win } = await boot();
  await queued(win);
  win.setHaveIt(false);
  assert.strictEqual(win.document.getElementById('formSaveBtn').textContent, 'save & next');
  win.setHaveIt(true);
  assert.strictEqual(win.document.getElementById('formSaveBtn').textContent, 'save & next');
});

test('saving advances to the next record without offering the last one back', async () => {
  const { win } = await boot();
  await queued(win);
  win.fetch = async () => ({ ok: true, json: async () => ({ id: 99, artist: 'Jorge Ben', album_name: 'Força bruta' }) });

  await win.submitForm();

  assert.strictEqual(win.document.getElementById('queueCounter').textContent, '2 of 2');
  assert.strictEqual(win.document.getElementById('fAlbum').value, 'Negro é lindo');
  // The draft banner must not be showing the record that was just saved.
  assert.ok(win.document.getElementById('draftFlag').hidden);
  assert.strictEqual(win.document.getElementById('formSaveBtn').textContent, 'save');
});

test('saving the last record closes the form and empties the queue', async () => {
  const { win, read } = await boot();
  await queued(win);
  win.fetch = async () => ({ ok: true, json: async () => ({ id: 99, artist: 'a', album_name: 'b' }) });

  await win.submitForm();
  await win.submitForm();

  assert.ok(win.document.getElementById('formOverlay').classList.contains('hidden'));
  assert.strictEqual(read('addQueue'), null);
  assert.ok(win.document.getElementById('queueStrip').hidden, 'the queue strip is gone');
});

test('skipping drops one record and shortens the count', async () => {
  const { win } = await boot();
  await queued(win);

  win.skipQueued();

  assert.strictEqual(win.document.getElementById('queueCounter').textContent, '1 of 1');
  assert.strictEqual(win.document.getElementById('fAlbum').value, 'Negro é lindo');
});

test('cancelling the form drops the rest of the queue', async () => {
  const { win, read } = await boot();
  await queued(win);

  win.confirm = () => true;
  win.closeForm();

  assert.strictEqual(read('addQueue'), null);
  assert.ok(win.document.getElementById('queueStrip').hidden, 'the queue strip is gone');
  assert.ok(win.document.getElementById('formOverlay').classList.contains('hidden'));
});

test('closing on a freshly-advanced queued record still asks first', async () => {
  // startQueuedRecord sets formBaseline AFTER filling the record, so a queued
  // record that nobody has touched yet is never "dirty" -- a stub that just
  // returns true would let this pass whether or not confirm ever ran. Count
  // the calls instead of trusting the outcome alone.
  const { win, read } = await boot();
  await queued(win);

  let calls = 0;
  win.confirm = (msg) => { calls++; return true; };
  win.closeForm();

  assert.strictEqual(calls, 1, 'confirm was never actually called');
  assert.strictEqual(read('addQueue'), null);
});

test('declining the prompt on an untouched queued record keeps the queue', async () => {
  const { win, read } = await boot();
  await queued(win);

  let calls = 0;
  win.confirm = () => { calls++; return false; };
  win.closeForm();

  assert.strictEqual(calls, 1, 'confirm was never actually called');
  assert.notStrictEqual(read('addQueue'), null, 'the queue was dropped with no way back');
  assert.ok(!win.document.getElementById('formOverlay').classList.contains('hidden'),
    'the form closed anyway');
});

test('the reopen-results button survives advancing', async () => {
  // openAdd clears scanCandidates, which is what used to kill this button.
  const { win } = await boot();
  await queued(win);
  win.fetch = async () => ({ ok: true, json: async () => ({ id: 99, artist: 'a', album_name: 'b' }) });

  await win.submitForm();

  assert.ok(win.document.getElementById('scanRepickBtn').classList.contains('on'));
});

test('reopening from a queued record shows the search results again', async () => {
  const { win } = await boot();
  await queued(win);
  win.fetch = async () => ({ ok: true, json: async () => ({ id: 99, artist: 'a', album_name: 'b' }) });
  await win.submitForm();

  win.reopenScanOverlay();
  assert.ok(!win.document.getElementById('scanOverlay').classList.contains('hidden'));
  // The search grid, not the scan grid — proves it did not fall through to
  // the lastScanData branch, which is null here.
  assert.ok(win.document.querySelector('#scanBody .scan-grid.wide'));
});

// ── search results: bulk add straight to the wishlist ───────────────────────
// m3 in searched()'s fixture is the duplicate; m1/m2 are not.

test('picking a fresh release enables the wishlist button, counting only it', async () => {
  const { win } = await boot();
  await searched(win);

  win.toggleSearchPick(0);   // m1, not a duplicate
  assert.strictEqual(win.document.getElementById('searchWishlistBtn').disabled, false);
  assert.match(win.document.getElementById('searchWishlistBtn').textContent,
               /add 1 to wishlist/);

  win.toggleSearchPick(1);   // m2, not a duplicate
  assert.match(win.document.getElementById('searchWishlistBtn').textContent,
               /add 2 to wishlist/);
});

test('a duplicate pick does not count toward the wishlist button', async () => {
  const { win } = await boot();
  await searched(win);

  win.toggleSearchPick(2);   // m3, already in the collection
  assert.strictEqual(win.document.getElementById('searchWishlistBtn').disabled, true);
  assert.match(win.document.getElementById('searchWishlistBtn').textContent,
               /add to wishlist/);

  win.toggleSearchPick(0);   // m1, not a duplicate, added alongside it
  assert.strictEqual(win.document.getElementById('searchWishlistBtn').disabled, false);
  assert.match(win.document.getElementById('searchWishlistBtn').textContent,
               /add 1 to wishlist/);
});

test('adding picked records to the wishlist creates them without opening the form', async () => {
  const { win, read } = await boot();
  await searched(win);
  win.toggleSearchPick(0);   // Força bruta, 1970
  win.toggleSearchPick(1);   // Negro é lindo, 1971

  const posted = [];
  win.fetch = async (url, opts) => {
    if (url === '/api/search/genres') {
      return { ok: true, json: async () => ({ genres: ['Samba', 'Samba'] }) };
    }
    assert.strictEqual(url, '/api/records');
    const body = JSON.parse(opts.body);
    posted.push(body);
    return { ok: true, json: async () => ({ id: 900 + posted.length, ...body }) };
  };

  await win.addPickedToWishlist();

  assert.strictEqual(posted.length, 2);
  assert.ok(posted.every(b => b.have_it === false), 'a wishlist entry must not read as owned');
  assert.deepStrictEqual(posted.map(b => b.album_name), ['Força bruta', 'Negro é lindo']);
  assert.ok(posted.every(b => b.genre === 'Samba'));

  assert.ok(win.document.getElementById('scanOverlay').classList.contains('hidden'));
  // No queue was ever started: unlike addPickedRecords, this never routes a
  // pick through the per-record form.
  assert.strictEqual(read('addQueue'), null);
  assert.strictEqual(win.document.getElementById('fAlbum').value, '',
    'a wishlist bulk-add must never populate the open add form');
});

test('adding to the wishlist skips picks already in the collection', async () => {
  const { win } = await boot();
  await searched(win);
  win.toggleSearchPick(0);   // fresh
  win.toggleSearchPick(2);   // duplicate

  const posted = [];
  win.fetch = async (url, opts) => {
    if (url === '/api/search/genres') return { ok: true, json: async () => ({ genres: ['Rock'] }) };
    posted.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({ id: 901, ...JSON.parse(opts.body) }) };
  };

  await win.addPickedToWishlist();

  assert.strictEqual(posted.length, 1, 'the duplicate must not become a second wishlist row');
  assert.strictEqual(posted[0].album_name, 'Força bruta');
});

test('the queue strip marks what is done, current and waiting', async () => {
  const { win } = await boot();
  await queued(win);
  const chips = win.document.querySelectorAll('#queueStrip .qchip');
  assert.strictEqual(chips.length, 2);
  assert.ok(chips[0].classList.contains('current'));
  assert.ok(chips[1].classList.contains('pending'));
});

// ── notes only the owner can read ───────────────────────────────────────────

/* The server strips private notes from /api/records for a visitor, so these
 * tests are about the other half: composing one, seeing which is which, and —
 * the dangerous one — never writing back a note list the page was never sent.
 */

/* Unlocking mid-session is the data-loss case. The page loaded as a visitor
 * holds notes with the private ones already stripped out; if editing a record
 * now PUT that list, the notes it never received would be deleted. */
test('unlocking reloads the collection, so an edit cannot save over notes it never saw', async () => {
  const { win, doc } = await boot();
  let reloads = 0;
  const realFetch = win.fetch;
  win.fetch = async (url, opts) => {
    if (String(url).includes('/api/records') && (!opts || !opts.method || opts.method === 'GET')) reloads++;
    return realFetch(url, opts);
  };
  $(doc, '#pwInput').value = 'whatever';
  await win.doLogin();
  assert.strictEqual(reloads, 1, 'the collection was not reloaded after unlocking');
});

test('locking reloads too, so the private notes leave the page with you', async () => {
  const { win } = await boot();
  let reloads = 0;
  const realFetch = win.fetch;
  win.fetch = async (url, opts) => {
    if (String(url).includes('/api/records') && (!opts || !opts.method || opts.method === 'GET')) reloads++;
    return realFetch(url, opts);
  };
  await win.doLogout();
  assert.strictEqual(reloads, 1, 'private notes stayed in memory after locking');
});

test('a note added with the lock on is private', async () => {
  const { win, doc, read } = await boot();
  win.openAdd();
  $(doc, '#fNoteText').value = 'paid far too much for this';
  $(doc, '#fNotePrivate').checked = true;
  await win.addNote();
  assert.strictEqual(read('formNotes')[0].private, true);
});

/* Not `private: false` — no key at all. Every note ever written is public, and
 * the absent flag is what makes them stay that way. */
test('a note added with the lock off carries no flag at all', async () => {
  const { win, doc, read } = await boot();
  win.openAdd();
  $(doc, '#fNoteText').value = 'first pressing, Brazilian';
  await win.addNote();
  assert.ok(!('private' in read('formNotes')[0]), 'a public note was flagged');
});

/* Sticky on purpose. Resetting the lock after each note would publish the
 * second of two private notes, which is the failure that cannot be undone. */
test('the lock stays on for the next note', async () => {
  const { win, doc } = await boot();
  win.openAdd();
  $(doc, '#fNoteText').value = 'one';
  $(doc, '#fNotePrivate').checked = true;
  await win.addNote();
  assert.strictEqual($(doc, '#fNotePrivate').checked, true, 'the lock reset itself');
});

test('a fresh form starts public', async () => {
  const { win, doc } = await boot();
  win.openAdd();
  $(doc, '#fNotePrivate').checked = true;
  win.closeForm(true);
  win.openAdd();
  assert.strictEqual($(doc, '#fNotePrivate').checked, false, 'the last form decided this one');
});

test('a note already in the list can be flipped either way', async () => {
  const { win, doc, read } = await boot();
  win.openAdd();
  $(doc, '#fNoteText').value = 'a thought';
  await win.addNote();
  win.toggleNotePrivate(0);
  assert.strictEqual(read('formNotes')[0].private, true);
  win.toggleNotePrivate(0);
  assert.ok(!('private' in read('formNotes')[0]), 'flipping back left the flag behind');
});

test('the form marks which notes a visitor cannot read', async () => {
  const { win, doc } = await boot();
  win.openAdd();
  $(doc, '#fNoteText').value = 'public one';
  await win.addNote();
  $(doc, '#fNoteText').value = 'private one';
  $(doc, '#fNotePrivate').checked = true;
  await win.addNote();
  assert.strictEqual(count(doc, '#fNotesList .note-entry.private'), 1);
});

test('the drawer marks a private note in the history', async () => {
  const { win, doc, read } = await boot();
  const r = read('records').find(x => x.have_it);
  r.notes = JSON.stringify([
    { date: '2026-08-09', text: 'seam split' },
    { date: '2026-08-10', text: 'paid too much', private: true },
  ]);
  win.openDetail(r.id);
  assert.strictEqual(count(doc, '#ddInfo .dm-hist-entry.note.private'), 1,
    'a private note looks exactly like a public one in the drawer');
});

/* The round trip that matters: serializeNotes rebuilds the column from
 * formNotes, and a flag it dropped would quietly publish the note. */
test('saving an edited record keeps the private flag on the note', async () => {
  const { win, doc, read } = await boot();
  const r = read('records').find(x => x.have_it);
  r.notes = JSON.stringify([{ date: '2026-08-10', text: 'paid too much', private: true }]);
  win.openEdit(r.id);
  let sent = null;
  const realFetch = win.fetch;
  win.fetch = async (url, opts) => {
    if (opts && opts.method === 'PUT') sent = JSON.parse(opts.body);
    return realFetch(url, opts);
  };
  await win.submitForm();
  assert.ok(sent, 'nothing was sent');
  assert.deepStrictEqual(JSON.parse(sent.notes),
    [{ date: '2026-08-10', text: 'paid too much', private: true }]);
});

// ── editing a note already written ──────────────────────────────────────────

/* Until this existed a note could only be deleted and written again, which
 * lost the day it was written on and any photo hanging off it. The rules the
 * add row obeys hold here too — a note still needs a day and either words or
 * a photo — and nothing reaches formNotes until save is pressed. */

const NOTE_ID_A = 'a'.repeat(32);

// A record carrying exactly the notes a test needs, opened in the form.
function openNoted(win, read, notes) {
  const r = read('records').find(x => x.have_it);
  r.notes = JSON.stringify(notes);
  win.openEdit(r.id);
  return r;
}

const pencils = doc => [...doc.querySelectorAll('#fNotesList .note-edit-btn')];
const editRow = doc => $(doc, '#noteEditRow');

test('the words of a note already written can be changed', async () => {
  const { win, doc, read } = await boot();
  openNoted(win, read, [{ date: '2026-08-10', text: 'clicky side B' }]);
  press(win, pencils(doc)[0]);
  $(doc, '#noteEditRow .ne-text').value = 'clicky side B — cleaned, it is gone';
  await win.saveNoteEdit();
  assert.strictEqual(read('formNotes')[0].text, 'clicky side B — cleaned, it is gone');
  assert.strictEqual(editRow(doc), null, 'the row stayed open after saving');
});

test('a note can be restamped with the day it really happened', async () => {
  const { win, doc, read } = await boot();
  openNoted(win, read, [{ date: '2026-08-10', text: 'seam split' }]);
  press(win, pencils(doc)[0]);
  $(doc, '#noteEditRow .ne-date').value = '2026-07-04';
  $(doc, '#noteEditRow .ne-time').value = '21:30';
  await win.saveNoteEdit();
  assert.strictEqual(read('formNotes')[0].date, '2026-07-04T21:30:00');
});

/* The draft is a copy, and cancel is the whole reason it is one. */
test('cancelling an edit leaves the note as it was', async () => {
  const { win, doc, read } = await boot();
  openNoted(win, read, [{ date: '2026-08-10', text: 'seam split' }]);
  press(win, pencils(doc)[0]);
  $(doc, '#noteEditRow .ne-text').value = 'nonsense typed by accident';
  win.cancelNoteEdit();
  assert.strictEqual(read('formNotes')[0].text, 'seam split');
  assert.strictEqual(editRow(doc), null, 'the row stayed open after cancelling');
});

/* Emptying a note is not how a note is deleted — the trash button beside it
 * is, and it asks nothing. A save that quietly dropped the note instead would
 * make a mistyped edit indistinguishable from a deliberate delete. */
test('a note cannot be emptied out by editing it', async () => {
  const { win, doc, read } = await boot();
  openNoted(win, read, [{ date: '2026-08-10', text: 'seam split' }]);
  press(win, pencils(doc)[0]);
  $(doc, '#noteEditRow .ne-text').value = '   ';
  await win.saveNoteEdit();
  assert.strictEqual(read('formNotes')[0].text, 'seam split', 'the note was emptied');
  assert.ok(editRow(doc), 'the refused save closed the row anyway');
});

test('a note stripped of its day is refused too', async () => {
  const { win, doc, read } = await boot();
  openNoted(win, read, [{ date: '2026-08-10', text: 'seam split' }]);
  press(win, pencils(doc)[0]);
  $(doc, '#noteEditRow .ne-date').value = '';
  await win.saveNoteEdit();
  assert.strictEqual(read('formNotes')[0].date, '2026-08-10', 'the note lost its day');
  assert.ok(editRow(doc), 'the refused save closed the row anyway');
});

/* No key at all, exactly as toggleNotePrivate leaves it — _public_notes reads
 * an absent key as public, and a `private: false` left behind would be a note
 * that looks published but was never written that way. */
test('editing can publish a private note', async () => {
  const { win, doc, read } = await boot();
  openNoted(win, read, [{ date: '2026-08-10', text: 'paid too much', private: true }]);
  press(win, pencils(doc)[0]);
  $(doc, '#noteEditRow .ne-private').checked = false;
  await win.saveNoteEdit();
  assert.ok(!('private' in read('formNotes')[0]), 'the published note kept a flag');
});

test('editing can hide a note a visitor can currently read', async () => {
  const { win, doc, read } = await boot();
  openNoted(win, read, [{ date: '2026-08-10', text: 'paid too much' }]);
  press(win, pencils(doc)[0]);
  $(doc, '#noteEditRow .ne-private').checked = true;
  await win.saveNoteEdit();
  assert.strictEqual(read('formNotes')[0].private, true);
});

/* A photo picked while a note is open belongs to THAT note, not to the add row
 * above it — which is where every note photo used to go. */
test('a photo taken while editing lands on the note being edited', async () => {
  const { win, doc, read } = await boot();
  openNoted(win, read, [{ date: '2026-08-10', text: 'seam split' }]);
  const realFetch = win.fetch;
  win.fetch = async (url, opts) => String(url).endsWith('/api/note-images')
    ? { ok: true, status: 200, json: async () => ({ id: NOTE_ID_A }) }
    : realFetch(url, opts);
  press(win, pencils(doc)[0]);
  await win.addNoteImage('data:image/png;base64,x', read('editingDraft'));
  await win.saveNoteEdit();
  assert.deepStrictEqual([...read('formNotes')[0].images], [NOTE_ID_A]);
  assert.deepStrictEqual([...read('formNoteImages')], [], 'it went to the add row as well');
});

/* The photo arriving repaints the list, which rewrites the row being typed
 * into. Whatever is in the box has to go back into the draft first. */
test('words typed while a photo uploads are not lost when it arrives', async () => {
  const { win, doc, read } = await boot();
  openNoted(win, read, [{ date: '2026-08-10', text: 'seam split' }]);
  const realFetch = win.fetch;
  win.fetch = async (url, opts) => String(url).endsWith('/api/note-images')
    ? { ok: true, status: 200, json: async () => ({ id: NOTE_ID_A }) }
    : realFetch(url, opts);
  press(win, pencils(doc)[0]);
  $(doc, '#noteEditRow .ne-text').value = 'typed while the photo was uploading';
  await win.addNoteImage('data:image/png;base64,x', read('editingDraft'));
  assert.strictEqual($(doc, '#noteEditRow .ne-text').value,
                     'typed while the photo was uploading');
});

/* Opening the second note reads the FIRST one's inputs — still on screen at
 * that moment — unless the sync can tell the row no longer belongs to the
 * draft in hand. Without that check the second note silently becomes a copy
 * of what was typed into the first. */
test('opening a second note for editing does not take the first one s words', async () => {
  const { win, doc, read } = await boot();
  openNoted(win, read, [{ date: '2026-08-10', text: 'first note' },
                         { date: '2026-08-11', text: 'second note' }]);
  press(win, pencils(doc)[0]);
  $(doc, '#noteEditRow .ne-text').value = 'changed my mind';
  // By its words, not its place: the note open for editing shows no pencil, so
  // positions shift the moment the first one is opened.
  press(win, [...doc.querySelectorAll('#fNotesList .note-entry')]
    .find(e => /second note/.test(e.textContent))
    .querySelector('.note-edit-btn'));   // confirm() is stubbed to yes: drop the first
  assert.strictEqual($(doc, '#noteEditRow .ne-text').value, 'second note');
  await win.saveNoteEdit();
  assert.deepStrictEqual([...read('formNotes')].map(n => n.text), ['first note', 'second note']);
});

test('deleting the note being edited closes the edit with it', async () => {
  const { win, doc, read } = await boot();
  openNoted(win, read, [{ date: '2026-08-10', text: 'seam split' }]);
  press(win, pencils(doc)[0]);
  win.deleteNote(0);
  assert.strictEqual(editRow(doc), null, 'the row outlived the note');
  assert.strictEqual(read('editingDraft'), null, 'the draft outlived the note');
});

/* A note links to a shop, a Discogs page, a review. Followed in this tab it
 * navigates the whole collection away and the app boots again from scratch. */
test('a link in a note opens in a new tab', async () => {
  const { win, doc, read } = await boot();
  const r = read('records').find(x => x.have_it);
  r.notes = JSON.stringify([{ date: '2026-08-10', text: 'found it at [the shop](https://example.com)' }]);
  win.openDetail(r.id);
  const link = $(doc, '#ddInfo .dm-hist-entry.note a');
  assert.ok(link, 'the note rendered no link at all');
  assert.strictEqual(link.getAttribute('target'), '_blank');
  assert.match(link.getAttribute('rel') || '', /noopener/);
});

test('a link to another record in a note stays in this tab', async () => {
  const { win, doc, read } = await boot();
  const r = read('records').find(x => x.have_it);
  r.notes = JSON.stringify([{ date: '2026-08-10', text: '[that one](' + win.location.pathname + '#record=2)' }]);
  win.openDetail(r.id);
  const link = $(doc, '#ddInfo .dm-hist-entry.note a');
  assert.ok(link, 'the note rendered no link at all');
  assert.strictEqual(link.getAttribute('target'), null);
});

// ── linking a record into a note from the markdown modal ───────────────────
// Copying a record's own deep link off the address bar and pasting it back
// into a note it was found on is the whole reason this picker exists —
// searched here by artist/album, straight from `records`, no round trip.

test('linking a record from the markdown modal inserts its deep link', async () => {
  const { win, doc, read } = await boot();
  openNoted(win, read, [{ date: '2026-08-10', text: 'found this one' }]);
  press(win, pencils(doc)[0]);
  press(win, $(doc, '#noteEditRow .note-md-expand'));
  assert.ok(!$(doc, '#noteMdOverlay').classList.contains('hidden'), 'the markdown modal did not open');
  assert.ok($(doc, '#noteLinkPicker').classList.contains('hidden'), 'the picker started open');

  press(win, $(doc, "button[title='link a record']"));
  assert.ok(!$(doc, '#noteLinkPicker').classList.contains('hidden'), 'the picker did not open');

  const box = $(doc, '#noteLinkQuery');
  box.value = 'Album 3';
  box.dispatchEvent(new win.Event('input', { bubbles: true }));

  const rows = [...doc.querySelectorAll('.note-link-row')];
  assert.strictEqual(rows.length, 1, 'expected exactly one match for "Album 3"');
  press(win, rows[0]);

  assert.ok($(doc, '#noteLinkPicker').classList.contains('hidden'), 'the picker stayed open after picking a record');
  const mdText = $(doc, '#noteMdText').value;
  assert.match(mdText, /^found this one \[Artist 3 – Album 3\]\([^)]*#rec=3\)$/,
    'expected the link appended after the note s existing text, space-separated');
  assert.strictEqual($(doc, '#noteEditRow .ne-text').value, mdText, 'the edit row was not synced live');
});

test('linking into an empty note starts the link with no leading space', async () => {
  const { win, doc } = await boot();
  win.openNoteMdModal(doc.createElement('textarea'));
  press(win, $(doc, "button[title='link a record']"));
  const box = $(doc, '#noteLinkQuery');
  box.value = 'Album 3';
  box.dispatchEvent(new win.Event('input', { bubbles: true }));
  press(win, $(doc, '.note-link-row'));
  assert.match($(doc, '#noteMdText').value, /^\[Artist 3 – Album 3\]/);
});

test('an empty search hints, and a search with no match says so', async () => {
  const { win, doc } = await boot();
  win.openNoteMdModal(doc.createElement('textarea'));
  press(win, $(doc, "button[title='link a record']"));
  assert.match($(doc, '#noteLinkResults').textContent, /type to search/);

  const box = $(doc, '#noteLinkQuery');
  box.value = 'no record is named this';
  box.dispatchEvent(new win.Event('input', { bubbles: true }));
  assert.match($(doc, '#noteLinkResults').textContent, /no records found/);
  assert.strictEqual(count(doc, '.note-link-row'), 0);
});

test('Escape closes the record picker first, and the modal on the next press', async () => {
  const { win, doc } = await boot();
  win.openNoteMdModal(doc.createElement('textarea'));
  press(win, $(doc, "button[title='link a record']"));
  assert.ok(!$(doc, '#noteLinkPicker').classList.contains('hidden'));

  doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.ok($(doc, '#noteLinkPicker').classList.contains('hidden'), 'Escape did not close the picker');
  assert.ok(!$(doc, '#noteMdOverlay').classList.contains('hidden'), 'Escape closed the modal on the same press');

  doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.ok($(doc, '#noteMdOverlay').classList.contains('hidden'), 'Escape did not close the modal on the next press');
});

/* Export, import, backups and places live on the admin page now, and the only
 * door to it is the ⋯ menu's admin item — so that item is what must hide from
 * a visitor (export navigates, and would land them on a bare 401 page). */
test('the admin item is offered only in edit mode', async () => {
  const { win, doc } = await boot();
  win.setAuthed(false);
  assert.strictEqual($(doc, '#adminBtn').style.display, 'none',
    'a visitor is offered an admin page that will refuse them');
  win.setAuthed(true);
  assert.notStrictEqual($(doc, '#adminBtn').style.display, 'none');
});

// ── walking a record's photos from the lightbox ─────────────────────────────

/* Note photo ids are 32 lowercase hex characters and nothing else gets served,
 * so the fakes have to look the part. One repeated character per photo keeps
 * which-one-is-open readable in a failure message. */
const shotId = ch => ch.repeat(32);

/* A record carrying five photos across three notes. The drawer draws them
 * oldest note first, photos in the order the note holds them — so the walk is
 * a, b, c, d, e, and two of its four steps cross a note boundary.
 * Built here rather than in the fixture so the sibling tests' counts stand. */
function withPhotos(read, notes) {
  const r = read('records').find(x => x.have_it);
  r.notes = JSON.stringify(notes || [
    { date: '2026-03-12', text: 'sleeve', images: [shotId('a'), shotId('b')] },
    { date: '2026-04-03', text: 'label', images: [shotId('c')] },
    { date: '2026-06-20', text: 'inner', images: [shotId('d'), shotId('e')] },
  ]);
  return r;
}

// The desktop pane, for the reason litKeys gives: #dmInfo holds the same
// history and would double every photo.
const shotThumbs = doc => [...doc.querySelectorAll('#ddInfo .note-shot')];

/* The photos hang off the record's history, which the drawer stacks under the
 * tracklist. Opening the record renders all three blocks, so the thumbnails
 * are on the page without a tab being asked for — only scrolled past. */
function openPhotoRun(win, id) {
  win.openDetail(id);
}
const openShotId = doc =>
  ($(doc, '#shotImage').getAttribute('src') || '').split('/').pop();
const armed = (doc, sel) => !$(doc, sel).disabled;

test('a photo opened mid-run can go both ways', async () => {
  const { win, doc, read } = await boot();
  const r = withPhotos(read);
  openPhotoRun(win, r.id);
  press(win, shotThumbs(doc)[2]);
  assert.strictEqual(openShotId(doc), shotId('c'), 'the wrong photo opened');
  assert.ok(armed(doc, '#shotPrevBtn'), 'no way back from the middle of the run');
  assert.ok(armed(doc, '#shotNextBtn'), 'no way on from the middle of the run');
});

test('the first photo of a record cannot go back', async () => {
  const { win, doc, read } = await boot();
  const r = withPhotos(read);
  openPhotoRun(win, r.id);
  press(win, shotThumbs(doc)[0]);
  assert.ok(!armed(doc, '#shotPrevBtn'), 'offered a photo before the first');
  assert.ok(armed(doc, '#shotNextBtn'));
});

test('the last photo of a record cannot go forward', async () => {
  const { win, doc, read } = await boot();
  const r = withPhotos(read);
  openPhotoRun(win, r.id);
  press(win, shotThumbs(doc)[4]);
  assert.ok(armed(doc, '#shotPrevBtn'));
  assert.ok(!armed(doc, '#shotNextBtn'), 'offered a photo after the last');
});

/* The walk is the record's, not the note's: a note's last photo steps into the
 * next note rather than stopping. */
test('stepping on from a note s last photo reaches the next note s first', async () => {
  const { win, doc, read } = await boot();
  const r = withPhotos(read);
  openPhotoRun(win, r.id);
  press(win, shotThumbs(doc)[1]);            // 'b', last of the March note
  press(win, $(doc, '#shotNextBtn'));
  assert.strictEqual(openShotId(doc), shotId('c'), 'the walk stopped at the note edge');
});

test('stepping back from a note s first photo reaches the previous note s last', async () => {
  const { win, doc, read } = await boot();
  const r = withPhotos(read);
  openPhotoRun(win, r.id);
  press(win, shotThumbs(doc)[3]);            // 'd', first of the June note
  press(win, $(doc, '#shotPrevBtn'));
  assert.strictEqual(openShotId(doc), shotId('c'));
});

test('a record holding one photo offers neither direction', async () => {
  const { win, doc, read } = await boot();
  const r = withPhotos(read, [{ date: '2026-03-12', text: 'sleeve', images: [shotId('a')] }]);
  openPhotoRun(win, r.id);
  press(win, shotThumbs(doc)[0]);
  assert.ok(!armed(doc, '#shotPrevBtn'));
  assert.ok(!armed(doc, '#shotNextBtn'));
});

/* The arrows are inside an overlay that closes on any click through it — so
 * pressing one must not also shut the photo it just changed. */
test('pressing an arrow does not close the photo', async () => {
  const { win, doc, read } = await boot();
  const r = withPhotos(read);
  openPhotoRun(win, r.id);
  press(win, shotThumbs(doc)[0]);
  press(win, $(doc, '#shotNextBtn'));
  assert.ok(!$(doc, '#shotOverlay').classList.contains('hidden'),
    'the arrow navigated and closed in one press');
});

/* While a photo is open the keys are its own: the record drawer behind it
 * used to take the arrows and walk the collection instead. */
test('the arrow keys move between photos, not between records', async () => {
  const { win, doc, read } = await boot();
  const r = withPhotos(read);
  openPhotoRun(win, r.id);
  const atRecord = read('dmIdx');
  press(win, shotThumbs(doc)[0]);
  doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  assert.strictEqual(openShotId(doc), shotId('b'));
  assert.strictEqual(read('dmIdx'), atRecord, 'the drawer changed record behind the photo');
  doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
  assert.strictEqual(openShotId(doc), shotId('a'));
  assert.strictEqual(read('dmIdx'), atRecord);
});

test('escape closes the photo and leaves the record open', async () => {
  const { win, doc, read } = await boot();
  const r = withPhotos(read);
  openPhotoRun(win, r.id);
  press(win, shotThumbs(doc)[0]);
  doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.ok($(doc, '#shotOverlay').classList.contains('hidden'), 'the photo stayed open');
  assert.ok(!$(doc, '#detailOverlay').classList.contains('hidden'),
    'escaping the photo threw the record away too');
});


// ── the words that belong to the photo ──────────────────────────────────────

/* The caption is the note's, and the walk crosses notes — so it has to be
 * read per photo rather than once per open. marked is stubbed to the identity
 * in boot(), so the rendered caption is the raw text. */
const shotWords = doc => $(doc, '#shotNote').textContent.trim();
const shotWordsShown = doc => !$(doc, '#shotNote').classList.contains('hidden');

test('a photo opens with the words of the note holding it', async () => {
  const { win, doc, read } = await boot();
  const r = withPhotos(read);
  openPhotoRun(win, r.id);
  press(win, shotThumbs(doc)[0]);
  assert.ok(shotWordsShown(doc), 'the note said something and none of it is shown');
  assert.strictEqual(shotWords(doc), 'sleeve');
});

/* The one the walk makes easy to get wrong: step past the end of a note and
 * the picture changes, so the words have to change with it. */
test('stepping into the next note brings that note s words', async () => {
  const { win, doc, read } = await boot();
  const r = withPhotos(read);
  openPhotoRun(win, r.id);
  press(win, shotThumbs(doc)[1]);            // 'b', last of the March note
  assert.strictEqual(shotWords(doc), 'sleeve');
  press(win, $(doc, '#shotNextBtn'));        // 'c', the April note
  assert.strictEqual(shotWords(doc), 'label', 'the words stayed on the old note');
});

test('stepping back brings the previous note s words', async () => {
  const { win, doc, read } = await boot();
  const r = withPhotos(read);
  openPhotoRun(win, r.id);
  press(win, shotThumbs(doc)[3]);            // 'd', first of the June note
  assert.strictEqual(shotWords(doc), 'inner');
  press(win, $(doc, '#shotPrevBtn'));        // 'c', the April note
  assert.strictEqual(shotWords(doc), 'label');
});

/* A note can be a photo and nothing else. There is no caption to show, and an
 * empty one would sit under the picture as an unexplained gap. */
test('a photo on a wordless note shows no caption at all', async () => {
  const { win, doc, read } = await boot();
  const r = withPhotos(read, [{ date: '2026-03-12', text: '', images: [shotId('a')] }]);
  openPhotoRun(win, r.id);
  press(win, shotThumbs(doc)[0]);
  assert.ok(!shotWordsShown(doc), 'a wordless note left an empty caption under the photo');
});

/* The lightbox is one element reused by every photo: words left behind would
 * caption the next picture opened. */
test('closing the photo takes its words with it', async () => {
  const { win, doc, read } = await boot();
  const r = withPhotos(read);
  openPhotoRun(win, r.id);
  press(win, shotThumbs(doc)[0]);
  win.closeShot();
  assert.strictEqual(shotWords(doc), '', 'the words outlived the photo');
});

// ── crediting each song on a compilation ────────────────────────────────────
// A compilation's artist column already lists every performer. What was
// missing was saying WHICH of them plays WHICH song, so the picker is offered
// only where there is a choice to make — a single-artist record answers the
// question by existing.

const COMP_ARTISTS = 'Edu Lobo; Gal Costa';
const COMP_TRACKS = JSON.stringify([
  { side: 'A', title: 'Ponteio', artist: 'Edu Lobo' },
  { side: 'A', title: 'Aquarela do Brasil' },
]);

/* A compilation open on the tracklist step of the form. */
function openComp(win, read, over) {
  const r = read('records').find(x => x.have_it);
  Object.assign(r, { artist: COMP_ARTISTS, tracks: COMP_TRACKS, disc_count: 1 }, over || {});
  win.openEdit(r.id);
  win.setFormStep(4);
  return r;
}

const pickers = doc => [...doc.querySelectorAll('#fTracksSides .track-row .tartist')];
const optionsOf = sel => [...sel.options].map(o => o.value);

test('a compilation offers an artist picker on every song', async () => {
  const { win, doc, read } = await boot();
  openComp(win, read);
  assert.strictEqual(pickers(doc).length, 2, 'not one picker per song');
  assert.deepStrictEqual(optionsOf(pickers(doc)[0]), ['', 'Edu Lobo', 'Gal Costa'],
    'the picker must offer exactly the record\'s own artists, plus unassigned');
});

test('a record with one artist gets no picker, there is nothing to choose', async () => {
  const { win, doc, read } = await boot();
  openComp(win, read, { artist: 'Edu Lobo' });
  assert.deepStrictEqual(pickers(doc), []);
});

test('the picker opens on the artist the song is already credited to', async () => {
  const { win, doc, read } = await boot();
  openComp(win, read);
  assert.strictEqual(pickers(doc)[0].value, 'Edu Lobo');
  assert.strictEqual(pickers(doc)[1].value, '', 'an uncredited song must start blank');
});

test('picking an artist credits the song, and blank uncredits it', async () => {
  const { win, read } = await boot();
  openComp(win, read);
  win.updateTrackArtist(1, 'Gal Costa');
  assert.strictEqual(read('formTracks')[1].artist, 'Gal Costa');
  win.updateTrackArtist(1, '');
  assert.strictEqual('artist' in read('formTracks')[1], false,
    'clearing must drop the key, not store an empty name');
});

test('renaming an artist follows every song credited to them', async () => {
  const { win, read } = await boot();
  openComp(win, read);
  win.updateArtistRow(0, 'Edu Lobo & Marilia Medalha');
  assert.strictEqual(read('formTracks')[0].artist, 'Edu Lobo & Marilia Medalha');
  assert.strictEqual(read('formArtists')[0], 'Edu Lobo & Marilia Medalha');
});

test('removing an artist with songs is refused, and says how many', async () => {
  const { win, read } = await boot();
  openComp(win, read);
  win.updateTrackArtist(1, 'Edu Lobo');       // now both songs are his
  win.deleteArtistRow(0);
  assert.deepStrictEqual([...read('formArtists')], ['Edu Lobo', 'Gal Costa'],
    'the artist was removed even though songs still credit them');
  assert.strictEqual(read('formTracks')[0].artist, 'Edu Lobo');
});

test('clearing an artist name is refused the same way removing them is', async () => {
  const { win, read } = await boot();
  openComp(win, read);
  win.updateArtistRow(0, '   ');
  assert.strictEqual(read('formArtists')[0], 'Edu Lobo', 'the name was blanked out');
  assert.strictEqual(read('formTracks')[0].artist, 'Edu Lobo');
});

test('an artist nobody is credited to is removed without a fuss', async () => {
  const { win, read } = await boot();
  openComp(win, read);
  win.deleteArtistRow(1);                      // Gal Costa has no songs
  assert.deepStrictEqual([...read('formArtists')], ['Edu Lobo']);
});

test('a credit whose artist is no longer listed stays pickable, not silently lost', async () => {
  const { win, doc, read } = await boot();
  openComp(win, read, {
    artist: 'Edu Lobo; Gal Costa',
    tracks: JSON.stringify([{ side: 'A', title: 'Ponteio', artist: 'Marilia Medalha' }]),
  });
  assert.strictEqual(pickers(doc)[0].value, 'Marilia Medalha');
  assert.ok(optionsOf(pickers(doc)[0]).includes('Marilia Medalha'),
    'a stored credit must survive a render even when it left the artist list');
});

test('saving sends the credits', async () => {
  const { win, read } = await boot();
  const r = openComp(win, read);
  win.updateTrackArtist(1, 'Gal Costa');
  let sent = null;
  const realFetch = win.fetch;
  win.fetch = async (url, opts) => {
    if (opts && opts.method === 'PUT') sent = JSON.parse(opts.body);
    return realFetch(url, opts);
  };
  await win.submitForm();
  assert.ok(sent, 'nothing was sent');
  assert.deepStrictEqual(JSON.parse(sent.tracks).map(t => t.artist),
    ['Edu Lobo', 'Gal Costa']);
  assert.ok(r);
});

test('the tracks tab names who played each song', async () => {
  const { win, doc, read } = await boot();
  const r = read('records').find(x => x.have_it);
  Object.assign(r, { artist: COMP_ARTISTS, tracks: COMP_TRACKS });
  win.openDetail(r.id);
  // The drawer renders the tracklist in more than one place — once per pane,
  // desktop and phone — so this asks what each ROW says, not how many there are.
  const rows = [...doc.querySelectorAll('#detailBody .tl-row')];
  const rowsFor = re => rows.filter(el => re.test(el.textContent));
  assert.ok(rowsFor(/Ponteio/).length, 'no tracklist rendered');
  rowsFor(/Ponteio/).forEach(el => assert.match(el.textContent, /Edu Lobo/));
  rowsFor(/Aquarela/).forEach(el =>
    assert.ok(!/Edu Lobo|Gal Costa/.test(el.textContent),
      'an uncredited song must not borrow the record\'s artists'));
});

// ── a sleeve reads with capitals wherever it came from ─────────────────────
// The tracklists already in the column were written before the song field
// capitalised anything, and a scan or an import never passed that field at
// all. parseTracks raises them on the way out, so what the tab shows and what
// the form offers to edit are the same words.

const SENTENCE_TRACKS = JSON.stringify([
  { side: 'A', title: 'down bad' },
  { side: 'A', title: 'the tortured poets department' },
  { side: 'B', title: 'so long, London' },
  { side: 'B', title: 'guilty as sin?' },
]);

test('a tracklist stored in sentence case is shown with capitals', async () => {
  const { win, doc, read } = await boot();
  const r = read('records').find(x => x.have_it);
  Object.assign(r, { tracks: SENTENCE_TRACKS, disc_count: 1 });
  win.openDetail(r.id);
  const text = doc.querySelector('#detailBody').textContent;
  ['Down Bad', 'The Tortured Poets Department', 'So Long, London', 'Guilty As Sin?']
    .forEach(title => assert.ok(text.includes(title), `the tracklist still reads "${title}" flat`));
  assert.ok(!text.includes('down bad'), 'a stored lower-case title reached the drawer');
});

test('the edit form shows the capitals, so the next save keeps them', async () => {
  const { win, doc, read } = await boot();
  const r = read('records').find(x => x.have_it);
  Object.assign(r, { tracks: SENTENCE_TRACKS, disc_count: 1 });
  win.openEdit(r.id);
  win.setFormStep(4);
  const titles = [...doc.querySelectorAll('#fTracksSides .track-row input')].map(el => el.value);
  assert.deepStrictEqual(titles, ['Down Bad', 'The Tortured Poets Department',
                                  'So Long, London', 'Guilty As Sin?']);
});

test('artists typed on step one light the pickers on the tracklist step', async () => {
  // Every route to the tracklist step has to arrive with a current artist
  // list: the pickers ARE that list, and one built before the artists were
  // typed offers nothing to choose.
  const { win, doc } = await boot();
  win.openAdd();
  win.addTrack('A');            // the tracklist is built while there are no artists
  $(doc, '#fArtist').value = 'Edu Lobo; Gal Costa';
  win.setFormStep(4);           // ...and only now do they exist
  assert.deepStrictEqual(optionsOf(pickers(doc)[0]), ['', 'Edu Lobo', 'Gal Costa']);
});

test('the tracklist step stays clean when nothing on it was touched', async () => {
  const { win, read } = await boot();
  openComp(win, read);
  assert.strictEqual(win.formIsDirty(), false,
    'walking to the tracklist step counts as an edit');
});

// ── a like in the timeline says which side it is on ─────────────────────────
// The Tracks tab groups by side already; the timeline used to list a bare song
// title, so four likes in one sitting read as four unplaced facts.

/* A record whose likes land on one Sunday: two on side A, one on side C. */
function likedRecord(read, over) {
  const r = read('records').find(x => x.have_it);
  Object.assign(r, {
    disc_count: 2,
    tracks: JSON.stringify([
      { side: 'A', title: 'Hey Jude',  liked_at: '2026-08-09T19:42:11' },
      { side: 'A', title: 'Let It Be', liked_at: '2026-08-09T19:44:02' },
      { side: 'A', title: 'Yesterday' },
      { side: 'C', title: 'Something', liked_at: '2026-08-09T19:58:40' },
    ]),
  }, over || {});
  return r;
}

const likeEntries = doc => [...doc.querySelectorAll('#ddInfo .dm-hist-entry.liked')];

test('songs liked on one day and side are one entry, not one each', async () => {
  const { win, doc, read } = await boot();
  const r = likedRecord(read);
  win.openDetail(r.id);
  const likes = likeEntries(doc);
  assert.strictEqual(likes.length, 2, 'side A did not collapse into one entry');
  assert.match(likes[0].textContent, /Hey Jude/);
  assert.match(likes[0].textContent, /Let It Be/);
  assert.ok(!/Yesterday/.test(likes[0].textContent),
    'a song nobody liked reached the timeline');
  assert.match(likes[1].textContent, /Something/,
    'the other side must stay its own entry');
});

test('a like on a double names the disc as well as the side', async () => {
  const { win, doc, read } = await boot();
  const r = likedRecord(read);
  win.openDetail(r.id);
  const likes = likeEntries(doc);
  assert.match(likes[0].textContent, /Disc 1 · Side A/);
  assert.match(likes[1].textContent, /Disc 2 · Side C/,
    'side C is on the second disc, and the letter alone says so to nobody');
});

test('a single LP names the side and says no more', async () => {
  // Disc chrome earns its place only past one disc — the same trade the
  // Tracks tab makes.
  const { win, doc, read } = await boot();
  const r = likedRecord(read, {
    disc_count: 1,
    tracks: JSON.stringify([
      { side: 'A', title: 'Hey Jude', liked_at: '2026-08-09T19:42:11' },
    ]),
  });
  win.openDetail(r.id);
  const likes = likeEntries(doc);
  assert.match(likes[0].textContent, /Side A/);
  assert.ok(!/Disc/.test(likes[0].textContent), 'a single LP is wearing disc chrome');
});

test('a sitting that ran over several minutes shows the span', async () => {
  // One clock on a group of four would claim they were all hearted in the same
  // minute. The span is what actually happened.
  const { win, doc, read } = await boot();
  const r = likedRecord(read);
  win.openDetail(r.id);
  const likes = likeEntries(doc);
  assert.match(likes[0].textContent, /19:42–19:44/);
  assert.match(likes[1].textContent, /19:58/, 'a lone like still reads as one time');
  assert.ok(!/19:58–/.test(likes[1].textContent), 'a lone like is not a span');
});

test('likes carrying only a day show no clock at all', async () => {
  // editLikeDate writes a bare 'YYYY-MM-DD'. The rest of the drawer refuses to
  // invent midnight for those, and so does this.
  const { win, doc, read } = await boot();
  const r = likedRecord(read, {
    tracks: JSON.stringify([{ side: 'A', title: 'Hey Jude', liked_at: '2026-08-09' }]),
  });
  win.openDetail(r.id);
  assert.ok(!/\d\d:\d\d/.test(likeEntries(doc)[0].textContent),
    'a clockless like was given a time anyway');
});

test('a like entry names the disc and side its songs sit on', async () => {
  const { win, doc, read } = await boot();
  const r = likedRecord(read);
  win.openDetail(r.id);
  const likes = likeEntries(doc);
  assert.match(likes[0].textContent, /Disc 1 · Side A/);
  assert.match(likes[1].textContent, /Disc 2 · Side C/);
});

test('a single LP names the side with no disc in front of it', async () => {
  const { win, doc, read } = await boot();
  const r = likedRecord(read, {
    disc_count: 1,
    tracks: JSON.stringify([{ side: 'A', title: 'Hey Jude', liked_at: '2026-08-09T19:42:11' }]),
  });
  win.openDetail(r.id);
  const text = likeEntries(doc)[0].textContent;
  assert.match(text, /Side A/);
  assert.ok(!/Disc/.test(text), 'a one-disc record has no disc to name');
});

test('each liked song keeps the clock it was hearted at', async () => {
  const { win, doc, read } = await boot();
  const r = likedRecord(read);
  win.openDetail(r.id);
  const text = likeEntries(doc)[0].textContent;
  assert.match(text, /19:42/);
  assert.match(text, /19:44/, 'the second song lost its own time to the group');
});

test('a like on a song with no side is still listed, with no header naming one', async () => {
  const { win, doc, read } = await boot();
  const r = likedRecord(read, {
    disc_count: 1,
    tracks: JSON.stringify([{ title: 'Hey Jude', liked_at: '2026-08-09T19:42:11' }]),
  });
  win.openDetail(r.id);
  const text = likeEntries(doc)[0].textContent;
  assert.match(text, /Hey Jude/);
  assert.ok(!/Side/.test(text), 'a track with no side letter got a header naming one');
});

test('a like clicked in the timeline lights the group its song belongs to', async () => {
  // The group is keyed by its EARLIEST like; clicking the second song of the
  // sitting must still light the one entry that now holds it.
  const { win, doc, read } = await boot();
  const r = likedRecord(read);
  win.openDetail(r.id, 'liked:2026-08-09T19:44:02:1');
  assert.deepStrictEqual(litKeys(doc), ['liked:2026-08-09T19:42:11:0']);
});

// todo: the drawer groups likes by side; the calendar's day card still draws
// one line per song. Drop the todo flag when calRecordDayCard groups them.
test('the calendar day card names the side of each like', { todo: true }, async () => {
  const { win, doc, read } = await boot();
  likedRecord(read);
  win.openCalDay('2026-08-09');
  const lines = [...doc.querySelectorAll('#calDayBody .cal-rec-like')];
  assert.strictEqual(lines.length, 2, 'one line per side, not one per song');
  assert.match(lines[0].textContent, /Disc 1 · Side A/);
  assert.match(lines[0].textContent, /Hey Jude/);
  assert.match(lines[0].textContent, /Let It Be/);
  assert.match(lines[1].textContent, /Disc 2 · Side C/);
  assert.match(lines[1].textContent, /Something/);
});

test('the timeline can still send you to one song inside a group', async () => {
  // The calendar files one dot per liked song and hands out that song's key.
  // The drawer now shows the whole side as one entry — which has to answer to
  // every key it swallowed, not just the first.
  const { win, doc, read } = await boot();
  const r = likedRecord(read);
  win.openDetail(r.id, 'liked:2026-08-09T19:44:02:1');   // the SECOND like on side A
  const lit = [...doc.querySelectorAll('#ddInfo .dm-hist-entry.hit')];
  assert.strictEqual(lit.length, 1, 'the group holding that song did not light');
  assert.match(lit[0].textContent, /Let It Be/);
  assert.ok(!/Something/.test(lit[0].textContent), 'the other side lit with it');
});

test('a day of likes lights both sides and nothing else', async () => {
  const { win, doc, read } = await boot();
  const r = likedRecord(read);
  r.bought_date = '2026-08-09';                  // same day, a different kind of fact
  win.openDetail(r.id, '2026-08-09~liked');
  const lit = [...doc.querySelectorAll('#ddInfo .dm-hist-entry.hit')];
  assert.strictEqual(lit.length, 2);
  lit.forEach(el => assert.ok(el.classList.contains('liked'),
    'the purchase lit with the likes'));
});

test('a song with no side letter is still shown, without a made-up disc', async () => {
  // The form always writes a side; a hand-edited PUT or a row from somewhere
  // else may not. The like still happened and still belongs on the timeline.
  const { win, doc, read } = await boot();
  const r = likedRecord(read, {
    tracks: JSON.stringify([{ title: 'Hey Jude', liked_at: '2026-08-09T19:42:11' }]),
  });
  win.openDetail(r.id);
  const likes = likeEntries(doc);
  assert.strictEqual(likes.length, 1, 'the like was dropped');
  assert.match(likes[0].textContent, /Hey Jude/);
  assert.ok(!/Disc|Side/.test(likes[0].textContent),
    'a sideless song was given a place on the record');
});

// ── the phone shows the whole record, like the desktop drawer ───────────────
//
// The phone used to swap one block into the sheet at a time, so opening a
// record showed Tracks OR Info OR Timeline and the other two were not in the
// DOM at all. It now stacks all three under a pinned tab row, the way the
// desktop column has always done, and a tab is navigation over them.
//
// jsdom lays nothing out, so where a scroll lands is not assertable here. What
// is: that all three blocks are rendered at once, that a tab press leaves them
// alone, and that the press asks the sheet to scroll.

const PHONE_SECS = ['info', 'tracks', 'timeline'];

/* A record with something in every one of the three blocks, so an empty one
 * cannot pass for a missing one. */
function fullRecord(read) {
  const r = busySunday(read);
  r.tracks = JSON.stringify([
    { side: 'A', title: 'Ponteio' },
    { side: 'B', title: 'Aquarela' },
  ]);
  return r;
}

/* Record what the sheet is asked to scroll to. The element's own scrollTo
 * shadows the prototype stub the harness installs. */
function watchSheetScroll(doc) {
  const calls = [];
  $(doc, '#dmScroll').scrollTo = opts => calls.push(opts);
  return calls;
}

test('the phone sheet holds all three blocks at once', async () => {
  const { win, doc, read } = await boot();
  win.openDetail(fullRecord(read).id);
  PHONE_SECS.forEach(id => assert.ok($(doc, '#dmInfo #dmSec-' + id),
    `the phone sheet has no ${id} block`));
});

test('the phone sheet has the tracklist and the history without asking for a tab', async () => {
  const { win, doc, read } = await boot();
  win.openDetail(fullRecord(read).id);
  assert.ok(count(doc, '#dmSec-tracks .tl-row'), 'no tracklist on the phone sheet');
  assert.ok(count(doc, '#dmSec-timeline .dm-hist-entry'), 'no history on the phone sheet');
  assert.ok(count(doc, '#dmSec-info .dm-chip'), 'no info block on the phone sheet');
});

test('pressing a phone tab leaves the other two blocks in place', async () => {
  const { win, doc, read } = await boot();
  win.openDetail(fullRecord(read).id);
  const tab = $(doc, '#dmTabs .dm-tab[data-ddsec="timeline"]');
  assert.ok(tab, 'the phone tab row does not name its blocks');
  press(win, tab);
  PHONE_SECS.forEach(id => assert.ok($(doc, '#dmInfo #dmSec-' + id),
    `pressing Timeline took the ${id} block away`));
});

test('pressing a phone tab scrolls the sheet', async () => {
  const { win, doc, read } = await boot();
  win.openDetail(fullRecord(read).id);
  const calls = watchSheetScroll(doc);
  press(win, $(doc, '#dmTabs .dm-tab[data-ddsec="tracks"]'));
  assert.strictEqual(calls.length, 1, 'the tab did not scroll the sheet');
  assert.strictEqual(calls[0].behavior, 'smooth');
});

test('the phone tab row marks the block it scrolled to', async () => {
  const { win, doc, read } = await boot();
  win.openDetail(fullRecord(read).id);
  press(win, $(doc, '#dmTabs .dm-tab[data-ddsec="timeline"]'));
  const on = [...doc.querySelectorAll('#dmTabs .dm-tab.on')].map(b => b.dataset.ddsec);
  assert.deepStrictEqual(on, ['timeline']);
});

test('a focused history entry reaches the phone sheet without hiding the rest', async () => {
  // Opening on a timeline event used to force the phone onto the Timeline tab,
  // because that was the only way the entry reached the DOM at all.
  const { win, doc, read } = await boot();
  win.openDetail(fullRecord(read).id, 'note:2026-08-09:0');
  assert.strictEqual(count(doc, '#dmSec-timeline .dm-hist-entry.hit'), 1,
    'the focused entry is not lit on the phone sheet');
  assert.ok(count(doc, '#dmSec-tracks .tl-row'),
    'the focused open cost the phone sheet its tracklist');
});

// Liking a song rewrites the whole drawer, and the phone sheet is its own
// scroller (#dmScroll). It used to come back at the cover every time.
test('liking a song on the phone sheet keeps your place in it', async () => {
  const { win, doc, read } = await boot();
  const rec = fullRecord(read);
  win.openDetail(rec.id);
  $(doc, '#dmScroll').scrollTop = 420;
  win.toggleLike(rec.id, 0);
  assert.ok(count(doc, '#dmSec-tracks .tl-row.liked'), 'the like did not land');
  assert.strictEqual($(doc, '#dmScroll').scrollTop, 420,
    'liking a song threw the phone sheet back to the top');
});

test('opening a different record on the phone sheet starts at its top', async () => {
  const { win, doc, read } = await boot();
  const rec = fullRecord(read);
  win.openDetail(rec.id);
  $(doc, '#dmScroll').scrollTop = 420;
  win.openDetail(RECORDS.find(r => r.have_it && r.id !== rec.id).id);
  assert.strictEqual($(doc, '#dmScroll').scrollTop, 0,
    'a different record inherited the last one\'s scroll position');
});

/* The row is three words in the same weight and colour, and on a phone it is
 * the only thing saying the sheet has more below it. An icon per block gives
 * each tab a shape to be recognised by before the word is read. */

const DETAIL_TABS = ['info', 'tracks', 'timeline'];

const tabIcons = (doc, pane) => DETAIL_TABS.map(id => {
  const icons = [...doc.querySelectorAll('#' + pane + 'Tabs .dm-tab[data-ddsec="' + id + '"] i')];
  assert.strictEqual(icons.length, 1, `the ${id} tab has ${icons.length} icons, not one`);
  return [...icons[0].classList].find(c => c.startsWith('ti-'));
});

['dm', 'dd'].forEach(pane => {
  const where = pane === 'dm' ? 'the phone sheet' : 'the desktop column';

  test(`each block's tab carries its own icon on ${where}`, async () => {
    const { win, doc, read } = await boot();
    win.openDetail(fullRecord(read).id);
    const icons = tabIcons(doc, pane);
    icons.forEach((c, i) => assert.ok(c, `the ${DETAIL_TABS[i]} tab has no icon`));
    assert.strictEqual(new Set(icons).size, 3,
      `two tabs wear the same icon: ${icons.join(', ')}`);
  });

  test(`the tabs still name their blocks in words on ${where}`, async () => {
    // An icon-only row would be three glyphs and a guess. The word stays.
    const { win, doc, read } = await boot();
    win.openDetail(fullRecord(read).id);
    DETAIL_TABS.forEach(id => {
      const tab = $(doc, '#' + pane + 'Tabs .dm-tab[data-ddsec="' + id + '"]');
      assert.strictEqual(tab.textContent.trim().toLowerCase(), id,
        `the ${id} tab lost its word`);
    });
  });
});

// ── the guided tour ─────────────────────────────────────────────────────────
/* jsdom lays nothing out, so getClientRects is empty for every element and the
 * tour would skip each lit step as "not on screen". A box for everything is
 * what a browser reports for the visible ones; the tests that care about a
 * hidden target say so themselves. */
function tourBoot(win) {
  win.Element.prototype.getClientRects = () => [{}];
}

test('the tour walks every step across collection, playlists and readme', async () => {
  const { win, doc, read } = await boot();
  tourBoot(win);
  press(win, $(doc, '#tourBtn'));
  assert.strictEqual($(doc, '#tourLayer').hidden, false, 'the tour did not open');
  const owned = RECORDS.filter(r => r.have_it).length;
  assert.match($(doc, '#tourText').textContent, new RegExp('^' + owned + ' records'));

  const seen = [];
  for (let i = 0; i < 20 && read('tourAt') !== -1; i++) {
    const step = read('VinylTour.STEPS[tourAt]');
    seen.push(step.id);
    assert.strictEqual(read('currentTab'), step.tab, `step ${step.id} is not on its tab`);
    press(win, $(doc, '#tourNext'));
  }
  assert.deepStrictEqual(seen, JSON.parse(read('JSON.stringify(VinylTour.STEPS.map(s => s.id))')));
  assert.strictEqual($(doc, '#tourLayer').hidden, true, 'done did not close the tour');
  assert.strictEqual(read('currentTab'), 'collection');
});

test('tour: back returns to the step before, across a tab change', async () => {
  const { win, doc, read } = await boot();
  tourBoot(win);
  press(win, $(doc, '#tourBtn'));
  while (read('VinylTour.STEPS[tourAt].id') !== 'playlists') press(win, $(doc, '#tourNext'));
  press(win, $(doc, '#tourBack'));
  assert.strictEqual(read('VinylTour.STEPS[tourAt].id'), 'record');
  assert.strictEqual(read('currentTab'), 'collection');
});

test('tour: a step whose target is not on screen is skipped', async () => {
  const { win, doc, read } = await boot();
  tourBoot(win);
  const real = win.Element.prototype.getClientRects;
  win.Element.prototype.getClientRects = function () {
    return this.id === 'randomBtn' ? [] : real.call(this);
  };
  press(win, $(doc, '#tourBtn'));
  while (read('VinylTour.STEPS[tourAt].id') !== 'arrange') press(win, $(doc, '#tourNext'));
  press(win, $(doc, '#tourNext'));
  assert.strictEqual(read('VinylTour.STEPS[tourAt].id'), 'record');
});

test('Escape leaves the tour, back on the tab it started from, and goes no further', async () => {
  const { win, doc, read } = await boot();
  tourBoot(win);
  win.switchTab('stats');
  press(win, $(doc, '#tourBtn'));
  while (read('VinylTour.STEPS[tourAt].id') !== 'claude') press(win, $(doc, '#tourNext'));
  doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.strictEqual($(doc, '#tourLayer').hidden, true, 'Escape did not close the tour');
  assert.strictEqual(read('tourAt'), -1);
  assert.strictEqual(read('currentTab'), 'stats');
});

test('the owner in edit mode is not offered the tour', async () => {
  const { doc } = await boot();
  assert.ok($(doc, '#tourOffer').classList.contains('hidden'));
});

test('a first-time visitor is offered the tour once, and no thanks is remembered', async () => {
  const { win, doc, read } = await boot();
  read('setAuthed(false)');
  read('maybeOfferTour()');
  assert.ok(!$(doc, '#tourOffer').classList.contains('hidden'), 'no offer for a new visitor');
  press(win, [...doc.querySelectorAll('#tourOffer button')].find(b => /no thanks/.test(b.textContent)));
  assert.ok($(doc, '#tourOffer').classList.contains('hidden'));
  read('maybeOfferTour()');
  assert.ok($(doc, '#tourOffer').classList.contains('hidden'), 'offered again after no thanks');
});

test('take the tour from the offer starts it', async () => {
  const { win, doc, read } = await boot();
  tourBoot(win);
  read('setAuthed(false)');
  read('maybeOfferTour()');
  press(win, [...doc.querySelectorAll('#tourOffer button')].find(b => /take the tour/.test(b.textContent)));
  assert.ok($(doc, '#tourOffer').classList.contains('hidden'));
  assert.strictEqual($(doc, '#tourLayer').hidden, false);
  assert.strictEqual(read('VinylTour.STEPS[tourAt].id'), 'welcome');
});

// ── usage events ────────────────────────────────────────────────────────────

/* A stand-in for the tracker the index route adds in production. Installed
 * after boot, so only what happens from here on is counted. */
function fakeTracker(win) {
  const events = [];
  win.umami = { track(name, data) { events.push([name, data]); } };
  return events;
}

test('a person browsing sends one event per thing they do', async () => {
  const { win, doc } = await boot();
  const events = fakeTracker(win);

  press(win, $(doc, '#tabStats'));
  press(win, $(doc, '#tabCollection'));
  press(win, $(doc, '#recordsContainer .vcard'));
  const search = $(doc, '#searchInput');
  search.value = 'album';
  search.dispatchEvent(new win.Event('input', { bubbles: true }));
  search.dispatchEvent(new win.Event('change', { bubbles: true }));

  const names = events.map(e => e[0]);
  assert.deepStrictEqual(names, ['tab', 'tab', 'record-open', 'search']);
  // Spread into this realm: objects made in the page fail a strict compare.
  assert.deepStrictEqual({ ...events[0][1] }, { tab: 'stats' });
  assert.match(events[2][1].record, /^Artist \d+ — Album \d+$/);
  assert.deepStrictEqual({ ...events[3][1] }, { query: 'album' });
});

test('following a link or taking the tour is not counted as a person acting', async () => {
  const { win, read } = await boot();
  const events = fakeTracker(win);

  read("applyUrl('#tab=timeline&rec=1')");
  assert.deepStrictEqual(events, [], 'a restored link was counted');

  read("closeDetail()");
  win.startTour();
  win.endTour();
  assert.deepStrictEqual(events.map(e => e[0]), ['tour-start', 'tour-end']);
  assert.strictEqual(events[1][1].step, 1);
});

test('with no tracker on the page nothing breaks', async () => {
  const { win, doc, errors } = await boot();
  assert.strictEqual(win.umami, undefined);
  press(win, $(doc, '#tabStats'));
  press(win, $(doc, '#tabCollection'));
  press(win, $(doc, '#recordsContainer .vcard'));
  assert.deepStrictEqual(errors, []);
});

// ── dig: the box of sleeves ─────────────────────────────────────────────────

test('dig draws the filtered list as sleeves, and covers come back untouched', async () => {
  const { win, doc, errors, read } = await boot();
  const before = $(doc, '#recordsContainer').innerHTML;
  press(win, $(doc, '#viewDigBtn'));
  assert.ok(doc.body.classList.contains('dig-mode'));
  assert.strictEqual(count(doc, '#recordsContainer .vcard'), 0);
  assert.strictEqual(count(doc, '.dig-rec'), read('filtered().length'));
  assert.doesNotMatch(win.location.hash, /view=/, 'the default view need not be spelled out');
  press(win, $(doc, '.dig-leave'));
  assert.ok(!doc.body.classList.contains('dig-mode'));
  assert.strictEqual($(doc, '#recordsContainer').innerHTML, before);
  assert.deepStrictEqual(errors, []);
});

test('the plates in the box are the crates of the other views', async () => {
  const { doc, read } = await boot('#view=dig&crate=genre');
  // a crate that goes on in the next box has its plate there as well
  const plates = [...doc.querySelectorAll('.dig-plate > b')].map(b => b.textContent)
    .filter((label, i, all) => label !== all[i - 1]);
  assert.deepStrictEqual(plates, JSON.parse(read(
    'JSON.stringify(VinylGrouping.buildGroups(filtered(), groupBy, countryNameOf).map(g => g.label))')));
});

test('dig follows a filter, says when nothing matches, and comes back', async () => {
  const { win, doc } = await boot('#view=dig&f.genre=Jazz');
  assert.strictEqual(count(doc, '.dig-rec'), RECORDS.filter(r => r.have_it && r.genre === 'Jazz').length);
  $(doc, '#searchInput').value = 'zzzzqqqq';
  win.applyQueryChange();
  assert.match($(doc, '#recordsContainer').textContent, /no records match/);
  $(doc, '#searchInput').value = '';
  win.applyQueryChange();
  assert.ok(count(doc, '.dig-rec') > 0);
});

test('a pulled record shows info, tracks and timeline, and goes back', async () => {
  const { win, doc, errors, read } = await boot('#view=dig');
  win.openDetail(1);
  const sheet = $(doc, '#digSheet');
  assert.ok(sheet.classList.contains('on'));
  assert.ok($(doc, '#detailOverlay').classList.contains('hidden'), 'the drawer opened as well');
  assert.match(win.location.hash, /rec=1/);
  assert.match(sheet.textContent, /Benedito Calixto/);
  press(win, sheet.querySelectorAll('[role=tab]')[1]);
  assert.match(sheet.textContent, /Chasing Pavements/);
  press(win, sheet.querySelectorAll('[role=tab]')[2]);
  assert.ok(sheet.querySelectorAll('.dm-hist-entry').length > 0);
  press(win, $(doc, '#digSheet .back'));
  assert.ok(!sheet.classList.contains('on'));
  assert.strictEqual(read('currentDetailId'), null);
  assert.strictEqual(read('digBox.current().id'), 1, 'the box lost its place');
  assert.deepStrictEqual(errors, []);
});

test('logging a play from the box updates the record that is out', async () => {
  const { win, doc } = await boot('#view=dig&rec=1');
  assert.ok($(doc, '#digSheet').classList.contains('on'), 'a link to a record did not open it');
  win.logPlayed(1);
  assert.match($(doc, '#digSheet .dm-chip.plays').textContent, /3/);
  assert.ok($(doc, '#detailOverlay').classList.contains('hidden'));
});

test('editing from the box puts the record away first', async () => {
  const { win, doc } = await boot('#view=dig&rec=1');
  win.openEdit(1);
  assert.ok(!$(doc, '#digSheet').classList.contains('on'));
  assert.ok(!$(doc, '#formOverlay').classList.contains('hidden'));
});

test('a record opened from another tab still uses the drawer', async () => {
  const { win, doc } = await boot('#view=dig');
  win.switchTab('timeline');
  assert.ok(!doc.body.classList.contains('dig-mode'));
  win.openDetail(1);
  assert.ok(!$(doc, '#detailOverlay').classList.contains('hidden'));
});

test('a first visit opens on dig, with the filters folded and the crates in reach', async () => {
  const { win, doc, errors, read } = await boot('', true);
  assert.ok(doc.body.classList.contains('dig-mode'));
  assert.ok(!doc.body.classList.contains('dig-bar'));
  press(win, $(doc, '.dig-more'));
  assert.ok(doc.body.classList.contains('dig-bar'));
  press(win, $(doc, '.dig-more'));
  assert.ok(!doc.body.classList.contains('dig-bar'));
  assert.match($(doc, '.dig-crates [aria-pressed="true"]').textContent, /^By /);
  // a phone has one box, and it stays on the record you were looking at
  win.innerWidth = 390;
  win.render();
  const facing = read('digBox.current().id');
  press(win, $(doc, '[data-dig-crate="genre"]'));
  assert.strictEqual(read('crateBy'), 'genre');
  assert.strictEqual($(doc, '.dig-crates [aria-pressed="true"]').textContent, 'Genre');
  assert.strictEqual(read('digBox.current().id'), facing, 'the record facing you changed');
  press(win, $(doc, '[data-dig-crate="none"]'));
  assert.strictEqual(count(doc, '.dig-plate'), 0);
  assert.deepStrictEqual(errors, []);
});

test('someone who chose covers still opens on covers', async () => {
  const { doc } = await boot('');
  assert.ok(!doc.body.classList.contains('dig-mode'));
  assert.ok(count(doc, '#recordsContainer .vcard') > 0);
});

test('an empty box brings its filters back into reach', async () => {
  const { doc } = await boot('#q=zzzzqqqq', true);
  assert.ok(doc.body.classList.contains('dig-bar'));
});

test('a pulled record has all three parts at once, in order, under their tabs', async () => {
  const { win, doc } = await boot('#view=dig&rec=1');
  const parts = [...doc.querySelectorAll('#digSheet .dig-sec')].map(s => s.id);
  assert.deepStrictEqual(parts, ['digSec-info', 'digSec-tracks', 'digSec-timeline']);
  assert.match($(doc, '#digSec-tracks').textContent, /Chasing Pavements/);
  assert.ok($(doc, '#digSec-timeline').querySelectorAll('.dm-hist-entry').length > 0);
  press(win, $(doc, '[data-dig-tab="tracks"]'));
  assert.ok($(doc, '[data-dig-tab="tracks"]').classList.contains('on'));
  assert.strictEqual(count(doc, '#digSheet .dig-sec'), 3);
});

test('a set of discs is a thicker sleeve, and every disc of it comes out', async () => {
  const { win, doc, read } = await boot('#view=dig');
  read('records.find(r => r.id === 1).disc_count = 3');
  win.render();
  win.openDetail(1);
  assert.ok($(doc, '.dig-rec[data-dig-id="1"]').classList.contains('d3'));
  assert.ok($(doc, '#digSheet .dig-cover').classList.contains('d3'));
  assert.strictEqual(count(doc, '#digSheet .dig-platter'), 3);
});

test('A-Z sits beside month and cuts the box by artist letter, in artist order', async () => {
  const { win, doc, read } = await boot('', true);
  const row = () => [...doc.querySelectorAll('[data-dig-crate]')].map(b => b.textContent);
  const on = () => [...doc.querySelectorAll('.dig-crates [aria-pressed="true"]')].map(b => b.textContent);
  assert.deepStrictEqual(row().slice(0, 3), ['By month', 'A-Z', 'Genre']);
  press(win, $(doc, '[data-dig-crate="genre"]'));
  press(win, $(doc, '[data-dig-crate="az"]'));
  assert.deepStrictEqual(on(), ['A-Z']);
  assert.deepStrictEqual(JSON.parse(read('JSON.stringify([sortBy, sortDir, crateBy, groupBy])')),
                         ['artist', 'asc', 'sort', 'artist_initial']);
  const artists = JSON.parse(read("JSON.stringify(filtered().map(r => r.artist).filter(a => a && !a.includes(';')))"));
  assert.deepStrictEqual(artists, [...artists].sort((a, b) => a.localeCompare(b)));
  press(win, $(doc, '[data-dig-crate="month"]'));
  assert.deepStrictEqual(on(), ['By month']);
  assert.strictEqual(read('sortBy'), 'bought_date');
  win.setSortBy('year');
  assert.deepStrictEqual(on(), ['By year'], 'a sort with no button of its own shows none as chosen');
});

test('on a computer the box fits by default and is three, sharing every record', async () => {
  const { win, doc, read } = await boot('', true);
  win.innerWidth = 1400;
  win.render();
  assert.strictEqual($(doc, '[data-dig-size="fit"]').getAttribute('aria-pressed'), 'true');
  const sizes = JSON.parse(read(
    "JSON.stringify(VinylDig.split(filtered(), null, 3).map(p => p.list.length))"));
  assert.strictEqual(count(doc, '.dig-one'), read('filtered().length') < 3 ? 1 : 3);
  assert.strictEqual(sizes.reduce((a, b) => a + b, 0), read('filtered().length'));
  // the last record is in another box than the first, and can still be pulled
  const id = read('filtered()[filtered().length - 1].id');
  win.openDetail(id);
  assert.strictEqual(read('digHeld'), id);
  assert.strictEqual(read('digBox.current().id'), id);
  win.innerWidth = 390;
  win.render();
  assert.strictEqual(count(doc, '.dig-one'), 1);
});

test('A-Z gives an artist with three records a named divider inside the letter', async () => {
  const { win, doc, read } = await boot('#view=dig&sort=artist&dir=asc');
  read("records.filter(r => r.have_it).slice(0, 3).forEach(r => { r.artist = 'Zeca Baleiro'; })");
  win.render();
  assert.ok([...doc.querySelectorAll('.dig-plate > b')].some(b => b.textContent === 'Zeca Baleiro'));
  win.openDetail(read("filtered().find(r => r.artist === 'Zeca Baleiro').id"));
  assert.ok([...doc.querySelectorAll('.dig-now')].some(e => /^Zeca BaleiroZ · 1 of 3$/.test(e.textContent)));
});

test('side by side, every box opens at its first record when the crates change', async () => {
  const { win, doc, read } = await boot('', true);
  win.innerWidth = 1400;
  win.render();
  const at = () => [...doc.querySelectorAll('.dig-now small')].map(e => e.textContent);
  const atStart = () => at().length === 3 && at().every(t => /(^| )1 of/.test(t));
  assert.ok(atStart(), at().join());
  read('digBox.show(filtered()[filtered().length - 1].id)');
  const moved = at().join();
  win.render();
  assert.strictEqual(at().join(), moved, 'drawing it again moved a box');
  press(win, $(doc, '[data-dig-crate="az"]'));
  assert.ok(atStart(), at().join());
});

test('a pulled record ends where its content does, and a picked tab stays lit', async () => {
  const { win, doc } = await boot('#view=dig&rec=1');
  const css = [...doc.querySelectorAll('style')].map(s => s.textContent).join('');
  assert.doesNotMatch(css, /\.dig-sec[^{}]*\{[^}]*min-height/, 'empty space to scroll into');
  const sheet = $(doc, '#digSheet'), lit = () => $(doc, '#digSheet .dm-tab.on').dataset.digTab;
  press(win, $(doc, '[data-dig-tab="timeline"]'));
  sheet.dispatchEvent(new win.Event('scroll'));
  assert.strictEqual(lit(), 'timeline', 'the scroll it caused took the light away');
  sheet.dispatchEvent(new win.Event('wheel'));
  sheet.dispatchEvent(new win.Event('scroll'));
  assert.strictEqual(lit(), 'info', 'by hand, at the top, it is info again');
});
