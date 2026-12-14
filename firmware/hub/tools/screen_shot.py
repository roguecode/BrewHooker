"""Saves what the board's screen shows as a PNG, over the console (USB-Serial/JTAG).

python screen_shot.py COM6 shot.png [--do "tap 240 400"]... [--wait 1.5]

Each --do is a console line sent first (tap, js, ...), with --wait seconds after each so the screen catches up.
"""
import argparse
import base64
import struct
import sys
import time
import zlib

import serial


def png(path: str, w: int, h: int, rgb565: list[int]) -> None:
    rows = bytearray()
    for y in range(h):
        rows.append(0)
        for c in rgb565[y * w:(y + 1) * w]:
            r, g, b = (c >> 11) & 0x1F, (c >> 5) & 0x3F, c & 0x1F
            rows += bytes(((r << 3) | (r >> 2), (g << 2) | (g >> 4), (b << 3) | (b >> 2)))

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n")
        f.write(chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)))
        f.write(chunk(b"IDAT", zlib.compress(bytes(rows), 6)))
        f.write(chunk(b"IEND", b""))


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("port")
    p.add_argument("out")
    p.add_argument("--do", action="append", default=[], help="a console line to send first (repeatable)")
    p.add_argument("--wait", type=float, default=1.5, help="seconds after each --do")
    a = p.parse_args()

    s = serial.Serial()
    s.port = a.port
    s.baudrate = 115200
    s.timeout = 0.2
    s.write_timeout = 2
    s.dtr = False
    s.rts = False
    s.open()
    for line in a.do:
        s.write(line.encode() + b"\r\n")
        time.sleep(a.wait)
    s.reset_input_buffer()
    s.write(b"shot\r\n")
    buf = b""
    deadline = time.time() + 60
    while b"SHOT END" not in buf and time.time() < deadline:
        buf += s.read(65536)
    s.close()
    text = buf.decode("ascii", "replace")
    start = text.find("SHOT ")
    end = text.find("SHOT END")
    if start < 0 or end < 0:
        print(text[-500:])
        print("no picture came back")
        return 1
    lines = text[start:end].splitlines()
    _, w, h, size = lines[0].split()
    w, h, size = int(w), int(h), int(size)
    # Log lines from other tasks can land in the middle: keep only base64 lines.
    b64 = "".join(l.strip() for l in lines[1:] if l.strip() and all(ch.isalnum() or ch in "+/=" for ch in l.strip()))
    data = base64.b64decode(b64)
    if len(data) != size:
        print(f"got {len(data)} of {size} bytes")
        return 1
    px: list[int] = []
    for i in range(0, len(data), 4):
        n, c = struct.unpack_from("<HH", data, i)
        px.extend([c] * n)
    if len(px) != w * h:
        print(f"got {len(px)} of {w * h} pixels")
        return 1
    png(a.out, w, h, px)
    print(f"saved {a.out} ({w}x{h})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
