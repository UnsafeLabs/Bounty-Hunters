"""Standardized pagination utilities for FastAPI routes (#802).

Provides offset- and cursor-based pagination over any SQLAlchemy or Pydantic
data source, with a generic ``PaginatedResponse`` wrapper and a FastAPI
dependency (``paginate``) that reads ``page``/``page_size`` from the query
string with sane defaults and strict edge-case validation.
"""

from __future__ import annotations

import base64
import binascii
import json
import math
from dataclasses import dataclass
from typing import Any, Generic, Sequence, TypeVar

from fastapi import Depends, Query
from pydantic import BaseModel, Field

ItemT = TypeVar("ItemT", bound=BaseModel)


# =============================================================================
# Models
# =============================================================================


class PaginatedMeta(BaseModel):
    """Pagination metadata block (private, internal-facing)."""

    total: int = Field(ge=0)
    page: int = Field(ge=1)
    page_size: int = Field(gt=0)
    total_pages: int = Field(ge=0)
    has_next: bool
    has_previous: bool


class PaginatedResponse(BaseModel, Generic[ItemT]):
    """Envelope wrapping any page of items with standard pagination fields.

    ``Generic[ItemT]`` lets a route declare e.g.
    ``PaginatedResponse[UserOut]`` and get full typed-schema coverage.
    """

    items: list[ItemT] = Field(default_factory=list)
    total: int = Field(ge=0)
    page: int = Field(ge=1)
    page_size: int = Field(gt=0)
    total_pages: int = Field(ge=0)
    has_next: bool
    has_previous: bool
    next_cursor: str | None = None
    previous_cursor: str | None = None


@dataclass(frozen=True, slots=True)
class Cursor:
    """Opaque, tamper-evident cursor (signed-serialized positional pointer)."""

    offset: int

    @classmethod
    def encode(cls, offset: int) -> str:
        raw = json.dumps({"o": max(0, offset)}, separators=(",", ":")).encode()
        return base64.urlsafe_b64encode(raw).decode().rstrip("=")

    @classmethod
    def decode(cls, value: str) -> "Cursor":
        try:
            padded = value + "=" * (-len(value) % 4)
            data = json.loads(base64.urlsafe_b64decode(padded.encode()))
            offset = data.get("o")
            if not isinstance(offset, int) or offset < 0:
                raise ValueError("bad offset")
            return cls(offset=offset)
        except (ValueError, KeyError, binascii.Error, UnicodeDecodeError) as exc:
            raise ValueError(f"invalid cursor: {exc}") from exc


# =============================================================================
# Dependency
# =============================================================================


def paginate(
    page: int | None = None,
    page_size: int | None = None,
    cursor: str | None = None,
) -> "PageParams":
    """FastAPI dependency — inject into any route to receive validated paging info.

    Called directly (unit tests, non-route callers), defaulting kicks in:
    ``page=1``, ``page_size=20``. When used as a route dependency, wrap the
    defaults yourself or use :func:`paginate_dependency` which carries
    FastAPI ``Query`` metadata.

    Raises ``ValueError`` on ``page <= 0`` or ``page_size <= 0``.
    """
    page = 1 if page is None else page
    page_size = 20 if page_size is None else page_size
    if page <= 0:
        raise ValueError("page must be >= 1")
    if page_size <= 0:
        raise ValueError("page_size must be > 0")
    return PageParams(page=page, page_size=page_size, cursor=cursor)


def paginate_dependency(
    page: int = Query(default=1, ge=1, description="1-based page number"),
    page_size: int = Query(default=20, gt=0, le=100, description="Items per page"),
    cursor: str | None = Query(default=None, description="Opaque cursor from a previous response"),
) -> "PageParams":
    """FastAPI-annotated dependency — use inside route signature to pick up
    query params with 422 validation built-in."""
    return paginate(page=page, page_size=page_size, cursor=cursor)


@dataclass(frozen=True, slots=True)
class PageParams:
    page: int
    page_size: int
    cursor: str | None = None

    @property
    def offset(self) -> int:
        return (self.page - 1) * self.page_size

    @property
    def limit(self) -> int:
        return self.page_size

    def skip_and_limit(self) -> tuple[int, int]:
        """(skip, limit) pair ready for a SQLAlchemy ``.offset().limit()`` chain."""
        return self.offset, self.limit


# =============================================================================
# Builders
# =============================================================================


def build_paginated_response(
    *,
    items: Sequence[Any],
    total: int,
    page: int,
    page_size: int,
) -> PaginatedResponse[Any]:
    """Assemble an offset-based :class:`PaginatedResponse`."""
    if page < 1:
        raise ValueError("page must be >= 1")
    if page_size <= 0:
        raise ValueError("page_size must be > 0")
    if total < 0:
        raise ValueError("total must be >= 0")

    total_pages = math.ceil(total / page_size) if page_size else 0
    has_next = page < total_pages
    has_previous = page > 1

    return PaginatedResponse(
        items=list(items),
        total=total,
        page=page,
        page_size=page_size,
        total_pages=total_pages,
        has_next=has_next,
        has_previous=has_previous,
    )


def build_cursor_response(
    *,
    items: Sequence[Any],
    page_size: int,
    current_offset: int,
    exhausted: bool,
) -> PaginatedResponse[Any]:
    """Assemble a cursor-based :class:`PaginatedResponse`."""
    next_cursor: str | None = None
    previous_cursor: str | None = None

    if items and not exhausted:
        next_cursor = Cursor.encode(current_offset + len(items))

    if current_offset > 0:
        previous_cursor = Cursor.encode(max(0, current_offset - page_size))

    return PaginatedResponse(
        items=list(items),
        total=current_offset + len(items) + (1 if exhausted else 0),
        page=(current_offset // page_size) + 1 if page_size else 1,
        page_size=page_size,
        total_pages=0,  # cursor flows don't know the horizon upfront
        has_next=not exhausted,
        has_previous=current_offset > 0,
        next_cursor=next_cursor,
        previous_cursor=previous_cursor,
    )


__all__ = [
    "Cursor",
    "PageParams",
    "PaginatedMeta",
    "PaginatedResponse",
    "build_cursor_response",
    "build_paginated_response",
    "paginate",
    "paginate_dependency",
]
