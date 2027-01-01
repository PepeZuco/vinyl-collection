"""Turning what somebody typed into a record, or an artist to browse."""
from unittest.mock import patch

import pytest

import scan
from fake_claude import FakeClaude, answer, record, response, usage


def _parse(client, query, **kwargs):
    with patch.object(scan, "_anthropic_client", return_value=client):
        return scan.parse_search_query(query, **kwargs)


def test_an_artist_only_query_returns_no_album():
    parsed = _parse(FakeClaude(response(answer(artist_only="Jorge Ben"))), "jorge ben")
    assert (parsed["artist"], parsed["album"], parsed["records"]) == ("Jorge Ben", None, [])


def test_a_query_about_a_record_returns_the_record():
    parsed = _parse(FakeClaude(response(answer(
        record("Milton Nascimento", "Clube da Esquina", year="1972"),
        artist_only=None))), "clube da esquina")
    assert (parsed["artist"], parsed["album"]) == ("Milton Nascimento", "Clube da Esquina")
    assert parsed["records"][0]["year"] == "1972"


def test_the_prompt_counts_live_albums_and_compilations_as_records():
    client = FakeClaude(response(answer(artist_only="Rita Lee")))
    _parse(client, "rita lee")
    assert "Live albums, compilations" in client.calls[0]["system"]


def test_a_correction_goes_along_with_the_query():
    client = FakeClaude(response(answer(record("A", "B"), artist_only=None)))
    _parse(client, "jimmy cliff", hint="the live one",
           rejected=[{"artist": "Jimmy Cliff", "album_name": "Wonderful World"}])
    text = client.calls[0]["messages"][0]["content"][0]["text"]
    assert text.startswith("jimmy cliff")
    assert "the live one" in text and "Wonderful World" in text


def test_records_usage_for_the_ledger():
    spent = []
    _parse(FakeClaude(response(answer(artist_only="Criolo"), used=usage(180, 40))),
           "criolo", usage_out=spent)
    assert spent == [{"model": scan.VISION_MODEL, "input_tokens": 180, "output_tokens": 40}]


def test_an_empty_query_is_rejected_without_calling_the_api():
    client = FakeClaude()
    with pytest.raises(ValueError):
        _parse(client, "   ")
    assert client.calls == []


def test_an_answer_naming_nothing_is_rejected():
    with pytest.raises(ValueError):
        _parse(FakeClaude(response(answer(artist_only=None))), "asdfghjkl")


def test_a_response_that_violates_the_schema_is_rejected_cleanly():
    with pytest.raises(ValueError):
        _parse(FakeClaude(response({"records": "x", "note": 3, "artist_only": ["Jorge"]})),
               "jorge ben")


def test_a_discography_from_claude_keeps_more_than_three():
    rows = [record("Obscure", f"LP {i}") for i in range(20)]
    with patch.object(scan, "_anthropic_client",
                      return_value=FakeClaude(response(answer(*rows)))):
        assert len(scan.suggest_discography("Obscure", [])) == scan.MAX_DISCOGRAPHY


def test_a_discography_that_fails_is_empty_not_an_error():
    with patch.object(scan, "_anthropic_client", side_effect=RuntimeError("no key")):
        assert scan.suggest_discography("Obscure", []) == []
