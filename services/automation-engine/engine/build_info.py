"""Which build is actually running.

Added 2026-12-03 because this question had no answer from outside. The
Render deploy job fires a deploy hook, checks for HTTP 200 and exits, so it
reports success when the hook is *accepted* -- not when the build finishes.
A broken build therefore shows a green pipeline and ships nothing, and
/api/health described models and readiness but never a version, so "is the
fix live?" came down to guessing.

The fix is one honest field. An absent commit is reported as absent rather
than filled with a placeholder: "unknown" is useful (the mechanism is not
wired, or this is a local run), whereas a plausible-looking wrong sha is
worse than nothing, since the whole point of the field is to be trusted at
the moment someone believes a fix is deployed and it is not.
"""

import os

# In order. RENDER_GIT_COMMIT is injected by Render at runtime for every
# runtime including Docker; GIT_COMMIT is the generic escape hatch for any
# other host, docker-compose, or a build that wants to bake it in.
_SOURCES = ("RENDER_GIT_COMMIT", "GIT_COMMIT")


def deployed_commit() -> dict[str, str | None]:
    """The running commit, and which variable it came from.

    Read per call rather than bound at import. Binding env at module load
    is a bug this codebase has produced five times, and here it would
    also mean a value captured before the process environment is complete.
    """
    for name in _SOURCES:
        sha = os.getenv(name, "").strip()
        if sha:
            return {"commit": sha, "commit_short": sha[:7], "commit_source": name}
    return {"commit": None, "commit_short": None, "commit_source": None}
