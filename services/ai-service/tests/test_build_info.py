"""The commit /health reports.

Mirrors services/automation-engine/tests/test_build_info.py -- the module
under test is a deliberate copy, so its tests are too. Change both
together.
"""

import pytest
from fastapi.testclient import TestClient

from app.build_info import deployed_commit
from app.main import app

SHA = "bcb3d0ce344fa300cafb98969a9b4e3b049e8b2a"


@pytest.fixture(autouse=True)
def _clear_commit_env(monkeypatch):
    for name in ("RENDER_GIT_COMMIT", "GIT_COMMIT"):
        monkeypatch.delenv(name, raising=False)


def test_reports_the_commit_render_injected(monkeypatch) -> None:
    monkeypatch.setenv("RENDER_GIT_COMMIT", SHA)
    assert deployed_commit() == {
        "commit": SHA,
        "commit_short": "bcb3d0c",
        "commit_source": "RENDER_GIT_COMMIT",
    }


def test_falls_back_to_the_generic_variable(monkeypatch) -> None:
    monkeypatch.setenv("GIT_COMMIT", SHA)
    assert deployed_commit()["commit_source"] == "GIT_COMMIT"


def test_prefers_render_over_the_generic_variable(monkeypatch) -> None:
    monkeypatch.setenv("GIT_COMMIT", "0" * 40)
    monkeypatch.setenv("RENDER_GIT_COMMIT", SHA)
    assert deployed_commit()["commit"] == SHA


def test_says_nothing_when_no_variable_is_set() -> None:
    # Not "unknown", not a placeholder sha: a plausible-looking wrong value
    # would be worse than none, because the field is read at the moment
    # someone believes a fix is deployed and it is not.
    assert deployed_commit() == {"commit": None, "commit_short": None, "commit_source": None}


def test_ignores_a_variable_that_is_only_whitespace(monkeypatch) -> None:
    monkeypatch.setenv("RENDER_GIT_COMMIT", "   ")
    assert deployed_commit()["commit"] is None


def test_health_carries_the_commit(monkeypatch) -> None:
    monkeypatch.setenv("RENDER_GIT_COMMIT", SHA)
    data = TestClient(app).get("/health").json()
    assert data["commit"] == SHA
    assert data["commit_short"] == "bcb3d0c"
    assert data["commit_source"] == "RENDER_GIT_COMMIT"


def test_health_is_read_per_request_not_bound_at_import(monkeypatch) -> None:
    client = TestClient(app)
    monkeypatch.setenv("RENDER_GIT_COMMIT", "a" * 40)
    assert client.get("/health").json()["commit"] == "a" * 40
    monkeypatch.setenv("RENDER_GIT_COMMIT", "b" * 40)
    assert client.get("/health").json()["commit"] == "b" * 40


def test_health_still_answers_with_no_commit_set() -> None:
    data = TestClient(app).get("/health").json()
    assert data["status"] == "ok"
    assert data["commit"] is None
