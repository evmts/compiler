"""Render entry point.

usage: python3 render.py [state|product|engineering|all] [--out DIR]
       python3 render.py VIDEO --still SECONDS --out FILE.png
       python3 render.py all --captions   (rewrites captions/*.vtt)
"""

import argparse
from pathlib import Path

import scenes_engineering
import scenes_product
import scenes_state
from engine import FPS, frame, render, vtt

HERE = Path(__file__).parent
VIDEOS = {m.VIDEO.slug: m.VIDEO for m in (scenes_state, scenes_product, scenes_engineering)}


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("video", choices=[*VIDEOS, "all"])
    p.add_argument("--out", type=Path, default=HERE / "out")
    p.add_argument("--still", type=float)
    p.add_argument("--captions", action="store_true")
    p.add_argument("--ffmpeg", default="ffmpeg")
    args = p.parse_args()
    chosen = VIDEOS.values() if args.video == "all" else [VIDEOS[args.video]]
    for video in chosen:
        if args.still is not None:
            frame(video, args.still).save(args.out)
            continue
        captions = HERE / "captions" / f"{video.slug}.vtt"
        if args.captions:
            captions.write_text(vtt(video))
            print(f"{captions.name}: {len(video.cues())} cues")
            continue
        if captions.read_text() != vtt(video):
            raise SystemExit(f"{captions.name} is out of date. Run: python3 render.py all --captions")
        args.out.mkdir(parents=True, exist_ok=True)
        target = args.out / f"{video.slug}.mp4"
        drawn = render(video, target, captions, args.ffmpeg)
        print(f"{target}: {video.duration:.1f} s, {video.frames} frames at {FPS} fps, {drawn} distinct")


if __name__ == "__main__":
    main()
