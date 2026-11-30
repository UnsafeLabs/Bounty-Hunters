import math
import re
import threading
import time
from typing import Annotated

from annotated_doc import Doc
from fastapi.openapi.models import APIKey, APIKeyIn
from fastapi.security.base import SecurityBase
from starlette.exceptions import HTTPException
from starlette.requests import Request
from starlette.status import HTTP_401_UNAUTHORIZED, HTTP_429_TOO_MANY_REQUESTS


class APIKeyBase(SecurityBase):
    model: APIKey

    def __init__(
        self,
        location: APIKeyIn,
        name: str,
        description: str | None,
        scheme_name: str | None,
        auto_error: bool,
    ):
        self.auto_error = auto_error

        self.model: APIKey = APIKey(
            **{"in": location},  # ty: ignore[invalid-argument-type]
            name=name,
            description=description,
        )
        self.scheme_name = scheme_name or self.__class__.__name__

    def make_not_authenticated_error(self) -> HTTPException:
        """
        The WWW-Authenticate header is not standardized for API Key authentication but
        the HTTP specification requires that an error of 401 "Unauthorized" must
        include a WWW-Authenticate header.

        Ref: https://datatracker.ietf.org/doc/html/rfc9110#name-401-unauthorized

        For this, this method sends a custom challenge `APIKey`.
        """
        return HTTPException(
            status_code=HTTP_401_UNAUTHORIZED,
            detail="Not authenticated",
            headers={"WWW-Authenticate": "APIKey"},
        )

    def check_api_key(self, api_key: str | None) -> str | None:
        if not api_key:
            if self.auto_error:
                raise self.make_not_authenticated_error()
            return None
        return api_key


class APIKeyQuery(APIKeyBase):
    """
    API key authentication using a query parameter.

    This defines the name of the query parameter that should be provided in the request
    with the API key and integrates that into the OpenAPI documentation. It extracts
    the key value sent in the query parameter automatically and provides it as the
    dependency result. But it doesn't define how to send that API key to the client.

    ## Usage

    Create an instance object and use that object as the dependency in `Depends()`.

    The dependency result will be a string containing the key value.

    ## Example

    ```python
    from fastapi import Depends, FastAPI
    from fastapi.security import APIKeyQuery

    app = FastAPI()

    query_scheme = APIKeyQuery(name="api_key")


    @app.get("/items/")
    async def read_items(api_key: str = Depends(query_scheme)):
        return {"api_key": api_key}
    ```
    """

    def __init__(
        self,
        *,
        name: Annotated[
            str,
            Doc("Query parameter name."),
        ],
        scheme_name: Annotated[
            str | None,
            Doc(
                """
                Security scheme name.

                It will be included in the generated OpenAPI (e.g. visible at `/docs`).
                """
            ),
        ] = None,
        description: Annotated[
            str | None,
            Doc(
                """
                Security scheme description.

                It will be included in the generated OpenAPI (e.g. visible at `/docs`).
                """
            ),
        ] = None,
        auto_error: Annotated[
            bool,
            Doc(
                """
                By default, if the query parameter is not provided, `APIKeyQuery` will
                automatically cancel the request and send the client an error.

                If `auto_error` is set to `False`, when the query parameter is not
                available, instead of erroring out, the dependency result will be
                `None`.

                This is useful when you want to have optional authentication.

                It is also useful when you want to have authentication that can be
                provided in one of multiple optional ways (for example, in a query
                parameter or in an HTTP Bearer token).
                """
            ),
        ] = True,
    ):
        super().__init__(
            location=APIKeyIn.query,
            name=name,
            scheme_name=scheme_name,
            description=description,
            auto_error=auto_error,
        )

    async def __call__(self, request: Request) -> str | None:
        api_key = request.query_params.get(self.model.name)
        return self.check_api_key(api_key)


