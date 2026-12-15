"""Tests for the standardized pagination utility.

Covers offset pagination, cursor pagination, the ``paginate`` dependency,
the generic ``PaginatedResponse`` model, and edge cases (page 0, negative
page, page_size 0, empty results).
"""

import pytest
from pydantic import BaseModel, ValidationError

from fastapi import Depends
from fastapi.pagination import (
    CursorPagination,
    PaginatedResponse,
    Paginator,
    PaginationParams,
    paginate,
)


class ItemOut(BaseModel):
    id: int
    name: str


# ---------------------------------------------------------------------------
# Paginator (offset-based)
# ---------------------------------------------------------------------------


def test_paginator_offset_and_limit():
    p = Paginator(total=100, page=3, page_size=10)
    assert p.offset == 20
    assert p.limit == 10
    assert p.skip == 20


def test_paginator_totals_and_flags():
    p = Paginator(total=25, page=1, page_size=10)
    assert p.total_pages == 3
    assert p.has_next is True
    assert p.has_previous is False
    assert p.is_first_page is True
    assert p.is_last_page is False

    p = Paginator(total=25, page=3, page_size=10)
    assert p.total_pages == 3
    assert p.has_next is False
    assert p.has_previous is True
    assert p.is_last_page is True


def test_paginator_exact_boundary():
    p = Paginator(total=20, page=2, page_size=10)
    assert p.total_pages == 2
    assert p.has_next is False
    assert p.has_previous is True


def test_paginator_empty_results():
    p = Paginator(total=0, page=1, page_size=10)
    assert p.total_pages == 0
    assert p.has_next is False
    assert p.has_previous is False
    assert p.slice([]) == []


def test_paginator_slice_out_of_range_returns_empty():
    p = Paginator(total=5, page=5, page_size=10)
    assert p.slice([1, 2, 3]) == []


def test_paginator_page_clamping_edge():
    # page 0 and negative page are invalid for Paginator
    with pytest.raises(ValueError):
        Paginator(total=10, page=0, page_size=10)
    with pytest.raises(ValueError):
        Paginator(total=10, page=-1, page_size=10)


def test_paginator_page_size_zero_invalid():
    with pytest.raises(ValueError):
        Paginator(total=10, page=1, page_size=0)


def test_paginator_negative_total_invalid():
    with pytest.raises(ValueError):
        Paginator(total=-1, page=1, page_size=10)


def test_paginator_validate_page_out_of_range():
    p = Paginator(total=25, page=4, page_size=10)
    with pytest.raises(ValueError):
        p.validate_page()


def test_paginator_validate_page_in_range():
    p = Paginator(total=25, page=2, page_size=10)
    p.validate_page()  # should not raise


# ---------------------------------------------------------------------------
# PaginatedResponse (generic, any Pydantic model)
# ---------------------------------------------------------------------------


def test_paginated_response_with_pydantic_model():
    response = PaginatedResponse[ItemOut](
        items=[ItemOut(id=1, name="a"), ItemOut(id=2, name="b")],
        total=2,
        page=1,
        page_size=20,
        total_pages=1,
        has_next=False,
        has_previous=False,
    )
    data = response.model_dump()
    assert data["items"] == [{"id": 1, "name": "a"}, {"id": 2, "name": "b"}]
    assert data["total"] == 2
    assert data["page"] == 1
    assert data["page_size"] == 20
    assert data["total_pages"] == 1
    assert data["has_next"] is False
    assert data["has_previous"] is False


def test_paginated_response_works_with_primitive_items():
    response = PaginatedResponse[int](
        items=[1, 2, 3],
        total=3,
        page=1,
        page_size=10,
        total_pages=1,
        has_next=False,
        has_previous=False,
    )
    assert response.items == [1, 2, 3]


def test_paginated_response_requires_all_fields():
    with pytest.raises(ValidationError):
        PaginatedResponse[ItemOut](
            items=[ItemOut(id=1, name="a")],
            # missing total, page, page_size, total_pages, has_next, has_previous
        )


# ---------------------------------------------------------------------------
# paginate dependency
# ---------------------------------------------------------------------------


def test_paginate_dependency_defaults():
    params = paginate()
    assert params.page == 1
    assert params.page_size == 20


def test_paginate_dependency_custom_values():
    params = paginate(page=2, page_size=5)
    assert params.page == 2
    assert params.page_size == 5


