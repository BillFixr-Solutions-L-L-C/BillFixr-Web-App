"""The commit /api/health reports.

The field exists so that "is the fix live?" has an answer from outside the
box. These tests pin the two things that make it worth trusting: it reads
the environment at call time, and it says nothing when it knows nothing.
"""

import pytest
from fastapi.testclient import TestClient

from engine.build_info import deployed_commit
from server import app

client = TestClient(app)

SHA = "bcb3d0ce344fa300cafb98969a9b4e3b049e8b2a"


@pytest.fixture(autouse=True)
def _clear_commit_env(monkeypatch):
    for name in ("RENDER_GIT_COMMIT", "GIT_COMMIT"):
        monkeypatch.delenv(name, raising=False)


def test_reports_the_commit_render_injected(monkeypatch):
    monkeypatch.setenv("RENDER_GIT_COMMIT", SHA)
    assert deployed_commit() == {
        "commit": SHA,
        "commit_short": "bcb3d0c",
        "commit_source": "RENDER_GIT_COMMIT",
    }


def test_falls_back_to_the_generic_variable(monkeypatch):
    # For any host that is not Render, and for docker-compose.
    monkeypatch.setenv("GIT_COMMIT", SHA)
    assert deployed_commit()["commit_source"] == "GIT_COMMIT"


def test_prefers_render_over_the_generic_variable(monkeypatch):
    monkeypatch.setenv("GIT_COMMIT", "0" * 40)
    monkeypatch.setenv("RENDER_GIT_COMMIT", SHA)
    assert deployed_commit()["commit"] == SHA


def test_says_nothing_when_no_variable_is_set():
    # Not "unknown", not a placeholder sha. The one job of this field is to
    # be trustworthy when someone believes a fix is deployed and it is not,
    # so a plausible-looking wrong value would be worse than no value.
    assert deployed_commit() == {"commit": None, "commit_short": None, "commit_source": None}


def test_ignores_a_variable_that_is_only_whitespace(monkeypatch):
    monkeypatch.setenv("RENDER_GIT_COMMIT", "   ")
    assert deployed_commit()["commit"] is None


def test_health_carries_the_commit(monkeypatch):
    monkeypatch.setenv("RENDER_GIT_COMMIT", SHA)
    data = client.get("/api/health").json()
    assert data["commit"] == SHA
    assert data["commit_short"] == "bcb3d0c"
    assert data["commit_source"] == "RENDER_GIT_COMMIT"


def test_health_is_read_per_request_not_bound_at_import(monkeypatch):
    # Binding env at module load is a bug this codebase has produced five
    # times. Here it would mean the field reports whatever was set when
    # the module happened to be imported.
    monkeypatch.setenv("RENDER_GIT_COMMIT", "a" * 40)
    assert client.get("/api/health").json()["commit"] == "a" * 40
    monkeypatch.setenv("RENDER_GIT_COMMIT", "b" * 40)
    assert client.get("/api/health").json()["commit"] == "b" * 40


def test_health_still_answers_with_no_commit_set():
    data = client.get("/api/health").json()
    assert data["status"] == "healthy"
    assert data["commit"] is None
