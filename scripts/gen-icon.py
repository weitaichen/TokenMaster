"""Generates the tray/app icons.

Kept as a script rather than committed binaries so the mark can be tweaked and
regenerated. Writes PNGs plus a Windows .ico (which is just a container around
PNG payloads for Vista and later).

Usage:  python scripts/gen-icon.py
"""

import os
import struct
import zlib

OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "assets")

# Two orbs, HP over MP — the same pair the pet wears above its head.
HP = (0xE8, 0x3B, 0x46)
MP = (0x3C, 0x8C, 0xE8)
RIM = (0x18, 0x14, 0x24)


def blend(a, b, t):
    return tuple(round(x + (y - x) * t) for x, y in zip(a, b))


def render(size):
    """Returns a size*size RGBA pixel buffer."""
    px = bytearray(size * size * 4)
    c = (size - 1) / 2
    outer = size * 0.46
    inner = outer - max(1.0, size / 16)

    for y in range(size):
        for x in range(size):
            dx, dy = x - c, y - c
            dist = (dx * dx + dy * dy) ** 0.5
            i = (y * size + x) * 4

            if dist > outer:
                continue  # transparent

            if dist > inner:
                r, g, b, a = *RIM, 255
            else:
                # Vertical HP -> MP sweep, so it reads at 16px.
                t = min(1.0, max(0.0, (y / (size - 1) - 0.15) / 0.7))
                r, g, b = blend(HP, MP, t)
                # Lift the upper-left for a little dimensionality.
                lift = max(0.0, 1.0 - ((dx + outer * 0.4) ** 2 + (dy + outer * 0.45) ** 2) ** 0.5 / outer)
                r, g, b = blend((r, g, b), (255, 255, 255), lift * 0.35)
                a = 255

            px[i : i + 4] = bytes((r, g, b, a))

    return bytes(px)


def png(size, raw):
    """Wraps a raw RGBA buffer in a PNG container."""
    stride = size * 4
    scanlines = b"".join(b"\x00" + raw[y * stride : (y + 1) * stride] for y in range(size))

    def chunk(tag, data):
        body = tag + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(scanlines, 9))
        + chunk(b"IEND", b"")
    )


def ico(entries):
    """Packs PNG payloads into an .ico. Sizes of 256 are stored as 0."""
    header = struct.pack("<HHH", 0, 1, len(entries))
    offset = 6 + 16 * len(entries)
    directory, payloads = b"", b""

    for size, data in entries:
        directory += struct.pack(
            "<BBBBHHII", size if size < 256 else 0, size if size < 256 else 0, 0, 0, 1, 32, len(data), offset
        )
        payloads += data
        offset += len(data)

    return header + directory + payloads


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    built = []

    for size in (16, 32, 48, 64, 128, 256):
        data = png(size, render(size))
        built.append((size, data))
        if size in (32, 256):
            name = "icon.png" if size == 32 else "icon-256.png"
            with open(os.path.join(OUT_DIR, name), "wb") as fh:
                fh.write(data)
            print(f"  assets/{name}  ({len(data):,} bytes)")

    with open(os.path.join(OUT_DIR, "icon.ico"), "wb") as fh:
        fh.write(ico(built))
    print(f"  assets/icon.ico  ({sum(len(d) for _, d in built):,} bytes, {len(built)} sizes)")


if __name__ == "__main__":
    main()
