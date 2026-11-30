import time

import pytest
from fastapi import Depends, FastAPI, Request, Response
from fastapi.security import APIKeyWithRateLimit
from fastapi.testclient import TestClient


def make_app(**kwargs) -> FastAPI:
    app = FastAPI()
    scheme = APIKeyWithRateLimit(name="x-api-key", **kwargs)

    @app.get("/items/")
    async def read_items(request: Request, response: Response, key: str = Depends(scheme)):
        warning = getattr(request.state, "key_warning", None)
        if warning is not None:
            response.headers["Warning"] = warning
        return {"key": key, "deprecated": getattr(request.state, "deprecated_key", False)}

    return app


def test_allows_calls_up_to_limit_then_429():
    app = make_app(rate_limit="3/minute")
    client = TestClient(app)
    headers = {"x-api-key": "secret"}

    for _ in range(3):
        resp = client.get("/items/", headers=headers)
        assert resp.status_code == 200
        assert resp.json()["key"] == "secret"

    # 4th call within the window is rejected with 429 + Retry-After.
    resp = client.get("/items/", headers=headers)
    assert resp.status_code == 429
    assert resp.json()["detail"] == "Rate limit exceeded for this API key"
    assert "Retry-After" in resp.headers
    assert int(resp.headers["Retry-After"]) >= 1


def test_missing_key_returns_401():
    app = make_app(rate_limit="3/minute")
    client = TestClient(app)
    resp = client.get("/items/")
    assert resp.status_code == 401


def test_counters_are_per_key():
    app = make_app(rate_limit="1/minute")
    client = TestClient(app)

    r1 = client.get("/items/", headers={"x-api-key": "a"})
    assert r1.status_code == 200
    # Different key still allowed (independent counter).
    r2 = client.get("/items/", headers={"x-api-key": "b"})
    assert r2.status_code == 200
    # First key now exhausted.
    r3 = client.get("/items/", headers={"x-api-key": "a"})
    assert r3.status_code == 429


def test_sliding_window_resets_expired_counts():
    app = make_app(rate_limit="1/second")
    client = TestClient(app)
    headers = {"x-api-key": "secret"}

    assert client.get("/items/", headers=headers).status_code == 200
    assert client.get("/items/", headers=headers).status_code == 429
    # After the 1s window elapses the key is allowed again.
    time.sleep(1.1)
    assert client.get("/items/", headers=headers).status_code == 200


def test_deprecated_key_authenticates_with_warning_header():
    app = make_app(rate_limit="100/minute", deprecated_keys=["old-key"])
    client = TestClient(app)

    resp = client.get("/items/", headers={"x-api-key": "old-key"})
    assert resp.status_code == 200
    assert resp.json()["deprecated"] is True
    assert "Warning" in resp.headers
    assert "deprecated" in resp.headers["Warning"].lower()


def test_non_deprecated_key_has_no_warning_header():
    app = make_app(rate_limit="100/minute", deprecated_keys=["old-key"])
    client = TestClient(app)

    resp = client.get("/items/", headers={"x-api-key": "new-key"})
    assert resp.status_code == 200
    assert resp.json()["deprecated"] is False
    assert "Warning" not in resp.headers


def test_invalid_rate_limit_raises():
    with pytest.raises(ValueError):
        APIKeyWithRateLimit(name="x-api-key", rate_limit="100")  # missing unit
    with pytest.raises(ValueError):
        APIKeyWithRateLimit(name="x-api-key", rate_limit="abc/minute")  # not a number