"""Identifying the record in a photo."""
import time
from unittest.mock import Mock, patch

import anthropic
import jsonschema
import pytest

import scan
from fake_claude import SEARCHING, FakeClaude, answer, record, response, usage

GENRES = ["Rock", "Samba", "Jazz", "Soul & Funk"]
DATA_URI = "data:image/jpeg;base64,/9j/4AAQSkZJRg=="
WITHERS = record("Bill Withers", "Live at Carnegie Hall", year="1973", country="US",
                 genre="Soul & Funk", label="Sussex", catalog_number="SXBS 7025")


def _scan(client, **kwargs):
    with patch.object(scan, "_anthropic_client", return_value=client):
        return scan.extract_from_image(DATA_URI, GENRES, **kwargs)


def _bad_request():
    return anthropic.BadRequestError(
        "web search is not enabled", response=Mock(status_code=400), body=None)


def test_returns_the_best_match_at_the_top_level():
    result = _scan(FakeClaude(response(answer(WITHERS))))

    assert result["artist"] == "Bill Withers"
    assert result["year"] == "1973"
    assert result["country"] == "US"
    assert result["catalog_number"] == "SXBS 7025"
    assert result["confidence"] == "sure"
    assert [r["album_name"] for r in result["records"]] == ["Live at Carnegie Hall"]


def test_an_unsure_answer_keeps_its_alternatives():
    other = record("Bill Withers", "Still Bill", confidence="guess")
    result = _scan(FakeClaude(response(answer(
        {**WITHERS, "confidence": "likely"}, other, note="The title is cut off."))))

    assert [r["confidence"] for r in result["records"]] == ["likely", "guess"]
    assert result["note"] == "The title is cut off."


def test_a_photo_of_no_record_is_an_empty_answer_not_an_error():
    result = _scan(FakeClaude(response(answer())))

    assert result["records"] == []
    assert result["artist"] is None and result["album_name"] is None


def test_the_prompt_asks_for_knowledge_not_only_for_what_is_printed():
    """The old prompt said "report only what is printed, never guess", and the
    scan came back empty on sleeves the same model recognises in a chat."""
    client = FakeClaude(response(answer(WITHERS)))
    _scan(client)

    system = client.calls[0]["system"].lower()
    assert "what you know" in system
    assert "never guess" not in system
    assert "not when this copy was pressed" in system


def test_the_web_is_at_hand_and_the_answer_has_a_shape():
    client = FakeClaude(response(answer(WITHERS)))
    _scan(client)

    call = client.calls[0]
    assert call["model"] == scan.VISION_MODEL
    assert [t["name"] for t in call["tools"]] == ["web_search"]
    assert call["max_tokens"] >= 16000   # thinking comes out of it too
    schema = call["output_config"]["format"]["schema"]
    assert schema["properties"]["records"]["items"]["properties"]["genre"][
        "anyOf"][0]["enum"] == GENRES


def test_genre_schema_permits_null_and_rejects_unknown_genres():
    schema = scan._record_schema(GENRES)["properties"]["records"]["items"][
        "properties"]["genre"]

    jsonschema.validate(None, schema)
    jsonschema.validate("Jazz", schema)
    with pytest.raises(jsonschema.ValidationError):
        jsonschema.validate("Polka", schema)


def test_the_answer_is_the_last_text_block():
    """Around a web search Claude can write something first."""
    result = _scan(FakeClaude(response(answer(WITHERS), before=["Let me check."])))
    assert result["artist"] == "Bill Withers"


def test_a_hint_and_the_turned_down_records_reach_the_question():
    client = FakeClaude(response(answer(WITHERS)))
    _scan(client, hint="it is the live one",
          rejected=[{"artist": "Bill Withers", "album_name": "Still Bill"}])

    text = client.calls[0]["messages"][0]["content"][1]["text"]
    assert "it is the live one" in text
    assert "Bill Withers — Still Bill" in text


def test_without_either_the_question_stays_bare():
    client = FakeClaude(response(answer(WITHERS)))
    _scan(client)
    assert client.calls[0]["messages"][0]["content"][1]["text"] == "Which record is this?"


def test_a_web_search_is_reported_and_billed():
    said, spent = [], []
    _scan(FakeClaude((response(answer(WITHERS), used=usage(searches=2)), [SEARCHING])),
          on_progress=said.append, usage_out=spent)

    assert said == ["searching the web"]
    assert spent[0]["searches"] == 2


def test_a_paused_turn_is_resumed_with_what_it_had():
    paused = response(text="", stop_reason="pause_turn")
    client, spent = FakeClaude(paused, response(answer(WITHERS))), []
    result = _scan(client, usage_out=spent)

    assert result["artist"] == "Bill Withers"
    assert client.calls[1]["messages"][-1] == {"role": "assistant",
                                               "content": paused.content}
    assert len(spent) == 2


@pytest.mark.parametrize("failure", [
    _bad_request(),                                      # search off for the account
    response(stop_reason="refusal"),
    response(answer(WITHERS), stop_reason="schema_enforcement_failed"),
    response(text="not json"),
    response(),                                          # no text block at all
])
def test_a_failed_first_try_is_asked_again_without_the_web(failure):
    client = FakeClaude(failure, response(answer(WITHERS)))

    assert _scan(client)["artist"] == "Bill Withers"
    assert "tools" not in client.calls[1]
    assert "fallbacks" not in client.calls[1]


def test_a_search_that_runs_past_its_time_is_abandoned_but_still_billed(monkeypatch):
    # Advances by more than the budget between the start and the first event.
    clock = iter([0, 1000] + [2000] * 10)
    monkeypatch.setattr(scan, "time", Mock(monotonic=lambda: next(clock), sleep=time.sleep))
    client, spent = FakeClaude((response(answer(WITHERS)), [SEARCHING]),
                               response(answer(WITHERS))), []

    assert _scan(client, usage_out=spent)["artist"] == "Bill Withers"
    assert len(spent) == 2


def test_two_failures_in_a_row_are_an_error():
    with pytest.raises(RuntimeError):
        _scan(FakeClaude(response(text="not json"), response(text="not json")))


def test_a_bad_key_is_not_tried_twice():
    client = FakeClaude(anthropic.AuthenticationError(
        "no", response=Mock(status_code=401), body=None))
    with pytest.raises(anthropic.AuthenticationError):
        _scan(client)
    assert len(client.calls) == 1


def test_missing_api_key_raises_runtime_error(monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    with pytest.raises(RuntimeError):
        scan.extract_from_image(DATA_URI, GENRES)


def test_odd_details_are_cleaned_or_dropped():
    """The schema fixes the shape; it cannot make a year a year."""
    rows = scan._clean_records([
        record("Cartola", " Cartola  (1976) ", year="c. 1976", country="br"),
        record("X", "Y", year="unknown", country="Brazil", genre="Polka",
               confidence="certain"),
        record(None, None),
        "not a record",
    ], GENRES, 5)

    assert len(rows) == 2
    assert (rows[0]["album_name"], rows[0]["year"], rows[0]["country"]) == (
        "Cartola (1976)", "1976", "BR")
    assert (rows[1]["year"], rows[1]["country"], rows[1]["genre"],
            rows[1]["confidence"]) == (None, None, None, "guess")
