"""Record identification: sleeve photos and Spotify links to record fields."""
import base64
import concurrent.futures
import json
import logging
import os
import re
import threading
import time
import unicodedata
import urllib.parse

import anthropic
import requests

logger = logging.getLogger(__name__)

_SPOTIFY_URL_RE = re.compile(
    r"^https?://open\.spotify\.com/(?:intl-[a-z]{2}/)?(album|track)/([A-Za-z0-9]+)",
    re.IGNORECASE,
)
_SPOTIFY_URI_RE = re.compile(r"^spotify:(album|track):([A-Za-z0-9]+)$", re.IGNORECASE)

# The mobile share sheet emits spotify.link (and, historically, spotify.app.link)
# short codes rather than an open.spotify.com URL. Those need a network hop to
# resolve, which is why they are handled by _resolve_short_link and NOT by
# parse_spotify_url — that function stays pure so it can be unit-tested and
# reasoned about without a network.
_SHORT_LINK_HOSTS = frozenset({"spotify.link", "www.spotify.link", "spotify.app.link"})
_SPOTIFY_WEB_HOSTS = frozenset({"open.spotify.com"})
_MAX_SHORT_LINK_HOPS = 5
SHORT_LINK_TIMEOUT = 4.0


def parse_spotify_url(url: str) -> tuple[str, str]:
    """Resolve a Spotify album or track link to (kind, spotify_id).

    Accepts web URLs (with or without an ``intl-xx`` segment or ``?si=``
    query) and ``spotify:`` URIs. Raises ValueError for playlists, artists,
    and anything unrecognised.
    """
    candidate = (url or "").strip()
    for pattern in (_SPOTIFY_URL_RE, _SPOTIFY_URI_RE):
        match = pattern.match(candidate)
        if match:
            return match.group(1).lower(), match.group(2)
    raise ValueError(f"Not a Spotify album or track link: {url!r}")


def _hostname(url: str) -> str:
    try:
        return (urllib.parse.urlparse(url).hostname or "").lower()
    except ValueError:
        return ""


def _resolve_short_link(url: str) -> str:
    """Expand a ``spotify.link`` share-sheet code into its open.spotify.com URL.

    Never raises. On any failure — a non-short-link input, a timeout, a
    non-redirect response, a hop pointing off Spotify, or too many hops — the
    input is returned unchanged, so the caller's parse_spotify_url produces the
    usual ValueError and the route answers 400 as before.
    """
    original = url
    candidate = (url or "").strip()
    if _hostname(candidate) not in _SHORT_LINK_HOSTS:
        return original

    try:
        for _ in range(_MAX_SHORT_LINK_HOPS):
            response = requests.get(
                candidate, allow_redirects=False, timeout=SHORT_LINK_TIMEOUT
            )
            location = response.headers.get("Location") or ""
            if not 300 <= response.status_code < 400 or not location:
                break
            candidate = urllib.parse.urljoin(candidate, location)
            # Vet every hop BEFORE issuing the next request: a share link must
            # stay inside Spotify, so an open redirect can never make this
            # function fetch an arbitrary host.
            host = _hostname(candidate)
            if host in _SHORT_LINK_HOSTS:
                continue
            if host in _SPOTIFY_WEB_HOSTS:
                return candidate
            logger.warning("Spotify short link redirected off Spotify to %r", host)
            return original
    except requests.RequestException:
        logger.warning("Could not resolve Spotify short link", exc_info=True)
    return original


_LEADING_ARTICLES = ("the ", "an ", "a ", "os ", "as ", "o ", "um ", "uma ")


def _normalise(value: str) -> str:
    """Casefold, strip accents and punctuation, drop a leading article."""
    text = unicodedata.normalize("NFKD", (value or "").casefold())
    text = "".join(c for c in text if not unicodedata.combining(c))
    text = re.sub(r"[^a-z0-9 ]+", " ", text)
    text = re.sub(r"\s+", " ", text).strip()
    for article in _LEADING_ARTICLES:
        if text.startswith(article):
            return text[len(article):]
    return text


def find_duplicate(artist: str, album: str, existing: list[dict]) -> dict | None:
    """Return the first existing record matching artist + album, else None."""
    key = (_normalise(artist), _normalise(album))
    if not key[0] or not key[1]:
        return None
    for record in existing:
        if (_normalise(record.get("artist", "")),
                _normalise(record.get("album_name", ""))) == key:
            return record
    return None


MB_BASE = "https://musicbrainz.org/ws/2"
MB_TIMEOUT = 2.0

# musicbrainz.org sheds load with a 503 ("the MusicBrainz web server is
# currently busy") that has nothing to do with this client's own quota: the
# responses carry X-RateLimit-Zone: global / search-global with most of the
# bucket still unspent, and Retry-After: 0. Measured back to back against the
# live API, a third to a half of identical searches came back that way. Treating
# one as "MusicBrainz has no such release" is what made the same photo scan to
# no matches and then, seconds later, to matches.
#
# So they are retried, with a widening gap rather than the throttle's flat
# second: three attempts one second apart all landed inside the same shed and
# still came back empty. The budget has to outlast the bad few seconds rather
# than fit inside them.
MB_MAX_ATTEMPTS = 4
MB_RETRY_BACKOFF = 1.0
MB_MAX_BACKOFF = 8.0

# The search is worth waiting for; the artist country is a nice-to-have on a
# form the user is watching, so it gives up sooner rather than adding seconds
# to every scan MusicBrainz is having a bad minute for.
MB_COUNTRY_ATTEMPTS = 2

# MusicBrainz scores a search hit 0-100. A real match scores 100 even through an
# accent difference or a misread letter; the tail below this is other records by
# the same artist, and offering those as candidates is what makes a scan look
# like it guessed. Never applied to the best candidate — see _rank_candidates.
MB_MIN_SCORE = 50

# How much of the sleeve's album title has to turn up in a candidate's title
# before it counts as the same record. releasegroup:(a b c) is an OR over the
# terms, so MusicBrainz's own score cannot answer this: measured live, "Coleção
# Folha Raízes da Música Popular Brasileira, Volume 3" scored 100 against "Nova
# História da Música Popular Brasileira" on the four words they share and
# neither of the two that identify the record.
#
# Across the sleeves this was tuned on, every genuine match reached 1.0 and the
# best false positive reached 0.6, so the exact threshold is not delicate.
MB_MIN_TITLE_MATCH = 0.7

_mb_lock = threading.Lock()
_mb_last_call = 0.0


class MusicBrainzUnavailable(Exception):
    """MusicBrainz could not be asked — as opposed to asked and having nothing.

    The two have to stay distinguishable all the way to the form: "no release
    matched this sleeve" and "the release database was down" call for different
    words and different next steps from the user.
    """


def _musicbrainz_headers() -> dict:
    contact = os.environ.get("MUSICBRAINZ_CONTACT", "unknown@example.com")
    return {"User-Agent": f"VinylCollection/1.0 ( {contact} )"}


def _throttle_musicbrainz() -> None:
    """Block until at least 1s has passed since the previous MusicBrainz call."""
    global _mb_last_call
    with _mb_lock:
        wait = 1.0 - (time.monotonic() - _mb_last_call)
        if wait > 0:
            time.sleep(wait)
        _mb_last_call = time.monotonic()


def _retry_after(response, attempt: int) -> float:
    """How long to wait before the next attempt.

    Prefers the server's own Retry-After when it names a usable delay, and
    otherwise doubles the gap each time. Capped either way: MusicBrainz mostly
    sends Retry-After: 0 while shedding, and an unbounded header would let a
    remote server stall a scan the user is watching.
    """
    header = (getattr(response, "headers", None) or {}).get("Retry-After")
    try:
        named = float(header)
    except (TypeError, ValueError):
        named = 0.0
    if named > 0:
        return min(named, MB_MAX_BACKOFF)
    return min(MB_RETRY_BACKOFF * 2 ** (attempt - 1), MB_MAX_BACKOFF)


def _mb_get(path: str, params: dict, attempts: int = MB_MAX_ATTEMPTS) -> dict:
    """GET a MusicBrainz endpoint, retrying the transient failures.

    Raises MusicBrainzUnavailable once the attempt budget is spent. Callers
    decide what that costs them: the search cannot go on without it, an artist
    lookup just loses the country.
    """
    for attempt in range(1, attempts + 1):
        _throttle_musicbrainz()
        try:
            response = requests.get(
                f"{MB_BASE}{path}",
                params={**params, "fmt": "json"},
                headers=_musicbrainz_headers(),
                timeout=MB_TIMEOUT,
            )
            response.raise_for_status()
            return response.json()
        except requests.RequestException as e:
            # A 4xx is the query's fault and will fail identically next time;
            # only a timeout, a dropped connection or a 5xx is worth repeating.
            failed = getattr(e, "response", None)
            status = getattr(failed, "status_code", None)
            retryable = status is None or status >= 500
            last = attempt == attempts
            logger.warning(
                "MusicBrainz %s failed (attempt %d/%d, status %s, %s)",
                path, attempt, attempts, status,
                "retrying" if retryable and not last else "giving up",
            )
            if not retryable:
                break
            if not last:
                time.sleep(_retry_after(failed, attempt))
    raise MusicBrainzUnavailable(f"MusicBrainz did not answer for {path}")


