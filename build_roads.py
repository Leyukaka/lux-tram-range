#!/usr/bin/env python3
"""Road graph of the car mode of the /wow/ page, from OpenStreetMap (ODbL).

Usage: python3 build_roads.py [map] [--fetch]
  --fetch: download the roads again (otherwise the copy in data/<map>/osm_roads.json is reused).

Roads from motorway down to unclassified (no residential nor service streets) inside the OSM bounding box of the
map, neighbouring countries included. Each way is cut at its junctions, simplified (40 m), and its pieces become
edges weighted in seconds: the true length of the piece at a typical daytime speed, which is the speed limit
(`maxspeed`, or a default per road class) times 0.85 for bends, junctions and ordinary traffic. One-way streets,
motorways and roundabouts keep their direction. Congestion at rush hour is NOT modelled: see the page.

Written to site/data/<map>-roads.json: nodes in the meters of the site (x = lon * 111320 * cos(lat0),
y = lat * 111320), ordered along the roads and stored as differences; edges as [from, to - from, seconds, flags]
(flags: 1 = one way, then the road class times 2). Provenance in sources/<map>-roads.json.
"""

from __future__ import annotations

import hashlib
import json
import math
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

from cities import load_city
from fetch_data import bbox, overpass, record

ROOT = Path(__file__).resolve().parent
# Road classes, with the speed limit assumed when the way has none (km/h).
CLASSES = {
    "motorway": (0, 130), "trunk": (1, 90), "primary": (2, 70), "secondary": (3, 60), "tertiary": (4, 50), "unclassified": (5, 40),
    "motorway_link": (0, 60), "trunk_link": (1, 50), "primary_link": (2, 40), "secondary_link": (3, 40), "tertiary_link": (4, 40),
}
FLOW = 0.85  # share of the speed limit actually driven on an ordinary day
SIMPLIFY_METERS = 40


def simplify(points: list[tuple[float, float]], tolerance: float) -> list[int]:
    """Douglas-Peucker: indexes of the points kept."""
    keep = [0, len(points) - 1]
    stack = [(0, len(points) - 1)]
    while stack:
        first, last = stack.pop()
        (ax, ay), (bx, by) = points[first], points[last]
        dx, dy = bx - ax, by - ay
        norm = math.hypot(dx, dy) or 1.0
        worst, index = 0.0, -1
        for i in range(first + 1, last):
            px, py = points[i]
            distance = abs((px - ax) * dy - (py - ay) * dx) / norm if norm > 1 else math.hypot(px - ax, py - ay)
            if distance > worst:
                worst, index = distance, i
        if worst > tolerance:
            keep.append(index)
            stack += [(first, index), (index, last)]
    return sorted(keep)


