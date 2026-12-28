"""Small 2D scene engine: scenes emit draw operations, frames are rasterised once per change."""

from __future__ import annotations

import subprocess
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import Callable

from PIL import Image, ImageDraw, ImageFont

W, H, FPS = 1280, 720, 24
SS = 2  # shapes and text are drawn at 2x, then reduced
STAGE_BOTTOM = 604  # captions own everything below
MARGIN = 72
FADE = 0.35

PAPER = "#F6F3EB"
CARD = "#FFFFFF"
INK = "#1C2430"
MUTED = "#5A6270"
RULE = "#D5CFC0"
BLUE = "#2A62B8"  # the contract as written
RUST = "#D4532A"  # whatever is injected or needs attention
GREEN = "#2E8558"  # confirmed

FONT_DIRS = [Path("/usr/share/fonts"), Path("/usr/local/share/fonts"), Path.home() / ".fonts"]
FONTS = {
    "serif": "Caladea-Bold.ttf",
    "sans": "Carlito-Regular.ttf",
    "bold": "Carlito-Bold.ttf",
    "mono": "JetBrainsMono-Regular.ttf",
    "monob": "JetBrainsMono-Bold.ttf",
}


@lru_cache(maxsize=None)
def font_path(name: str) -> str:
    for root in FONT_DIRS:
        for hit in sorted(root.rglob(FONTS[name])) if root.exists() else []:
            return str(hit)
    raise SystemExit(f"Font {FONTS[name]} not found. See README.md for the font packages.")


@lru_cache(maxsize=None)
def font(name: str, size: int, scale: int = SS) -> ImageFont.FreeTypeFont:
    # Ligatures are off so that code shows the characters it contains.
    return ImageFont.truetype(font_path(name), size * scale, layout_engine=ImageFont.Layout.BASIC)


def rgb(color: str) -> tuple[int, int, int]:
    return tuple(int(color[i : i + 2], 16) for i in (1, 3, 5))


def mix(color: str, on: str, a: float) -> str:
    a = max(0.0, min(1.0, a))
    return "#" + "".join(f"{round(q + (p - q) * a):02X}" for p, q in zip(rgb(color), rgb(on)))


def ease(t: float, start: float, dur: float = 0.6) -> float:
    x = max(0.0, min(1.0, (t - start) / dur))
    return x * x * (3 - 2 * x)


def lerp(a: float, b: float, k: float) -> float:
    return a + (b - a) * k


def text_width(s: str, size: int, face: str = "sans") -> float:
    return font(face, size).getlength(s) / SS


@dataclass
class TextBox:
    text: str
    size: int
    bbox: tuple[float, float, float, float]
    alpha: float
    box: tuple[float, float, float, float] | None


