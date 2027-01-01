from unittest.mock import patch

import pytest

import app as app_module


@pytest.fixture
def client(monkeypatch, tmp_path):
    app_module.app.config["TESTING"] = True
    with app_module.app.test_client() as test_client:
        with test_client.session_transaction() as session:
            session["authed"] = True
        yield test_client



@pytest.fixture(autouse=True)
def _cover_offline():
    """A record MusicBrainz lacks has its cover looked for all the same."""
    with patch.object(app_module.scan, "fetch_cover", return_value=None):
        yield


@pytest.fixture(autouse=True)
def _vinyl_offline():
    """The vinyl question's two halves reach MusicBrainz and Claude for real;
    conftest's socket guard turns that into an AssertionError inside the
    route. Tests that care about the badge patch over these."""
    with patch.object(app_module.scan, "vinyl_rgids", return_value=set()), \
         patch.object(app_module.scan, "confirm_vinyl",
                      side_effect=lambda rows, **kw: ["unsure"] * len(rows)), \
         patch.object(app_module.scan, "find_spotify_album", return_value=None):
        yield


def test_requires_auth():
    app_module.app.config["TESTING"] = True
    with app_module.app.test_client() as anon:
        assert anon.post("/api/scan", json={"image": "data:image/jpeg;base64,x"}).status_code == 401


def test_rejects_both_inputs(client):
    response = client.post("/api/scan", json={"image": "x", "spotify_url": "y"})
    assert response.status_code == 400


def test_rejects_neither_input(client):
    assert client.post("/api/scan", json={}).status_code == 400


def test_photo_path_returns_merged_fields(client):
    extracted = {"artist": "Bill Withers", "album_name": "Live at Carnegie Hall",
                 "genre": "Soul & Funk", "label": "Sussex", "catalog_number": None}
    candidate = {"mbid": "abc", "year": "1973", "country": "US", "label": None,
                 "artist": "Bill Withers", "album_name": "Live at Carnegie Hall"}

    with patch.object(app_module.scan, "extract_from_image", return_value=extracted), \
         patch.object(app_module.scan, "lookup_musicbrainz", return_value=[candidate]), \
         patch.object(app_module.scan, "fetch_cover", return_value="data:image/jpeg;base64,zz"):
        response = client.post("/api/scan", json={"image": "data:image/jpeg;base64,x"})

    body = response.get_json()
    assert response.status_code == 200
    assert body["source"] == "photo"
    assert body["artist"] == "Bill Withers"
    assert body["genre"] == "Soul & Funk"
    assert body["candidates"][0]["year"] == "1973"
    assert body["candidates"][0]["cover_data"] == "data:image/jpeg;base64,zz"
    assert "Bill Withers Live at Carnegie Hall 1973 vinyl cover" == body["search_string"]


def test_spotify_path_classifies_genre(client):
    resolved = {"artist": "Bill Withers", "album_name": "Live at Carnegie Hall",
                "image_url": "https://i.scdn.co/image/big"}
    candidate = {"mbid": "abc", "year": "1973", "country": "US", "label": None,
                 "artist": "Bill Withers", "album_name": "Live at Carnegie Hall"}

    with patch.object(app_module.scan, "extract_from_spotify", return_value=resolved), \
         patch.object(app_module.scan, "classify_genre", return_value="Soul & Funk"), \
         patch.object(app_module.scan, "lookup_musicbrainz", return_value=[candidate]), \
         patch.object(app_module.scan, "fetch_cover", return_value=None):
        response = client.post("/api/scan",
                               json={"spotify_url": "spotify:album:4LH4d3cOWNNsVw41Gqt2kv"})

    body = response.get_json()
    assert body["source"] == "spotify"
    assert body["genre"] == "Soul & Funk"


def test_musicbrainz_miss_still_returns_vision_fields(client):
    extracted = {"artist": "Obscure", "album_name": "Unknown", "genre": "Jazz",
                 "label": None, "catalog_number": None}

    with patch.object(app_module.scan, "extract_from_image", return_value=extracted), \
         patch.object(app_module.scan, "lookup_musicbrainz", return_value=[]):
        response = client.post("/api/scan", json={"image": "data:image/jpeg;base64,x"})

    body = response.get_json()
    assert response.status_code == 200
    assert body["artist"] == "Obscure"
    # MusicBrainz not having it does not take it off the screen.
    [only] = body["candidates"]
    assert (only["artist"], only["album_name"], only["identified"]) == (
        "Obscure", "Unknown", True)