def main() -> None:
    args = [arg for arg in sys.argv[1:] if not arg.startswith("--")]
    city = load_city(args[0] if args else "luxembourg")
    slug = city["slug"]
    raw_dir = ROOT / "data" / slug
    raw_path = raw_dir / "osm_roads.json"
    query = f'[out:json][timeout:240];way["highway"~"^({"|".join(CLASSES)})$"]({bbox(city["osmBbox"])});out geom;'
    if "--fetch" in sys.argv or not raw_path.exists():
        print("Routes (OSM)…")
        raw_dir.mkdir(parents=True, exist_ok=True)
        raw_path.write_bytes(overpass(query))
        record(raw_dir, "osm_roads.json", f"Overpass API: {query}")
    ways = [w for w in json.loads(raw_path.read_bytes())["elements"] if w["type"] == "way"]

    k = 111320 * math.cos(math.radians(city["lat0"]))
    usable = []
    uses: Counter = Counter()
    for way in ways:
        tags = way.get("tags", {})
        if tags.get("access") in ("no", "private") or tags.get("motor_vehicle") == "no" or tags.get("area") == "yes":
            continue
        road_class, default = CLASSES[tags["highway"]]
        try:
            limit = float(tags.get("maxspeed", "").split()[0])
        except (ValueError, IndexError):
            limit = default
        oneway = tags.get("oneway")
        direction = -1 if oneway == "-1" else 1 if oneway in ("yes", "1", "true") or tags["highway"] in ("motorway", "motorway_link") or tags.get("junction") == "roundabout" else 0
        nodes = way["nodes"]
        points = [(g["lon"] * k, g["lat"] * 111320) for g in way["geometry"]]
        if direction == -1:
            nodes, points, direction = nodes[::-1], points[::-1], 1
        usable.append((nodes, points, road_class, max(10.0, min(limit, 130.0)) * FLOW, direction))
        for index, node in enumerate(nodes):
            uses[node] += 2 if index in (0, len(nodes) - 1) else 1

    # Edges: pieces of ways between junctions, then between the points kept by the simplification.
    edges = []  # (osm node a, osm node b, seconds, one way, class)
    position = {}
    for nodes, points, road_class, speed, direction in usable:
        start = 0
        for index in range(1, len(nodes)):
            if index < len(nodes) - 1 and uses[nodes[index]] < 2:
                continue
            piece = points[start:index + 1]
            kept = simplify(piece, SIMPLIFY_METERS)
            for a, b in zip(kept, kept[1:]):
                meters = sum(math.dist(piece[i], piece[i + 1]) for i in range(a, b))
                na, nb = nodes[start + a], nodes[start + b]
                if na == nb:
                    continue
                position[na], position[nb] = piece[a], piece[b]
                edges.append((na, nb, max(1, round(meters / (speed / 3.6))), direction, road_class))
            start = index

    # Largest connected part only: a stray piece of road would trap the search.
    parent = {node: node for node in position}

    def find(node):
        while parent[node] != node:
            parent[node] = parent[parent[node]]
            node = parent[node]
        return node

    for a, b, *_ in edges:
        parent[find(a)] = find(b)
    sizes = Counter(find(node) for node in position)
    main_part = sizes.most_common(1)[0][0]
    edges = [edge for edge in edges if find(edge[0]) == main_part]

    # Nodes numbered along the roads, so that neighbours have close numbers and small differences.
    neighbours = defaultdict(list)
    for a, b, *_ in edges:
        neighbours[a].append(b)
        neighbours[b].append(a)
    order = {}
    for seed in sorted(neighbours, key=lambda node: position[node]):
        stack = [seed]
        while stack:
            node = stack.pop()
            if node in order:
                continue
            order[node] = len(order)
            stack += [other for other in neighbours[node] if other not in order]
    by_index = sorted(order, key=order.get)
    xs, ys, px, py = [], [], 0, 0
    for node in by_index:
        x, y = round(position[node][0]), round(position[node][1])
        xs.append(x - px)
        ys.append(y - py)
        px, py = x, y
    flat = []
    for a, b, seconds, direction, road_class in sorted(edges, key=lambda edge: (order[edge[0]], order[edge[1]])):
        flat += [order[a], order[b] - order[a], seconds, direction + road_class * 2]

    out = ROOT / "site/data" / f"{slug}-roads.json"
    payload = {"format": 1, "flow": FLOW, "x": xs, "y": ys, "edges": flat}
    out.write_text(json.dumps(payload, separators=(",", ":")) + "\n", encoding="utf-8")
    kilometers = sum(seconds * 1 for _, _, seconds, _, _ in edges)
    manifest = json.loads((raw_dir / "manifest.json").read_text(encoding="utf-8")).get("osm_roads.json", {}) if (raw_dir / "manifest.json").exists() else {}
    provenance = {
        "builtAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "licence": "ODbL, © contributeurs OpenStreetMap",
        "source": f"Overpass API: {query}",
        "fetchedAt": manifest.get("fetchedAt"),
        "rawBytes": manifest.get("bytes"),
        "rawSha256": manifest.get("sha256"),
        "model": {
            "classes": {name: {"class": value[0], "defaultLimitKmh": value[1]} for name, value in CLASSES.items()},
            "flow": FLOW,
            "simplifyMeters": SIMPLIFY_METERS,
            "notModelled": "rush hour congestion, traffic lights, turn restrictions, residential and service streets",
        },
        "file": f"site/data/{slug}-roads.json",
        "nodes": len(by_index),
        "edges": len(edges),
        "drivingHoursOfAllEdges": round(kilometers / 3600, 1),
        "bytes": out.stat().st_size,
        "sha256": hashlib.sha256(out.read_bytes()).hexdigest(),
    }
    (ROOT / "sources" / f"{slug}-roads.json").write_text(json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"{len(ways)} ways -> {len(by_index)} nodes, {len(edges)} edges, {out.stat().st_size / 1e3:.0f} kB")


if __name__ == "__main__":
    main()