class Canvas:
    """Collects operations. `texts` is what checks.py inspects for clipping and overlap."""

    def __init__(self) -> None:
        self.ops: list[tuple] = []
        self.texts: list[TextBox] = []
        self.cards: list[tuple[float, float, float, float]] = []

    def text(self, x, y, s, size=26, face="sans", color=INK, anchor="la", a=1.0, on=PAPER, box=None):
        if a <= 0.01 or not s:
            return
        x, y = round(x * SS) / SS, round(y * SS) / SS
        self.ops.append(("text", x, y, s, size, face, mix(color, on, a), anchor))
        raw = font(face, size).getbbox(s, anchor=anchor)
        self.texts.append(TextBox(s, size, tuple(v / SS + o for v, o in zip(raw, (x, y, x, y))), a, box))

    def rect(self, x, y, w, h, fill=CARD, outline=None, width=2, r=8, a=1.0, on=PAPER):
        if a <= 0.01 or w < 1 or h < 1:  # nothing to see, and Pillow rejects empty boxes
            return
        if fill == CARD:
            self.cards.append((x, y, x + w, y + h))
        fill = mix(fill, on, a) if fill else None
        outline = mix(outline, on, a) if outline else None
        self.ops.append(("rect", *(round(v, 1) for v in (x, y, w, h)), fill, outline, width, r))

    def line(self, points, color=INK, width=3, a=1.0, on=PAPER):
        if a > 0.01:
            pts = tuple((round(px, 1), round(py, 1)) for px, py in points)
            self.ops.append(("line", pts, mix(color, on, a), width))

    def poly(self, points, color=INK, a=1.0, on=PAPER):
        if a > 0.01:
            pts = tuple((round(px, 1), round(py, 1)) for px, py in points)
            self.ops.append(("poly", pts, mix(color, on, a)))

    def circle(self, x, y, r, fill=INK, outline=None, width=2, a=1.0, on=PAPER):
        self.rect(x - r, y - r, 2 * r, 2 * r, fill, outline, width, r, a, on)

    def arrow(self, x0, x1, y, color=INK, k=1.0, width=3):
        """Horizontal arrow drawn from x0 towards x1 as k goes from 0 to 1."""
        tip = lerp(x0, x1, k)
        if k > 0.05:
            self.line([(x0, y), (max(x0, tip - 10), y)], color, width)
            self.poly([(tip, y), (tip - 13, y - 8), (tip - 13, y + 8)], color)


def rasterise(ops: list[tuple]) -> Image.Image:
    img = Image.new("RGB", (W * SS, H * SS), PAPER)
    d = ImageDraw.Draw(img)
    for op in ops:
        kind = op[0]
        if kind == "text":
            _, x, y, s, size, face, color, anchor = op
            d.text((x * SS, y * SS), s, font=font(face, size), fill=color, anchor=anchor)
        elif kind == "rect":
            _, x, y, w, h, fill, outline, width, r = op
            box = [x * SS, y * SS, (x + w) * SS - 1, (y + h) * SS - 1]
            radius = max(0, min(r, w / 2, h / 2)) * SS
            d.rounded_rectangle(box, radius, fill, outline, width * SS if outline else 0)
        elif kind == "line":
            _, pts, color, width = op
            d.line([(px * SS, py * SS) for px, py in pts], fill=color, width=width * SS, joint="curve")
        elif kind == "poly":
            d.polygon([(px * SS, py * SS) for px, py in op[1]], fill=op[2])
    return img.resize((W, H), Image.Resampling.BOX)


@dataclass
class Scene:
    name: str
    dur: float
    draw: Callable[[Canvas, float], None]
    captions: list[str]
    source: str = ""


@dataclass
class Video:
    slug: str
    title: str
    scenes: list[Scene] = field(default_factory=list)

    @property
    def duration(self) -> float:
        return sum(s.dur for s in self.scenes)

    @property
    def frames(self) -> int:
        return round(self.duration * FPS)

    def locate(self, t: float) -> tuple[Scene, float, float]:
        start = 0.0
        for scene in self.scenes:
            if t < start + scene.dur or scene is self.scenes[-1]:
                return scene, t - start, start
            start += scene.dur
        raise AssertionError

    def cues(self) -> list[tuple[float, float, str]]:
        """Captions fill their scene end to end, sharing its time by length."""
        out, start = [], 0.0
        for scene in self.scenes:
            total = sum(len(c) for c in scene.captions)
            at = start
            for i, caption in enumerate(scene.captions):
                last = i == len(scene.captions) - 1
                end = start + scene.dur if last else at + scene.dur * len(caption) / total
                end = round(end * FPS) / FPS
                out.append((at, end, caption))
                at = end
            start += scene.dur
        return out


def wrap(s: str, size: int, face: str, width: float) -> list[str]:
    lines, cur = [], ""
    for word in s.split():
        trial = f"{cur} {word}".strip()
        if text_width(trial, size, face) > width and cur:
            lines.append(cur)
            cur = word
        else:
            cur = trial
    return lines + [cur]


CAPTION_SIZE = 30