class APIKeyHeader(APIKeyBase):
    """
    API key authentication using a header.

    This defines the name of the header that should be provided in the request with
    the API key and integrates that into the OpenAPI documentation. It extracts
    the key value sent in the header automatically and provides it as the dependency
    result. But it doesn't define how to send that key to the client.

    ## Usage

    Create an instance object and use that object as the dependency in `Depends()`.

    The dependency result will be a string containing the key value.

    ## Example

    ```python
    from fastapi import Depends, FastAPI
    from fastapi.security import APIKeyHeader

    app = FastAPI()

    header_scheme = APIKeyHeader(name="x-key")


    @app.get("/items/")
    async def read_items(key: str = Depends(header_scheme)):
        return {"key": key}
    ```
    """

    def __init__(
        self,
        *,
        name: Annotated[str, Doc("Header name.")],
        scheme_name: Annotated[
            str | None,
            Doc(
                """
                Security scheme name.

                It will be included in the generated OpenAPI (e.g. visible at `/docs`).
                """
            ),
        ] = None,
        description: Annotated[
            str | None,
            Doc(
                """
                Security scheme description.

                It will be included in the generated OpenAPI (e.g. visible at `/docs`).
                """
            ),
        ] = None,
        auto_error: Annotated[
            bool,
            Doc(
                """
                By default, if the header is not provided, `APIKeyHeader` will
                automatically cancel the request and send the client an error.

                If `auto_error` is set to `False`, when the header is not available,
                instead of erroring out, the dependency result will be `None`.

                This is useful when you want to have optional authentication.

                It is also useful when you want to have authentication that can be
                provided in one of multiple optional ways (for example, in a header or
                in an HTTP Bearer token).
                """
            ),
        ] = True,
    ):
        super().__init__(
            location=APIKeyIn.header,
            name=name,
            scheme_name=scheme_name,
            description=description,
            auto_error=auto_error,
        )

    async def __call__(self, request: Request) -> str | None:
        api_key = request.headers.get(self.model.name)
        return self.check_api_key(api_key)


class APIKeyCookie(APIKeyBase):
    """
    API key authentication using a cookie.

    This defines the name of the cookie that should be provided in the request with
    the API key and integrates that into the OpenAPI documentation. It extracts
    the key value sent in the cookie automatically and provides it as the dependency
    result. But it doesn't define how to set that cookie.

    ## Usage

    Create an instance object and use that object as the dependency in `Depends()`.

    The dependency result will be a string containing the key value.

    ## Example

    ```python
    from fastapi import Depends, FastAPI
    from fastapi.security import APIKeyCookie

    app = FastAPI()

    cookie_scheme = APIKeyCookie(name="session")


    @app.get("/items/")
    async def read_items(session: str = Depends(cookie_scheme)):
        return {"session": session}
    ```
    """

    def __init__(
        self,
        *,
        name: Annotated[str, Doc("Cookie name.")],
        scheme_name: Annotated[
            str | None,
            Doc(
                """
                Security scheme name.

                It will be included in the generated OpenAPI (e.g. visible at `/docs`).
                """
            ),
        ] = None,
        description: Annotated[
            str | None,
            Doc(
                """
                Security scheme description.

                It will be included in the generated OpenAPI (e.g. visible at `/docs`).
                """
            ),
        ] = None,
        auto_error: Annotated[
            bool,
            Doc(
                """
                By default, if the cookie is not provided, `APIKeyCookie` will
                automatically cancel the request and send the client an error.

                If `auto_error` is set to `False`, when the cookie is not available,
                instead of erroring out, the dependency result will be `None`.

                This is useful when you want to have optional authentication.

                It is also useful when you want to have authentication that can be
                provided in one of multiple optional ways (for example, in a cookie or
                in an HTTP Bearer token).
                """
            ),
        ] = True,
    ):
        super().__init__(
            location=APIKeyIn.cookie,
            name=name,
            scheme_name=scheme_name,
            description=description,
            auto_error=auto_error,
        )

    async def __call__(self, request: Request) -> str | None:
        api_key = request.cookies.get(self.model.name)
        return self.check_api_key(api_key)



# Matches rate limit specs like "100/minute", "1000/hour", "5/second", "10/day".
_RATE_LIMIT_RE = re.compile(
    r"^\s*(\d+)\s*/\s*(second|minute|hour|day)\s*$", re.IGNORECASE
)

_RATE_LIMIT_WINDOW_SECONDS = {
    "second": 1,
    "minute": 60,
    "hour": 3600,
    "day": 86400,
}


def _parse_rate_limit(rate_limit: str) -> tuple[int, int]:
    """Parse a ``"<count>/<unit>"`` rate limit into ``(count, window_seconds)``."""
    match = _RATE_LIMIT_RE.match(rate_limit)
    if match is None:
        raise ValueError(
            "rate_limit must be in the form '<count>/<unit>' where unit is one of "
            "second, minute, hour, day (e.g. '100/minute')"
        )
    count = int(match.group(1))
    unit = match.group(2).lower()
    if count < 1:
        raise ValueError("rate_limit count must be >= 1")
    return count, _RATE_LIMIT_WINDOW_SECONDS[unit]