def test_missing_api_key_returns_503(client):
    with patch.object(app_module.scan, "extract_from_image",
                      side_effect=RuntimeError("ANTHROPIC_API_KEY is not set")):
        response = client.post("/api/scan", json={"image": "data:image/jpeg;base64,x"})

    assert response.status_code == 503


def test_bad_spotify_url_returns_400(client):
    with patch.object(app_module.scan, "extract_from_spotify",
                      side_effect=ValueError("nope")):
        response = client.post("/api/scan", json={"spotify_url": "https://example.com"})

    assert response.status_code == 400


def test_unexpected_scan_error_returns_json_not_500_page(client):
    """A violated never-raise contract must still degrade to a JSON error."""
    extracted = {"artist": "A", "album_name": "B", "genre": None,
                 "label": None, "catalog_number": None}
    with patch.object(app_module.scan, "extract_from_image", return_value=extracted), \
         patch.object(app_module.scan, "lookup_musicbrainz",
                      side_effect=TypeError("contract violated")):
        response = client.post("/api/scan", json={"image": "data:image/jpeg;base64,x"})

    assert response.status_code == 502
    assert response.is_json
    assert "error" in response.get_json()


# ── MusicBrainz outage: keep the identification, flag the lookup ─────────────

_SLEEVE = {"artist": "Tim Maia", "album_name": "Racional", "genre": "Soul & Funk",
           "label": "Seroma", "catalog_number": None}


def test_musicbrainz_outage_keeps_the_sleeve_read(client):
    """The vision call is the expensive half and it already succeeded.

    An unreachable MusicBrainz costs the year, the country and the alternates.
    It must not cost the artist and album the user is waiting for, and it must
    not become a 502 — that is the path that made a scan look like a failure
    and sent the user back to scan the same photo again, paying twice.
    """
    with patch.object(app_module.scan, "extract_from_image", return_value=_SLEEVE), \
         patch.object(app_module.scan, "lookup_musicbrainz",
                      side_effect=app_module.scan.MusicBrainzUnavailable("down")):
        response = client.post("/api/scan", json={"image": "data:image/jpeg;base64,x"})

    body = response.get_json()
    assert response.status_code == 200
    assert body["artist"] == "Tim Maia"
    assert body["album_name"] == "Racional"
    assert body["genre"] == "Soul & Funk"
    assert [c["album_name"] for c in body["candidates"]] == ["Racional"]
    assert body["lookup_failed"] is True


def test_a_genuine_miss_is_not_reported_as_a_failure(client):
    """MusicBrainz answered and had nothing. Same empty candidate list, but the
    form must word it as "no release matched", not as an outage."""
    with patch.object(app_module.scan, "extract_from_image", return_value=_SLEEVE), \
         patch.object(app_module.scan, "lookup_musicbrainz", return_value=[]):
        response = client.post("/api/scan", json={"image": "data:image/jpeg;base64,x"})

    body = response.get_json()
    assert response.status_code == 200
    assert [c["album_name"] for c in body["candidates"]] == ["Racional"]
    assert body["lookup_failed"] is False


def test_outage_still_records_what_the_scan_spent(client):
    """The vision call was billed before MusicBrainz was ever asked."""
    def spend(_image, _genres, usage_out=None, **_):
        usage_out.append({"model": "claude-sonnet-5",
                          "input_tokens": 1200, "output_tokens": 40})
        return _SLEEVE

    with patch.object(app_module.scan, "extract_from_image", side_effect=spend), \
         patch.object(app_module.scan, "lookup_musicbrainz",
                      side_effect=app_module.scan.MusicBrainzUnavailable("down")), \
         patch.object(app_module, "_record_scan_spend") as record:
        client.post("/api/scan", json={"image": "data:image/jpeg;base64,x"})

    assert record.call_count == 1
    source, spent = record.call_args.args
    assert source == "photo"
    assert spent == [{"model": "claude-sonnet-5",
                      "input_tokens": 1200, "output_tokens": 40}]


# ── does it exist as a record? ──────────────────────────────────────────────

def test_a_spotify_link_says_whether_the_album_was_ever_pressed(client):
    """Spotify has everything, including records that were never records.
    The link still resolves — it just comes back labelled."""
    resolved = {"artist": "Some Band", "album_name": "Streaming Only",
                "image_url": None}
    candidate = {"mbid": "abc", "year": "2019", "country": "US", "label": None,
                 "artist": "Some Band", "album_name": "Streaming Only"}

    with patch.object(app_module.scan, "extract_from_spotify", return_value=resolved), \
         patch.object(app_module.scan, "classify_genre", return_value="Rock"), \
         patch.object(app_module.scan, "lookup_musicbrainz", return_value=[candidate]), \
         patch.object(app_module.scan, "fetch_cover", return_value=None), \
         patch.object(app_module.scan, "vinyl_rgids", return_value=set()), \
         patch.object(app_module.scan, "confirm_vinyl", return_value=["no"]):
        body = client.post("/api/scan",
                           json={"spotify_url": "spotify:album:4LH4d3cOWNNsVw41Gqt2kv"}).get_json()

    assert body["candidates"][0]["vinyl"] == "none"


