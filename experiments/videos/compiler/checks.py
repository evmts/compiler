"""Checks for scenes, captions, data and rendered movies.

usage: python3 checks.py [--repo CHECKOUT] [--movies DIR]
Without --repo the code excerpts are not compared with their source, and without
--movies no MP4 is inspected. The output says so when either is skipped.
"""

import argparse
import io
import json
import re
import subprocess
from pathlib import Path

from PIL import Image, ImageChops, ImageStat

from engine import FPS, H, STAGE_BOTTOM, W, caption_lines, compose, frame, rasterise, vtt
from extract import WANTED
from parts import EXCERPTS, FACTS, TRACE
from render import VIDEOS

HERE = Path(__file__).parent
SAFE = (40, 24, W - 40, STAGE_BOTTOM)
MIN_SIZE, MAX_CPS = 20, 17
problems: list[str] = []


def expect(ok: bool, message: str) -> None:
    if not ok and message not in problems:
        problems.append(message)


def inside(inner, outer, slack=0.5) -> bool:
    return (inner[0] >= outer[0] - slack and inner[1] >= outer[1] - slack
            and inner[2] <= outer[2] + slack and inner[3] <= outer[3] + slack)


def overlap(a, b, slack=1.0) -> bool:
    return min(a[2], b[2]) - max(a[0], b[0]) > slack and min(a[3], b[3]) - max(a[1], b[1]) > slack


def check_layout(video) -> int:
    """Every quarter second: text stays on stage, in its box, readable, and clear of other text and cards."""
    steps = int(video.duration * 4)
    for step in range(steps):
        t = step / 4
        scene = video.locate(t)[0].name
        c = compose(video, t)
        for i, item in enumerate(c.texts):
            where = f"{video.slug}/{scene}: {item.text!r}"
            expect(item.size >= MIN_SIZE, f"{where} is set at {item.size}px")
            expect(inside(item.bbox, SAFE), f"{where} leaves the safe area")
            if item.box:
                x, y, w, h = item.box
                expect(inside(item.bbox, (x, y, x + w, y + h)), f"{where} leaves its box")
            else:
                expect(not any(overlap(item.bbox, card) for card in c.cards), f"{where} touches a card")
            for other in c.texts[i + 1 :]:
                expect(not overlap(item.bbox, other.bbox), f"{where} overlaps {other.text!r}")
    return steps


def check_drawable(video) -> None:
    """Every frame: no empty shapes. Every tenth frame: draw it, so that drawing errors surface here."""
    for index in range(video.frames):
        c = compose(video, index / FPS)
        for op in c.ops:
            if op[0] == "rect":
                expect(op[3] >= 1 and op[4] >= 1, f"{video.slug}: empty shape at frame {index}")
        if index % 10 == 0:
            rasterise(c.ops)


def check_captions(video) -> None:
    expect(45 <= video.duration <= 90, f"{video.slug} lasts {video.duration} s")
    cues, at = video.cues(), 0.0
    for start, end, text in cues:
        expect(abs(start - at) < 1e-6, f"{video.slug}: caption gap at {at}")
        expect(len(text) / (end - start) <= MAX_CPS, f"{video.slug}: too fast, {text!r}")
        expect(end - start >= 1.5, f"{video.slug}: too short, {text!r}")
        expect(len(caption_lines(text)) <= 2, f"{video.slug}: more than two lines, {text!r}")
        at = end
    expect(abs(at - video.duration) < 1 / FPS, f"{video.slug}: captions stop at {at}")
    expect((HERE / "captions" / f"{video.slug}.vtt").read_text() == vtt(video), f"{video.slug}.vtt is out of date")


def check_data() -> None:
    """Numbers spoken or drawn must follow from the captured data."""
    before, after, fragment = TRACE["before"], TRACE["after"], TRACE["fragmentNodes"]
    members = sorted(n for n, _ in fragment[3:])
    expect(sorted(n for n, _ in after) == list(range(1, 13)), "stitched ids are not 1 to 12")
    expect(members == list(range(2, 10)), "fragment member ids are not 2 to 9")
    expect(max(n for n, _ in before) == 4, "highest contract id is not 4")
    expect([k for _, k in fragment[3:]] == [k for _, k in after[4:]], "copied nodes changed order or type")
    calls = TRACE["calls"]
    expect([c["requestBytes"] for c in calls] == [224, 377, 2300], "solc request sizes changed")
    expect([c["language"] for c in calls] == ["Solidity", "Solidity", "SolidityAST"], "solc request languages changed")
    expect((TRACE["original"]["deployedBytes"], TRACE["stitched"]["deployedBytes"]) == (62, 175), "bytecode sizes changed")
    expect(TRACE["original"]["abi"] == [] and TRACE["broken"]["hasCompilerErrors"], "tutorial outcomes changed")
    versions = [v for v, _ in FACTS["solc_releases"]]
    expect(versions[0] == FACTS["solc_default"] and len(versions) - 1 == 10, "solc release count is not ten")
    dates = [d for _, d in FACTS["solc_releases"]]
    expect(dates == sorted(dates), "solc releases are not in date order")
    expect(all(a["date"].startswith("2026-12") for a in FACTS["alternatives"]), "an alternative has no December release")


