"""Recording what each Claude call spent, without changing what the call returns."""
import json
from unittest.mock import patch, Mock

import scan
from fake_claude import FakeClaude, answer, record, response

GENRES = ["Rock", "Jazz", "Soul & Funk"]
DATA_URI = "data:image/jpeg;base64,/9j/4AAQSkZJRg=="


def _claude_response(payload, input_tokens=1200, output_tokens=180):
    block = Mock()
    block.type = "text"
    block.text = json.dumps(payload)
    usage = Mock()
    usage.input_tokens = input_tokens
    usage.output_tokens = output_tokens
    message = Mock()
    message.content = [block]
    message.usage = usage
    return message


def test_image_scan_records_its_model_and_tokens():
    spent = []
    with patch.object(scan, "_anthropic_client", return_value=FakeClaude(
            response(answer(record("Bill Withers", "Menagerie"))))):
        scan.extract_from_image(DATA_URI, GENRES, usage_out=spent)

    assert spent == [{"model": scan.VISION_MODEL,
                      "input_tokens": 1200, "output_tokens": 180}]


def test_genre_call_records_its_model_and_tokens():
    client = Mock()
    client.messages.create.return_value = _claude_response({"genre": "Jazz"}, 90, 12)
    spent = []

    with patch.object(scan, "_anthropic_client", return_value=client):
        scan.classify_genre("Bill Evans", "Waltz for Debby", GENRES, usage_out=spent)

    assert spent == [{"model": scan.GENRE_MODEL,
                      "input_tokens": 90, "output_tokens": 12}]


def test_spend_is_recorded_even_when_the_response_cannot_be_parsed():
    """The call was billed the moment it returned — a parse failure after that
    does not refund it, so the ledger must not lose the row."""
    spent = []
    with patch.object(scan, "_anthropic_client", return_value=FakeClaude(
            response(text="not json"), response(text="not json"))):
        try:
            scan.extract_from_image(DATA_URI, GENRES, usage_out=spent)
        except RuntimeError:
            pass

    assert [call["input_tokens"] for call in spent] == [1200, 1200]


def test_a_response_without_countable_usage_records_nothing_and_still_works():
    """A response missing usage, or with odd counts, must not break a scan."""
    client, spent = Mock(), []
    for usage in (None, Mock()):   # a Mock's .input_tokens is not a number
        client.messages.create.return_value = _claude_response({"genre": "Jazz"})
        client.messages.create.return_value.usage = usage
        with patch.object(scan, "_anthropic_client", return_value=client):
            assert scan.classify_genre("X", "Y", GENRES, usage_out=spent) == "Jazz"
    assert spent == []


def test_a_failed_genre_call_records_no_spend():
    client = Mock()
    client.messages.create.side_effect = RuntimeError("boom")
    spent = []

    with patch.object(scan, "_anthropic_client", return_value=client):
        assert scan.classify_genre("X", "Y", GENRES, usage_out=spent) is None

    assert spent == []