def _artist_country(artist_mbid: str, cache: dict) -> str | None:
    if artist_mbid in cache:
        return cache[artist_mbid]
    try:
        payload = _mb_get(f"/artist/{artist_mbid}", {},
                          attempts=MB_COUNTRY_ATTEMPTS) or {}
    except MusicBrainzUnavailable:
        # Country is the one optional field here. Losing it must not lose the
        # release the user is actually trying to identify, so this failure is
        # swallowed where the search's is not. Cached as None so three
        # candidates by one artist don't each retry a server that is down.
        logger.warning("Could not read country for artist %s", artist_mbid)
        cache[artist_mbid] = None
        return None
    country = payload.get("country")
    if not country:
        codes = (payload.get("area") or {}).get("iso-3166-1-codes") or []
        country = codes[0] if codes else None
    cache[artist_mbid] = country
    return country


# Lucene's metacharacters, as they appear in ordinary sleeve text: the slash in
# AC/DC, the brackets around [Mono], the parens around (Reissue), the colon in a
# subtitle. Unescaped, they change what the query means or make it unparseable.
_LUCENE_SPECIAL = re.compile(r'([+\-&|!(){}\[\]^"~*?:\\/])')


def _lucene_escape(value: str) -> str:
    return _LUCENE_SPECIAL.sub(r"\\\1", value or "")


def _mb_query(artist: str, album: str) -> str:
    """Build the release-group search query.

    field:(terms), not field:"phrase". Quoting forces an exact-phrase match, and
    a sleeve almost never reads exactly the way MusicBrainz spells it: measured
    against the live API, "Space Is the Place (Reissue)", "Kind of Blue [Mono]",
    "A Divina Comédia ou Ando Meio Desligado" and a one-letter misread of
    "Carnegie" each returned zero groups quoted and the right album at score 100
    unquoted. Bare terms would over-correct — `artist:Sun Ra` binds only "Sun"
    and lets "Ra" match the default field, dragging in other artists — so the
    parens keep every term bound to its own field while leaving the match fuzzy.
    """
    query = f"artist:({_lucene_escape(artist)})"
    if album:
        query += f" AND releasegroup:({_lucene_escape(album)})"
    return query


# A parenthesised or bracketed tail — (Reissue), [Mono], (Vol 1) — is printed on
# the sleeve or recorded in MusicBrainz, hardly ever both, so it is dropped
# before two titles are compared. The query keeps it: there it costs nothing.
_TITLE_TAIL = re.compile(r"[\(\[][^\)\]]*[\)\]]")

# Portuguese and English function words. They are half of a title like "Nova
# História da Música Popular Brasileira" and they are what a wrong candidate
# matches on, so they do not get a vote.
_GENERIC_WORDS = {
    "a", "o", "as", "os", "um", "uma", "de", "da", "do", "das", "dos", "e", "ou",
    "no", "na", "the", "of", "in", "is", "and", "to", "for", "at", "on",
}


def _title_words(value: str) -> set:
    return set(_normalise(_TITLE_TAIL.sub(" ", value or "")).split())


def _title_match(album: str, title: str, artist: str) -> float:
    """What fraction of the sleeve's album title is present in a candidate's.

    Deliberately one-directional. A candidate is allowed to say more than the
    sleeve does — MusicBrainz has the full "A divina comédia ou ando meio
    desligado" where the sleeve front reads "A Divina Comédia", and it has
    "Clube da Esquina 2" — because the ranking below sorts those out. What it
    may not do is leave out what the sleeve says, which is exactly how a record
    MusicBrainz does not have comes back looking like one it does.

    The artist's name is dropped from both titles: MusicBrainz routinely folds
    it in ("Tim Maia Racional" for a sleeve reading "Racional") where the sleeve
    does not repeat it. From both, not just the candidate — an artist whose name
    is part of the album title ("Chico Buarque de Hollanda, Volume 3") would
    otherwise have it struck from one side and still counted against the other.
    Unless dropping it empties a title, which is what a self-titled album is:
    Cartola's "Cartola" has to survive this.
    """
    performer = _title_words(artist)

    def significant(value: str) -> set:
        words = _title_words(value)
        return ((words - _GENERIC_WORDS) or words) - performer or words

    wanted, found = significant(album), significant(title)
    if not wanted or not found:
        return 0.0
    return len(wanted & found) / len(wanted)


def _rank_candidates(groups: list[dict], album: str,
                     artist: str = "") -> list[dict]:
    """Order search hits by how likely each is to be the record in the photo.

    MusicBrainz's own order is by score alone, which loses three ways, all of
    them reproduced against the live API:

      - "Clube da Esquina" returns "Clube da Esquina 2" at score 100 ahead of
        "Clube da Esquina" at 91, so an exact title has to outrank a score.
      - AC/DC's "Back in Black" returns the single ahead of the album, both at
        100. This is an LP collection, and the single carries a different year.
      - "Tim Maia / Racional" returns the 2002 compilation "Tim Maia Racional"
        ahead of the 1975 and 1976 originals, all three at 100.

    Hits whose title does not actually contain the sleeve's are dropped first,
    which is how "MusicBrainz does not have this record" becomes an empty list
    instead of three confident strangers. See _title_match.

    Sorting is stable, so hits that tie on every key keep MusicBrainz's order.
    """
    wanted = _normalise(album)
    if album:
        groups = [g for g in groups
                  if _title_match(album, g.get("title") or "", artist)
                  >= MB_MIN_TITLE_MATCH]

    def key(group: dict) -> tuple:
        score = group.get("score")
        secondary = group.get("secondary-types") or []
        return (
            bool(wanted) and _normalise(group.get("title") or "") == wanted,
            # Score outranks every editorial preference below it. Demoting
            # compilations above the score was a real regression: this series,
            # "Nova História da Música Popular Brasileira", IS a compilation,
            # so Chico Buarque's 1976 volume at score 100 lost to a live album
            # at 55 that merely shared a word, and the whole series was dated
            # by whatever non-compilation turned up beside it.
            score if isinstance(score, int) else 0,
            # Among hits MusicBrainz scores equally, a compilation is nearly
            # always a later repackage, and taking it stamps the reissue's year
            # on an original pressing. Only Compilation is demoted: "Live" is a
            # secondary type too, and a live album is an ordinary record.
            "Compilation" not in secondary,
            (group.get("primary-type") or "") == "Album",
            # Last resort. The year is what the lookup is for and it is read
            # from the first candidate alone, so where nothing else separates
            # two hits, prefer the one that can answer.
            bool(group.get("first-release-date")),
        )

    ranked = sorted(groups, key=key, reverse=True)
    # The floor trims the tail of same-artist noise, never the head: a weak best
    # match is still the best information there is, and emptying the list would
    # put the scan back to claiming it found nothing.
    return ranked[:1] + [
        g for g in ranked[1:]
        if isinstance(g.get("score"), int) and g["score"] >= MB_MIN_SCORE
    ]


def lookup_musicbrainz(artist: str, album: str, on_progress=None) -> list[dict]:
    """Return up to 3 release-group candidates with year and artist country.

    An empty list means MusicBrainz has nothing that matches — either the
    search came back empty or nothing it returned was actually this record.
    It raises
    MusicBrainzUnavailable when MusicBrainz could not be reached at all —
    the caller must not word that as "nothing matched".

    on_progress, when given, is called as on_progress(done, total) — once when
    the search returns and the candidate count is known, then once per
    candidate detailed. It exists so a streaming caller can show which of the
    four rate-limited lookups is in flight; these calls are internal and
    invisible from outside otherwise.
    """
    if not artist:
        return []

    payload = _mb_get("/release-group/", {"query": _mb_query(artist, album),
                                          "limit": 5})
    groups = (payload or {}).get("release-groups") or []
    if not groups:
        return []

    candidates = []
    country_cache: dict = {}
    # Ranked before the cut, not after: the exact match is regularly not the hit
    # MusicBrainz put first, so truncating first can drop the right answer.
    ranked = _rank_candidates(groups, album, artist)[:3]
    # The search is itself one of the rate-limited lookups, so it counts as
    # progress the moment it lands — total is only knowable from here on.
    if on_progress:
        on_progress(0, len(ranked))
    for group in ranked:
        credit = (group.get("artist-credit") or [{}])[0].get("artist") or {}
        released = group.get("first-release-date") or ""
        candidates.append({
            "mbid": group.get("id"),
            "year": released[:4] if len(released) >= 4 else None,
            "country": _artist_country(credit.get("id"), country_cache)
                       if credit.get("id") else None,
            "label": None,
            "artist": credit.get("name") or artist,
            "album_name": group.get("title") or album,
            # Carried to the form so a Single or an EP can say so on the card
            # rather than looking like the LP the user is holding.
            "type": group.get("primary-type"),
        })
        if on_progress:
            on_progress(len(candidates), len(ranked))
    return candidates


