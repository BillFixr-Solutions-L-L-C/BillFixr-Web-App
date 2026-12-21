"""The open-tracking pixel the web app hands over at negotiation start.

The engine does not build this URL and holds no signing key. The web app
signs it, passes it in on POST /api/negotiations/start, and the engine
stores it on the negotiation and drops it into every letter it sends from
then on.

Keeping the key out of here is deliberate. A signed pixel URL is a write
into a case's open history, so an engine that could mint one could forge
opens on any case id it liked. It can only drop the pixel, which costs
tracking and nothing else.

The only thing this module decides is whether the string it was handed is
one of ours. It is embedded, unescaped except for the quoting below, in
mail that goes to a third party -- so it is checked against the one prefix
it is allowed to have rather than trusted because it arrived over an
authenticated call.
"""

from html import escape
from typing import Optional

ALLOWED_PREFIX = "https://www.billfixr.com/api/track/open/"

# Generous, but bounded: the real URL is the prefix plus a uuid, a dot and
# 24 hex characters.
MAX_LENGTH = 200


def is_our_pixel(url: Optional[str]) -> bool:
    """True only for a URL this engine is willing to put in a letter."""
    if not url or not isinstance(url, str):
        return False
    if len(url) > MAX_LENGTH:
        return False
    if not url.startswith(ALLOWED_PREFIX):
        return False

    # No quoting tricks, no second URL smuggled on the end, nothing that
    # could break out of the attribute it is about to sit in.
    rest = url[len(ALLOWED_PREFIX):]
    return bool(rest) and all(c.isalnum() or c in "-." for c in rest)


def pixel_html(url: Optional[str]) -> str:
    """The <img> tag for a letter, or an empty string when there is none."""
    if not is_our_pixel(url):
        return ""
    return (
        f'<img src="{escape(url, quote=True)}" width="1" height="1" alt="" '
        'style="display:block;width:1px;height:1px;border:0" />'
    )
