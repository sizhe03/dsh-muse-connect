"""Local account storage. Never fall back to plaintext on a protection failure."""
import base64
import ctypes
import json
import os
from pathlib import Path

SCHEMA = "dsh-muse-connect/accounts/dpapi-user/v1"


class AccountProtectionError(RuntimeError):
    pass


class _Blob(ctypes.Structure):
    _fields_ = [("size", ctypes.c_uint32), ("data", ctypes.c_void_p)]


def _dpapi(raw: bytes, *, decrypt: bool) -> bytes:
    if os.name != "nt":
        raise AccountProtectionError("Account storage requires Windows user DPAPI")
    crypt = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    free = kernel.LocalFree
    free.argtypes = [ctypes.c_void_p]
    free.restype = ctypes.c_void_p
    fn = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    ptr = ctypes.POINTER(_Blob)
    fn.argtypes = [ptr, ctypes.c_void_p, ptr, ctypes.c_void_p, ctypes.c_void_p,
                   ctypes.c_uint32, ptr]
    fn.restype = ctypes.c_int
    buf = ctypes.create_string_buffer(raw)
    source = _Blob(len(raw), ctypes.addressof(buf))
    result = _Blob()
    try:
        # CRYPTPROTECT_UI_FORBIDDEN only. Never use machine-wide protection.
        if not fn(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(result)):
            raise AccountProtectionError("Account protection failed. Check the Windows user and account file.")
        if not result.data or not result.size:
            raise AccountProtectionError("Empty account protection result")
        return ctypes.string_at(result.data, result.size)
    finally:
        ctypes.memset(buf, 0, len(buf))
        if result.data:
            ctypes.memset(result.data, 0, result.size)
            free(result.data)


def seal(accounts: list) -> dict:
    raw = json.dumps(accounts, ensure_ascii=False, allow_nan=False).encode("utf-8")
    protected = _dpapi(raw, decrypt=False)
    if _dpapi(protected, decrypt=True) != raw:
        raise AccountProtectionError("Account file verification failed")
    return {"schema": SCHEMA, "protected": base64.b64encode(protected).decode("ascii")}


def load(path: str) -> tuple[list, bool]:
    """Only a missing file means first run. Never replace unreadable credentials."""
    try:
        raw = Path(path).read_bytes()
    except FileNotFoundError:
        return [], False
    try:
        data = json.loads(raw.decode("utf-8-sig"))
        legacy = isinstance(data, list)
        if not legacy:
            if not isinstance(data, dict) or data.get("schema") != SCHEMA:
                raise ValueError()
            data = json.loads(_dpapi(base64.b64decode(data["protected"], validate=True), decrypt=True))
        if not isinstance(data, list):
            raise ValueError()
        ids = set()
        for row in data:
            if (not isinstance(row, dict) or not isinstance(row.get("id"), str)
                    or not row["id"] or row["id"] in ids or not isinstance(row.get("cookies"), dict)
                    or not isinstance(row.get("cookies_exp", {}), dict)):
                raise ValueError()
            ids.add(row["id"])
        return data, legacy
    except (KeyError, ValueError, TypeError, OverflowError):
        raise AccountProtectionError("Invalid account file. Original file left unchanged.") from None
