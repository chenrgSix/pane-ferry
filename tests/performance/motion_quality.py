#!/usr/bin/env python3
"""Offline scrolling-text A/B through motion_quality's production encoder.

Requires Linux Cairo, NumPy, GStreamer GI and avdec_h264. Uses synthetic pixels
only; does not capture or control applications. Encoder timing includes RGB
conversion and atlas packing; decoding/metrics run after encoding. This is not
a network, display, or end-to-end latency benchmark.
"""
import argparse
import base64
import json
from pathlib import Path
import subprocess
import sys

import cairo
import gi
import numpy as np
gi.require_version('Gst', '1.0')
gi.require_version('GstVideo', '1.0')
from gi.repository import Gst, GstVideo

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'apps/linux-client'))
from video_color import unpack_nv12


def source(folder, width, height, repair):
    page_height = height + 1024
    page = cairo.ImageSurface(cairo.FORMAT_RGB24, width, page_height)
    ink = cairo.Context(page)
    ink.set_source_rgb(1, 1, 1)
    ink.paint()
    ink.select_font_face('Noto Sans CJK SC')
    ink.set_font_size(15)
    colors = ((.1, .12, .14), (0, .45, .7), (.7, .1, .4), (.2, .55, .1))
    for row, y in enumerate(range(22, page_height, 26)):
        for column, x in enumerate(range(12, width, 380)):
            ink.set_source_rgb(*colors[(row + column) % 4])
            ink.move_to(x, y)
            ink.show_text(f'{row:03d}  窗口滚动清晰度  int count = {row*17};')
    page.flush()
    pixels = np.frombuffer(page.get_data(), np.uint8).reshape(page_height, width, 4).copy()
    offsets = [0 if i < 8 else ((i - 8)*19) % 1024 if i < 128 else (119*19) % 1024
               for i in range(144 if repair else 136)]
    (folder / 'page.bgrx').write_bytes(pixels.tobytes())
    spec = dict(width=width, height=height, page_height=page_height, offsets=offsets)
    (folder / 'source.json').write_text(json.dumps(spec))
    return pixels, offsets


def decode(path, pixels, offsets):
    pipeline = Gst.parse_launch('appsrc name=source is-live=true format=time '
        'caps=video/x-h264,stream-format=byte-stream,alignment=au ! h264parse ! '
        'avdec_h264 max-threads=1 ! videoconvert ! video/x-raw,format=NV12 ! '
        'appsink name=sink sync=false max-buffers=1 drop=false')
    pipeline.set_state(Gst.State.PLAYING)
    rows = []
    try:
        for line in path.read_text().splitlines():
            row = json.loads(line)
            packet = base64.b64decode(row.pop('data'), validate=True)
            buffer = Gst.Buffer.new_allocate(None, len(packet), None)
            buffer.fill(0, packet)
            assert pipeline.get_by_name('source').emit('push-buffer', buffer) == Gst.FlowReturn.OK
            sample = pipeline.get_by_name('sink').emit('try-pull-sample', 3 * Gst.SECOND)
            assert sample is not None, 'decoder timeout'
            info = GstVideo.VideoInfo.new_from_caps(sample.get_caps())
            assert (info.width, info.height) == (row['encoded_width'], row['encoded_height'])
            coded = sample.get_buffer()
            raw = coded.extract_dup(0, coded.get_size())
            w, h = row['width'], row['height']
            aligned_w, aligned_h = w + w % 2, h + h % 2
            stride = (aligned_w + 3) & ~3
            planar = unpack_nv12(raw, info.stride[0], w, h, row['color'])
            y, u, v = np.frombuffer(planar, np.uint8).reshape(3, aligned_h, stride)[:, :h, :w].astype(np.int32)
            c, d, e = y - 16, u - 128, v - 128
            rgb = np.stack(((298*c+409*e+128)>>8, (298*c-100*d-208*e+128)>>8,
                            (298*c+516*d+128)>>8), axis=2).clip(0, 255).astype(np.uint8)
            offset = offsets[row['index']]
            reference = pixels[offset:offset+h, :, :3][:, :, ::-1]
            error = np.abs(rgb.astype(np.float64) - reference)
            signed = reference.astype(np.int16)
            edge = np.zeros((h, w), bool)
            edge[:, 1:] |= np.any(np.abs(signed[:, 1:] - signed[:, :-1]) > 24, axis=2)
            edge[1:, :] |= np.any(np.abs(signed[1:, :] - signed[:-1, :]) > 24, axis=2)
            row.update(rgb_mae=float(error.mean()), source_edge_mae=float(error[edge].mean()),
                       psnr=float(10*np.log10(255**2/max(1e-10, np.mean(error**2)))))
            rows.append(row)
        return rows
    finally:
        pipeline.set_state(Gst.State.NULL)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--encoder', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--fps', type=int, choices=(30, 60), default=60)
    parser.add_argument('--percent', type=int, choices=(25, 100), default=100)
    parser.add_argument('--idle-repair', action='store_true', help='16 identical repair frames at the normal budget after motion')
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    pixels, offsets = source(args.output, 1536, 752, args.idle_repair)
    encoded = args.output / 'encoded'
    subprocess.run([str(args.encoder.resolve()), str(args.output), str(encoded),
                    str(args.fps), str(args.percent)] + (['--idle-repair'] if args.idle_repair else []),
                   check=True, timeout=120)
    Gst.init(None)
    result = dict(schema=1, size=[1536, 752], fps=args.fps, bitrate_percent=args.percent,
                  boundary='offline synthetic pixels -> production encode -> CPU decode', variants={})
    for mode in ('v2', 'v3'):
        rows = decode(encoded / f'{mode}.jsonl', pixels, offsets)
        motion = rows[8:128]
        result['variants'][mode] = dict(
            motion_source_edge_mae=float(np.mean([r['source_edge_mae'] for r in motion])),
            motion_psnr=float(np.mean([r['psnr'] for r in motion])),
            motion_mbps=sum(r['bytes'] for r in motion)*8*args.fps/len(motion)/1e6,
            encode_p50_ms=float(np.percentile([r['encode_ms'] for r in motion], 50)),
            encode_p95_ms=float(np.percentile([r['encode_ms'] for r in motion], 95)),
            final_motion=rows[127], final_static=rows[-1], frames=rows)
    (args.output / 'result.json').write_text(json.dumps(result, indent=2) + '\n')
    print(json.dumps({**result, 'variants': {k: {a: b for a, b in v.items() if a != 'frames'}
                                          for k, v in result['variants'].items()}}), flush=True)


if __name__ == '__main__':
    main()
