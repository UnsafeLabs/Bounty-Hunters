"""Tests for the pagination module."""

import pytest
from fastapi import Depends, FastAPI
from fastapi.pagination import (
    DEFAULT_PAGE,
    DEFAULT_PAGE_SIZE,
    MAX_PAGE_SIZE,
    PaginatedResponse,
    Paginator,
    paginate,
)
from pydantic import BaseModel


# ---------------------------------------------------------------------------
# Paginator unit tests
# ---------------------------------------------------------------------------


class TestPaginatorOffset:
    """Test offset-based pagination calculations."""

    def test_skip_and_limit_first_page(self):
        """First page should have skip=0."""
        p = Paginator(page=1, page_size=20, total=100)
        assert p.skip == 0
        assert p.limit == 20

    def test_skip_and_limit_second_page(self):
        """Second page should skip first page_size items."""
        p = Paginator(page=2, page_size=20, total=100)
        assert p.skip == 20
        assert p.limit == 20

    def test_skip_and_limit_last_page(self):
        """Last page calculations."""
        p = Paginator(page=5, page_size=20, total=100)
        assert p.skip == 80
        assert p.limit == 20

    def test_total_pages_exact_division(self):
        """Total pages when total divides evenly."""
        p = Paginator(page=1, page_size=20, total=100)
        assert p.total_pages == 5

    def test_total_pages_with_remainder(self):
        """Total pages when there's a remainder."""
        p = Paginator(page=1, page_size=20, total=101)
        assert p.total_pages == 6

    def test_total_pages_zero_items(self):
        """Zero items should result in zero pages."""
        p = Paginator(page=1, page_size=20, total=0)
        assert p.total_pages == 0

    def test_has_next_true(self):
        """has_next should be True when not on last page."""
        p = Paginator(page=1, page_size=20, total=100)
        assert p.has_next is True

    def test_has_next_false_on_last_page(self):
        """has_next should be False on last page."""
        p = Paginator(page=5, page_size=20, total=100)
        assert p.has_next is False

    def test_has_next_false_beyond_last_page(self):
        """has_next should be False beyond last page."""
        p = Paginator(page=10, page_size=20, total=100)
        assert p.has_next is False

    def test_has_previous_false_on_first_page(self):
        """has_previous should be False on first page."""
        p = Paginator(page=1, page_size=20, total=100)
        assert p.has_previous is False

    def test_has_previous_true_on_second_page(self):
        """has_previous should be True on second page."""
        p = Paginator(page=2, page_size=20, total=100)
        assert p.has_previous is True

    def test_has_previous_true_on_last_page(self):
        """has_previous should be True on last page."""
        p = Paginator(page=5, page_size=20, total=100)
        assert p.has_previous is True


class TestPaginatorEdgeCases:
    """Test edge cases and boundary conditions."""

    def test_page_zero_normalized_to_one(self):
        """Page 0 should be normalized to 1."""
        p = Paginator(page=0, page_size=20, total=100)
        assert p.page == 1

    def test_negative_page_normalized_to_one(self):
        """Negative page should be normalized to 1."""
        p = Paginator(page=-5, page_size=20, total=100)
        assert p.page == 1

    def test_page_size_zero_normalized_to_default(self):
        """Page size 0 should be normalized to default."""
        p = Paginator(page=1, page_size=0, total=100)
        assert p.page_size == DEFAULT_PAGE_SIZE

    def test_negative_page_size_normalized_to_default(self):
        """Negative page size should be normalized to default."""
        p = Paginator(page=1, page_size=-10, total=100)
        assert p.page_size == DEFAULT_PAGE_SIZE

    def test_page_size_exceeds_max_normalized(self):
        """Page size exceeding max should be capped."""
        p = Paginator(page=1, page_size=500, total=100)
        assert p.page_size == MAX_PAGE_SIZE

    def test_negative_total_normalized_to_zero(self):
        """Negative total should be normalized to 0."""
        p = Paginator(page=1, page_size=20, total=-10)
        assert p.total == 0

    def test_empty_results(self):
        """Empty results should have correct metadata."""
        p = Paginator(page=1, page_size=20, total=0)
        assert p.total_pages == 0
        assert p.has_next is False
        assert p.has_previous is False
        assert p.skip == 0

    def test_single_item(self):
        """Single item should result in one page."""
        p = Paginator(page=1, page_size=20, total=1)
        assert p.total_pages == 1
        assert p.has_next is False
        assert p.has_previous is False


