"""Rasterize one SVG file to PNG, for eyeballing a plugin icon.

The Harness ships no SVG rasterizer, so this flattens the path data itself.
It handles only what the plugin icons use: M/L/H/V/C/Z, user-space linear
gradients with opacity on filled paths, and solid-colour stroked paths with
round caps.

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
            if cmd not in ("M", "m", "L", "l", "H", "h", "V", "v", "C", "c", "Z", "z"):
                raise ValueError(f"unsupported SVG path command: {cmd}")
            if cmd in ("Z", "z"):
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
        else:
            raise ValueError(f"unsupported SVG path command: {cmd}")
    if cur:
        subs.append(cur)
    return subs


def hex_to_rgb(value):
    value = value.lstrip("#")
    return tuple(int(value[i:i + 2], 16) for i in (0, 2, 4))


def mix(first, second, ratio):
    ratio = max(0.0, min(1.0, ratio))
    return tuple(int(round(first[i] + (second[i] - first[i]) * ratio)) for i in range(3))


def gradient_colour(gradient, x, y):
    """Sample a user-space linear gradient at one SVG point."""
    x1, y1 = gradient["x1"], gradient["y1"]
    x2, y2 = gradient["x2"], gradient["y2"]
    dx, dy = x2 - x1, y2 - y1
    length_squared = dx * dx + dy * dy
    ratio = ((x - x1) * dx + (y - y1) * dy) / length_squared if length_squared else 0.0
    ratio = max(0.0, min(1.0, ratio))
    stops = gradient["stops"]
    for (offset_a, colour_a), (offset_b, colour_b) in zip(stops, stops[1:]):
        if ratio <= offset_b:
            span = offset_b - offset_a
            return mix(colour_a, colour_b, (ratio - offset_a) / span if span else 0.0)
    return stops[-1][1]


def render(source_path, output_path, scale=6, supersample=8):
    with open(source_path, encoding="utf-8") as handle:
        src = handle.read()
    size = 36
    canvas = Image.new("RGBA", (size * supersample, size * supersample), (0, 0, 0, 0))
    pen = ImageDraw.Draw(canvas)

    gradients = {}
    for match in re.finditer(r'<linearGradient\b([^>]*)>(.*?)</linearGradient>', src, re.S):
        attrs = dict(re.findall(r'([\w:-]+)="([^"]+)"', match.group(1)))
        stops = []
        for stop in re.finditer(r'<stop\b([^>]*)/?>', match.group(2)):
            stop_attrs = dict(re.findall(r'([\w:-]+)="([^"]+)"', stop.group(1)))
            offset = stop_attrs.get("offset", "0")
            stops.append((
                float(offset[:-1]) / 100.0 if offset.endswith("%") else float(offset),
                hex_to_rgb(stop_attrs["stop-color"]),
            ))
        if attrs.get("gradientUnits", "objectBoundingBox") == "userSpaceOnUse" and stops:
            gradients[attrs["id"]] = {
                "x1": float(attrs.get("x1", "0")),
                "y1": float(attrs.get("y1", "0")),
                "x2": float(attrs.get("x2", "36")),
                "y2": float(attrs.get("y2", "0")),
                "stops": sorted(stops),
            }

    for match in re.finditer(
        r'<path\b[^>]*?d="([^"]+)"[^>]*?fill="url\(#([^)]+)\)"[^>]*?/?>', src, re.S
    ):
        gradient = gradients.get(match.group(2))
        if not gradient or len(gradient["stops"]) < 2:
            continue
        points = [
            (x * supersample, y * supersample)
            for sub in parse_path(match.group(1))
            for x, y in sub
        ]
        opacity_match = re.search(r'fill-opacity="([\d.]+)"', match.group(0))
        opacity = float(opacity_match.group(1)) if opacity_match else 1.0
        alpha = max(0, min(255, int(round(255 * opacity))))
        mask = Image.new("L", canvas.size, 0)
        ImageDraw.Draw(mask).polygon(points, fill=255)
        xs = [p[0] for p in points]
        ys = [p[1] for p in points]
        x0, y0, x1, y1 = int(min(xs)), int(min(ys)), int(max(xs)), int(max(ys))
        paint = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
        pixels = paint.load()
        for yy in range(y0, y1 + 1):
            for xx in range(x0, x1 + 1):
                pixels[xx, yy] = gradient_colour(
                    gradient, xx / supersample, yy / supersample
                ) + (alpha,)
        canvas.paste(paint, (0, 0), mask)

    for match in re.finditer(
        r'<path\b[^>]*?d="([^"]+)"[^>]*?stroke="(#[0-9A-Fa-f]{6})"[^>]*?stroke-width="([\d.]+)"[^>]*?/?>',
        src,
        re.S,
    ):
        colour = hex_to_rgb(match.group(2)) + (255,)
        width = max(1, int(round(float(match.group(3)) * supersample)))
        round_caps = 'stroke-linecap="round"' in match.group(0)
        for sub in parse_path(match.group(1)):
            points = [(x * supersample, y * supersample) for x, y in sub]
            pen.line(points, fill=colour, width=width, joint="curve")
            if round_caps and points:
                radius = width / 2.0
                for x, y in (points[0], points[-1]):
                    pen.ellipse((x - radius, y - radius, x + radius, y + radius), fill=colour)

    canvas.resize((size * scale, size * scale), Image.LANCZOS).save(output_path)
    return output_path


if __name__ == "__main__":
    if len(sys.argv) != 3:
        print("usage: python tools/render-svg.py <icon.svg> <out.png>", file=sys.stderr)
        sys.exit(2)
    print(render(sys.argv[1], sys.argv[2]))
