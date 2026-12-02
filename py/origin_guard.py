"""Same-origin request guard shared by all mutating ComfyUI panel routes.

Browser cross-site simple POSTs (for example ``fetch(..., {method: "POST",
mode: "no-cors", body: ...})`` with ``Content-Type: text/plain``) bypass CORS
preflight, yet browsers always attach an ``Origin`` header (or ``"null"`` from
sandboxed iframes) that JavaScript cannot forge. Out-of-band loopback callers
such as the local Node orchestrator do not send browser origin headers.

This module provides one single source of truth so root routes and sub-route
modules (apps, civitai proxy, training) enforce the exact same same-origin
contract without duplicating header parsing.
"""

from urllib.parse import urlsplit

BROWSER_ORIGIN_SCHEMES = ("http", "https")
CROSS_ORIGIN_REASON = "cross_origin_denied"


def request_authority(value):
    """Normalized ``host`` or ``host:port`` authority from Host/Origin/Referer."""
    if not isinstance(value, str):
        return ""
    raw = value.strip().lower()
    if not raw:
        return ""
    if "://" not in raw:
        raw = "//" + raw
    try:
        parts = urlsplit(raw)
        host = parts.hostname or ""
        port = parts.port
    except (ValueError, TypeError):
        return ""
    if not host:
        return ""
    if port is None or port in (80, 443):
        return host
    return "{}:{}".format(host, port)


def cross_origin_denial(request):
    """Return ``None`` when the request may proceed, else a short refusal code."""
    headers = getattr(request, "headers", None) or {}
    declared = headers.get("Origin")
    if declared is None:
        declared = headers.get("Referer")
    if declared is None:
        fetch_site = (headers.get("Sec-Fetch-Site") or headers.get("sec-fetch-site") or "").strip().lower()
        if fetch_site == "cross-site":
            return CROSS_ORIGIN_REASON
        # Non-browser local caller (e.g., orchestrator / CLI) sends no Origin/Referer.
        return None
    scheme = declared.split("://", 1)[0].strip().lower() if "://" in declared else ""
    if scheme not in BROWSER_ORIGIN_SCHEMES:
        return CROSS_ORIGIN_REASON
    served = request_authority(headers.get("Host"))
    if not served or request_authority(declared) != served:
        return CROSS_ORIGIN_REASON
    return None


def is_json_content_type(request):
    """Return True when an HTTP request declares application/json (allow bare unit-test stubs without headers)."""
    has_ctype = hasattr(request, "content_type")
    has_headers = hasattr(request, "headers")
    if not has_ctype and not has_headers:
        return True
    ctype = getattr(request, "content_type", None)
    if isinstance(ctype, str) and ctype.strip():
        return ctype.strip().lower() == "application/json"
    headers = getattr(request, "headers", None) or {}
    raw = headers.get("Content-Type") or ""
    media = raw.split(";", 1)[0].strip().lower()
    return media == "application/json"
