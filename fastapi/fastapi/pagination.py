"""Standardized pagination utilities for FastAPI.

Provides offset-based and cursor-based pagination with a generic
``PaginatedResponse`` model and a ``paginate`` dependency that reads
``page`` / ``page_size`` from query parameters.
"""

from __future__ import annotations

import base64
import json
import math
from typing import Generic, Optional, Sequence, TypeVar

from fastapi import Query
from pydantic import BaseModel

T = TypeVar("T")

DEFAULT_PAGE = 1
DEFAULT_PAGE_SIZE = 20
MAX_PAGE_SIZE = 100


# ---------------------------------------------------------------------------
# Response model
# ---------------------------------------------------------------------------


class PaginatedResponse(BaseModel, Generic[T]):
    """A standardized paginated response wrapping a list of items of type *T*."""

    items: list[T]
    total: int
    page: int
    page_size: int
    total_pages: int
    has_next: bool
    has_previous: bool
    next_cursor: Optional[str] = None
    previous_cursor: Optional[str] = None


# ---------------------------------------------------------------------------
# Paginator
# ---------------------------------------------------------------------------


class Paginator:
    """Utility that computes pagination metadata.

    Supports two styles:

    * **Offset-based** – uses ``page`` and ``page_size`` to derive ``skip``
      and ``limit`` values suitable for SQLAlchemy ``.offset()`` / ``.limit()``.
    * **Cursor-based** – encodes / decodes opaque cursors (base-64 JSON) for
      next / previous page navigation.
    """

    def __init__(
        self,
        page: int = DEFAULT_PAGE,
        page_size: int = DEFAULT_PAGE_SIZE,
        total: int = 0,
    ) -> None:
        # Normalise edge-cases
        if page is None or page < 1:
            page = 1
        if page_size is None or page_size < 1:
            page_size = DEFAULT_PAGE_SIZE
        if page_size > MAX_PAGE_SIZE:
            page_size = MAX_PAGE_SIZE
        if total < 0:
            total = 0

        self.page = page
        self.page_size = page_size
        self.total = total

    # -- derived properties --------------------------------------------------

    @property
    def total_pages(self) -> int:
        if self.total == 0:
            return 0
        return math.ceil(self.total / self.page_size)

    @property
    def has_next(self) -> bool:
        return self.page < self.total_pages

    @property
    def has_previous(self) -> bool:
        return self.page > 1

    @property
    def skip(self) -> int:
        """Number of records to skip (for offset-based pagination)."""
        return (self.page - 1) * self.page_size

    @property
    def limit(self) -> int:
        """Maximum number of records to return (for offset-based pagination)."""
        return self.page_size

    # -- cursor helpers ------------------------------------------------------

    @staticmethod
    def encode_cursor(value: int) -> str:
        """Encode an integer offset into an opaque cursor string."""
        payload = json.dumps({"o": value})
        return base64.urlsafe_b64encode(payload.encode()).decode()

    @staticmethod
    def decode_cursor(cursor: str) -> int:
        """Decode a cursor string back to an integer offset."""
        try:
            payload = base64.urlsafe_b64decode(cursor.encode()).decode()
            data = json.loads(payload)
            return int(data["o"])
        except Exception:
            return 0

    def get_next_cursor(self) -> str | None:
        """Return a cursor for the next page, or *None* if there is no next page."""
        if not self.has_next:
            return None
        return self.encode_cursor(self.skip + self.page_size)

    def get_previous_cursor(self) -> str | None:
        """Return a cursor for the previous page, or *None* if on the first page."""
        if not self.has_previous:
            return None
        return self.encode_cursor(max(self.skip - self.page_size, 0))

    # -- response builder ----------------------------------------------------

    def build_response(self, items: Sequence[T]) -> PaginatedResponse[T]:
        """Build a :class:`PaginatedResponse` from an already-fetched slice."""
        return PaginatedResponse[T](
            items=list(items),
            total=self.total,
            page=self.page,
            page_size=self.page_size,
            total_pages=self.total_pages,
            has_next=self.has_next,
            has_previous=self.has_previous,
            next_cursor=self.get_next_cursor(),
            previous_cursor=self.get_previous_cursor(),
        )


# ---------------------------------------------------------------------------
# Dependency
# ---------------------------------------------------------------------------


def paginate(
    page: int = Query(DEFAULT_PAGE, ge=1, description="Page number (1-indexed)"),
    page_size: int = Query(
        DEFAULT_PAGE_SIZE,
        ge=1,
        le=MAX_PAGE_SIZE,
        description="Number of items per page",
    ),
) -> Paginator:
    """FastAPI dependency that reads ``page`` and ``page_size`` from query
    parameters and returns a :class:`Paginator` instance.

    Usage::

        @app.get("/items")
        def list_items(paginator: Paginator = Depends(paginate)):
            ...
    """
    return Paginator(page=page, page_size=page_size)
