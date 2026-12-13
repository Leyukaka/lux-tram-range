#!/usr/bin/env python3
"""Aerial photo background of the /wow/ page: tiles of the official orthophoto of the ACT (CC0), hosted by the site.

Usage: python3 build_ortho.py [map] [--force]

The ACT serves its orthophotos as open data through a WMTS (dataset "BD-L-ORTHO - Webservices WMS et WMTS").
The tiles are copied as they are (JPEG, 256 px, Web Mercator): the standard library cannot decode images, and the
browser places each tile on the map from its own corners, so nothing is reprojected at build time. Levels of detail:
the whole country at zooms 11 and 12 (about 49 and 25 m per pixel), the city (`viewBbox`) at zoom 14 (6 m) and its
centre at zoom 15 (3 m). Only tiles that touch Luxembourg are kept (the land mask is the relief of build_terrain.py).

Written to site/data/ortho/<map>/<z>/<x>/<y>.jpg, with the list of tiles in site/data/ortho/<map>.json and the
provenance in sources/<map>-ortho.json. Existing tiles are kept unless --force is given.
"""

from __future__ import annotations

import hashlib
import json
import math
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

from cities import load_city

ROOT = Path(__file__).resolve().parent
USER_AGENT = "lux-tram-range (build script; https://github.com/Leyukaka/lux-tram-range)"
DATASET = "https://data.public.lu/fr/datasets/bd-l-ortho-webservices-wms-et-wmts/"
CAPABILITIES = "https://wmts1.geoportail.lu/opendata/wmts/1.0.0/WMTSCapabilities.xml"
LAYER = "ortho_2023"  # the latest edition described by the dataset (10 cm survey of summer 2023)
TILE_URL = "https://wmts1.geoportail.lu/opendata/wmts/{layer}/GLOBAL_WEBMERCATOR_4_V3/{z}/{x}/{y}.jpeg"
COUNTRY_ZOOMS = (11, 12)
CITY_ZOOM = 14
CENTRE_ZOOM = 15
CENTRE_SHARE = 0.5  # the zoom 15 covers the middle half of the city view, in each direction


def tile_of(lat: float, lon: float, zoom: int) -> tuple[float, float]:
    n = 2 ** zoom
    return (lon + 180) / 360 * n, (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n


def tile_bounds(zoom: int, x: int, y: int) -> tuple[float, float, float, float]:
    """South, west, north, east of a tile, in degrees."""
    n = 2 ** zoom
    lat = lambda row: math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * row / n))))
    return lat(y + 1), x / n * 360 - 180, lat(y), (x + 1) / n * 360 - 180


def tiles_in(south: float, west: float, north: float, east: float, zoom: int) -> list[tuple[int, int]]:
    x0, y0 = tile_of(north, west, zoom)
    x1, y1 = tile_of(south, east, zoom)
    return [(x, y) for x in range(int(x0), int(x1) + 1) for y in range(int(y0), int(y1) + 1)]


class Land:
    """Land mask from the relief grid of the country: a cell without height is outside Luxembourg."""

    def __init__(self, slug: str, lat0: float):
        raw = json.loads((ROOT / "site/data/terrain" / f"{slug}-country.json").read_text(encoding="utf-8"))
        self.cols, self.rows, self.bounds = raw["cols"], raw["rows"], raw["bounds"]
        self.k = 111320 * math.cos(math.radians(lat0))
        self.land = []
        for row in raw["rowsDelta"]:
            value, cells = 0, []
            for index, delta in enumerate(row):
                value = delta if index == 0 else value + delta
                cells.append(value != 0)
            self.land.append(cells)

    def touches(self, south: float, west: float, north: float, east: float) -> bool:
        left, bottom, right, top = self.bounds
        col = lambda lon: (lon * self.k - left) / (right - left) * self.cols
        row = lambda lat: (lat * 111320 - bottom) / (top - bottom) * self.rows
        c0, c1 = max(0, int(col(west))), min(self.cols - 1, int(col(east)))
        r0, r1 = max(0, int(row(south))), min(self.rows - 1, int(row(north)))
        return any(self.land[r][c] for r in range(r0, r1 + 1) for c in range(c0, c1 + 1))


