"""Local receipts for media presented by the assistant in the current Muse turn."""
import base64
import hashlib
import os
import tempfile
from pathlib import Path

LIMIT = 128 * 1024 * 1024
CHUNK = 1024 * 1024
FORMATS = {
    "image/webp": (".webp", lambda b: b[:4] == b"RIFF" and b[8:12] == b"WEBP"),
    "image/png": (".png", lambda b: b.startswith(b"\x89PNG\r\n\x1a\n")),
    "image/jpeg": (".jpg", lambda b: b.startswith(b"\xff\xd8\xff")),
    "video/mp4": (".mp4", lambda b: b[4:8] == b"ftyp"),
}


def _publish(directory, data, mime):
    suffix, check = FORMATS[mime]
    if not check(data):
        raise ValueError("media signature mismatch")
    directory = Path(directory)
    if not directory.is_absolute():
        raise ValueError("absolute local output directory required")
    directory.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256(data).hexdigest()
    dest = directory / ("muse-" + digest[:24] + suffix)
    tmp = tempfile.NamedTemporaryFile(dir=directory, delete=False, suffix=".part")
    temp = Path(tmp.name)
    try:
        with tmp:
            tmp.write(data)
        # Never replace a user file. A repeated presentation can reuse identical bytes.
        try:
            if os.name == "nt":
                os.rename(temp, dest)
            else:
                os.link(temp, dest)
        except FileExistsError:
            pass
        if dest.is_symlink() or not dest.is_file() or dest.stat().st_size != len(data):
            raise ValueError("output conflict")
        check_hash = hashlib.sha256()
        with dest.open("rb") as f:
            for block in iter(lambda: f.read(CHUNK), b""):
                check_hash.update(block)
        if check_hash.hexdigest() != digest:
            raise ValueError("local file mismatch")
        return dest
    finally:
        temp.unlink(missing_ok=True)


def _download(host, read, path, size):
    data = bytearray()
    while len(data) < size:
        if host.cancel_req.is_set() or host.closed.is_set():
            raise InterruptedError()
        count = min(CHUNK, size - len(data))
        part = read({"path": path, "offset": len(data), "len": count})
        block = base64.b64decode(part.get("data_base64", ""), validate=True)
        if not 0 < len(block) <= count or part.get("len") != len(block):
            raise ValueError("invalid media chunk")
        data.extend(block)
        if part.get("eof") and len(data) != size:
            raise ValueError("truncated media")
        if len(data) == size and part.get("eof") is False:
            raise ValueError("media size mismatch")
    return data


def finish_reply(events, sid, host, output_dir, read):
    parts, assets = [], {}
    for event in events:
        p = event.get("payload") or {}
        if p.get("session_id", sid) != sid:
            continue
        if event.get("event_name") == "message.assistant":
            part = p.get("content") or event.get("display_text")
            if isinstance(part, str) and part:
                parts.append(part)
        if host is None or event.get("event_name") != "delta.presentation":
            continue
        kind = p.get("kind")
        if kind not in ("image", "video") or p.get("role") != "assistant" or p.get("session_id") != sid:
            continue
        items = (p.get("data") or {}).get(kind + "s") or []
        if not items:
            raise ValueError("empty media presentation")
        for item in items:
            path = (item.get("path") or (p.get("image_path") if len(items) == 1 else "") or "").removeprefix("sandbox://")
            mime, size = item.get("mime"), item.get("byte_len")
            if (not path.startswith("workspace/") or any(c in path for c in "\\:%?#\0")
                    or any(seg in ("", ".", "..") for seg in path.split("/"))
                    or item.get("missing") or mime not in FORMATS or not mime.startswith(kind + "/")
                    or type(size) is not int or not 0 < size <= LIMIT):
                raise ValueError("unsupported media reference")
            assets[path] = (mime, size)
    history = "\n\n".join(parts)
    if host is None:
        return history or None
    if len(assets) > 12 or sum(size for _, size in assets.values()) > LIMIT:
        raise ValueError("media budget exceeded")
    # The UI is append-only. Preserve exact deltas even if history separates messages.
    prefix = host.streamed
    text = history if history.startswith(prefix) else prefix
    if prefix and not history.startswith(prefix) and "".join(parts).startswith(prefix):
        text = prefix + "".join(parts)[len(prefix):]
    seen = set()
    for path, (mime, size) in assets.items():
        data = _download(host, read, path, size)
        if host.cancel_req.is_set() or host.closed.is_set():
            raise InterruptedError()
        dest = _publish(output_dir, data, mime)
        if dest not in seen:
            seen.add(dest)
            label = "图片" if mime.startswith("image/") else "视频"
            text += ("\n\n" if text else "") + f"{label}已保存（{size} 字节） · [{dest.name}](<{dest.as_posix()}>)\n\n`{dest}`"
    return text or None