class TestPaginatorCursor:
    """Test cursor-based pagination."""

    def test_encode_cursor(self):
        """Cursor encoding should produce a string."""
        cursor = Paginator.encode_cursor(100)
        assert isinstance(cursor, str)
        assert len(cursor) > 0

    def test_decode_cursor(self):
        """Cursor decoding should return the original value."""
        original = 100
        cursor = Paginator.encode_cursor(original)
        decoded = Paginator.decode_cursor(cursor)
        assert decoded == original

    def test_cursor_roundtrip(self):
        """Encoding and decoding should be reversible."""
        for value in [0, 1, 10, 100, 1000, 999999]:
            cursor = Paginator.encode_cursor(value)
            decoded = Paginator.decode_cursor(cursor)
            assert decoded == value

    def test_decode_invalid_cursor_returns_zero(self):
        """Invalid cursor should decode to 0."""
        assert Paginator.decode_cursor("invalid") == 0
        assert Paginator.decode_cursor("") == 0
        assert Paginator.decode_cursor("not-base64!!!") == 0

    def test_get_next_cursor(self):
        """Next cursor should point to next page offset."""
        p = Paginator(page=1, page_size=20, total=100)
        cursor = p.get_next_cursor()
        assert cursor is not None
        decoded = Paginator.decode_cursor(cursor)
        assert decoded == 20  # skip + page_size

    def test_get_next_cursor_none_on_last_page(self):
        """Next cursor should be None on last page."""
        p = Paginator(page=5, page_size=20, total=100)
        cursor = p.get_next_cursor()
        assert cursor is None

    def test_get_previous_cursor(self):
        """Previous cursor should point to previous page offset."""
        p = Paginator(page=3, page_size=20, total=100)
        cursor = p.get_previous_cursor()
        assert cursor is not None
        decoded = Paginator.decode_cursor(cursor)
        assert decoded == 20  # skip - page_size

    def test_get_previous_cursor_none_on_first_page(self):
        """Previous cursor should be None on first page."""
        p = Paginator(page=1, page_size=20, total=100)
        cursor = p.get_previous_cursor()
        assert cursor is None

    def test_get_previous_cursor_clamped_to_zero(self):
        """Previous cursor should not go below 0."""
        p = Paginator(page=2, page_size=20, total=100)
        cursor = p.get_previous_cursor()
        assert cursor is not None
        decoded = Paginator.decode_cursor(cursor)
        assert decoded == 0


class TestPaginatorBuildResponse:
    """Test building paginated responses."""

    def test_build_response_with_items(self):
        """Build response should include all metadata."""
        p = Paginator(page=2, page_size=10, total=50)
        items = [f"item_{i}" for i in range(10)]
        response = p.build_response(items)

        assert response.items == items
        assert response.total == 50
        assert response.page == 2
        assert response.page_size == 10
        assert response.total_pages == 5
        assert response.has_next is True
        assert response.has_previous is True
        assert response.next_cursor is not None
        assert response.previous_cursor is not None

    def test_build_response_empty_items(self):
        """Build response with empty items list."""
        p = Paginator(page=1, page_size=20, total=0)
        response = p.build_response([])

        assert response.items == []
        assert response.total == 0
        assert response.total_pages == 0
        assert response.has_next is False
        assert response.has_previous is False
        assert response.next_cursor is None
        assert response.previous_cursor is None

    def test_build_response_first_page(self):
        """Build response for first page."""
        p = Paginator(page=1, page_size=20, total=100)
        items = [f"item_{i}" for i in range(20)]
        response = p.build_response(items)

        assert response.has_previous is False
        assert response.has_next is True
        assert response.previous_cursor is None
        assert response.next_cursor is not None

    def test_build_response_last_page(self):
        """Build response for last page."""
        p = Paginator(page=5, page_size=20, total=100)
        items = [f"item_{i}" for i in range(20)]
        response = p.build_response(items)

        assert response.has_previous is True
        assert response.has_next is False
        assert response.previous_cursor is not None
        assert response.next_cursor is None


# ---------------------------------------------------------------------------
# PaginatedResponse generic type tests
# ---------------------------------------------------------------------------


class ItemModel(BaseModel):
    """Test Pydantic model."""

    id: int
    name: str


class TestPaginatedResponseGeneric:
    """Test PaginatedResponse with different Pydantic models."""

    def test_paginated_response_with_strings(self):
        """PaginatedResponse should work with string items."""
        response = PaginatedResponse[str](
            items=["a", "b", "c"],
            total=3,
            page=1,
            page_size=10,
            total_pages=1,
            has_next=False,
            has_previous=False,
        )
        assert response.items == ["a", "b", "c"]

    def test_paginated_response_with_integers(self):
        """PaginatedResponse should work with integer items."""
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

    def test_paginated_response_with_pydantic_model(self):
        """PaginatedResponse should work with Pydantic models."""
        items = [
            ItemModel(id=1, name="Alice"),
            ItemModel(id=2, name="Bob"),
        ]
        response = PaginatedResponse[ItemModel](
            items=items,
            total=2,
            page=1,
            page_size=10,
            total_pages=1,
            has_next=False,
            has_previous=False,
        )
        assert len(response.items) == 2
        assert response.items[0].id == 1
        assert response.items[0].name == "Alice"

    def test_paginated_response_serialization(self):
        """PaginatedResponse should serialize to dict correctly."""
        response = PaginatedResponse[str](
            items=["a", "b"],
            total=2,
            page=1,
            page_size=10,
            total_pages=1,
            has_next=False,
            has_previous=False,
            next_cursor=None,
            previous_cursor=None,
        )
        data = response.model_dump()
        assert data["items"] == ["a", "b"]
        assert data["total"] == 2
        assert data["page"] == 1
        assert data["page_size"] == 10
        assert data["total_pages"] == 1
        assert data["has_next"] is False
        assert data["has_previous"] is False