def resolve_album(artist: str, album: str) -> dict | None:
    """The release group an artist + album names, or None. One MusicBrainz call.

    The wishlist scan's lookup: same query and ranking as lookup_musicbrainz,
    but only the top hit and no artist-country call, because a playlist can
    name a hundred albums and every call here waits a second on the throttle.
    Raises MusicBrainzUnavailable like lookup_musicbrainz does.
    """
    if not artist or not album:
        return None
    payload = _mb_get("/release-group/", {"query": _mb_query(artist, album), "limit": 5})
    groups = (payload or {}).get("release-groups") or []
    ranked = _rank_candidates(groups, album, artist)[:1]
    if not ranked:
        return None
    group = ranked[0]
    credit = (group.get("artist-credit") or [{}])[0].get("artist") or {}
    released = group.get("first-release-date") or ""
    return {"mbid": group.get("id"),
            "year": released[:4] if len(released) >= 4 else None,
            "artist": credit.get("name") or artist,
            "album_name": group.get("title") or album}


# A full discography for a prolific artist is about thirty release groups;
# forty leaves headroom without turning the results grid into a scroll marathon.
MB_SEARCH_LIMIT = 40


def lookup_artist(name: str) -> dict | None:
    """Top artist match as {"mbid", "name", "country"}, or None.

    Raises MusicBrainzUnavailable, like every other _mb_get caller.
    """
    if not name:
        return None
    payload = _mb_get("/artist/", {"query": f"artist:({_lucene_escape(name)})",
                                   "limit": 5})
    artists = (payload or {}).get("artists") or []
    candidates = [a for a in artists if (a.get("score") or 0) >= MB_MIN_SCORE]
    if not candidates:
        return None

    # MusicBrainz's own order is score alone, and an unquoted OR query can get
    # that wrong the same way _rank_candidates already documents for release
    # groups: searching "Bob Marley" scores Bob Dylan — whose alias list is
    # dense with "Bob" and "Dylan" — at 100, ahead of the real Bob Marley at
    # 97. An exact name (or alias) match outranks a raw score, the same
    # precedent as an exact title there.
    wanted = _normalise(name)
    best = next((a for a in candidates
                if _normalise(a.get("name") or "") == wanted
                or any(_normalise(alias.get("name") or "") == wanted
                       for alias in a.get("aliases") or [])),
               candidates[0])
    return {"mbid": best.get("id"), "name": best.get("name") or name,
            "country": best.get("country")}


# Mixtapes, DJ mixes and remixes are never wanted: MusicBrainz returns every
# score-100 group in arbitrary order, so for an artist with more than
# MB_SEARCH_LIMIT of them the limit cuts at random. Measured live, The Weeknd
# has 56 matches without these exclusions (40 came back, all mixtapes, none of
# Starboy / After Hours / Dawn FM) and 12 with them.
_NOT_RECORDS = (" AND -secondarytype:Mixtape\\/Street"
                " AND -secondarytype:DJ-mix AND -secondarytype:Remix")

# Live albums and compilations shown under an artist's studio albums. They are
# records like any other, but a famous name has hundreds of them, so they are
# asked for apart, where they cannot push the studio albums out of the limit,
# and the ones issued most often are kept.
MB_EXTRAS_FETCHED = 100
MB_EXTRAS_SHOWN = 20


def _group_type(group: dict) -> str | None:
    """What the card calls it: "Live", "Compilation", else the primary type."""
    secondary = group.get("secondary-types") or []
    for kind in ("Live", "Compilation"):
        if kind in secondary:
            return kind
    return group.get("primary-type")


def _live_and_compilations(mbid: str) -> list[dict]:
    """An artist's live albums and compilations, the most-issued ones only.

    Never raises: the studio albums are already in hand, and losing them to a
    busy MusicBrainz over the extras would be a bad trade.
    """
    query = (f"arid:{mbid} AND primarytype:Album AND status:official"
             " AND (secondarytype:Compilation OR secondarytype:Live)"
             + _NOT_RECORDS)
    try:
        payload = _mb_get("/release-group/", {"query": query,
                                              "limit": MB_EXTRAS_FETCHED})
    except MusicBrainzUnavailable:
        logger.warning("No live albums or compilations for %s", mbid)
        return []
    groups = (payload or {}).get("release-groups") or []
    groups.sort(key=lambda g: -(g.get("count") or 0))
    return groups[:MB_EXTRAS_SHOWN]


def lookup_discography(mbid: str, album: str | None = None) -> list[dict]:
    """Release groups for one artist: studio albums, then live and compilations.

    Chronological inside each, undated last. With an `album`, the groups of any
    kind whose title matches it.

    Rows match lookup_musicbrainz's shape so the client renders them with the
    same card, plus `credited`/`canonical` for duplicate matching.

    The search is by arid rather than by artist name: `artist:(Jorge Ben)`
    returns thousands of groups all scoring 100, because the parenthesised
    fuzzy match only discriminates when it is paired with a release title.
    """
    if not mbid:
        return []

    query = f"arid:{mbid} AND primarytype:Album"
    if album:
        # Any kind of album: somebody asking for "Live at Carnegie Hall" by
        # name used to be told it did not exist.
        query += _NOT_RECORDS + f" AND releasegroup:({_lucene_escape(album)})"
    else:
        query += (" AND -secondarytype:Compilation AND -secondarytype:Live"
                  + _NOT_RECORDS)

    payload = _mb_get("/release-group/", {"query": query,
                                          "limit": MB_SEARCH_LIMIT})
    groups = (payload or {}).get("release-groups") or []
    if album:
        # releasegroup:(a b c) is an OR over the words, so without this "Live at
        # Carnegie Hall" brings back everything the artist did live.
        extras = []
        groups = [g for g in groups if _title_match(
            album, g.get("title") or "", "") >= MB_MIN_TITLE_MATCH] or groups
    else:
        extras = _live_and_compilations(mbid)

    country_cache: dict = {}

    def rows_for(found: list[dict]) -> list[dict]:
        rows = []
        for group in found:
            credit = (group.get("artist-credit") or [{}])[0]
            artist = credit.get("artist") or {}
            canonical = artist.get("name") or ""
            # The name printed on THIS release. MusicBrainz canonicalises the
            # artist ("Jorge Ben Jor") but the sleeve — and the collection — say
            # "Jorge Ben". Using the canonical name here would split the artist
            # across two crates on the shelf and defeat find_duplicate.
            credited = credit.get("name") or canonical
            released = group.get("first-release-date") or ""
            rows.append({
                "mbid": group.get("id"),
                "year": released[:4] if len(released) >= 4 else None,
                "country": _artist_country(artist.get("id"), country_cache)
                           if artist.get("id") else None,
                "label": None,
                "artist": credited,
                "credited": credited,
                "canonical": canonical,
                "album_name": group.get("title") or "",
                "type": _group_type(group),
            })
        # Chronological, with undated groups last rather than first: "" sorts
        # before every real year, and a compilation MusicBrainz never dated is
        # not what the collector is looking for at the top of the grid.
        rows.sort(key=lambda r: (r["year"] is None, r["year"] or ""))
        return rows

    return rows_for(groups) + rows_for(extras)


COVER_TIMEOUT = 4.0


def _download_image(url: str) -> str | None:
    """Download an image URL and return it as a base64 data URI."""
    try:
        response = requests.get(url, timeout=COVER_TIMEOUT)
    except requests.RequestException:
        # fetch_cover never raises; log so a persistently unreachable art
        # source is visible instead of just producing coverless candidates.
        logger.warning("Cover image download failed", exc_info=True)
        return None
    if response.status_code != 200 or not response.content:
        return None
    media_type = response.headers.get("Content-Type", "image/jpeg").split(";")[0]
    encoded = base64.b64encode(response.content).decode("ascii")
    return f"data:{media_type};base64,{encoded}"