class APIKeyWithRateLimit(APIKeyHeader):
    """
    API key authentication using a header, with per-key rate limiting and
    support for deprecated (rotating) keys.

    This extends `APIKeyHeader` by tracking how many requests each API key has
    made inside a sliding time window. The window is configured with a
    ``rate_limit`` string such as ``"100/minute"`` or ``"1000/hour"``. When a key
    exceeds the limit within the window the request is rejected with HTTP 429
    (Too Many Requests) and a ``Retry-After`` header (in seconds).

    Passing ``deprecated_keys`` lets old keys keep working while a ``Warning``
    header is added to the response so clients know the key will be deactivated.
    Keys that are not in ``deprecated_keys`` never receive a ``Warning`` header.

    The counters are stored in-memory and are safe for concurrent use within a
    single process; for multi-worker deployments back them with a shared store.

    ## Example

    ```python
    from fastapi import Depends, FastAPI
    from fastapi.security import APIKeyWithRateLimit

    app = FastAPI()

    api_key_scheme = APIKeyWithRateLimit(
        name="x-api-key",
        rate_limit="100/minute",
        deprecated_keys=["old-key"],
    )


    @app.get("/items/")
    async def read_items(key: str = Depends(api_key_scheme)):
        return {"key": key}
    ```
    """

    def __init__(
        self,
        *,
        name: Annotated[str, Doc("Header name.")],
        rate_limit: Annotated[
            str,
            Doc(
                """
                Rate limit as a string like ``"100/minute"`` or ``"1000/hour"``.
                Supported units are ``second``, ``minute``, ``hour`` and ``day``.
                """
            ),
        ] = "100/minute",
        deprecated_keys: Annotated[
            list[str] | None,
            Doc(
                """
                A list of old API keys that should still authenticate but are
                deprecated. Requests authenticated with one of these keys get a
                ``Warning`` header in the response.
                """
            ),
        ] = None,
        scheme_name: Annotated[
            str | None,
            Doc(
                """
                Security scheme name.

                It will be included in the generated OpenAPI (e.g. visible at `/docs`).
                """
            ),
        ] = None,
        description: Annotated[
            str | None,
            Doc(
                """
                Security scheme description.

                It will be included in the generated OpenAPI (e.g. visible at `/docs`).
                """
            ),
        ] = None,
        auto_error: Annotated[
            bool,
            Doc(
                """
                By default, if the API key header is not provided,
                `APIKeyWithRateLimit` will automatically cancel the request and
                send the client an error.

                If `auto_error` is set to `False`, when the header is not
                available, instead of erroring out, the dependency result will be
                `None`.
                """
            ),
        ] = True,
    ):
        limit_count, window_seconds = _parse_rate_limit(rate_limit)
        super().__init__(
            name=name,
            scheme_name=scheme_name,
            description=description,
            auto_error=auto_error,
        )
        self.rate_limit = rate_limit
        self.limit_count = limit_count
        self.window_seconds = window_seconds
        self.deprecated_keys = set(deprecated_keys or [])
        # api_key -> list of request timestamps (monotonic) inside the window
        self._counters: dict[str, list[float]] = {}
        self._lock = threading.Lock()

    def check_rate_limit(self, api_key: str) -> tuple[int, int, int]:
        """
        Record one call for ``api_key`` and return
        ``(limit, remaining, retry_after_seconds)``. Raises ``HTTPException``
        (429, with a ``Retry-After`` header in seconds) when the limit is
        exceeded.
        """
        now = time.monotonic()
        window = self.window_seconds
        with self._lock:
            timestamps = self._counters.get(api_key, [])
            # Drop timestamps that fell out of the sliding window.
            cutoff = now - window
            timestamps = [ts for ts in timestamps if ts > cutoff]
            if len(timestamps) >= self.limit_count:
                # Retry-After = seconds until the oldest hit leaves the window.
                oldest = timestamps[0]
                retry_after = max(1, math.ceil(oldest + window - now))
                self._counters[api_key] = timestamps
                raise HTTPException(
                    status_code=HTTP_429_TOO_MANY_REQUESTS,
                    detail="Rate limit exceeded for this API key",
                    headers={"Retry-After": str(retry_after)},
                )
            timestamps.append(now)
            self._counters[api_key] = timestamps
            remaining = self.limit_count - len(timestamps)
            retry_after = max(1, math.ceil(window))
            return self.limit_count, remaining, retry_after

    async def __call__(self, request: Request) -> str | None:
        api_key = await super().__call__(request)
        if api_key is None:
            return None
        limit, remaining, retry_after = self.check_rate_limit(api_key)
        # Expose rate-limit status and deprecation info for downstream use.
        request.state.rate_limit = {
            "limit": limit,
            "remaining": remaining,
            "retry_after": retry_after,
        }
        if api_key in self.deprecated_keys:
            request.state.deprecated_key = True
            request.state.key_warning = (
                '299 - "This API key is deprecated and will be deactivated; '
                'please rotate to a new key"'
            )
        else:
            request.state.deprecated_key = False
        return api_key