def test_a_catalogued_pressing_is_confirmed(client):
    extracted = {"artist": "Bill Withers", "album_name": "Live at Carnegie Hall",
                 "genre": "Soul & Funk", "label": "Sussex", "catalog_number": None}
    candidate = {"mbid": "abc", "year": "1973", "country": "US", "label": None,
                 "artist": "Bill Withers", "album_name": "Live at Carnegie Hall"}

    with patch.object(app_module.scan, "extract_from_image", return_value=extracted), \
         patch.object(app_module.scan, "lookup_musicbrainz", return_value=[candidate]), \
         patch.object(app_module.scan, "fetch_cover", return_value=None), \
         patch.object(app_module.scan, "vinyl_rgids", return_value={"abc"}), \
         patch.object(app_module.scan, "confirm_vinyl", return_value=["no"]):
        body = client.post("/api/scan",
                           json={"image": "data:image/jpeg;base64,x"}).get_json()

    assert body["candidates"][0]["vinyl"] == "confirmed"


def test_the_scan_never_reorders_its_candidates(client):
    """candidates[0] is the best match and it is what fills the form and
    supplies the year. Sorting vinyl-first here — as the search grid does —
    would let a badge decide which pressing the user is holding."""
    extracted = {"artist": "A", "album_name": "B", "genre": None,
                 "label": None, "catalog_number": None}
    candidates = [{"mbid": "best", "year": "1970", "country": "BR", "label": None,
                   "artist": "A", "album_name": "B"},
                  {"mbid": "other", "year": "1999", "country": "BR", "label": None,
                   "artist": "A", "album_name": "B"}]

    with patch.object(app_module.scan, "extract_from_image", return_value=extracted), \
         patch.object(app_module.scan, "lookup_musicbrainz", return_value=candidates), \
         patch.object(app_module.scan, "fetch_cover", return_value=None), \
         patch.object(app_module.scan, "vinyl_rgids", return_value={"other"}), \
         patch.object(app_module.scan, "confirm_vinyl", return_value=["no", "no"]):
        body = client.post("/api/scan",
                           json={"image": "data:image/jpeg;base64,x"}).get_json()

    assert [c["mbid"] for c in body["candidates"]] == ["best", "other"]
    assert body["candidates"][0]["vinyl"] == "none"


_WITHERS = {"artist": "Bill Withers", "album_name": "Live at Carnegie Hall",
           "genre": "Soul & Funk", "label": None, "catalog_number": None}


def test_a_photo_scan_finds_the_album_on_spotify(client):
    found = {"url": "https://open.spotify.com/album/4LH4",
             "image_url": "https://i.scdn.co/image/big"}
    with patch.object(app_module.scan, "extract_from_image", return_value=_WITHERS), \
         patch.object(app_module.scan, "lookup_musicbrainz", return_value=[{"mbid": "a", "year": "1973"}]), \
         patch.object(app_module.scan, "find_spotify_album", return_value=found) as find, \
         patch.object(app_module.scan, "fetch_cover", return_value=None) as cover:
        body = client.post("/api/scan", json={"image": "data:image/jpeg;base64,x"}).get_json()

    find.assert_called_once_with("Bill Withers", "Live at Carnegie Hall")
    assert body["spotify_url"] == "https://open.spotify.com/album/4LH4"
    # Spotify's artwork is the last-resort cover, the same as on a link scan.
    assert cover.call_args.args[1] == "https://i.scdn.co/image/big"


def test_a_photo_scan_not_on_spotify_leaves_the_link_empty(client):
    with patch.object(app_module.scan, "extract_from_image", return_value=_WITHERS), \
         patch.object(app_module.scan, "lookup_musicbrainz", return_value=[]):
        body = client.post("/api/scan", json={"image": "data:image/jpeg;base64,x"}).get_json()

    assert body["spotify_url"] == ""