def _itunes_artwork_url(artist: str, album: str) -> str | None:
    try:
        response = requests.get(
            "https://itunes.apple.com/search",
            params={"term": f"{artist} {album}", "entity": "album", "limit": 5},
            timeout=COVER_TIMEOUT,
        )
        results = response.json().get("results") or []
    except (requests.RequestException, ValueError):
        logger.warning(
            "iTunes artwork lookup failed for %r / %r", artist, album, exc_info=True
        )
        return None
    # iTunes answers with its nearest guess when it does not have the album, and
    # that guess is another record's sleeve. No cover beats the wrong one.
    hit = next((r for r in results
                if _title_match(album, r.get("collectionName") or "", artist)
                >= MB_MIN_TITLE_MATCH
                and (_title_words(artist) - _GENERIC_WORDS
                     & _title_words(r.get("artistName"))
                     or _title_words(artist) == {"various", "artists"})), None)
    art = (hit or {}).get("artworkUrl100")
    return art.replace("100x100bb", "600x600bb") if art else None


def fetch_cover(candidate: dict, spotify_image_url: str | None = None) -> str | None:
    """Return cover art as a base64 data URI, or None if every source misses."""
    mbid = candidate.get("mbid")
    if mbid:
        cover = _download_image(
            f"https://coverartarchive.org/release-group/{mbid}/front-500"
        )
        if cover:
            return cover

    itunes_url = _itunes_artwork_url(
        candidate.get("artist", ""), candidate.get("album_name", "")
    )
    if itunes_url:
        cover = _download_image(itunes_url)
        if cover:
            return cover

    if spotify_image_url:
        return _download_image(spotify_image_url)
    return None


# Cover art is the only part of a search that fans out. The pool touches no
# MusicBrainz endpoint — Cover Art Archive is a different host and
# _download_image does not throttle — so it never contends with _mb_lock.
COVER_WORKERS = 8

# fetch_cover's iTunes fallback is one HTTP call per miss, and forty of those
# inside a few seconds is what gets an IP throttled. A row nobody scrolls to
# also does not need its bytes paid for.
COVER_FETCH_LIMIT = 24


def search_covers(rows: list[dict]) -> None:
    """Fill `cover_data` on each row, in parallel, in place.

    Never raises: a search that found the releases is still worth showing
    when the artwork does not arrive.
    """
    for row in rows:
        row["cover_data"] = None
    wanted = rows[:COVER_FETCH_LIMIT]
    if not wanted:
        return

    def one(row):
        try:
            return fetch_cover(row)
        except Exception:
            logger.warning("Cover fetch failed for %r", row.get("album_name"),
                           exc_info=True)
            return None

    with concurrent.futures.ThreadPoolExecutor(
            max_workers=COVER_WORKERS) as pool:
        # Map preserves input order regardless of completion order.
        for row, cover in zip(wanted, pool.map(one, wanted)):
            row["cover_data"] = cover


# Identifying a record is the one call here that needs knowledge rather than
# reading, so it gets the strongest model. The first version asked a smaller one
# to report only what was printed and to return null otherwise, and the scan
# came back empty on records the same model family names at a glance in a chat.
VISION_MODEL = "claude-opus-5-6"
GENRE_MODEL = "claude-haiku-4-5"

# "direct" turns off the tool's result filtering, which runs inside a code
# sandbox: a lookup of one record does not need it and the sandbox is slower.
_WEB_SEARCH = {"type": "web_search_20260318", "name": "web_search",
               "max_uses": 2, "allowed_callers": ["direct"]}

# Seconds one identification may take, with the web and without. Together with
# the MusicBrainz half they have to fit inside gunicorn's --timeout: a worker
# over it is killed and the scan, already billed, is lost.
IDENTIFY_WEB_SECONDS = 60
IDENTIFY_PLAIN_SECONDS = 30

# A turn that stops to let the web search run on is resumed, but not forever.
_MAX_RESUMES = 3

# Unsure means "one of these", not "here is a list".
MAX_IDENTIFIED = 3
MAX_DISCOGRAPHY = 12

_CONFIDENCE = ("sure", "likely", "guess")

_RECORD_RULES = (
    "You identify vinyl records for a collector's catalogue.\n"
    "Use everything you have: the text on the sleeve, the artwork, the label, "
    "the catalogue number, and what you know about music. Lettering you cannot "
    "read does not stop you from naming a sleeve you recognise.\n\n"
    "When you are not sure which record it is, or do not know its year, "
    "search the web before answering. When you are sure, answer straight away.\n\n"
    "How to fill each record:\n"
    "- artist: as credited on the record. For a compilation or soundtrack by "
    "several artists, write \"Various Artists\".\n"
    "- album_name: the title as printed, without edition notes.\n"
    "- year: when the album first came out, not when this copy was pressed.\n"
    "- country: the artist's home country as a two-letter ISO code, not where "
    "this copy was pressed.\n"
    "- label and catalog_number: of this copy, when you can read them; "
    "otherwise null.\n"
    "- confidence: \"sure\" when you would bet on it, \"likely\" when it "
    "probably is, \"guess\" when it only might be.\n"
    "Use null for a detail you do not know.\n\n"
    "If you are sure, give that one record. If you are not, give up to three "
    "real records it could be, most likely first; a guess marked as one is "
    "more useful to the collector than an empty answer. Every record must be "
    "one that exists.\n\n"
    "note: one short sentence in English for the collector, only when "
    "something is uncertain; otherwise null."
)

_SLEEVE_SYSTEM = _RECORD_RULES + (
    "\n\nThe collector sends a photo: usually the front cover, sometimes the "
    "back, the spine, the centre label or a price tag. If it does not show a "
    "record at all, return no records."
)

_SEARCH_SYSTEM = _RECORD_RULES + (
    "\n\nThe collector types what they are looking for, often loosely or "
    "misspelt, in any language.\n"
    "- If it names only an artist, put the artist's usual spelling in "
    "artist_only and return no records: the discography is looked up "
    "elsewhere.\n"
    "- Otherwise set artist_only to null and identify the record. Live albums, "
    "compilations and soundtracks count as much as studio albums."
)

_DISCOGRAPHY_SYSTEM = _RECORD_RULES + (
    "\n\nThis time the collector wants to browse one artist, and the usual "
    "music database could not help. Ignore the limit of three: list up to "
    f"{MAX_DISCOGRAPHY} of the artist's albums that came out on vinyl, best "
    "known first, live albums and compilations included."
)


def _anthropic_client():
    key = os.environ.get("ANTHROPIC_API_KEY")
    if not key:
        raise RuntimeError("ANTHROPIC_API_KEY is not set")
    return anthropic.Anthropic(api_key=key)


def _record_usage(usage_out, model: str, response) -> None:
    """Append one call's token counts to a caller-supplied ledger.

    Never raises and never blocks the scan: accounting must not be able to
    fail a request the user already paid for. A response whose usage is absent
    or not countable is skipped rather than recorded as zero, so a missing row
    means "not measured" instead of "cost nothing".
    """
    if usage_out is None:
        return
    usage = getattr(response, "usage", None)
    input_tokens = getattr(usage, "input_tokens", None)
    output_tokens = getattr(usage, "output_tokens", None)
    if not isinstance(input_tokens, int) or not isinstance(output_tokens, int):
        logger.warning("No countable usage on the %s response", model)
        return
    call = {"model": model, "input_tokens": input_tokens,
            "output_tokens": output_tokens}
    # Web searches are billed per search, on top of the tokens.
    searches = getattr(getattr(usage, "server_tool_use", None),
                       "web_search_requests", None)
    if isinstance(searches, int) and searches > 0:
        call["searches"] = searches
    usage_out.append(call)


def _record_schema(genres: list[str], with_artist_only: bool = False) -> dict:
    nullable_string = {"type": ["string", "null"]}
    fields = {
        "artist": nullable_string,
        "album_name": nullable_string,
        "year": nullable_string,
        "country": nullable_string,
        # anyOf, NOT {"type": ["string","null"], "enum": genres}: `type` and
        # `enum` are ANDed, so null would fail the enum and be unreachable,
        # forcing the model to invent a genre it was told to omit.
        "genre": {"anyOf": [{"type": "string", "enum": genres},
                            {"type": "null"}]},
        "label": nullable_string,
        "catalog_number": nullable_string,
        "confidence": {"type": "string", "enum": list(_CONFIDENCE)},
    }
    # No maxItems on the list: structured outputs reject it. The prompt states
    # the limit and _clean_records enforces it.
    top = {
        "records": {"type": "array", "items": {
            "type": "object", "properties": fields,
            "required": list(fields), "additionalProperties": False}},
        "note": nullable_string,
    }
    if with_artist_only:
        top["artist_only"] = nullable_string
    return {"type": "object", "properties": top, "required": list(top),
            "additionalProperties": False}


