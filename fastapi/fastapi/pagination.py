"""Standardized pagination utilities for FastAPI.

This module provides:
- ``Paginator``: computes offset-based pagination metadata (skip / limit,
  total_pages, has_next / has_previous) for any SQLAlchemy- or Pydantic-backed
  data source.
- ``paginate``: a FastAPI dependency that reads ``page`` and ``page_size``
  from query parameters with sensible defaults.
- ``PaginatedResponse[T]``: a generic Pydantic response model that wraps any
  Pydantic model as the item type.
- ``CursorPagination``: cursor-based pagination using an encoded cursor for
  next / previous page navigation.

Works with any sequence-like data source (lists, SQLAlchemy query results,
Pydantic model lists, etc.) by accepting an already-resolved page of items
plus the total count.
"""

from __future__ import annotations

import base64
import json
from typing import Annotated, Any, Generic, TypeVar

from fastapi import Query
from pydantic import BaseModel, ConfigDict, Field

T = TypeVar("T")

DEFAULT_PAGE = 1
DEFAULT_PAGE_SIZE = 20
MAX_PAGE_SIZE = 100


class PaginationParams(BaseModel):
    """Parsed and validated pagination parameters read from query params."""

    model_config = ConfigDict(populate_by_name=True)

    page: int = Field(default=DEFAULT_PAGE, ge=1, description="Page number (1-based).")
    page_size: int = Field(
        default=DEFAULT_PAGE_SIZE,
        ge=1,
        le=MAX_PAGE_SIZE,
        description="Number of items per page.",
    )


def paginate(
    page: Annotated[
        int,
        Query(
            ge=1,
            description="Page number (1-based). Defaults to 1.",
        ),
    ] = DEFAULT_PAGE,
    page_size: Annotated[
        int,
        Query(
            ge=1,
            le=MAX_PAGE_SIZE,
            description="Number of items per page. Defaults to 20.",
        ),
    ] = DEFAULT_PAGE_SIZE,
) -> PaginationParams:
    """FastAPI dependency that reads ``page`` and ``page_size`` query params.

    Returns a validated :class:`PaginationParams` instance. Both parameters
    are optional and fall back to sensible defaults when omitted.
    """
    return PaginationParams(page=page, page_size=page_size)


class Paginator:
    """Computes standardized pagination metadata and slices.

    Parameters
    ----------
    total:
        Total number of items available across all pages.
    page:
        Current 1-based page number.
    page_size:
        Number of items per page.
    """

    def __init__(self, total: int, page: int, page_size: int) -> None:
        if total < 0:
            raise ValueError("total must be non-negative")
        if page < 1:
            raise ValueError("page must be >= 1")
        if page_size < 1:
            raise ValueError("page_size must be >= 1")

        self.total = total
        self.page = page
        self.page_size = page_size

    @property
    def total_pages(self) -> int:
        """Total number of pages (0 when there are no items)."""
        if self.total == 0:
            return 0
        return -(-self.total // self.page_size)  # ceiling division

    @property
    def offset(self) -> int:
        """Number of items to skip for the current page (offset-based)."""
        return (self.page - 1) * self.page_size

    @property
    def limit(self) -> int:
        """Number of items to fetch for the current page (offset-based)."""
        return self.page_size

    @property
    def skip(self) -> int:
        """Alias for :attr:`offset`."""
        return self.offset

    @property
    def has_next(self) -> bool:
        """Whether a next page exists."""
        return self.page < self.total_pages

    @property
    def has_previous(self) -> bool:
        """Whether a previous page exists."""
        return self.page > 1

    @property
    def is_first_page(self) -> bool:
        return self.page == 1

    @property
    def is_last_page(self) -> bool:
        return self.total_pages == 0 or self.page >= self.total_pages

    def slice(self, items: list[Any]) -> list[Any]:
        """Return the slice of ``items`` for the current page.

        Handles out-of-range pages gracefully by returning an empty list.
        """
        start = self.offset
        end = start + self.page_size
        if start >= len(items):
            return []
        return items[start:end]

    def validate_page(self) -> None:
        """Raise if the requested page is out of range for non-empty data."""
        if self.total > 0 and self.page > self.total_pages:
            raise ValueError(
                f"page {self.page} is out of range (total_pages={self.total_pages})"
            )


class CursorPage(BaseModel):
    """A single page encoded as an opaque cursor string."""

    model_config = ConfigDict(populate_by_name=True)

    items: list[Any]
    total: int
    page: int
    page_size: int
    total_pages: int
    has_next: bool
    has_previous: bool
    next_cursor: str | None = None
    previous_cursor: str | None = None


class CursorPagination:
    """Cursor-based pagination using an encoded cursor for navigation.

    The cursor encodes the starting page and page size as a JSON payload
    wrapped in URL-safe base64. This lets clients paginate without exposing
    raw offsets while still supporting next / previous navigation.
    """

    def __init__(self, total: int, page_size: int) -> None:
        if total < 0:
            raise ValueError("total must be non-negative")
        if page_size < 1:
            raise ValueError("page_size must be >= 1")
        self.total = total
        self.page_size = page_size

    @staticmethod
    def _encode(payload: dict[str, Any]) -> str:
        raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")

    @staticmethod
    def _decode(cursor: str) -> dict[str, Any]:
        padding = "=" * (-len(cursor) % 4)
        raw = base64.urlsafe_b64decode((cursor + padding).encode("ascii"))
        return json.loads(raw.decode("utf-8"))

    def _page_from_cursor(self, cursor: str | None) -> int:
        if cursor is None:
            return 1
        try:
            payload = self._decode(cursor)
            page = int(payload.get("page", 1))
            if page < 1:
                page = 1
            return page
        except Exception:
            return 1

    def paginate(
        self,
        items: list[Any],
        cursor: str | None = None,
    ) -> CursorPage:
        """Paginate ``items`` starting at the position encoded by ``cursor``.

        Returns a :class:`CursorPage` with encoded ``next_cursor`` and
        ``previous_cursor`` for navigation.
        """
        page = self._page_from_cursor(cursor)
        start = (page - 1) * self.page_size
        end = start + self.page_size

        page_items = items[start:end] if start < len(items) else []

        total_pages = -(-self.total // self.page_size) if self.total else 0

        next_cursor: str | None = None
        previous_cursor: str | None = None
        if end < self.total:
            next_cursor = self._encode({"page": page + 1, "page_size": self.page_size})
        if page > 1:
            previous_cursor = self._encode(
                {"page": page - 1, "page_size": self.page_size}
            )

        return CursorPage(
            items=page_items,
            total=self.total,
            page=page,
            page_size=self.page_size,
            total_pages=total_pages,
            has_next=end < self.total,
            has_previous=page > 1,
            next_cursor=next_cursor,
            previous_cursor=previous_cursor,
        )


class PaginatedResponse(BaseModel, Generic[T]):
    """Standardized paginated response wrapping any Pydantic item model.

    Example::

        class ItemOut(BaseModel):
            id: int
            name: str

        response = PaginatedResponse[ItemOut](
            items=[ItemOut(id=1, name="a")],
            total=1,
            page=1,
            page_size=20,
            total_pages=1,
            has_next=False,
            has_previous=False,
        )
    """

    model_config = ConfigDict(populate_by_name=True)

    items: list[T]
    total: int
    page: int
    page_size: int
    total_pages: int
    has_next: bool
    has_previous: bool
