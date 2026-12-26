"""
Renders the README's illustrations from the project's own sources.

The evolution strip comes from the string art in `src/renderer/tamagotchi.ts`
(via `scripts/dump-art.ts`) and the roster from the real sprite sheets, so the
pictures cannot drift away from what the app actually draws.

Run:  npx tsx scripts/dump-art.ts > docs/.art.json
      python scripts/make-readme-images.py
"""
import io
import json
import os
import sys

from PIL import Image, ImageDraw, ImageFont

sys.stdout.reconfigure(encoding="utf-8")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DOCS = os.path.join(ROOT, "docs")
os.makedirs(DOCS, exist_ok=True)

BG = (24, 20, 36)
INK = (242, 239, 232)
INK_DIM = (169, 162, 184)
QI = (140, 232, 192)
EDGE = (74, 64, 98)

SCALE = 7          # 16px sprite -> 112px
PAD = 22
LABEL_H = 46


def font(size, bold=False):
    """Microsoft JhengHei carries Traditional Chinese; fall back if absent."""
    for name in (("msjhbd.ttc", "msjh.ttc") if bold else ("msjh.ttc",)):
        path = os.path.join("C:/Windows/Fonts", name)
        if os.path.exists(path):
            return ImageFont.truetype(path, size)
    return ImageFont.load_default()


def draw_art(rows, palette, scale):
    """One 16x16 string-art frame as an RGBA image."""
    size = len(rows)
    img = Image.new("RGBA", (size * scale, size * scale), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    for y, row in enumerate(rows):
        for x, ch in enumerate(row):
            colour = palette.get(ch)
            if not colour:
                continue
            rgb = tuple(int(colour[i:i + 2], 16) for i in (1, 3, 5))
            d.rectangle([x * scale, y * scale, (x + 1) * scale - 1, (y + 1) * scale - 1], fill=rgb)
    return img


def centred(d, cx, y, text, fnt, fill):
    w = d.textbbox((0, 0), text, font=fnt)[2]
    d.text((cx - w / 2, y), text, font=fnt, fill=fill)


# ── Evolution strip ──────────────────────────────────────────────────────
def evolution():
    art = json.load(io.open(os.path.join(DOCS, ".art.json"), encoding="utf-8"))
    palette, stages = art["palette"], art["stages"]

    cell = 16 * SCALE
    w = len(stages) * (cell + PAD) + PAD
    h = cell + LABEL_H + PAD * 2
    img = Image.new("RGB", (w, h), BG)
    d = ImageDraw.Draw(img)

    f_name = font(19, bold=True)
    f_stage = font(15)

    for i, s in enumerate(stages):
        x = PAD + i * (cell + PAD)
        img.paste(draw_art(s["idle"], palette, SCALE), (x, PAD), draw_art(s["idle"], palette, SCALE))

        cx = x + cell / 2
        centred(d, cx, PAD + cell + 8, s["displayName"], f_name, INK)
        label = "起點" if s["stage"] == "egg" else s["stage"]
        centred(d, cx, PAD + cell + 30, label, f_stage, QI if s["stage"] == "egg" else INK_DIM)

        # An arrow between stages, so the strip reads as a progression.
        if i < len(stages) - 1:
            ax = x + cell + PAD / 2
            ay = PAD + cell / 2
            d.polygon([(ax - 4, ay - 5), (ax + 4, ay), (ax - 4, ay + 5)], fill=EDGE)

    out = os.path.join(DOCS, "evolution.png")
    img.save(out)
    print("  docs/evolution.png     %dx%d" % img.size)


# ── Character roster ─────────────────────────────────────────────────────
def roster():
    base = os.path.join(ROOT, "assets", "characters")
    packs = []
    for name in sorted(os.listdir(base)):
        cj = os.path.join(base, name, "character.json")
        sp = os.path.join(base, name, "sprite.png")
        if os.path.exists(cj) and os.path.exists(sp):
            packs.append((name, json.load(io.open(cj, encoding="utf-8")), sp))

    cell = 16 * SCALE
    cols = 4
    rows = (len(packs) + cols - 1) // cols
    w = cols * (cell + PAD) + PAD
    h = rows * (cell + LABEL_H - 16 + PAD) + PAD
    img = Image.new("RGB", (w, h), BG)
    d = ImageDraw.Draw(img)
    f_name = font(18, bold=True)

    for i, (name, defn, sheet) in enumerate(packs):
        col, row = i % cols, i // cols
        x = PAD + col * (cell + PAD)
        y = PAD + row * (cell + LABEL_H - 16 + PAD)

        # Frame 0: front-facing idle.
        tile = Image.open(sheet).convert("RGBA").crop((0, 0, 16, 16))
        tile = tile.resize((cell, cell), Image.NEAREST)
        img.paste(tile, (x, y), tile)

        centred(d, x + cell / 2, y + cell + 8, defn.get("displayName", name), f_name, INK)

    out = os.path.join(DOCS, "characters.png")
    img.save(out)
    print("  docs/characters.png    %dx%d   (%d packs)" % (img.size + (len(packs),)))


# ── Cultivating pose, for the "+N" section ───────────────────────────────
def cultivating():
    art = json.load(io.open(os.path.join(DOCS, ".art.json"), encoding="utf-8"))
    palette = art["palette"]
    stages = {s["stage"]: s for s in art["stages"]}

    picks = [("egg", "idle"), ("egg", "cultivate"), ("化神", "idle"), ("化神", "cultivate")]
    labels = ["平時", "獲得 token", "平時", "獲得 token"]

    cell = 16 * SCALE
    w = len(picks) * (cell + PAD) + PAD
    h = cell + 34 + PAD * 2
    img = Image.new("RGB", (w, h), BG)
    d = ImageDraw.Draw(img)
    f = font(15)

    for i, ((stage, anim), label) in enumerate(zip(picks, labels)):
        x = PAD + i * (cell + PAD)
        tile = draw_art(stages[stage][anim], palette, SCALE)
        img.paste(tile, (x, PAD), tile)
        centred(d, x + cell / 2, PAD + cell + 10, label,
                f, QI if anim == "cultivate" else INK_DIM)

    out = os.path.join(DOCS, "cultivate.png")
    img.save(out)
    print("  docs/cultivate.png     %dx%d" % img.size)


evolution()
roster()
cultivating()