def _media_type_and_data(data_uri: str) -> tuple[str, str]:
    header, _, payload = data_uri.partition(",")
    media_type = header.split(":")[1].split(";")[0] if ":" in header else "image/jpeg"
    return media_type, payload


def _text(value) -> str | None:
    """A model-supplied string, trimmed, or None for anything else."""
    if not isinstance(value, str):
        return None
    return " ".join(value.split()) or None


def _clean_records(raw, genres: list[str], limit: int) -> list[dict]:
    """The model's records, with every field either well-formed or None.

    The schema constrains shape, not sense: a year can still arrive as "c.1974"
    and a country as "Brazil", and both go straight into the form.
    """
    records = []
    for row in raw if isinstance(raw, list) else []:
        if not isinstance(row, dict):
            continue
        record = {key: _text(row.get(key)) for key in
                  ("artist", "album_name", "label", "catalog_number")}
        if not record["artist"] and not record["album_name"]:
            continue
        year = re.search(r"(?:19|20)\d\d", str(row.get("year") or ""))
        country = (_text(row.get("country")) or "").upper()
        confidence = row.get("confidence")
        record["year"] = year.group(0) if year else None
        record["country"] = country if re.fullmatch(r"[A-Z]{2}", country) else None
        record["genre"] = row.get("genre") if row.get("genre") in genres else None
        record["confidence"] = confidence if confidence in _CONFIDENCE else "guess"
        records.append(record)
    return records[:limit]


class _TookTooLong(Exception):
    """An identification ran past its time budget."""


def _ask_claude(client, system: str, content: list, schema: dict, effort: str,
                web: bool, usage_out: list | None, on_progress) -> dict:
    """One identification, resumed for as long as the web search needs."""
    messages = [{"role": "user", "content": content}]
    request = {
        "model": VISION_MODEL,
        # A ceiling, not a spend: thinking comes out of it too, and a tight one
        # can be used up before there is any answer to parse.
        "max_tokens": 16000,
        "system": system,
        "output_config": {"effort": effort,
                          "format": {"type": "json_schema", "schema": schema}},
    }
    seconds = IDENTIFY_PLAIN_SECONDS
    if web:
        seconds = IDENTIFY_WEB_SECONDS
        request["tools"] = [_WEB_SEARCH]
        # A nude or violent sleeve can trip the model's safety check; this has
        # another model answer instead of the scan coming back refused.
        request["betas"] = ["server-side-fallback-2026-07-01"]
        request["fallbacks"] = "default"
    deadline = time.monotonic() + seconds

    response = None
    for _ in range(_MAX_RESUMES + 1):
        # Streamed so that a search can be reported while it runs, and so the
        # time budget is checked as events arrive instead of after the fact.
        with client.beta.messages.stream(messages=messages, timeout=seconds,
                                         **request) as stream:
            for event in stream:
                if time.monotonic() > deadline:
                    _record_usage(usage_out, VISION_MODEL,
                                  stream.current_message_snapshot)
                    raise _TookTooLong()
                block = getattr(event, "content_block", None)
                if (on_progress and event.type == "content_block_start"
                        and getattr(block, "type", None) == "server_tool_use"):
                    on_progress("searching the web")
            response = stream.get_final_message()
        # Recorded before the response is parsed, not after: the call was billed
        # the moment it came back, and a parse failure must not lose the row.
        _record_usage(usage_out, VISION_MODEL, response)
        if response.stop_reason != "pause_turn":
            break
        messages = messages + [{"role": "assistant", "content": response.content}]

    if response.stop_reason != "end_turn":
        raise RuntimeError(f"Claude stopped early ({response.stop_reason})")
    # The LAST text block: with a search in the turn, an earlier one can hold
    # whatever was written around it.
    texts = [b.text for b in response.content if b.type == "text"]
    try:
        answer = json.loads(texts[-1])
    except (IndexError, ValueError) as e:
        raise RuntimeError(f"Could not parse Claude's answer: {e}") from e
    if not isinstance(answer, dict):
        raise RuntimeError("Could not parse Claude's answer")
    return answer


def _identify(system: str, content: list, schema: dict, effort: str,
              usage_out: list | None, on_progress=None) -> dict:
    """Ask with the web at hand; if that fails, ask again without it.

    The second call is what keeps a scan working when the search tool is off
    for the account, is down, or is slow. Anything that would fail the same way
    twice (a bad key, no credit, a rate limit) is not worth a second wait.
    """
    client = _anthropic_client().with_options(max_retries=1)
    try:
        return _ask_claude(client, system, content, schema, effort, True,
                           usage_out, on_progress)
    except (anthropic.AuthenticationError, anthropic.PermissionDeniedError,
            anthropic.RateLimitError):
        raise
    except (anthropic.APIError, _TookTooLong, RuntimeError):
        logger.warning("Identification with web search failed, retrying without",
                       exc_info=True)
    if on_progress:
        on_progress("answering without the web")
    try:
        return _ask_claude(client, system, content, schema, "low", False,
                           usage_out, None)
    except (_TookTooLong, anthropic.APITimeoutError) as e:
        raise RuntimeError("Claude took too long — try again") from e


def _collector_text(hint: str | None, rejected: list | None) -> str:
    """What the collector added in words, as lines under the question."""
    lines = []
    if rejected:
        lines.append("Already suggested, and the collector says it is none of these:")
        lines += [f"- {r.get('artist') or '?'} — {r.get('album_name') or '?'}"
                  for r in rejected]
    if hint:
        lines.append(f"The collector, who has the record in hand, says: {hint}")
    return "\n".join(lines)


def extract_from_image(image_data_uri: str, genres: list[str],
                       usage_out: list | None = None, hint: str | None = None,
                       rejected: list | None = None, on_progress=None) -> dict:
    """Identify the record in a photo.

    Returns the best match's fields at the top level, plus `records` (that one
    first, then the alternatives when Claude is unsure) and `note`. Every field
    is None and `records` is empty when the photo shows no record.

    `hint` is anything the collector typed along with the photo; `rejected` is
    what an earlier look suggested and they turned down. Pass ``usage_out`` to
    have each call's token counts appended to it.
    """
    media_type, data = _media_type_and_data(image_data_uri)
    extra = _collector_text(hint, rejected)
    answer = _identify(
        _SLEEVE_SYSTEM,
        [{"type": "image",
          "source": {"type": "base64", "media_type": media_type, "data": data}},
         {"type": "text",
          "text": "Which record is this?" + (f"\n\n{extra}" if extra else "")}],
        _record_schema(genres), "medium", usage_out, on_progress)
    records = _clean_records(answer.get("records"), genres, MAX_IDENTIFIED)
    best = records[0] if records else dict.fromkeys(
        ("artist", "album_name", "genre", "label", "catalog_number", "year",
         "country", "confidence"))
    return {**best, "records": records, "note": _text(answer.get("note"))}


def _genre_schema(genres: list[str]) -> dict:
    """JSON schema for classify_genre's single-field response.

    anyOf, NOT {"type": ["string","null"], "enum": genres}: `type` and `enum`
    are ANDed, so null would fail the enum and be unreachable, forcing the
    model to invent a genre it was told to omit.
    """
    return {
        "type": "object",
        "properties": {
            "genre": {"anyOf": [{"type": "string", "enum": genres},
                                 {"type": "null"}]},
        },
        "required": ["genre"],
        "additionalProperties": False,
    }


def classify_genre(artist: str, album: str, genres: list[str],
                   usage_out: list | None = None) -> str | None:
    """Pick the best-fitting genre from the app's genre list (genres.GENRES).

    Pass ``usage_out`` to have this call's token counts appended to it.
    """
    if not genres:
        return None
    try:
        client = _anthropic_client()
        response = client.messages.create(
            model=GENRE_MODEL,
            max_tokens=256,
            system="Classify the record into exactly one of the supplied "
                   "genres. Return null if none fit.",
            # No "effort" here: output_config.effort errors on Haiku 4.5 (and
            # Sonnet 4.5). It is only valid from Opus 4.5 / the 4.6+ family
            # upwards, so adding it back would 400 every genre call — and the
            # except below would swallow it. Structured outputs
            # (output_config.format) are fine on every model.
            output_config={
                "format": {"type": "json_schema", "schema": _genre_schema(genres)},
            },
            messages=[{"role": "user", "content": f"Artist: {artist}\nAlbum: {album}"}],
        )
        _record_usage(usage_out, GENRE_MODEL, response)
        text = next(b.text for b in response.content if b.type == "text")
        genre = json.loads(text).get("genre")
    except Exception:
        # classify_genre never raises — the scan degrades to an empty genre
        # field. Log it: an always-failing call (a rejected parameter, a bad
        # key) is otherwise indistinguishable from "no genre fits".
        logger.warning(
            "Genre classification failed for %r / %r", artist, album, exc_info=True
        )
        return None
    # Second line of defence: even though the schema constrains the model's
    # output, don't trust it blindly — only ever return a genre that is
    # actually in the caller's vocabulary.
    return genre if genre in genres else None