def check_repo(root: Path) -> None:
    for name, item in EXCERPTS.items():
        lines = (root / item["path"]).read_text().splitlines()
        first = item["start"] - 1
        expect(lines[first : first + len(item["lines"])] == item["lines"], f"excerpt {name} differs from {item['path']}")
        expect(item["path"] == WANTED[name][0], f"excerpt {name} has an unexpected path")
    smoke = (root / "libs/compiler/test/node-smoke.cjs").read_text()
    for text in (TRACE["source"], TRACE["fragment"], "new Compiler({ cacheEnabled: false })", "'Counter.sol': ast.sourceUnit()"):
        expect(text in smoke, f"node-smoke.cjs no longer contains {text!r}")
    solc = (root / "libs/compiler/src/internal/solc.rs").read_text()
    expect(f'DEFAULT_SOLC_VERSION: &str = "{FACTS["solc_default"]}"' in solc, "default solc version changed")
    readme = (root / "README.md").read_text()
    for command in ("pnpm install --frozen-lockfile", "pnpm nx run compiler:build", "pnpm nx run compiler:post-build"):
        expect(command in readme, f"README.md no longer lists {command!r}")
    utils = (root / "libs/compiler/src/ast/utils.rs").read_text()
    expect("with_cases(512)" in utils, "utils.rs no longer uses 512 cases")


def run(*args) -> bytes:
    return subprocess.run(args, check=True, capture_output=True).stdout


def check_movie(video, path: Path) -> str:
    info = json.loads(run("ffprobe", "-v", "error", "-count_frames", "-show_streams", "-show_format", "-of", "json", str(path)))
    kinds = [s["codec_type"] for s in info["streams"]]
    expect(kinds == ["video", "subtitle"], f"{path.name}: streams are {kinds}")
    picture = info["streams"][0]
    expect((picture["width"], picture["height"]) == (W, H), f"{path.name}: wrong size")
    expect(picture["r_frame_rate"] == f"{FPS}/1", f"{path.name}: wrong frame rate")
    expect(int(picture["nb_read_frames"]) == video.frames, f"{path.name}: {picture['nb_read_frames']} frames decoded")
    length = float(info["format"]["duration"])
    expect(abs(length - video.duration) < 0.1, f"{path.name}: lasts {length} s")
    track = run("ffmpeg", "-v", "error", "-i", str(path), "-map", "0:s:0", "-f", "webvtt", "-").decode()
    spoken = re.findall(r"--> .*\n(.+)", track)
    expect([" ".join(s.split()) for s in spoken] == [c for *_, c in video.cues()], f"{path.name}: embedded captions differ")
    worst, start = 0.0, 0.0
    for scene in video.scenes:
        t = round((start + scene.dur - 0.5) * FPS) / FPS
        png = run("ffmpeg", "-v", "error", "-threads", "1", "-ss", f"{t:.4f}", "-i", str(path), "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-")
        shot = Image.open(io.BytesIO(png)).convert("RGB")
        worst = max(worst, *ImageStat.Stat(ImageChops.difference(shot, frame(video, t))).mean)
        start += scene.dur
    expect(worst < 3, f"{path.name}: a frame differs from its source by {worst:.2f} levels")
    return f"{path.name}: {length:.2f} s, {picture['nb_read_frames']} frames, no audio, {len(spoken)} captions, largest mean frame difference {worst:.2f}/255"


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--repo", type=Path)
    p.add_argument("--movies", type=Path)
    args = p.parse_args()
    check_data()
    for video in VIDEOS.values():
        steps = check_layout(video)
        check_drawable(video)
        check_captions(video)
        print(f"{video.slug}: {video.duration:.1f} s, {len(video.scenes)} scenes, {len(video.cues())} captions, {steps} layouts checked, {video.frames} frames drawable")
    if args.repo:
        check_repo(args.repo)
        print("excerpts: compared with the checkout")
    else:
        print("excerpts: SKIPPED, no --repo given")
    if args.movies:
        for video in VIDEOS.values():
            print(check_movie(video, args.movies / f"{video.slug}.mp4"))
    else:
        print("movies: SKIPPED, no --movies given")
    if problems:
        raise SystemExit("\n".join(["", f"{len(problems)} problem(s):", *problems]))
    print("all checks passed")


if __name__ == "__main__":
    main()
