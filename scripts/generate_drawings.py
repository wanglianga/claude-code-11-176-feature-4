#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
可复现合成图纸生成器。

产出（写入 public/tiles/）：
  - 3 张 16384×12288 图纸，每张含 base（底图）与 pipes（管线）两个图层
  - 每张图每个图层按 8 个分辨率层级切 512px 瓦片（多尺度图像金字塔）
  - manifest.json：图纸/层级/阀门/演练点位/同名阀与紧邻阀对信息

固定随机种子，重新执行得到字节级一致的图样（JPEG/WebP 编码器确定性输出）。
"""
from __future__ import annotations

import json
import math
import os
import random
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont, features

W, H = 16384, 12288
TILE = 512
LEVELS = 8  # level 0 = 16384x12288 ... level 7 = 128x96
ROOT = Path(__file__).resolve().parent.parent
# 允许通过环境变量改输出目录（可复现性校验时生成到临时目录，不覆盖正式产物）
OUT = Path(os.environ.get("ATLAS_TILES_OUT", str(ROOT / "public" / "tiles")))

FONT_BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
FONT_REG = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
FONT_CJK_CANDIDATES = [
    "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
]
HAS_WEBP = features.check("webp")
PIPE_EXT = "webp" if HAS_WEBP else "png"


def font(size: int, bold: bool = False, cjk: bool = False) -> ImageFont.FreeTypeFont:
    if cjk:
        for p in FONT_CJK_CANDIDATES:
            if os.path.exists(p):
                return ImageFont.truetype(p, size)
    return ImageFont.truetype(FONT_BOLD if bold else FONT_REG, size)


# ---------------------------------------------------------------- 图纸语义配置
# 全部坐标为 0 级（16384×12288）原图像素。
def valve(vid: str, x: int, y: int, label_dx: int = 60, label_dy: int = -84) -> dict:
    return {"id": vid, "name": vid, "x": x, "y": y, "labelDx": label_dx, "labelDy": label_dy}


DRAWINGS = [
    {
        "id": "drawing-a",
        "title": "一号泵站管网总图（A 区）",
        "seed": 17601,
        "tint": (236, 241, 235),
        "valves": [
            # 紧邻阀对：中心距 220px，标签分别置于左下/右上避免遮挡
            valve("V-1101", 3200, 3000, -150, 92),
            valve("V-1102", 3420, 3000, 56, -96),
            # 同区域第三个邻近点（与阀对约 730px）
            valve("V-1103", 3310, 3720, 60, -84),
            # 与 B 图同名的阀门
            valve("V-2048", 9800, 7600, 60, -84),
            valve("V-1004", 1200, 9000),
            valve("V-1005", 5200, 10800),
            valve("V-1006", 8800, 2200),
            valve("V-1007", 12400, 4200),
            valve("V-1008", 14600, 8800),
            valve("V-1009", 7600, 10400),
            valve("V-1010", 2400, 6400),
        ],
        "regions": ["A-北区", "A-中区", "A-南区", "A-东区", "A-西区", "A-枢纽区"],
    },
    {
        "id": "drawing-b",
        "title": "二号泵站管网总图（B 区）",
        "seed": 17602,
        "tint": (234, 238, 244),
        "valves": [
            # 同名阀 V-2048，位于图纸边缘（右下）
            valve("V-2048", 15550, 11450, -260, -96),
            valve("V-2105", 2600, 2400),
            valve("V-2106", 7000, 5200),
            valve("V-2107", 11800, 9800),
            valve("V-2108", 4200, 9800),
            valve("V-2109", 12600, 2600),
        ],
        "regions": ["B-北区", "B-中区", "B-南区", "B-东区", "B-西区", "B-边缘管廊"],
    },
    {
        "id": "drawing-c",
        "title": "三号泵站管网总图（C 区）",
        "seed": 17603,
        "tint": (243, 238, 234),
        "valves": [
            valve("V-3101", 3000, 4000),
            valve("V-3102", 8200, 3000),
            valve("V-3103", 12800, 6400),
            valve("V-3104", 6400, 10200),
            valve("V-3105", 14000, 10800),
            valve("V-3106", 1800, 8800),
        ],
        "regions": ["C-北区", "C-中区", "C-南区", "C-东区", "C-西区", "C-储备区"],
    },
]

DRILL = {
    "closePair": {"drawingId": "drawing-a", "valves": ["V-1101", "V-1102"], "distancePx": 220},
    "sharedName": "V-2048",
    "positions": [
        {"key": "P1", "drawingId": "drawing-a", "valveId": "V-1101"},
        {"key": "P2", "drawingId": "drawing-a", "valveId": "V-1102"},
        {"key": "P3", "drawingId": "drawing-a", "valveId": "V-1103"},
        {"key": "P4", "drawingId": "drawing-b", "valveId": "V-2048"},
    ],
}


# ---------------------------------------------------------------- 绘图原语
def draw_base(cfg: dict) -> Image.Image:
    rng = random.Random(cfg["seed"])
    img = Image.new("RGB", (W, H), cfg["tint"])
    d = ImageDraw.Draw(img)

    # 细网格（512px）
    grid = tuple(max(0, c - 14) for c in cfg["tint"])
    for x in range(0, W, 512):
        d.line([(x, 0), (x, H)], fill=grid, width=2)
    for y in range(0, H, 512):
        d.line([(0, y), (W, y)], fill=grid, width=2)

    # 街区/地块
    for _ in range(90):
        x0 = rng.randint(0, W - 1400)
        y0 = rng.randint(0, H - 1200)
        x1 = x0 + rng.randint(500, 1600)
        y1 = y0 + rng.randint(400, 1300)
        shade = tuple(max(0, c + rng.randint(-10, 12)) for c in cfg["tint"])
        d.rectangle([x0, y0, x1, y1], fill=shade, outline=(178, 184, 178), width=3)

    # 道路
    for _ in range(14):
        pts = [(rng.randint(0, W), rng.randint(0, H))]
        for _ in range(rng.randint(2, 4)):
            pts.append((rng.randint(0, W), rng.randint(0, H)))
        d.line(pts, fill=(214, 210, 200), width=46, joint="curve")
        d.line(pts, fill=(228, 225, 217), width=34, joint="curve")

    # 区域名（仅底图可见，换层时可见细节发生变化）
    f_region = font(120, cjk=True)
    spots = [(1400, 1300), (6800, 1500), (12600, 1600), (2200, 7600),
             (9800, 5600), (12800, 10800), (5200, 5600)]
    for i, name in enumerate(cfg["regions"]):
        x, y = spots[i % len(spots)]
        d.text((x, y), name, font=f_region, fill=(120, 126, 122))

    # 指北针与图框
    d.rectangle([24, 24, W - 24, H - 24], outline=(70, 78, 72), width=10)
    f_n = font(180, bold=True)
    d.text((W - 360, 120), "N", font=f_n, fill=(70, 78, 72))
    d.line([(W - 260, 360), (W - 260, 200)], fill=(70, 78, 72), width=14)
    d.polygon([(W - 260, 150), (W - 300, 230), (W - 220, 230)], fill=(176, 60, 60))
    return img


def build_pipe_network(valves: list[dict], rng: random.Random) -> list[tuple]:
    nodes = [(v["x"], v["y"]) for v in valves]
    junctions = [(rng.randint(700, W - 700), rng.randint(700, H - 700)) for _ in range(16)]
    all_nodes = nodes + junctions
    parent = list(range(len(all_nodes)))

    def find(a: int) -> int:
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    edges: list[tuple] = []
    # 最近邻连接，union-find 保证连通且不重复
    order = list(range(len(all_nodes)))
    rng.shuffle(order)
    for i in order:
        dists = sorted(
            ((math.hypot(all_nodes[i][0] - all_nodes[j][0],
                         all_nodes[i][1] - all_nodes[j][1]), j)
             for j in range(len(all_nodes)) if j != i)
        )
        for _, j in dists[:2]:
            ri, rj = find(i), find(j)
            if ri != rj:
                parent[ri] = rj
                edges.append((all_nodes[i], all_nodes[j]))
    # 额外旁路
    for _ in range(10):
        i, j = rng.sample(range(len(all_nodes)), 2)
        edges.append((all_nodes[i], all_nodes[j]))

    # 给每条边加一个抖动折点，形成弯管
    bent = []
    for (x1, y1), (x2, y2) in edges:
        mx, my = (x1 + x2) / 2 + rng.randint(-260, 260), (y1 + y2) / 2 + rng.randint(-260, 260)
        bent.append(((x1, y1), (mx, my), (x2, y2)))
    return bent


def draw_valve(d: ImageDraw.ImageDraw, v: dict) -> None:
    x, y = v["x"], v["y"]
    s = 64  # 阀体半幅
    # 外光晕/底色
    d.polygon([(x - s, y - s), (x, y), (x - s, y + s)], fill=(176, 52, 52), outline=(90, 20, 20))
    d.polygon([(x + s, y - s), (x, y), (x + s, y + s)], fill=(206, 84, 84), outline=(90, 20, 20))
    d.rectangle([x - 14, y - s - 44, x + 14, y - s], fill=(90, 96, 110))
    d.ellipse([x - 22, y - s - 66, x + 22, y - s - 22], fill=(90, 96, 110))
    # 法兰
    d.rectangle([x - s - 26, y - 18, x - s, y + 18], fill=(70, 76, 90))
    d.rectangle([x + s, y - 18, x + s + 26, y + 18], fill=(70, 76, 90))

    # 阀号标签（白底色块 + 粗体字，保证缩小时仍可辨认）
    f = font(46, bold=True)
    tx, ty = x + v["labelDx"], y + v["labelDy"]
    bbox = d.textbbox((tx, ty), v["name"], font=f)
    pad = 12
    d.rounded_rectangle(
        [bbox[0] - pad, bbox[1] - pad, bbox[2] + pad, bbox[3] + pad],
        radius=10, fill=(255, 255, 255, 235), outline=(176, 52, 52), width=3,
    )
    d.text((tx, ty), v["name"], font=f, fill=(150, 26, 26))


def draw_pipes(cfg: dict) -> Image.Image:
    rng = random.Random(cfg["seed"] + 77)
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    for p1, pm, p2 in build_pipe_network(cfg["valves"], rng):
        # 管线下的浅色套管 + 深色主管
        d.line([p1, pm, p2], fill=(150, 164, 182, 255), width=30, joint="curve")
        d.line([p1, pm, p2], fill=(46, 78, 128, 255), width=18, joint="curve")
    for v in cfg["valves"]:
        draw_valve(d, v)
    # 图层水印（仅管线层可见）
    f = font(72, bold=True)
    d.text((80, H - 150), "PIPELINE LAYER · " + cfg["id"].upper(), font=f, fill=(46, 78, 128, 200))
    return img


# ---------------------------------------------------------------- 金字塔切瓦
def save_pyramid(img: Image.Image, out_dir: Path, ext: str) -> list[dict]:
    out_dir.mkdir(parents=True, exist_ok=True)
    levels = []
    cur = img
    for lvl in range(LEVELS):
        lw, lh = cur.size
        cols, rows = math.ceil(lw / TILE), math.ceil(lh / TILE)
        for ty in range(rows):
            for tx in range(cols):
                box = (tx * TILE, ty * TILE, min((tx + 1) * TILE, lw), min((ty + 1) * TILE, lh))
                tile = cur.crop(box)
                path = out_dir / str(lvl) / f"{tx}_{ty}.{ext}"
                path.parent.mkdir(parents=True, exist_ok=True)
                if ext == "jpg":
                    tile.convert("RGB").save(path, "JPEG", quality=82, optimize=True)
                elif ext == "webp":
                    tile.save(path, "WEBP", quality=84, method=4, exact=True)
                else:
                    tile.save(path, "PNG", optimize=True)
        levels.append({"level": lvl, "width": lw, "height": lh, "scale": W / lw,
                       "cols": cols, "rows": rows})
        if lvl < LEVELS - 1:
            nxt = cur.resize((lw // 2, lh // 2), Image.LANCZOS)
            if cur is not img:
                cur.close()
            cur = nxt
    return levels


def main() -> None:
    import shutil
    if OUT.exists():
        shutil.rmtree(OUT)
    manifest = {
        "width": W, "height": H, "tileSize": TILE, "levels": LEVELS,
        "pipeFormat": PIPE_EXT,
        "sharedValveNames": [DRILL["sharedName"]],
        "closePair": DRILL["closePair"],
        "drill": DRILL["positions"],
        "drawings": [],
    }
    for cfg in DRAWINGS:
        print(f"[generate] {cfg['id']} base ...", flush=True)
        base = draw_base(cfg)
        base_levels = save_pyramid(base, OUT / cfg["id"] / "base", "jpg")
        base.resize((512, 384), Image.LANCZOS).save(OUT / cfg["id"] / "thumb.jpg", "JPEG", quality=80)
        base.close()

        print(f"[generate] {cfg['id']} pipes ...", flush=True)
        pipes = draw_pipes(cfg)
        pipe_levels = save_pyramid(pipes, OUT / cfg["id"] / "pipes", PIPE_EXT)
        pipes.close()

        manifest["drawings"].append({
            "id": cfg["id"], "title": cfg["title"], "seed": cfg["seed"],
            "width": W, "height": H,
            "layers": [
                {"id": "base", "name": "底图", "format": "jpg", "levels": base_levels},
                {"id": "pipes", "name": "管线层", "format": PIPE_EXT, "levels": pipe_levels},
            ],
            "valves": cfg["valves"],
        })
        print(f"[generate] {cfg['id']} done", flush=True)

    (OUT / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[generate] manifest -> {OUT / 'manifest.json'} (webp={HAS_WEBP})")


if __name__ == "__main__":
    main()