TRACKLIST_MODEL = "claude-haiku-4-5"

_TRACKLIST_SYSTEM = (
    "You give the tracklist of a vinyl LP, so its songs can be found on Spotify.\n"
    "Rules:\n"
    "1. The ORIGINAL LP's running order, side by side: A and B for one disc, "
    "C and D for a second, and so on.\n"
    "2. Song titles as printed on the original release, without durations, "
    "numbering or credits.\n"
    "3. If you do not know this exact record, return an empty list. Never "
    "guess or borrow another album's songs."
)

_TRACKLIST_SCHEMA = {
    "type": "object",
    "properties": {
        "tracks": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {"side": {"type": "string"}, "title": {"type": "string"}},
                "required": ["side", "title"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["tracks"],
    "additionalProperties": False,
}


def suggest_tracklist(artist: str, album: str, year: str,
                      usage_out: list | None = None) -> dict | None:
    """{tracks: [{side, title}], disc_count} for a record, or None if Claude
    does not know it or the call fails. Never raises: the owner can still type
    the tracklist in by hand. Rows without a title or a side letter are dropped.
    """
    try:
        client = _anthropic_client()
        response = client.messages.create(
            model=TRACKLIST_MODEL,
            max_tokens=2048,
            system=_TRACKLIST_SYSTEM,
            # No "effort": it 400s on Haiku 4.5 (see classify_genre).
            output_config={"format": {"type": "json_schema", "schema": _TRACKLIST_SCHEMA}},
            messages=[{"role": "user", "content":
                       f"Artist: {artist}\nAlbum: {album}" + (f"\nYear: {year}" if year else "")}],
        )
        _record_usage(usage_out, TRACKLIST_MODEL, response)
        text = next(b.text for b in response.content if b.type == "text")
        raw = json.loads(text).get("tracks") or []
    except Exception:
        logger.warning("Tracklist suggestion failed for %r / %r", artist, album, exc_info=True)
        return None
    tracks = []
    for row in raw:
        side = str(row.get("side") or "").strip().upper()[:1]
        title = " ".join(str(row.get("title") or "").split())
        if title and "A" <= side <= "Z":
            tracks.append({"side": side, "title": title})
    if not tracks:
        return None
    last = max(ord(t["side"]) - ord("A") for t in tracks)
    return {"tracks": tracks, "disc_count": last // 2 + 1}


def parse_search_query(query: str, usage_out: list | None = None,
                       genres: list[str] | None = None, hint: str | None = None,
                       rejected: list | None = None, on_progress=None) -> dict:
    """A loose query to {"artist", "album", "records", "note"}.

    `album` is None and `records` empty when the query names only an artist.

    Unlike classify_genre this DOES raise: an unparsed query has no useful
    degraded form — there is nothing to look up or to show.
    """
    query = (query or "").strip()
    if not query:
        raise ValueError("Type an artist or album name")

    genres = genres or []
    extra = _collector_text(hint, rejected)
    answer = _identify(
        _SEARCH_SYSTEM,
        [{"type": "text", "text": query + (f"\n\n{extra}" if extra else "")}],
        _record_schema(genres, with_artist_only=True), "low", usage_out, on_progress)

    records = _clean_records(answer.get("records"), genres, MAX_IDENTIFIED)
    artist_only = _text(answer.get("artist_only"))
    if records:
        artist, album = records[0]["artist"], records[0]["album_name"]
    else:
        artist, album = artist_only, None
    if not artist and not album:
        raise ValueError(f"Couldn't tell what {query!r} means")
    return {"artist": artist, "album": album, "records": records,
            "note": _text(answer.get("note"))}


def suggest_discography(artist: str, genres: list[str],
                        usage_out: list | None = None, on_progress=None) -> list[dict]:
    """An artist's records from Claude, for when MusicBrainz has none to give.

    Never raises: it is already the fallback, and the caller knows what to say
    about an empty list.
    """
    try:
        answer = _identify(
            _DISCOGRAPHY_SYSTEM,
            [{"type": "text", "text": f"Artist: {artist}"}],
            _record_schema(genres), "low", usage_out, on_progress)
    except Exception:
        logger.warning("No discography from Claude for %r", artist, exc_info=True)
        return []
    return _clean_records(answer.get("records"), genres, MAX_DISCOGRAPHY)


# ── putting the two sources together ──────────────────────────────────────────

def _bare_title(value: str | None) -> str:
    return _normalise(_TITLE_TAIL.sub(" ", value or ""))


def _same_record(record: dict, row: dict) -> bool:
    """Whether a MusicBrainz row is the record Claude named.

    The title has to be the same; the artist only has to share a word, because
    MusicBrainz credits "Jorge Ben Jor" where the sleeve says "Jorge Ben" and a
    composer where the sleeve says "Various Artists".
    """
    title = _bare_title(record.get("album_name"))
    if not title or _bare_title(row.get("album_name")) != title:
        return False
    artist = _title_words(record.get("artist"))
    if not artist or artist == {"various", "artists"}:
        return True
    return bool((artist - _GENERIC_WORDS or artist)
                & (_title_words(row.get("artist")) | _title_words(row.get("credited"))))


def _first_released(record: dict, row: dict) -> str | None:
    """The year to believe when both sources have one.

    MusicBrainz dates a record by the earliest pressing somebody catalogued,
    which for a thinly covered one is a reissue, so an earlier year Claude is
    sure of wins. A later one never does.
    """
    ours, theirs = record.get("year"), row.get("year")
    if ours and theirs:
        return ours if record.get("confidence") == "sure" and ours < theirs else theirs
    return theirs or ours


def merge_candidates(records: list[dict], rows: list[dict]) -> list[dict]:
    """Claude's records first, each carrying whatever MusicBrainz adds to it.

    Then the MusicBrainz rows left over. So a record MusicBrainz never heard of
    is still on screen, and one it does know keeps its mbid, which is what the
    cover and the pressing lookups need. `identified` marks Claude's own.
    """
    left = list(rows)
    merged = []
    for record in records:
        row = next((r for r in left if _same_record(record, r)), None)
        if row is not None:
            left.remove(row)
        known = row or {}
        merged.append({
            "mbid": None, "type": None,
            **known,
            # Named the way the sleeve does, not the way MusicBrainz does: the
            # shelf files "Jorge Ben", and "Jorge Ben Jor" would be a second
            # crate. Its spelling is kept for spotting a duplicate.
            "artist": record.get("artist") or known.get("artist") or "",
            "album_name": record.get("album_name") or known.get("album_name") or "",
            "credited": record.get("artist") or known.get("credited"),
            "canonical": known.get("canonical") or known.get("artist"),
            "year": _first_released(record, known),
            "country": known.get("country") or record.get("country"),
            "label": record.get("label"),
            "catalog_number": record.get("catalog_number"),
            "genre": record.get("genre"),
            "confidence": record.get("confidence"),
            "identified": True,
        })
    return merged + left


# ── was it ever pressed? ──────────────────────────────────────────────────────
# A release group is the abstract album and carries no format: MusicBrainz
# files a streaming-only remix and a 1977 LP in the same shape, which is why a
# search by artist name used to hand back records that do not exist as records.
# The pressings live one level down, on releases, which is where `format` is.
# So this is a second lookup, not a filter on the first — and its answer is
# only ever half of the badge, because MusicBrainz not having a pressing is
# not the same as there never having been one. See _vinyl_status.

# MusicBrainz indexes a format as its whole name rather than as words.
# Measured against the live API for Pink Floyd's "Animals": format:vinyl
# returns 1 release and format:vinyl* returns 1, while these four names ORed
# together return 31. A bare or prefixed term looks like it works and silently
# confirms almost nothing.
VINYL_FORMATS = ('12" Vinyl', '7" Vinyl', '10" Vinyl', 'Vinyl')

# 100 is the release search's page ceiling, and three pages is the whole
# budget: each costs a throttled second, and a prolific artist — Pink Floyd
# has 605 vinyl album releases — would otherwise add seven of them to a single
# search. Groups the sweep never reaches fall through to confirm_vinyl, not
# to "no".
MB_VINYL_LIMIT = 100
MB_VINYL_PAGES = 3


def _vinyl_format_clause() -> str:
    """Every vinyl format as a quoted phrase, ORed into one parenthesised term.

    Parenthesised so the ORs cannot bind looser than the AND beside them, and
    the inch mark escaped or the phrase would end at `12`.
    """
    names = " OR ".join('format:"%s"' % f.replace('"', '\\"')
                        for f in VINYL_FORMATS)
    return f"({names})"


def _rgids_in(payload: dict) -> tuple[set, int]:
    """The release groups a release-search page covers, and how long it was."""
    releases = (payload or {}).get("releases") or []
    found = {(r.get("release-group") or {}).get("id") for r in releases}
    return found - {None}, len(releases)


def vinyl_rgids(rgids: list) -> set:
    """Which of these release groups have at least one vinyl pressing.

    One query for the whole list — three candidates must not cost three
    seconds of MusicBrainz throttle. Never raises: an unreachable MusicBrainz
    confirms nothing, which leaves the verdict to confirm_vinyl rather than
    standing in as evidence that nothing was pressed.
    """
    wanted = [r for r in rgids if r]
    if not wanted:
        return set()

    query = ("(" + " OR ".join(f"rgid:{r}" for r in wanted) + ")"
             f" AND {_vinyl_format_clause()}")
    try:
        payload = _mb_get("/release/", params={"query": query,
                                               "limit": MB_VINYL_LIMIT})
    except MusicBrainzUnavailable:
        logger.warning("MusicBrainz unavailable for the vinyl lookup")
        return set()

    found, _ = _rgids_in(payload)
    return found & set(wanted)


def vinyl_rgids_for_artist(arid: str, wanted: set) -> set:
    """Sweep one artist's vinyl releases page by page, stopping early.

    Restricted to the same universe lookup_discography draws from, albums of
    every kind: sweeping wider would spend the page budget on pressings of rows
    nobody can see. Returns whatever it confirmed — a sweep cut short by an unreachable
    MusicBrainz keeps what it already had.
    """
    if not arid:
        return set()

    query = (f"arid:{arid} AND primarytype:Album"
             f" AND {_vinyl_format_clause()}")
    found: set = set()
    for page in range(MB_VINYL_PAGES):
        try:
            payload = _mb_get("/release/", params={
                "query": query,
                "limit": MB_VINYL_LIMIT,
                "offset": page * MB_VINYL_LIMIT,
            })
        except MusicBrainzUnavailable:
            logger.warning("Vinyl sweep for %s cut short", arid)
            break
        page_rgids, seen = _rgids_in(payload)
        found |= page_rgids
        # Nothing left to page, or every row on screen is already accounted
        # for — the rest of this artist's pressings are nobody's question.
        if seen < MB_VINYL_LIMIT or (wanted and wanted <= found):
            break
    return found


VINYL_MODEL = "claude-haiku-4-5"

_VINYL_SYSTEM = (
    "You judge whether a record was ever manufactured on vinyl.\n"
    "Rules:\n"
    "1. Judge the album, not one pressing: any vinyl issue of it, in any "
    "country or era, counts — an original LP, a later reissue, a limited "
    "repress.\n"
    "2. Answer \"no\" only where you are confident there has never been one. "
    "A CD-only or streaming-only release, most often from 1985 to 2005.\n"
    "3. Answer \"unsure\" when you do not know the album. Never reason from "
    "the artist alone: a band with fifteen LPs can still have a digital-only "
    "record, and one with none can still have had a single repressed.\n"
    "4. One verdict per numbered release, in the order given."
)

_VINYL_SCHEMA = {
    "type": "object",
    "properties": {
        "verdicts": {
            "type": "array",
            "items": {"type": "string", "enum": ["yes", "no", "unsure"]},
        },
    },
    "required": ["verdicts"],
    "additionalProperties": False,
}

_VINYL_VERDICTS = frozenset({"yes", "no", "unsure"})


def confirm_vinyl(releases: list, usage_out: list | None = None) -> list:
    """One verdict per release, in order: "yes" | "no" | "unsure".

    Batched into a single call: forty releases are one act and are priced as
    one, the same way the genre pass over a search is.

    Never raises, and degrades to "unsure" rather than "no" — a search that
    found the releases is still worth showing, and badging a whole grid "no
    vinyl" because the API was down would be a confident lie. Same reason
    classify_genre swallows its failures.
    """
    if not releases:
        return []

    lines = []
    for i, release in enumerate(releases, 1):
        row = release or {}
        parts = [row.get("artist") or "?", row.get("album_name") or "?"]
        if row.get("year"):
            parts.append(str(row["year"]))
        lines.append(f"{i}. " + " — ".join(parts))

    verdicts: list = []
    try:
        client = _anthropic_client()
        # Enough for one short word per release plus the JSON scaffolding.
        response = client.messages.create(
            model=VINYL_MODEL,
            max_tokens=16 * len(releases) + 64,
            system=_VINYL_SYSTEM,
            output_config={
                "format": {"type": "json_schema", "schema": _VINYL_SCHEMA},
            },
            messages=[{"role": "user", "content": "\n".join(lines)}],
        )
        _record_usage(usage_out, VINYL_MODEL, response)
        text = next(b.text for b in response.content if b.type == "text")
        parsed = json.loads(text)
        verdicts = parsed.get("verdicts") if isinstance(parsed, dict) else []
        if not isinstance(verdicts, list):
            verdicts = []
    except Exception:
        logger.warning("Vinyl confirmation failed", exc_info=True)
        verdicts = []

    # Padded and truncated to the release list before anything is zipped with
    # it: a short answer taken as-is would shift every badge onto the wrong
    # record, which is worse than having no badge at all.
    verdicts = (list(verdicts) + ["unsure"] * len(releases))[:len(releases)]
    return [v if v in _VINYL_VERDICTS else "unsure" for v in verdicts]


def _vinyl_status(mb_has_vinyl: bool, verdict: str) -> str:
    """Combine the two answers into one badge.

    MusicBrainz wins the tie. It catalogues pressings somebody actually held;
    Claude recalls them, and a recollection that a pressing never existed does
    not outrank a catalogue entry saying it did.

    Where MusicBrainz is silent the reverse applies. Its format data is thin —
    badly so for the Brazilian pressings that are most of this collection, and
    for anything the sweep's page budget did not reach — so silence only
    hardens into "no" when Claude says so too. Otherwise the record is still
    offered, just without the claim that it was pressed.
    """
    if mb_has_vinyl:
        return "confirmed"
    return "none" if verdict == "no" else "likely"


# ── which album a playlist song is from ──────────────────────────────────────

IDENTIFY_MODEL = "claude-haiku-4-5"

# Fifty numbered lines is a short prompt and a short answer; a 500-song
# playlist is ten of them, run IDENTIFY_WORKERS at a time so the whole pass
# fits comfortably inside one request.
IDENTIFY_BATCH = 50
IDENTIFY_WORKERS = 4

_IDENTIFY_SYSTEM = (
    "You name the album a song comes from, so the owner can look for it on vinyl.\n"
    "Rules:\n"
    "1. Answer with the ORIGINAL STUDIO ALBUM by that artist that first "
    "included the song — never a compilation, greatest-hits, single, live "
    "album, soundtrack reissue, deluxe edition or remaster. Drop edition "
    "suffixes such as \"(Remastered 2009)\" or \"(Deluxe)\".\n"
    "2. The Spotify album is a hint, not the answer: playlists are full of "
    "compilations and remasters.\n"
    "3. A song that was only ever a single, or that you do not know, gets "
    "album null. Never guess.\n"
    "4. artist is the album's credited artist as usually written.\n"
    "5. One answer per numbered song, in the order given."
)

_IDENTIFY_SCHEMA = {
    "type": "object",
    "properties": {
        "albums": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "artist": {"type": "string"},
                    "album": {"type": ["string", "null"]},
                    "year": {"type": ["string", "null"]},
                },
                "required": ["artist", "album", "year"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["albums"],
    "additionalProperties": False,
}


def _spotify_fallback_album(raw):
    """The Spotify album name without its edition tail, display case kept."""
    if not raw:
        return None
    name = _SPOTIFY_TITLE_DASH.sub("", _TITLE_TAIL.sub(" ", raw))
    return re.sub(r"\s+", " ", name).strip() or raw


def _spotify_fallback(track: dict) -> dict:
    return {"artist": (track.get("artists") or [""])[0],
            "album": _spotify_fallback_album(track.get("album")),
            "year": track.get("release_year") or None,
            "unverified": True}


def _identify_batch(batch: list, usage_out: list | None) -> list:
    """One Claude call for up to IDENTIFY_BATCH songs. Never raises."""
    lines = [f"{i}. {', '.join(t.get('artists') or ['?'])} — {t.get('title') or '?'}"
             f" — on Spotify: {t.get('album') or '?'}"
             for i, t in enumerate(batch, 1)]
    answers: list = []
    try:
        client = _anthropic_client()
        response = client.messages.create(
            model=IDENTIFY_MODEL,
            # About thirty tokens per answer, plus the JSON scaffolding.
            max_tokens=40 * len(batch) + 64,
            system=_IDENTIFY_SYSTEM,
            output_config={"format": {"type": "json_schema", "schema": _IDENTIFY_SCHEMA}},
            messages=[{"role": "user", "content": "\n".join(lines)}],
        )
        _record_usage(usage_out, IDENTIFY_MODEL, response)
        text = next(b.text for b in response.content if b.type == "text")
        parsed = json.loads(text)
        answers = parsed.get("albums") if isinstance(parsed, dict) else []
        if not isinstance(answers, list):
            answers = []
    except Exception:
        logger.warning("Album identification failed for a batch", exc_info=True)
        answers = []

    # Same discipline as confirm_vinyl: a short answer is never zipped as-is,
    # or every song after the gap would be credited to its neighbour's album.
    out = []
    for i, track in enumerate(batch):
        a = answers[i] if i < len(answers) and isinstance(answers[i], dict) else None
        if a is None or not isinstance(a.get("artist"), str):
            out.append(_spotify_fallback(track))
            continue
        # Guard against non-string album or year values that would raise on .strip()
        album = a.get("album")
        if not isinstance(album, str):
            # Non-string album is a bad answer; fall back to Spotify for this song
            if album is not None:
                out.append(_spotify_fallback(track))
                continue
            # Else: album is None (explicitly), which is valid (unplaced song)
        album_str = (album or "").strip() if isinstance(album, str) else None

        year = a.get("year")
        year_str = None
        if isinstance(year, str):
            year_str = year.strip()[:4] or None
        elif year is not None:
            # Non-string year is invalid; treat as None but keep the album
            year_str = None

        out.append({"artist": a["artist"].strip(),
                    "album": album_str,
                    "year": year_str,
                    "unverified": False})
    return out


def identify_albums(tracks: list, usage_out: list | None = None) -> list:
    """The original studio album of each song, in order. Never raises.

    A batch whose call fails falls back to each song's own Spotify album,
    marked unverified — the owner still gets a list to review, and the badge
    says which rows Claude did not check.
    """
    if not tracks:
        return []
    batches = [tracks[i:i + IDENTIFY_BATCH] for i in range(0, len(tracks), IDENTIFY_BATCH)]
    # usage_out is appended from worker threads; list.append is atomic in
    # CPython, and the order of ledger rows does not matter.
    with concurrent.futures.ThreadPoolExecutor(max_workers=IDENTIFY_WORKERS) as pool:
        results = list(pool.map(lambda b: _identify_batch(b, usage_out), batches))
    return [row for batch in results for row in batch]


def flag_vinyl(rows: list, arid: str | None = None,
               usage_out: list | None = None) -> None:
    """Stamp each row with `vinyl`: "confirmed" | "likely" | "none".

    In place, and never raises: both halves degrade on their own.

    With an arid — a whole discography — the MusicBrainz side sweeps by artist
    instead of ORing forty rgids into one query, where a single prolific
    album's pressings could fill the page and hide the other thirty-nine.
    """
    if not rows:
        return

    rgids = {r.get("mbid") for r in rows if r.get("mbid")}
    has_vinyl = (vinyl_rgids_for_artist(arid, rgids) if arid
                 else vinyl_rgids(sorted(rgids)))
    verdicts = confirm_vinyl(rows, usage_out=usage_out)
    for row, verdict in zip(rows, verdicts):
        row["vinyl"] = _vinyl_status(row.get("mbid") in has_vinyl, verdict)


SPOTIFY_API = "https://api.spotify.com/v1"
SPOTIFY_TIMEOUT = 5.0

_spotify_token: str | None = None
_spotify_token_expiry: float = 0.0


def _spotify_access_token(force_refresh: bool = False) -> str:
    """Fetch (and cache) a client-credentials bearer token."""
    global _spotify_token, _spotify_token_expiry
    if not force_refresh and _spotify_token and time.time() < _spotify_token_expiry:
        return _spotify_token

    client_id = os.environ.get("SPOTIFY_CLIENT_ID")
    client_secret = os.environ.get("SPOTIFY_CLIENT_SECRET")
    if not client_id or not client_secret:
        raise RuntimeError("SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET are not set")

    basic = base64.b64encode(f"{client_id}:{client_secret}".encode()).decode("ascii")
    response = requests.post(
        "https://accounts.spotify.com/api/token",
        data={"grant_type": "client_credentials"},
        headers={"Authorization": f"Basic {basic}",
                 "Content-Type": "application/x-www-form-urlencoded"},
        timeout=SPOTIFY_TIMEOUT,
    )
    payload = response.json()
    token = payload.get("access_token")
    if not token:
        raise RuntimeError("Spotify rejected the client credentials")
    _spotify_token = token
    _spotify_token_expiry = time.time() + payload.get("expires_in", 3600) - 60
    return token


def _spotify_get(path: str) -> dict:
    """GET a Spotify endpoint, refreshing the token once on a 401."""
    for attempt in range(2):
        token = _spotify_access_token(force_refresh=attempt == 1)
        response = requests.get(
            f"{SPOTIFY_API}{path}",
            headers={"Authorization": f"Bearer {token}"},
            timeout=SPOTIFY_TIMEOUT,
        )
        if response.status_code == 401 and attempt == 0:
            continue
        if response.status_code != 200:
            raise RuntimeError(f"Spotify returned {response.status_code} for {path}")
        return response.json()
    raise RuntimeError("Spotify authentication failed")


def extract_from_spotify(url: str) -> dict:
    """Resolve a Spotify album or track link to artist, album and cover URL.

    Deliberately does NOT return a year: Spotify's ``release_date`` belongs to
    that specific album entry, so a remaster reports the remaster date. The
    year always comes from MusicBrainz.
    """
    # Resolve share-sheet short links first; a non-short link passes straight
    # through, and an unresolvable one falls back to the original so
    # parse_spotify_url still raises the ValueError the route turns into a 400.
    kind, spotify_id = parse_spotify_url(_resolve_short_link(url))
    payload = _spotify_get(f"/{kind}s/{spotify_id}")
    album = payload.get("album") if kind == "track" else payload
    if not album:
        raise RuntimeError("Spotify returned no album for that link")

    images = album.get("images") or []
    return {
        "artist": ", ".join(a["name"] for a in album.get("artists", []) if a.get("name")),
        "album_name": album.get("name") or "",
        "image_url": images[0]["url"] if images else None,
    }


# A Spotify catalogue title often carries the reissue on its tail — "Construção
# (Remastered 2015)", "Racional - Deluxe Edition". Neither changes which album
# it is, so both come off before comparing.
_SPOTIFY_TITLE_DASH = re.compile(r"\s+-\s+.*$")


def _spotify_title(value: str) -> str:
    return _normalise(_SPOTIFY_TITLE_DASH.sub("", _TITLE_TAIL.sub(" ", value or "")))


def find_spotify_album(artist: str, album: str) -> dict | None:
    """Look an identified album up on Spotify: {url, image_url}, or None.

    Strict on purpose. The link is saved on the record and drives the playlist
    sync, so a wrong album is worse than an empty field the user can paste into.
    The title must match exactly once reissue tails are dropped — "Clube da
    Esquina 2" is not "Clube da Esquina" — and one of the credited artists (or
    all of them joined, the way extract_from_spotify writes them) must be the
    sleeve's.

    Never raises: a scan that identified the sleeve is not failed by Spotify.
    """
    if not artist or not album:
        return None
    try:
        query = urllib.parse.urlencode({
            "q": f'album:"{album}" artist:"{artist}"',
            "type": "album",
            "limit": 10,
        })
        payload = _spotify_get(f"/search?{query}")
    except Exception:
        logger.warning("Spotify album search failed for %r / %r", artist, album,
                       exc_info=True)
        return None

    want_title = _spotify_title(album)
    want_artist = _normalise(artist)
    for item in ((payload.get("albums") or {}).get("items") or []):
        if not item or _spotify_title(item.get("name")) != want_title:
            continue
        names = [a.get("name") or "" for a in item.get("artists") or []]
        credits = {_normalise(n) for n in names} | {_normalise(", ".join(names))}
        if want_artist not in credits or not item.get("id"):
            continue
        images = item.get("images") or []
        return {"url": f"https://open.spotify.com/album/{item['id']}",
                "image_url": images[0].get("url") if images else None}
    return None