def fetch(url: str) -> bytes:
    for attempt in range(4):
        try:
            request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(request, timeout=60) as response:
                if not response.geturl().startswith("https://"):
                    raise RuntimeError(f"Download left HTTPS: {url}")
                body = response.read()
            if body[:2] != b"\xff\xd8":
                raise RuntimeError("not a JPEG")
            return body
        except Exception as error:  # noqa: BLE001 - a busy tile server: wait and retry
            if attempt == 3:
                raise RuntimeError(f"{url}: {error}") from error
            time.sleep(2 * (attempt + 1))
    raise AssertionError


def main() -> None:
    args = [arg for arg in sys.argv[1:] if not arg.startswith("--")]
    force = "--force" in sys.argv
    city = load_city(args[0] if args else "luxembourg")
    slug = city["slug"]
    land = Land(slug, city["lat0"])
    south, west, north, east = city["osmBbox"]
    wanted: dict[int, list[tuple[int, int]]] = {}
    for zoom in COUNTRY_ZOOMS:
        wanted[zoom] = [tile for tile in tiles_in(south, west, north, east, zoom) if land.touches(*tile_bounds(zoom, *tile))]
    v_south, v_west, v_north, v_east = city["viewBbox"]
    wanted[CITY_ZOOM] = tiles_in(v_south, v_west, v_north, v_east, CITY_ZOOM)
    pad_lat = (v_north - v_south) * (1 - CENTRE_SHARE) / 2
    pad_lon = (v_east - v_west) * (1 - CENTRE_SHARE) / 2
    wanted[CENTRE_ZOOM] = tiles_in(v_south + pad_lat, v_west + pad_lon, v_north - pad_lat, v_east - pad_lon, CENTRE_ZOOM)

    out = ROOT / "site/data/ortho" / slug
    jobs = [(zoom, x, y) for zoom, tiles in wanted.items() for x, y in tiles]

    def load(job: tuple[int, int, int]) -> int:
        zoom, x, y = job
        path = out / str(zoom) / str(x) / f"{y}.jpg"
        if force or not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(fetch(TILE_URL.format(layer=LAYER, z=zoom, x=x, y=y)))
        return path.stat().st_size

    with ThreadPoolExecutor(max_workers=4) as pool:
        sizes = list(pool.map(load, jobs))

    # Remove tiles of a previous run that are no longer wanted.
    keep = {out / str(zoom) / str(x) / f"{y}.jpg" for zoom, x, y in jobs}
    for path in out.rglob("*.jpg"):
        if path not in keep:
            path.unlink()

    digest = hashlib.sha256()
    levels = {}
    for zoom in sorted(wanted):
        tiles = sorted(wanted[zoom])
        for x, y in tiles:
            digest.update((out / str(zoom) / str(x) / f"{y}.jpg").read_bytes())
        s, w, n, e = tile_bounds(zoom, *tiles[0])
        levels[str(zoom)] = {
            "tiles": len(tiles),
            "bytes": sum(size for (z, _, _), size in zip(jobs, sizes) if z == zoom),
            "metersPerPixel": round((n - s) * 111320 / 256, 1),
        }
    manifest = {
        "attribution": "Orthophoto 2023, Administration du cadastre et de la topographie (ACT), CC0",
        "tileSize": 256,
        "levels": {str(zoom): [value for tile in sorted(wanted[zoom]) for value in tile] for zoom in sorted(wanted)},
    }
    (ROOT / "site/data/ortho" / f"{slug}.json").write_text(json.dumps(manifest, separators=(",", ":")) + "\n", encoding="utf-8")
    provenance = {
        "builtAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "dataset": DATASET,
        "licence": "CC0, Administration du cadastre et de la topographie (ACT)",
        "service": CAPABILITIES,
        "layer": LAYER,
        "tiles": TILE_URL.replace("{layer}", LAYER),
        "how": "tiles copied as served (JPEG, 256 px, Web Mercator), no reprojection nor recompression",
        "files": f"site/data/ortho/{slug}/<z>/<x>/<y>.jpg",
        "levels": levels,
        "bytes": sum(sizes),
        "sha256": digest.hexdigest(),
    }
    (ROOT / "sources" / f"{slug}-ortho.json").write_text(json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"{len(jobs)} tiles, {sum(sizes) / 1e6:.1f} MB: " + ", ".join(f"z{zoom} {info['tiles']} ({info['bytes'] / 1e6:.1f} MB)" for zoom, info in levels.items()))


if __name__ == "__main__":
    main()
