"""MCP tool names are rewritten to the OpenAI function-name charset.

OpenAI-compatible APIs reject ``tools[].function.name`` outside
``^[a-zA-Z0-9_-]+$`` with a 422 before the model ever runs; servers like
``train.query_train_tickets`` used to take every chat down with them.
"""

from langchain_core.tools import tool

from app.services.mcp import _dedupe_tool_names, sanitize_tool_name


@tool(description="base")
def _base(x: int = 0) -> str:
    return ""


def _named(name: str):
    # Same mechanics as production: a shallow copy with a raw MCP name on it.
    return _base.model_copy(update={"name": name})


def test_sanitize_rewrites_invalid_chars_only():
    assert sanitize_tool_name("train.query_train_tickets") == "train_query_train_tickets"
    assert sanitize_tool_name("a b:c/d") == "a_b_c_d"
    assert sanitize_tool_name("already-fine_1") == "already-fine_1"
    assert sanitize_tool_name("中文") == "__"
    assert sanitize_tool_name("") == "tool"
    assert sanitize_tool_name("...") == "___"


def test_sanitize_truncates_to_openai_length_limit():
    assert len(sanitize_tool_name("a" * 100)) == 64
    assert sanitize_tool_name("a" * 100) == "a" * 64


def test_dedupe_renames_on_copies_and_leaves_cache_objects_raw():
    raw = _named("train.query_train_tickets")
    out = _dedupe_tool_names({"12306": [raw]})
    renamed = out["12306"][0]
    assert renamed.name == "train_query_train_tickets"
    assert renamed is not raw
    assert raw.name == "train.query_train_tickets"  # cache object untouched


def test_dedupe_suffixes_collisions_across_and_within_servers():
    a = _named("a.b")
    b = _named("a_b")
    c = _named("a_b")
    out = _dedupe_tool_names({"s1": [a], "s2": [b, c]})
    assert [t.name for t in out["s1"]] == ["a_b"]
    assert [t.name for t in out["s2"]] == ["a_b_2", "a_b_3"]


def test_dedupe_keeps_valid_unique_tools_by_identity():
    ok = _named("memory_search")
    out = _dedupe_tool_names({"m": [ok]})
    assert out["m"][0] is ok


def test_dedupe_suffix_respects_length_limit():
    long = _named("x" * 64)
    dup = _named("x" * 64)
    out = _dedupe_tool_names({"s": [long, dup]})
    assert out["s"][1].name == "x" * 62 + "_2"
    assert len(out["s"][1].name) == 64


def test_prompt_section_lists_sanitized_names():
    from app.agent.factory import _mcp_prompt_section

    groups = _dedupe_tool_names({"12306": [_named("train.search_station")]})
    section = _mcp_prompt_section(groups)
    assert "train_search_station" in section
    assert "train.search_station" not in section