def test_paginate_dependency_rejects_invalid_values():
    with pytest.raises(ValidationError):
        paginate(page=0)  # ge=1 rejects page 0
    with pytest.raises(ValidationError):
        paginate(page_size=0)  # ge=1 rejects page_size 0
    with pytest.raises(ValidationError):
        paginate(page_size=200)  # le=MAX_PAGE_SIZE rejects page_size 200

    # Negative values are rejected too
    with pytest.raises(ValidationError):
        paginate(page=-1)
    with pytest.raises(ValidationError):
        paginate(page_size=-5)


# ---------------------------------------------------------------------------
# CursorPagination
# ---------------------------------------------------------------------------


def test_cursor_pagination_uses_encoded_cursor():
    items = [{"id": i, "name": f"item {i}"} for i in range(25)]
    cp = CursorPagination(total=25, page_size=10)

    page1 = cp.paginate(items)
    assert page1.page == 1
    assert page1.page_size == 10
    assert page1.total == 25
    assert page1.total_pages == 3
    assert page1.has_next is True
    assert page1.has_previous is False
    assert len(page1.items) == 10
    assert page1.next_cursor is not None
    assert page1.previous_cursor is None

    page2 = cp.paginate(items, cursor=page1.next_cursor)
    assert page2.page == 2
    assert page2.items == items[10:20]
    assert page2.has_next is True
    assert page2.has_previous is True
    assert page2.previous_cursor is not None

    page3 = cp.paginate(items, cursor=page2.next_cursor)
    assert page3.page == 3
    assert page3.items == items[20:25]
    assert page3.has_next is False
    assert page3.next_cursor is None


def test_cursor_pagination_empty_results():
    cp = CursorPagination(total=0, page_size=10)
    page = cp.paginate([])
    assert page.page == 1
    assert page.total_pages == 0
    assert page.has_next is False
    assert page.has_previous is False
    assert page.items == []
    assert page.next_cursor is None


def test_cursor_pagination_invalid_cursor_falls_back_to_first_page():
    cp = CursorPagination(total=25, page_size=10)
    page = cp.paginate(list(range(25)), cursor="not-a-valid-cursor")
    assert page.page == 1
    assert page.items == list(range(10))


def test_cursor_pagination_next_cursor_navigates_forward():
    items = list(range(50))
    cp = CursorPagination(total=50, page_size=20)
    page1 = cp.paginate(items)
    page2 = cp.paginate(items, cursor=page1.next_cursor)
    assert page2.items == items[20:40]
    page3 = cp.paginate(items, cursor=page2.next_cursor)
    assert page3.items == items[40:50]
    assert page3.has_next is False


def test_cursor_pagination_previous_cursor_navigates_backward():
    items = list(range(25))
    cp = CursorPagination(total=25, page_size=10)
    page1 = cp.paginate(items)
    page2 = cp.paginate(items, cursor=page1.next_cursor)
    page_back = cp.paginate(items, cursor=page2.previous_cursor)
    assert page_back.page == 1
    assert page_back.items == items[0:10]


def test_cursor_pagination_page_size_zero_invalid():
    with pytest.raises(ValueError):
        CursorPagination(total=10, page_size=0)


def test_cursor_pagination_negative_total_invalid():
    with pytest.raises(ValueError):
        CursorPagination(total=-1, page_size=10)


# ---------------------------------------------------------------------------
# End-to-end route usage with the paginate dependency
# ---------------------------------------------------------------------------


def test_paginate_dependency_in_route():
    from fastapi import FastAPI

    app = FastAPI()

    @app.get("/items")
    def list_items(params=Depends(paginate)):
        return {
            "page": params.page,
            "page_size": params.page_size,
        }

    # Verify FastAPI's dependency resolver can wire up the paginate dependency.
    from fastapi.dependencies.utils import get_dependant

    dependant = get_dependant(path="/items", call=list_items)
    # The paginate dependency wires up successfully (no wiring error raised).
    assert len(dependant.dependencies) == 1

    # Default values resolve to page=1, page_size=20.
    resolved = paginate()
    assert resolved.page == 1
    assert resolved.page_size == 20

    # Custom values.
    resolved = paginate(page=3, page_size=5)
    assert resolved.page == 3
    assert resolved.page_size == 5

    # page=0 triggers a validation error at the dependency layer.
    with pytest.raises(ValidationError):
        paginate(page=0)
