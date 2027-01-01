"""A stand-in for the Anthropic client as scan.py's identification uses it.

It answers client.beta.messages.stream(...) with canned responses, one per
call, and keeps the keyword arguments of each for the tests to read.
"""
import json
from types import SimpleNamespace as NS


def usage(input_tokens=1200, output_tokens=180, searches=0):
    return NS(input_tokens=input_tokens, output_tokens=output_tokens,
              server_tool_use=NS(web_search_requests=searches) if searches else None)


def response(payload=None, text=None, stop_reason="end_turn", used=None, before=()):
    """A finished message. `before` is text Claude wrote ahead of the answer."""
    blocks = [NS(type="text", text=t) for t in before]
    if payload is not None or text is not None:
        blocks.append(NS(type="text", text=json.dumps(payload) if text is None else text))
    return NS(content=blocks, stop_reason=stop_reason, usage=used or usage())


def record(artist, album, **fields):
    return {"artist": artist, "album_name": album, "year": None, "country": None,
            "genre": None, "label": None, "catalog_number": None,
            "confidence": "sure", **fields}


def answer(*records, note=None, **extra):
    return {"records": list(records), "note": note, **extra}


SEARCHING = NS(type="content_block_start", content_block=NS(type="server_tool_use"))


class _Stream:
    def __init__(self, message, events):
        self.current_message_snapshot = message
        self._events = events

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False

    def __iter__(self):
        return iter(self._events)

    def get_final_message(self):
        return self.current_message_snapshot


class FakeClaude:
    """Each script entry answers one call: a response, a (response, events)
    pair, or an exception to raise."""

    def __init__(self, *script):
        self._script = list(script)
        self.calls = []
        self.beta = NS(messages=NS(stream=self._stream))

    def with_options(self, **_options):
        return self

    def _stream(self, **kwargs):
        self.calls.append(kwargs)
        step = self._script.pop(0)
        if isinstance(step, Exception):
            raise step
        message, events = step if isinstance(step, tuple) else (step, [])
        return _Stream(message, events)
