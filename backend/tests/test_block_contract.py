"""Contract test: the frontend ``Block`` union mirrors ``schemas.blocks``.

Both sides are hand-written and TypeScript cannot see Python, so a block type
or field added on one side only renders as ``undefined`` at runtime instead of
failing a build. Run from ``backend/``: ``python -m pytest``.
"""

import re
from pathlib import Path
from typing import get_args, get_type_hints

from app.schemas import blocks

TYPES_TS = Path(__file__).resolve().parents[2] / "frontend/src/api/types.ts"
_COMMENT = re.compile(r"/\*\*.*?\*/", re.S)
# A field starts the member body or follows a ";" (single- and multi-line members).
_KEY = re.compile(r"(?:^|;)\s*(\w+)\??:")


def _ts_blocks() -> dict[str, set[str]]:
    """{type literal: field names} parsed out of ``export type Block``."""
    text = TYPES_TS.read_text(encoding="utf-8")
    base = re.search(r"interface BlockBase \{(.*?)\}", text, re.S)
    union = re.search(r"export type Block =(.*?)\nexport ", text, re.S)
    assert base and union, "BlockBase / Block union not found in types.ts"
    base_keys = set(_KEY.findall(base.group(1)))
    out: dict[str, set[str]] = {}
    for kind, body in re.findall(r"type: '(\w+)';([^}]*)\}", _COMMENT.sub("", union.group(1))):
        out[kind] = base_keys | (set(_KEY.findall(body)) - {"type"})
    return out


def _py_blocks() -> dict[str, set[str]]:
    out: dict[str, set[str]] = {}
    for cls in get_args(blocks.Block):
        hints = get_type_hints(cls)
        kind = get_args(hints["type"])[0]
        out[kind] = set(hints) - {"type"}
    return out


def test_block_type_sets_match() -> None:
    assert set(_ts_blocks()) == set(_py_blocks())


def test_block_fields_match() -> None:
    assert _ts_blocks() == _py_blocks()