def caption_lines(s: str) -> list[str]:
    """Wrap a caption into lines of similar length, so no single word is left over."""
    lines = wrap(s, CAPTION_SIZE, "sans", 1130)
    for width in range(560, 1130, 10):
        if len(lines) > 1 and len(tight := wrap(s, CAPTION_SIZE, "sans", width)) == len(lines):
            return tight
    return lines


def compose(video: Video, t: float) -> Canvas:
    scene, local, start = video.locate(t)
    c = Canvas()
    scene.draw(c, local)
    if scene.source:
        c.text(MARGIN, 572, scene.source, 20, "sans", MUTED)
    veil = 1 - min(ease(local, 0, FADE), 1 - ease(local, scene.dur - FADE, FADE))
    if veil > 0.01:
        # Fading to paper: recolour each stage operation towards the background.
        def fade(value):
            return mix(PAPER, value, veil) if isinstance(value, str) and value.startswith("#") and len(value) == 7 else value

        c.ops = [op[:3] + (op[3],) + tuple(map(fade, op[4:])) if op[0] == "text" else tuple(map(fade, op)) for op in c.ops]
        for item in c.texts:
            item.alpha *= 1 - veil
    c.ops.append(("rect", 0, 616, W, H - 616, INK, None, 0, 0))
    done = round(W * t / video.duration)
    c.ops.append(("rect", 0, 612, W, 4, RULE, None, 0, 0))
    if done > 0:
        c.ops.append(("rect", 0, 612, done, 4, RUST, None, 0, 0))
    for begin, end, caption in video.cues():
        if begin <= t < end or (end >= video.duration and t >= begin):
            lines = caption_lines(caption)
            top = 668 - (len(lines) - 1) * 19
            for i, line in enumerate(lines):
                c.ops.append(("text", W / 2, top + i * 38, line, CAPTION_SIZE, "sans", "#FFFFFF", "mm"))
            break
    return c


def frame(video: Video, t: float) -> Image.Image:
    return rasterise(compose(video, t).ops)


def stamp(seconds: float) -> str:
    ms = round(seconds * 1000)
    return f"{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d}.{ms % 1000:03d}"


def vtt(video: Video) -> str:
    blocks = [f"{i}\n{stamp(a)} --> {stamp(b)}\n{s}\n" for i, (a, b, s) in enumerate(video.cues(), 1)]
    return "WEBVTT\n\n" + "\n".join(blocks)


def render(video: Video, target: Path, captions: Path, ffmpeg: str = "ffmpeg") -> int:
    """Pipe frames to ffmpeg with one thread. Returns how many distinct frames were drawn."""
    partial = target.with_suffix(".partial.mp4")
    command = [
        ffmpeg, "-y", "-loglevel", "error", "-threads", "1",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
        "-i", str(captions), "-map", "0:v", "-map", "1:s", "-an",
        "-c:v", "libx264", "-threads", "1", "-preset", "medium", "-crf", "17", "-pix_fmt", "yuv420p",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
        "-vf", "scale=out_color_matrix=bt709:out_range=tv",
        # The captions are already in the picture, so the text track is off by default.
        "-c:s", "mov_text", "-metadata:s:s:0", "language=eng", "-disposition:s:0", "0",
        "-metadata", f"title={video.title}", "-fflags", "+bitexact", "-flags:v", "+bitexact",
        "-movflags", "+faststart", str(partial),
    ]
    process = subprocess.Popen(command, stdin=subprocess.PIPE)
    previous, data, drawn = None, b"", 0
    for index in range(video.frames):
        ops = compose(video, index / FPS).ops
        if ops != previous:
            data, previous, drawn = rasterise(ops).tobytes(), ops, drawn + 1
        process.stdin.write(data)
    process.stdin.close()
    if process.wait():
        raise SystemExit(f"ffmpeg failed for {video.slug}")
    partial.replace(target)
    return drawn
