"""Which build is actually running.

A deliberate copy of services/automation-engine/engine/build_info.py. The
two services are separate Docker images with no import path between them,
so sharing this would mean a shared package for six lines; the duplication
is the smaller cost. Change both together.

Added 2026-12-03: the Render deploy job fires a deploy hook, checks for
HTTP 200 and exits, so it reports success when the hook is *accepted* and
not when the build finishes. A broken build shows a green pipeline and
ships nothing, and /health described models and readiness but never a
version.
"""

import os

# In order. RENDER_GIT_COMMIT is injected by Render at runtime for every
# runtime including Docker; GIT_COMMIT is the generic escape hatch for any
# other host, docker-compose, or a build that wants to bake it in.
_SOURCES = ("RENDER_GIT_COMMIT", "GIT_COMMIT")


def deployed_commit() -> dict[str, str | None]:
    """The running commit, and which variable it came from.

    An absent commit is reported as absent rather than filled with a
    placeholder: "unknown" is useful (the mechanism is not wired, or this
    is a local run), whereas a plausible-looking wrong sha is worse than
    nothing, since the point of the field is to be trusted at the moment
    someone believes a fix is deployed and it is not.

    Read per call, not bound at import.
    """
    for name in _SOURCES:
        sha = os.getenv(name, "").strip()
        if sha:
            return {"commit": sha, "commit_short": sha[:7], "commit_source": name}
    return {"commit": None, "commit_short": None, "commit_source": None}
