"""Tests for fastapi.fastapi.pagination (#802) — offset, cursor, edges."""

from __future__ import annotations

import pytest
from pydantic import BaseModel

from pagination_lib.pagination import (
    Cursor,
    PageParams,
    PaginatedResponse,
    build_cursor_response,
    build_paginated_response,
    paginate,
    paginate_dependency,
)


class Item(BaseModel):
    id: int
    name: str


ITEMS = [Item(id=i, name=f"item-{i}") for i in range(1, 26)]  # 25 items


# --------------------------- dependency --------------------------------------


def test_paginate_defaults() -> None:
    pp = paginate()
    assert pp.page == 1
    assert pp.page_size == 20
    assert pp.skip_and_limit() == (0, 20)
    # explicit variant
    pp2 = paginate(page=2, page_size=5)
    assert pp2.skip_and_limit() == (5, 5)
    # dependency variant (FastAPI Query metadata present)
    dp = paginate_dependency(page=3, page_size=7)
    assert dp.skip_and_limit() == (14, 7)


def test_paginate_negative_page_rejected() -> None:
    with pytest.raises(ValueError):
        paginate(page=-3)


def test_paginate_zero_page_rejected() -> None:
    with pytest.raises(ValueError):
        paginate(page=0)


def test_paginate_zero_page_size_rejected() -> None:
    with pytest.raises((ValueError, AssertionError)):
        paginate(page_size=0)


# --------------------------- offset ------------------------------------------


def test_build_offset_basic_math() -> None:
    resp = build_paginated_response(items=ITEMS[0:10], total=25, page=1, page_size=10)
    assert resp.total == 25
    assert resp.total_pages == 3
    assert resp.has_next is True
    assert resp.has_previous is False


def test_build_offset_last_page_flags() -> None:
    resp = build_paginated_response(items=ITEMS[20:25], total=25, page=3, page_size=10)
    assert resp.has_next is False
    assert resp.has_previous is True
    assert resp.total_pages == 3


def test_build_offset_empty_results_edge() -> None:
    resp = build_paginated_response(items=[], total=0, page=1, page_size=10)
    assert resp.total == 0
    assert resp.total_pages == 0
    assert resp.has_next is False
    assert resp.has_previous is False


def test_build_offset_exact_multiple_of_page_size_has_next_false() -> None:
    resp = build_paginated_response(items=ITEMS[10:20], total=20, page=2, page_size=10)
    assert resp.has_next is False  # page==total_pages → no next
    assert resp.has_previous is True


def test_build_offset_invalid_inputs_raise() -> None:
    with pytest.raises(ValueError):
        build_paginated_response(items=[], total=5, page=0, page_size=10)
    with pytest.raises(ValueError):
        build_paginated_response(items=[], total=5, page=1, page_size=0)
    with pytest.raises(ValueError):
        build_paginated_response(items=[], total=-1, page=1, page_size=10)


# --------------------------- cursor ------------------------------------------


def test_cursor_encode_decode_round_trip() -> None:
    cur = Cursor.encode(40)
    decoded = Cursor.decode(cur)
    assert decoded.offset == 40


def test_cursor_decode_invalid_raises() -> None:
    with pytest.raises(ValueError):
        Cursor.decode("not-a-cursor!!!")


def test_build_cursor_has_next_when_more_items() -> None:
    resp = build_cursor_response(items=ITEMS[0:10], page_size=10, current_offset=0, exhausted=False)
    assert resp.next_cursor is not None
    assert resp.has_next is True
    assert resp.previous_cursor is None  # start of stream


def test_build_cursor_previous_link_when_offset_positive() -> None:
    resp = build_cursor_response(items=ITEMS[10:20], page_size=10, current_offset=10, exhausted=False)
    assert resp.previous_cursor is not None
    assert Cursor.decode(resp.previous_cursor).offset == 0


def test_build_cursor_exhausted_last_page() -> None:
    resp = build_cursor_response(items=ITEMS[20:25], page_size=10, current_offset=20, exhausted=True)
    assert resp.next_cursor is None
    assert resp.has_next is False


def test_build_cursor_empty_first_page() -> None:
    resp = build_cursor_response(items=[], page_size=10, current_offset=0, exhausted=True)
    assert resp.items == []
    assert resp.next_cursor is None
    assert resp.previous_cursor is None


# --------------------------- generic typing ----------------------------------


def test_paginated_response_generic_wraps_models() -> None:
    resp: PaginatedResponse[Item] = build_paginated_response(
        items=ITEMS[0:2], total=2, page=1, page_size=10
    )
    assert isinstance(resp.items[0], Item)
    assert resp.items[0].name == "item-1"


def test_page_params_skip_and_limit_accuracy() -> None:
    pp = PageParams(page=4, page_size=15, cursor=None)
    assert pp.skip_and_limit() == (45, 15)
