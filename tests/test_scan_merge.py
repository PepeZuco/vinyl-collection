"""Claude names the record; MusicBrainz adds to it and never vetoes it."""
import scan
from fake_claude import record


def _row(artist, album, year=None, **extra):
    return {"mbid": album, "artist": artist, "album_name": album, "year": year,
            "country": None, "label": None, "type": "Album", **extra}


def test_a_record_musicbrainz_never_heard_of_is_still_a_candidate():
    [only] = scan.merge_candidates(
        [record("Bezerra da Silva", "Se Não Fosse o Samba", year="1989", country="BR")], [])

    assert only["identified"] and only["mbid"] is None
    assert (only["year"], only["country"]) == ("1989", "BR")


def test_the_two_sources_become_one_card():
    [card] = scan.merge_candidates(
        [record("Jorge Ben", "Africa Brasil", country="BR", label="Philips")],
        [_row("Jorge Ben Jor", "África Brasil", "1976")])

    assert card["mbid"] == "África Brasil"
    assert card["year"] == "1976"
    assert (card["country"], card["label"]) == ("BR", "Philips")
    # The sleeve's spelling fills the form; MusicBrainz's only spots duplicates.
    assert (card["artist"], card["canonical"]) == ("Jorge Ben", "Jorge Ben Jor")


def test_another_artists_album_of_the_same_name_is_not_merged():
    cards = scan.merge_candidates([record("Cartola", "Ao Vivo")],
                                  [_row("Alcione", "Ao Vivo", "2002")])
    assert [(c["artist"], c["year"]) for c in cards] == [("Cartola", None),
                                                         ("Alcione", "2002")]


def test_a_soundtrack_matches_on_its_title_alone():
    """MusicBrainz credits the composer where the sleeve credits nobody."""
    [card] = scan.merge_candidates([record("Various Artists", "Endless Love")],
                                   [_row("Jonathan Tunick", "Endless Love", "1981")])
    assert card["year"] == "1981"


def test_alternatives_come_before_what_is_left_of_musicbrainz():
    cards = scan.merge_candidates(
        [record("A", "One", confidence="likely"), record("A", "Two", confidence="guess")],
        [_row("A", "Three"), _row("A", "One")])
    assert [c["album_name"] for c in cards] == ["One", "Two", "Three"]
    assert [bool(c.get("identified")) for c in cards] == [True, True, False]


def test_the_earlier_year_wins_only_when_claude_is_sure_of_it():
    def year(ours, confidence):
        return scan.merge_candidates(
            [record("A", "One", year=ours, confidence=confidence)],
            [_row("A", "One", "1994")])[0]["year"]

    assert year("1974", "sure") == "1974"     # MusicBrainz only has the reissue
    assert year("1974", "likely") == "1994"
    assert year("2001", "sure") == "1994"