# ---------------------------------------------------------------------------
# FastAPI dependency tests
# ---------------------------------------------------------------------------


class TestPaginateDependency:
    """Test the paginate dependency function."""

    def test_paginate_default_values(self):
        """paginate() should return Paginator with default values."""
        paginator = paginate(page=DEFAULT_PAGE, page_size=DEFAULT_PAGE_SIZE)
        assert paginator.page == DEFAULT_PAGE
        assert paginator.page_size == DEFAULT_PAGE_SIZE

    def test_paginate_custom_values(self):
        """paginate() should accept custom page and page_size."""
        paginator = paginate(page=3, page_size=50)
        assert paginator.page == 3
        assert paginator.page_size == 50

    def test_paginate_in_fastapi_app(self):
        """paginate should work as a FastAPI dependency."""
        app = FastAPI()

        @app.get("/items")
        def list_items(paginator: Paginator = Depends(paginate)):
            return {
                "page": paginator.page,
                "page_size": paginator.page_size,
                "skip": paginator.skip,
                "limit": paginator.limit,
            }

        # Import TestClient here to avoid import issues
        from fastapi.testclient import TestClient

        client = TestClient(app)

        # Test default values
        response = client.get("/items")
        assert response.status_code == 200
        data = response.json()
        assert data["page"] == DEFAULT_PAGE
        assert data["page_size"] == DEFAULT_PAGE_SIZE
        assert data["skip"] == 0
        assert data["limit"] == DEFAULT_PAGE_SIZE

        # Test custom values
        response = client.get("/items?page=2&page_size=10")
        assert response.status_code == 200
        data = response.json()
        assert data["page"] == 2
        assert data["page_size"] == 10
        assert data["skip"] == 10
        assert data["limit"] == 10

    def test_paginate_validation_page_less_than_one(self):
        """paginate should reject page < 1 via Query validation."""
        app = FastAPI()

        @app.get("/items")
        def list_items(paginator: Paginator = Depends(paginate)):
            return {"page": paginator.page}

        from fastapi.testclient import TestClient

        client = TestClient(app)
        response = client.get("/items?page=0")
        assert response.status_code == 422  # Validation error

    def test_paginate_validation_page_size_less_than_one(self):
        """paginate should reject page_size < 1 via Query validation."""
        app = FastAPI()

        @app.get("/items")
        def list_items(paginator: Paginator = Depends(paginate)):
            return {"page_size": paginator.page_size}

        from fastapi.testclient import TestClient

        client = TestClient(app)
        response = client.get("/items?page_size=0")
        assert response.status_code == 422  # Validation error

    def test_paginate_validation_page_size_exceeds_max(self):
        """paginate should reject page_size > MAX_PAGE_SIZE."""
        app = FastAPI()

        @app.get("/items")
        def list_items(paginator: Paginator = Depends(paginate)):
            return {"page_size": paginator.page_size}

        from fastapi.testclient import TestClient

        client = TestClient(app)
        response = client.get(f"/items?page_size={MAX_PAGE_SIZE + 1}")
        assert response.status_code == 422  # Validation error

    def test_paginate_with_response_model(self):
        """paginate should work with PaginatedResponse."""
        app = FastAPI()

        @app.get("/items", response_model=PaginatedResponse[ItemModel])
        def list_items(paginator: Paginator = Depends(paginate)):
            # Simulate fetching items
            all_items = [ItemModel(id=i, name=f"Item {i}") for i in range(1, 51)]
            paginator.total = len(all_items)
            items = all_items[paginator.skip : paginator.skip + paginator.limit]
            return paginator.build_response(items)

        from fastapi.testclient import TestClient

        client = TestClient(app)
        response = client.get("/items?page=1&page_size=10")
        assert response.status_code == 200
        data = response.json()
        assert len(data["items"]) == 10
        assert data["total"] == 50
        assert data["page"] == 1
        assert data["page_size"] == 10
        assert data["total_pages"] == 5
        assert data["has_next"] is True
        assert data["has_previous"] is False
