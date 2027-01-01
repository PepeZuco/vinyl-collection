'use strict';

/* Crate grouping for the collection's group view.
 *
 * Group view has no field picker of its own — it buckets by whatever "Sort by"
 * is already set to. These rules are pure functions of a record, kept out of
 * index.html so they can be tested directly (tests/test_grouping.js).
 *
 * Loaded as a plain script in the browser, where `const VinylGrouping` lands in
 * the global lexical scope for the inline script below it; required as a module
 * by the tests. */

const VinylGrouping = (function () {

  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
                  'July', 'August', 'September', 'October', 'November', 'December'];

  /* The average of the ratings actually given — a record only Pepe rated averages
   * to his score, not to half of it. */
  function avgRating(r) {
    const scores = [Number(r.my_rating) || 0, Number(r.wife_rating) || 0].filter(x => x > 0);
    return scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
  }

  /* Any dated field — bought, played, cleaned, a note — read onto the local
   * wall clock.
   *
   * Every one of them is recorded so the collection remembers the ORDER things
   * happened in, which means each has to reduce to one comparable moment. Three
   * shapes live in the columns:
   *
   *   2026-08-14                  written before times were recorded. Ordered
   *                               as midnight, but reported with no clock — it
   *                               is not a claim the thing happened at 00:00.
   *   2026-08-14T21:12:44         a local wall clock, what is written now.
   *   2026-08-14T21:12:44.115Z    UTC, what the play +/- buttons wrote before
   *                               this. Shifted onto the local clock, which is
   *                               also what stops an evening play filing itself
   *                               on the next day in the calendar.
   *
   * Returns { day, time, at }: `at` is the sortable local stamp, `day` the
   * calendar day to file it under, `time` the clock to show — '' when the entry
   * never carried one. Anything unparseable comes back as all-empty rather than
   * throwing, so one bad row never takes the collection down with it. */
  function momentOf(raw) {
    const none = { day: '', time: '', at: '' };
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/
      .exec(String(raw == null ? '' : raw).trim());
    if (!m) return none;
    const [, y, mo, d, hh, mm, ss, zone] = m;

    // The pattern only checks shape, so 2026-13-40 and 2026-02-30 both match
    // it. Round-tripping through Date rejects both, along with anything else
    // the calendar could not actually hold — a stamp that is not a real moment
    // must not sort as one, nor render "99:99" as a time played.
    const probe = new Date(+y, +mo - 1, +d);
    if (probe.getMonth() !== +mo - 1 || probe.getDate() !== +d) return none;
    if (hh !== undefined && (+hh > 23 || +mm > 59 || +(ss || 0) > 59)) return none;

    if (hh === undefined) {
      const day = y + '-' + mo + '-' + d;
      return { day, time: '', at: day + 'T00:00:00' };
    }
    if (!zone) return stamp(y, mo, d, hh, mm, ss || '00');

    // Offset-bearing: hand it to Date, then read the local components back.
    // +HHMM is normalized to +HH:MM first — ISO parsing only guarantees the
    // colon form, and Safari rejects the other.
    const at = new Date(y + '-' + mo + '-' + d + 'T' + hh + ':' + mm + ':' + (ss || '00') +
                        (zone === 'Z' ? 'Z' : zone.replace(/^([+-]\d{2})(\d{2})$/, '$1:$2')));
    if (isNaN(at.getTime())) return none;
    const pad = n => String(n).padStart(2, '0');
    return stamp(at.getFullYear(), pad(at.getMonth() + 1), pad(at.getDate()),
                 pad(at.getHours()), pad(at.getMinutes()), pad(at.getSeconds()));
  }

  function stamp(y, mo, d, hh, mm, ss) {
    const day = y + '-' + mo + '-' + d;
    const time = hh + ':' + mm;
    return { day, time, at: day + 'T' + time + ':' + ss };
  }

  /* The most recent play as a local stamp, or '' when the column holds nothing
   * usable. A truncated write or a column holding something that is not an
   * array both read as never played rather than throwing — the collection still
   * renders when one row's JSON is bad. Normalized stamps compare
   * lexicographically, so the max is the latest without parsing any dates. */
  function lastPlayed(r) {
    let dates;
    try { dates = JSON.parse(r.play_dates || '[]'); }
    catch { return ''; }
    if (!Array.isArray(dates)) return '';
    const given = dates.map(d => momentOf(d).at).filter(Boolean);
    return given.length ? given.reduce((a, b) => (a > b ? a : b)) : '';
  }

  /* The index letter a name files under: its first character with any accent
   * folded away (Élis under E, Ópera under O), and '#' for anything that still
   * is not A–Z — digits, brackets, quotes. */
  function letterOf(text) {
    const first = String(text || '').trim().charAt(0)
      .normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();
    return /^[A-Z]$/.test(first) ? first : '#';
  }

  /* The crate a record belongs to for a given grouping field.
   *
   *   id       what records are bucketed on
   *   label    what the crate header shows
   *   rank     natural crate order, ascending — dates run oldest first, names
   *            A→Z, stars and play bands low→high. The direction arrow negates
   *            it, so "descending" needs no separate rule per field.
   *   unknown  a catch-all crate (no date, no genre, unrated…). These pin to
   *            the bottom in BOTH directions rather than flipping to the top;
   *            over half the collection has no country recorded, and an Unknown
   *            crate leading the page would bury everything else.
   *   code     country only — the ISO code, so the header can draw the flag
   *            without grouping.js needing to know how flags render.
   *
   * countryName resolves a code to a country name for ranking; the page passes
   * its own countryLabelFromCode. Left out, codes rank as themselves. */
  function bucketOf(r, groupBy, countryName) {
    switch (groupBy) {
      case 'bought_date': {
        const bought = momentOf(r.bought_date).day;
        if (!bought) return { id: 'nodate', label: 'No date', rank: '', unknown: true };
        const [year, month] = bought.split('-');
        return { id: year + '-' + month, label: MONTHS[Number(month) - 1] + ' ' + year,
                 rank: year + '-' + month, unknown: false };
      }
      case 'artist': {
        const artist = (r.artist || '').trim();
        if (!artist) return { id: 'noartist', label: 'Unknown artist', rank: '', unknown: true };
        return { id: artist.toLowerCase(), label: artist, rank: artist.toLowerCase(), unknown: false };
      }
      /* The crates that go with sorting by artist: a whole artist per crate
       * makes 215 crates, 188 holding one record, so the letter is the useful
       * cut. A compilation's first-listed performer is an accident of how it
       * was typed in, so they share one crate at the end — the same place the
       * artist sort already puts them. */
      case 'artist_initial': {
        const artist = (r.artist || '').trim();
        if (!artist) return { id: 'noartist', label: 'Unknown artist', rank: '', unknown: true };
        if (artist.includes(';')) return { id: 'various', label: 'Various artists', rank: '', unknown: true };
        const letter = letterOf(artist);
        return { id: letter, label: letter, rank: letter, unknown: false };
      }
      case 'album_name': {
        const letter = letterOf(r.album_name);
        return { id: letter, label: letter, rank: letter, unknown: false };
      }
      case 'year': {
        if (!r.year) return { id: 'noyear', label: 'Year unknown', rank: 0, unknown: true };
        const decade = Math.floor(Number(r.year) / 10) * 10;
        return { id: 'd' + decade, label: decade + 's', rank: decade, unknown: false };
      }
      case 'genre': {
        const genre = (r.genre || '').trim();
        if (!genre) return { id: 'nogenre', label: 'Unknown genre', rank: '', unknown: true };
        return { id: genre.toLowerCase(), label: genre, rank: genre.toLowerCase(), unknown: false };
      }
      case 'bought_where': {
        const place = (r.bought_where || '').trim();
        if (!place) return { id: 'noplace', label: 'Unknown place', rank: '', unknown: true };
        return { id: place.toLowerCase(), label: place, rank: place.toLowerCase(), unknown: false };
      }
      case 'country': {
        const code = (r.country || '').trim().toUpperCase();
        if (!code) return { id: 'nocountry', label: 'Unknown country', rank: '', unknown: true };
        const name = countryName ? countryName(code) : code;
        return { id: code, label: name, code, rank: String(name).toLowerCase(), unknown: false };
      }
      case 'avg_rating': {
        const star = Math.floor(avgRating(r));
        return star < 1 ? { id: 'unrated', label: 'Unrated', rank: 0, unknown: true }
                        : { id: 's' + star, label: star + ' ★', rank: star, unknown: false };
      }
      case 'my_rating':
      case 'wife_rating': {
        const star = Math.round(Number(r[groupBy]) || 0);
        return star < 1 ? { id: 'unrated', label: 'Unrated', rank: 0, unknown: true }
                        : { id: 's' + star, label: star + ' ★', rank: star, unknown: false };
      }
      case 'last_played': {
        const when = lastPlayed(r);
        if (!when) return { id: 'never', label: 'Never played', rank: '', unknown: true };
        const [year, month] = when.split('-');
        return { id: year + '-' + month, label: MONTHS[Number(month) - 1] + ' ' + year,
                 rank: year + '-' + month, unknown: false };
      }
      case 'condition': {
        const condition = (r.condition || '').trim().toLowerCase();
        if (condition === 'new')  return { id: 'new',  label: 'New',  rank: 0, unknown: false };
        if (condition === 'used') return { id: 'used', label: 'Used', rank: 1, unknown: false };
        return { id: 'nocondition', label: 'Unknown condition', rank: '', unknown: true };
      }
      case 'play_count': {
        // "Never played" is a real band here, not a missing value — it flips
        // with the arrow like any other.
        const plays = Number(r.play_count) || 0;
        if (plays === 0)  return { id: 'p0',  label: 'Never played', rank: 0, unknown: false };
        if (plays >= 10)  return { id: 'p10', label: '10+ plays',    rank: 3, unknown: false };
        if (plays >= 5)   return { id: 'p5',  label: '5–9 plays',    rank: 2, unknown: false };
        return { id: 'p1', label: '1–4 plays', rank: 1, unknown: false };
      }
      default:
        return { id: 'all', label: 'All records', rank: 0, unknown: false };
    }
  }

  /* Orders two records by the crate they belong to — the first level of the
   * collection's sort, with the chosen sort field breaking ties inside a crate.
   * Ordering this way rather than sorting the crates after the fact is what
   * keeps crates a pure view of one flat sorted list, which in turn is what lets
   * the detail drawer's prev/next walk that list and stay in step with what is
   * on screen. Records of the same crate compare equal, leaving them to it. */
  function compareByGroup(a, b, groupBy, dir, countryName) {
    if (!groupBy || groupBy === 'none') return 0;
    const ba = bucketOf(a, groupBy, countryName);
    const bb = bucketOf(b, groupBy, countryName);
    if (ba.unknown !== bb.unknown) return ba.unknown ? 1 : -1;
    if (ba.rank === bb.rank) return 0;
    const cmp = ba.rank < bb.rank ? -1 : 1;
    return dir === 'desc' ? -cmp : cmp;
  }

  /* A to Z, an artist with this many records gets a section of their own, still
   * within their letter, the way a shop puts a name on a divider. */
  const SECTION_FROM = 3;

  /* artist key -> the name to write on the divider, for those who have enough
   * records in this list. Compilations and blank artists never do. */
  function namedArtists(records) {
    const seen = new Map();
    for (const r of records) {
      const name = (r.artist || '').trim();
      if (!name || name.includes(';')) continue;
      const key = name.toLowerCase(), had = seen.get(key);
      if (had) had.n++; else seen.set(key, { name, n: 1 });
    }
    return new Map([...seen].filter(([, a]) => a.n >= SECTION_FROM).map(([key, a]) => [key, a.name]));
  }

  /* The same list with those artists moved to the end of their letter, each
   * together: first everyone else under T, then Taylor Swift, then Tim Maia. In
   * place, they would cut the letter in two and it would need its divider again.
   * The list must already be in letter order. */
  function shelveArtists(sorted) {
    const named = namedArtists(sorted);
    if (!named.size) return sorted;
    const letters = new Map();
    for (const r of sorted) {
      const id = bucketOf(r, 'artist_initial').id;
      if (!letters.has(id)) letters.set(id, { loose: [], own: new Map() });
      const { loose, own } = letters.get(id), key = (r.artist || '').trim().toLowerCase();
      if (!named.has(key)) loose.push(r);
      else if (own.has(key)) own.get(key).push(r);
      else own.set(key, [r]);
    }
    return [...letters.values()].flatMap(l => [...l.loose, ...[...l.own.values()].flat()]);
  }

  /* Crates come out in the order their first record appears, so flattening them
   * reproduces the sorted list. That is what lets the detail drawer's prev/next
   * keep walking filtered() while matching the order on screen, and it means the
   * sort direction needs no handling here at all. */
  function buildGroups(sortedRecords, groupBy, countryName) {
    const crates = new Map();
    const named = groupBy === 'artist_initial' ? namedArtists(sortedRecords) : new Map();
    for (const r of sortedRecords) {
      let bucket = bucketOf(r, groupBy, countryName);
      const key = (r.artist || '').trim().toLowerCase();
      if (named.has(key)) bucket = { id: 'artist:' + key, label: named.get(key), letter: bucket.label };
      if (!crates.has(bucket.id)) {
        const crate = { id: bucket.id, label: bucket.label, records: [] };
        if (bucket.code) crate.code = bucket.code;
        if (bucket.letter) crate.letter = bucket.letter;
        crates.set(bucket.id, crate);
      }
      crates.get(bucket.id).records.push(r);
    }
    return [...crates.values()];
  }

  /* Setup mode: the two physical blocks the collection is split across on the
   * shelf. Every record sorts by artist, then the sorted list is cut in half
   * by COUNT rather than by letter, so an alphabet-heavy range (lots of "The
   * ...") doesn't leave one block overflowing while the other sits half
   * empty. An odd record count gives the extra record to block 1.
   *
   * Compilations have no single artist: they're stored with every performer
   * semicolon-separated, so sorting them by name alone files each one under
   * whoever happens to be listed first and scatters them through the shelf.
   * They're appended after every single-artist record instead, alphabetical
   * among themselves, and the cut is made over the combined list -- so the
   * two blocks stay equal in count and the compilations end up at the bottom
   * of Block 2. Each block's `multiple` lists the compilations it holds (the
   * tail of its `records`) so the view can set them off under their own
   * heading. A "/" is not the same signal -- it separates the two names of
   * one credit ("Edu Lobo / Chico Buarque"), so it sorts by letter like any
   * other artist. */
  function setupBlocks(records) {
    const isCompilation = r => (r.artist || '').includes(';');
    const name = r => (r.artist || '').trim().toLowerCase();
    const byName = (a, b) => name(a).localeCompare(name(b));
    const singles = records.filter(r => !isCompilation(r)).sort(byName);
    const compilations = records.filter(isCompilation).sort(byName);
    const all = singles.concat(compilations);
    const cut = Math.ceil(all.length / 2);
    const part = (label, from, to) => {
      const recs = all.slice(from, to);
      return { label, records: recs, multiple: recs.filter(isCompilation) };
    };
    return [part('Block 1', 0, cut), part('Block 2', cut)];
  }

  /* The letter divider inside a setup-mode block: the artist's first letter,
   * uppercased, so the shelf can be skimmed like an index. Anything that
   * doesn't start with a letter -- or has no artist at all -- files under
   * '#' rather than being dropped, matching the album-title letter bucket
   * used elsewhere. */
  function setupLetterOf(r) {
    const ch = (r.artist || '').trim().charAt(0).toUpperCase();
    return /[A-Z]/.test(ch) ? ch : '#';
  }

  /* Where one record stands in the furniture: which of the two blocks holds
   * it, and how far along that block it is. Counted from one and totalled
   * against the block rather than the collection, because that is how you
   * actually find a record on the shelf -- you pick a block, then count in.
   *
   * Built off setupBlocks so the number can never disagree with the order the
   * drawer's scroll is showing at the same moment.
   *
   * Null means the record is not standing anywhere: a wishlist copy, which the
   * caller never passes in, or an id from a collection that has since changed
   * under it. The drawer disables its furniture toggle on that null. */
  function shelfPositionOf(records, id) {
    for (const block of setupBlocks(records)) {
      const i = block.records.findIndex(r => r.id === id);
      if (i !== -1) return { block: block.label, index: i + 1, total: block.records.length };
    }
    return null;
  }

  /* What a crate header says about the records inside it: the average of the
   * ratings given (null when nothing in it is rated, so no empty star shows), up
   * to four covers to preview it while it is collapsed, and the first and last
   * day anything in it was added. */
  function crateSummary(records) {
    const rated = records.map(avgRating).filter(x => x > 0);
    const days = records.map(r => momentOf(r.bought_date).day).filter(Boolean).sort();
    return {
      rating: rated.length ? rated.reduce((a, b) => a + b, 0) / rated.length : null,
      covers: records.filter(r => r.cover_url).slice(0, 4),
      firstDay: days[0] || '',
      lastDay: days[days.length - 1] || '',
    };
  }

  return { avgRating, momentOf, lastPlayed, bucketOf, compareByGroup, buildGroups, shelveArtists, setupBlocks,
           setupLetterOf, shelfPositionOf, crateSummary };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = VinylGrouping;