def test_a_spotify_link_scan_does_not_search_spotify_again(client):
    resolved = {"artist": "Bill Withers", "album_name": "Live at Carnegie Hall",
                "image_url": None}
    with patch.object(app_module.scan, "extract_from_spotify", return_value=resolved), \
         patch.object(app_module.scan, "classify_genre", return_value="Soul & Funk"), \
         patch.object(app_module.scan, "lookup_musicbrainz", return_value=[]), \
         patch.object(app_module.scan, "find_spotify_album") as find:
        body = client.post("/api/scan",
                           json={"spotify_url": "https://open.spotify.com/album/4LH4"}).get_json()

    find.assert_not_called()
    assert body["spotify_url"] == ""


# ── what Claude knows, what the collector adds ──────────────────────────────

def _unsure():
    best = {**_WITHERS, "year": "1973", "country": "US", "confidence": "likely"}
    other = {**best, "album_name": "Still Bill", "year": "1972", "confidence": "guess"}
    return {**best, "records": [best, other], "note": "The title is cut off."}


def test_every_record_claude_thought_of_is_offered(client):
    with patch.object(app_module.scan, "extract_from_image", return_value=_unsure()), \
         patch.object(app_module.scan, "lookup_musicbrainz", return_value=[]):
        body = client.post("/api/scan", json={"image": "data:image/jpeg;base64,x"}).get_json()

    assert [(c["album_name"], c["year"], c["confidence"]) for c in body["candidates"]] == [
        ("Live at Carnegie Hall", "1973", "likely"), ("Still Bill", "1972", "guess")]
    assert body["confidence"] == "likely"
    assert body["note"] == "The title is cut off."
    assert body["search_string"] == "Bill Withers Live at Carnegie Hall 1973 vinyl cover"


def test_the_cover_is_looked_for_without_musicbrainz(client):
    """It used to be skipped, even with Spotify's picture already in hand."""
    found = {"url": "https://open.spotify.com/album/4LH4", "image_url": "https://i/big"}
    with patch.object(app_module.scan, "extract_from_image", return_value=_unsure()), \
         patch.object(app_module.scan, "lookup_musicbrainz", return_value=[]), \
         patch.object(app_module.scan, "find_spotify_album", return_value=found), \
         patch.object(app_module.scan, "fetch_cover",
                      return_value="data:image/jpeg;base64,zz") as cover:
        body = client.post("/api/scan", json={"image": "data:image/jpeg;base64,x"}).get_json()

    assert body["candidates"][0]["cover_data"] == "data:image/jpeg;base64,zz"
    # Spotify's picture is of the best match, so the other guess must not wear it.
    assert [c.args[1] for c in cover.call_args_list] == ["https://i/big", None]


def test_a_photo_of_no_record_offers_nothing(client):
    nothing = {"artist": None, "album_name": None, "genre": None, "records": [], "note": None}
    with patch.object(app_module.scan, "extract_from_image", return_value=nothing), \
         patch.object(app_module.scan, "flag_vinyl",
                      side_effect=lambda rows, **kw: [r.update(vinyl="likely") for r in rows]):
        body = client.post("/api/scan", json={"image": "data:image/jpeg;base64,x"}).get_json()
    assert body["candidates"] == []


def test_the_hint_and_the_rejected_records_are_passed_on_and_capped(client):
    with patch.object(app_module.scan, "extract_from_image",
                      return_value=_unsure()) as extract, \
         patch.object(app_module.scan, "lookup_musicbrainz", return_value=[]):
        client.post("/api/scan", json={
            "image": "data:image/jpeg;base64,x", "hint": "  the live\n one " + "x" * 500,
            "rejected": [{"artist": "A", "album_name": "B"}, "junk", {}] * 20})

    kwargs = extract.call_args.kwargs
    assert kwargs["hint"].startswith("the live one x") and len(kwargs["hint"]) == 300
    assert kwargs["rejected"] == [{"artist": "A", "album_name": "B"}] * 12


def test_an_alternative_you_already_own_is_flagged(client):
    with app_module.app.app_context():
        owned = app_module.Record(artist="Bill Withers", album_name="Still Bill")
        app_module.db.session.add(owned)
        app_module.db.session.commit()
        rid = owned.id
    try:
        with patch.object(app_module.scan, "extract_from_image", return_value=_unsure()), \
             patch.object(app_module.scan, "lookup_musicbrainz", return_value=[]):
            body = client.post("/api/scan",
                               json={"image": "data:image/jpeg;base64,x"}).get_json()
        assert body["duplicate_of"] is None
        assert [bool(c["duplicate_of"]) for c in body["candidates"]] == [False, True]
    finally:
        with app_module.app.app_context():
            app_module.Record.query.filter_by(id=rid).delete()
            app_module.db.session.commit()
