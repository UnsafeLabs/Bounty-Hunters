from typing import Generic, List, TypeVar
from fastapi import Query
from pydantic import BaseModel

T = TypeVar("T")

class PaginatedResponse(BaseModel, Generic[T]):
    items: List[T]
    total: int
    page: int
    page_size: int
    total_pages: int
    has_next: bool
    has_previous: bool

class PaginationParams:
    def __init__(
        self, 
        page: int = Query(1, ge=1, description="Page number"), 
        page_size: int = Query(10, ge=1, le=100, description="Items per page")
    ):
        self.page = page
        self.page_size = page_size
        self.offset = (page - 1) * page_size

class Paginator:
    @staticmethod
    def paginate(items: List[T], total: int, params: PaginationParams) -> PaginatedResponse[T]:
        total_pages = (total + params.page_size - 1) // params.page_size if params.page_size > 0 else 0
        return PaginatedResponse(
            items=items,
            total=total,
            page=params.page,
            page_size=params.page_size,
            total_pages=total_pages,
            has_next=params.page < total_pages,
            has_previous=params.page > 1
        )