"""Redact diagnostics only, never alter chat content or account data."""
import logging
import re

_FIELDS = re.compile(
    r"""((?:__Host-hatch_one_tap|hatch_[a-z_]+|cookies?|authorization|MUSE2API_KEY|x-api-key|api_key|access_token|refresh_token|password)["']?\s*[=:]\s*)[^\r\n]+""", re.I)
_TOKEN = re.compile(r"m2a_[\w-]+|Bearer\s+[\w.~+/=-]+", re.I)
_PROXY = re.compile(r"(https?://)[^\s/@]+:[^\s/@]+@", re.I)


def redact(message, key=None):
    text = str(message)
    if key:
        text = text.replace(key, "<redacted>")
    text = _FIELDS.sub(r"\1<redacted>", text)
    text = _PROXY.sub(r"\1<redacted>@", text)
    return _TOKEN.sub("<redacted>", text)


class SafeLog(logging.Filter):
    def __init__(self, cfg):
        super().__init__()
        self.cfg = cfg

    def filter(self, record):
        record.msg = redact(record.getMessage(), self.cfg.api_key)
        record.args = ()
        record.exc_info = record.exc_text = record.stack_info = None
        return True
