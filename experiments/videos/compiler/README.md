# Videos about evmts/compiler

Three silent, captioned videos, 1280x720 at 24 fps, drawn with Pillow and encoded with ffmpeg.

| Video | Length | Story |
| --- | --- | --- |
| `state` | 80.0 s | A compiler that works from a checkout and has no npm package yet |
| `product` | 86.0 s | Read a private variable without editing the contract |
| `engineering` | 89.5 s | How an added function joins a parsed contract without id clashes |

Captions are drawn into the picture, stored in the MP4 as a text track that is off by default, and saved in `captions/*.vtt` for a later voiceover.

## Render and check

You need Python 3.13, Pillow 13.0.0, and ffmpeg and ffprobe with libx264 (made with 6.1.1). The fonts are Caladea, Carlito and JetBrains Mono. On Debian or Ubuntu they come from `fonts-crosextra-caladea`, `fonts-crosextra-carlito` and `fonts-jetbrains-mono`.

```sh
pip install -r requirements.txt
python3 render.py all                      # writes out/*.mp4, one encoder thread
python3 checks.py --repo CHECKOUT --movies out
python3 render.py product --still 40 --out still.png
```

`CHECKOUT` is a copy of evmts/compiler at `d7a39213bd4ab68729db5aecf18fd34b22c848f8`. After changing a caption, run `python3 render.py all --captions`.

`checks.py` tests these things:

- Layout, every quarter second: text stays on screen and inside its box, is at least 20 px, and overlaps no other text or card.
- Drawing: no empty shapes in any frame, and every tenth frame is drawn in full.
- Captions: no gaps, at most two lines, at most 17 characters per second.
- Data: numbers in the videos match `data/`, and code excerpts match the checkout.
- MP4s: length, frame count, no audio, embedded captions, and one frame per scene compared with its source drawing.

## Files

- `scenes_state.py`, `scenes_product.py`, `scenes_engineering.py`: scenes and captions
- `engine.py`, `parts.py`: drawing, caption timing and encoding
- `extract.py`: copies the code excerpts from a checkout into `data/excerpts.json`
- `capture/`: runs the tutorial request and records the result in `data/trace.json`
- `data/facts.json`: dated figures. `SOURCES.md` says where each one came from.

## Repeat the capture

This needs a built binding and solc 0.8.30. With the native solc in `~/.svm`, the `pnpm` build from the project README is enough, but the trace also needs `solc-shim.cjs` in place of the solc executable, because the shim records each request.

The capture here ran without access to binaries.soliditylang.org:

```sh
export SVM_RELEASES_LIST_JSON=$PWD/capture/solc-list.json   # read by the svm-rs-builds build script
(cd CHECKOUT && cargo build --locked)
cp CHECKOUT/dist/target/debug/libcompiler.so CHECKOUT/libs/compiler/build/compiler.linux-x64-gnu.node
npm install --prefix solc-js --ignore-scripts solc@0.8.30
```

Create an executable file `~/.svm/0.8.30/solc-0.8.30`, using a separate `HOME` if you already have a native solc there:

```sh
#!/bin/sh
SOLC_JS=/absolute/path/solc-js/node_modules/solc exec node /absolute/path/capture/solc-shim.cjs "$@"
```

Then run it with a trace file that does not exist yet:

```sh
SOLC_TRACE=/tmp/trace.jsonl node capture/capture.cjs CHECKOUT/libs/compiler/build/index.js data/trace.json
```
