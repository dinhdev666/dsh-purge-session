"""Rasterize one SVG file to PNG, for eyeballing a plugin icon.

The Harness ships no SVG rasterizer, so this flattens the path data itself.
It handles only what the plugin icons use: M/L/H/V/C/Z, linear gradients on a
single filled path, and white stroked paths.

    python tools/render-svg.py <icon.svg> <out.png>
"""
import re
import sys

from PIL import Image, ImageDraw

NUMBER = re.compile(r"^[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?$")
TOKEN = re.compile(r"[MmLlHhVvCcSsQqTtAaZz]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?")


def parse_path(d):
    """Flatten one path's data into a list of point lists."""
    tokens = TOKEN.findall(d)
    subs, cur, pos, start = [], [], (0.0, 0.0), (0.0, 0.0)
    idx = 0
    cmd = None

    def num():
        nonlocal idx
        value = float(tokens[idx])
        idx += 1
        return value

    while idx < len(tokens):
        token = tokens[idx]
        if not NUMBER.match(token):
            cmd = token
            idx += 1
            if cmd in ("Zz", "z"):
                if cur:
                    subs.append(cur)
                    cur = []
                pos = start
            continue
        if cmd is None:
            break
        relative = cmd.islower()
        letter = cmd.upper()
        if letter == "M":
            x, y = num(), num()
            if relative:
                x, y = pos[0] + x, pos[1] + y
            if cur:
                subs.append(cur)
            cur = [(x, y)]
            pos = start = (x, y)
            cmd = "l" if relative else "L"
        elif letter == "L":
            x, y = num(), num()
            if relative:
                x, y = pos[0] + x, pos[1] + y
            cur.append((x, y))
            pos = (x, y)
        elif letter == "H":
            x = num()
            if relative:
                x = pos[0] + x
            cur.append((x, pos[1]))
            pos = (x, pos[1])
        elif letter == "V":
            y = num()
            if relative:
                y = pos[1] + y
            cur.append((pos[0], y))
            pos = (pos[0], y)
        elif letter == "C":
            points = [num() for _ in range(6)]
            if relative:
                points = [
                    points[0] + pos[0], points[1] + pos[1],
                    points[2] + pos[2], points[3] + pos[3],
                    points[4] + pos[4], points[5] + pos[5],
                ]
            start_point = pos
            for step in range(1, 13):
                u = step / 12.0
                cur.append((
                    (1 - u) ** 3 * start_point[0]
                    + 3 * (1 - u) ** 2 * u * points[0]
                    + 3 * (1 - u) * u * u * points[2]
                    + u ** 3 * points[4],
                    (1 - u) ** 3 * start_point[1]
                    + 3 * (1 - u) ** 2 * u * points[1]
                    + 3 * (1 - u) * u * u * points[3]
                    + u ** 3 * points[5],
                ))
            pos = (points[4], points[5])
        elif letter == "A":
            for _ in range(5):
                num()
            x, y = num(), num()
            if relative:
                x, y = pos[0] + x, pos[1] + y
            cur.append((x, y))
            pos = (x, y)
        else:
            idx += 1
    if cur:
        subs.append(cur)
    return subs


def hex_to_rgb(value):
    value = value.lstrip("#")
    return tuple(int(value[i:i + 2], 16) for i in (0, 2, 4))


def mix(first, second, ratio):
    return tuple(int(round(first[i] + (second[i] - first[i]) * ratio)) for i in range(3))


def render(source_path, output_path, scale=6, supersample=8):
    src = open(source_path, encoding="utf-8").read()
    size = 36
    canvas = Image.new("RGBA", (size * supersample, size * supersample), (0, 0, 0, 0))
    pen = ImageDraw.Draw(canvas)

    gradients = {}
    for match in re.finditer(
        r'<linearGradient[^>]*id="([^"]+)"[^>]*>(.*?)</linearGradient>', src, re.S
    ):
        gradients[match.group(1)] = [
            hex_to_rgb(value) for value in re.findall(r'stop-color="([^"]+)"', match.group(2))
        ]

    for match in re.finditer(
        r'<path\b[^>]*?d="([^"]+)"[^>]*?fill="url\(#([^)]+)\)"[^>]*?/?>', src, re.S
    ):
        stops = gradients.get(match.group(2))
        if not stops or len(stops) < 2:
            continue
        points = [
            (x * supersample, y * supersample)
            for sub in parse_path(match.group(1))
            for x, y in sub
        ]
        mask = Image.new("L", canvas.size, 0)
        ImageDraw.Draw(mask).polygon(points, fill=255)
        xs = [p[0] for p in points]
        ys = [p[1] for p in points]
        x0, y0, x1, y1 = int(min(xs)), int(min(ys)), int(max(xs)), int(max(ys))
        width = max(1.0, x1 - x0)
        height = max(1.0, y1 - y0)
        paint = Image.new("RGBA", canvas.size)
        pixels = paint.load()
        for yy in range(y0, y1 + 1):
            for xx in range(x0, x1 + 1):
                ratio = (xx - x0) / width * 0.5 + (yy - y0) / height * 0.5
                pixels[xx, yy] = mix(stops[0], stops[-1], max(0.0, min(1.0, ratio))) + (255,)
        canvas.paste(paint, (0, 0), mask)

    for match in re.finditer(
        r'<path\b[^>]*?d="([^"]+)"[^>]*?stroke="(#[0-9A-Fa-f]{6})"[^>]*?stroke-width="([\d.]+)"[^>]*?/?>',
        src,
        re.S,
    ):
        points = [
            (x * supersample, y * supersample)
            for sub in parse_path(match.group(1))
            for x, y in sub
        ]
        pen.line(
            points,
            fill=hex_to_rgb(match.group(2)) + (255,),
            width=max(1, int(float(match.group(3)) * supersample)),
            joint="curve",
        )

    canvas.resize((size * scale, size * scale), Image.LANCZOS).save(output_path)
    return output_path


if __name__ == "__main__":
    print(render(sys.argv[1], sys.argv[2]))
