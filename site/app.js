import { decode } from "./data-format.mjs";
import { createModel, hypot } from "./solver.mjs";
import * as core from "./map-core.mjs";
import { HEAT_UPSAMPLE, clamp, normalize, featureCentre } from "./map-core.mjs";
// Carte des temps de trajet en transports en commun (tram.camilleroux.com).
// La ville affichée est décrite par le bloc JSON #city-config de la page.
// Luxembourg transport travel times.

const I18N = JSON.parse(document.getElementById("i18n").textContent);
function t(key, vars = {}) {
  const text = I18N.messages[key] ?? I18N.fallback[key] ?? key;
  return text.replace(/\{(\w+)\}/g, (_, name) => String(vars[name] ?? `{${name}}`));
}
const CITY = JSON.parse(document.getElementById("city-config").textContent);
const DATA_URL = new URL(`./data/${CITY.slug}.json?v=${CITY.dataVersion}`, import.meta.url);
const GEOCODER_URL = "https://map.geoportail.lu/fulltextsearch";

const DEFAULT_FROM = CITY.defaultFrom;
const MODE_LABELS = Object.fromEntries(["train", "tram", "metro", "rer", "funicular", "cable", "ferry", "busway", "bus"].map(mode => [mode, t(`mode_${mode}`)]));
// Les couleurs sont fixes en minutes (map-core.mjs) ; le curseur règle seulement jusqu'où la carte est colorée.
const DEFAULT_MAX = CITY.defaultMax ?? 90;
const SCALE_MAX = CITY.scaleMax ?? 120;
const ISOCHRONE_OPTIONS = [15, 30, 45, 60];
const DEFAULT_ISOCHRONES = [15, 30];
const REACH_MINUTES = 30;
// Au doigt, on vise moins précisément et un tap bouge souvent de quelques pixels.
const MARKER_HIT_RADIUS = { mouse: 18, touch: 30 };
const CLICK_SLOP = { mouse: 5, touch: 12 };
const MIN_ZOOM_FACTOR = 0.5;
const MAX_ZOOM_FACTOR = 14;
const STOP_LABEL_SCALE = 0.13; // pixels par mètre au-delà desquels on nomme les arrêts
const RAIL_NAME_RADIUS = 400; // mètres

// Du plus proche (vert) au plus lointain (rouge) ; au-delà du max : gris.
const HEAT_ALPHA = 0.78;
const LAND_RGB = [228, 226, 220]; // COLORS.land : la légende montre les couleurs telles qu'elles apparaissent sur la terre

const COLORS = {
  background: "#f1efe9",
  land: "#e4e2dc",
  water: "#bcd7e8",
  park: "rgba(120, 180, 90, 0.18)",
  communeLine: "rgba(255, 255, 255, 0.9)",
  contour: "#111111",
  from: "#3aa70b",
  to: "#111111",
};

const $ = (id) => document.getElementById(id);
const canvas = $("mapCanvas");
const ctx = canvas.getContext("2d");
const stage = $("mapStage");

const app = {
  data: null,
  model: null,
  graph: null,
  paths: null,
  offset: [0, 0],
  view: { cx: 0, cy: 0, scale: 1, fitScale: 1 },
  size: { width: 0, height: 0, dpr: 1 },
  from: null, // { point, label }
  to: null, // { point, label }
  includeBus: true,
  maxMinutes: DEFAULT_MAX,
  autoIsochrones: true, // les isochrones suivent le zoom tant que l'utilisateur n'y touche pas
  heatKey: null, // point et réseau de la carte partant de l'arrivée : inchangés, la grille est gardée
  itinerary: null,
  hover: null,
  isochrones: [...DEFAULT_ISOCHRONES],
  heatFrom: "from", // la heatmap part du départ ou de l'arrivée
  solution: null, // plus courts chemins depuis le départ (panneau, itinéraire)
  heatSolution: null, // plus courts chemins depuis le point d'où part la heatmap
  grid: null,
  heatCanvas: document.createElement("canvas"),
  drag: null,
  pointers: new Map(),
  frameRequested: false,
};

// --- Petites fonctions utilitaires ------------------------------------------

function formatMinutes(minutes) {
  if (!Number.isFinite(minutes)) return t("empty");
  if (minutes < 1) return t("under_minute");
  if (minutes < 60) return t("minutes", {n: Math.round(minutes)});
  const hours = Math.floor(minutes / 60);
  const rest = Math.round(minutes - hours * 60);
  return t("hours", {hours, minutes: String(rest).padStart(2, "0")});
}

function toWorld(lat, lon) {
  return core.toWorld(app.data.meta, lat, lon);
}

function toLatLon(point) {
  return core.toLatLon(app.data.meta, point);
}

function isOnLand(point) {
  return core.isOnLand(app.data, point);
}

function communeAt(point) {
  return core.communeAt(app.data, point);
}

// --- Graphe du réseau ---------------------------------------------------------
// Le calcul lui-même est dans solver.mjs, partagé avec les contrôles de tools/.

function walkMinutes(meters) {
  return app.model.walkMinutes(meters);
}

function solveFrom(point) {
  return app.model.solveFrom(point, { includeBus: app.includeBus });
}

function travelTo(solution, point) {
  return app.model.travelTo(solution, point);
}

function routeLabel(routeId) {
  const info = app.data.routeInfo[routeId];
  return `${MODE_LABELS[info.mode] ?? t("line")} ${info.name}`;
}

function buildItinerary(solution, point) {
  return core.buildItinerary(app.model, app.data, solution, point, t);
}

// --- Grille des temps ---------------------------------------------------------

function computeGrid(solution) {
  return core.computeGrid(app.model, app.data, solution);
}

/** Peint la grille dans app.heatCanvas (pixels calculés par map-core.mjs). */
function paintHeat(grid, { fast = false } = {}) {
  const { width, height, data } = core.heatPixels(grid, app.maxMinutes, fast ? 1 : HEAT_UPSAMPLE);
  const heat = app.heatCanvas;
  heat.width = width;
  heat.height = height;
  heat.getContext("2d").putImageData(new ImageData(data, width, height), 0, 0);
}

function contourSegments(grid, threshold) {
  return core.contourSegments(app.data.meta.bounds, grid, threshold);
}

// --- Vue et rendu -------------------------------------------------------------

function buildPaths(data) {
  const [ox, oy] = app.offset;
  const ringPath = (path, ring) => {
    ring.forEach(([x, y], i) => (i ? path.lineTo(x - ox, y - oy) : path.moveTo(x - ox, y - oy)));
    path.closePath();
  };
  const polygonsPath = (polygons) => {
    const path = new Path2D();
    for (const polygon of polygons) for (const ring of polygon) ringPath(path, ring);
    return path;
  };
  const communeLines = new Path2D();
  for (const area of [...data.boroughs, ...(data.arrondissements ?? [])]) for (const ring of area.outline) ringPath(communeLines, ring);

  const routes = new Map();
  for (const route of data.routes) {
    if (!routes.has(route.id)) routes.set(route.id, { color: route.color, path: new Path2D() });
    const { path } = routes.get(route.id);
    route.points.forEach(([x, y], i) => (i ? path.lineTo(x - ox, y - oy) : path.moveTo(x - ox, y - oy)));
  }
  return {
    land: polygonsPath(data.boroughs.flatMap((commune) => commune.polygons)),
    // Terres voisines des villes côtières : ce qui reste découvert autour est la mer.
    context: polygonsPath(data.context ?? []),
    // Un chemin par polygone, rempli en « evenodd » : les îles (trous) restent de la terre ferme,
    // sans que deux plans d'eau qui se chevauchent s'annulent.
    water: data.water.map((polygon) => polygonsPath([polygon])),
    parks: data.parks.map((polygon) => polygonsPath([polygon])),
    communeLines,
    routes: [...routes.values()].reverse(),
  };
}

function project(point) {
  const { cx, cy, scale } = app.view;
  return [app.size.width / 2 + (point[0] - cx) * scale, app.size.height / 2 - (point[1] - cy) * scale];
}

function unproject(x, y) {
  const { cx, cy, scale } = app.view;
  return [cx + (x - app.size.width / 2) / scale, cy - (y - app.size.height / 2) / scale];
}

function fitView() {
  const [minX, minY, maxX, maxY] = app.data.meta.viewBounds;
  const { width, height } = app.size;
  const pad = width < 720 ? 12 : 40;
  const scale = Math.min((width - pad * 2) / (maxX - minX), (height - pad * 2) / (maxY - minY));
  // La carte s'ouvre sur la ville (viewBounds) ; le zoom arrière va jusqu'au pays entier (bounds).
  const [bx0, by0, bx1, by1] = app.data.meta.bounds;
  const wholeScale = Math.min((width - pad * 2) / (bx1 - bx0), (height - pad * 2) / (by1 - by0));
  app.view = { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, scale, fitScale: scale, minScale: Math.min(scale * MIN_ZOOM_FACTOR, wholeScale * 0.9) };
  followZoom();
}

/** Isochrones 15/30 sur la ville, 30/60 sur le pays, tant que l'utilisateur ne les a pas choisies. */
function followZoom() {
  if (!app.autoIsochrones || !app.data) return;
  const isochrones = core.zoomIsochrones(app.size.width / app.view.scale / 1000, app.isochrones);
  if (isochrones.join() === app.isochrones.join()) return;
  app.isochrones = isochrones;
  for (const input of $("isoToggles").querySelectorAll("input")) input.checked = isochrones.includes(Number(input.value));
}

/** Garde le centre de la vue dans l'emprise de la carte : on ne peut pas la perdre hors de l'écran. */
function clampView() {
  const [minX, minY, maxX, maxY] = app.data.meta.bounds;
  app.view.cx = clamp(app.view.cx, minX, maxX);
  app.view.cy = clamp(app.view.cy, minY, maxY);
}

function zoomAt(factor, screenX, screenY) {
  const before = unproject(screenX, screenY);
  const { fitScale } = app.view;
  app.view.scale = clamp(app.view.scale * factor, app.view.minScale ?? fitScale * MIN_ZOOM_FACTOR, fitScale * MAX_ZOOM_FACTOR);
  const after = unproject(screenX, screenY);
  app.view.cx += before[0] - after[0];
  app.view.cy += before[1] - after[1];
  clampView();
  followZoom();
  requestRender();
}

/** Passe le contexte en coordonnées monde (mètres, origine décalée, axe y vers le nord). */
function useWorldTransform() {
  const { cx, cy, scale } = app.view;
  const { width, height, dpr } = app.size;
  const [ox, oy] = app.offset;
  ctx.setTransform(
    dpr * scale,
    0,
    0,
    -dpr * scale,
    dpr * (width / 2 + (ox - cx) * scale),
    dpr * (height / 2 - (oy - cy) * scale),
  );
}

function useScreenTransform() {
  const { dpr } = app.size;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function drawHaloText(text, x, y, { font, color, halo = "rgba(255,255,255,0.92)", width = 3.5 }) {
  ctx.font = font;
  ctx.lineJoin = "round";
  ctx.strokeStyle = halo;
  ctx.lineWidth = width;
  ctx.strokeText(text, x, y);
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
}

function drawIsochrones() {
  if (!app.grid || !app.isochrones.length) return;
  const px = 1 / app.view.scale;
  const [ox, oy] = app.offset;
  const labels = [];
  for (const threshold of [...app.isochrones].sort((a, b) => a - b)) {
    app.grid.contours[threshold] ??= contourSegments(app.grid, threshold);
    const segments = app.grid.contours[threshold];
    if (!segments.length) continue;
    useWorldTransform();
    const path = new Path2D();
    for (const [a, b] of segments) {
      path.moveTo(a[0] - ox, a[1] - oy);
      path.lineTo(b[0] - ox, b[1] - oy);
    }
    ctx.save();
    ctx.clip(app.paths.land, "evenodd");
    ctx.lineCap = "round";
    ctx.strokeStyle = "rgba(255,255,255,0.8)";
    ctx.lineWidth = 4.5 * px;
    ctx.stroke(path);
    ctx.strokeStyle = COLORS.contour;
    ctx.lineWidth = (threshold >= 30 ? 2 : 1.4) * px;
    ctx.stroke(path);
    ctx.restore();

    // Étiquette sur le point le plus au nord de la courbe encore visible, à l'écart des marqueurs
    // et des étiquettes déjà posées.
    const avoid = [app.from, app.to].filter(Boolean).map((place) => project(place.point));
    avoid.push(...labels.map((label) => label.at));
    const candidates = [];
    for (const [a, b] of segments) {
      const world = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const [x, y] = project(world);
      if (x < 60 || x > app.size.width - 60 || y < 24 || y > app.size.height - 24) continue;
      if (avoid.some(([ax, ay]) => Math.abs(x - ax) < 70 && y - ay > -60 && y - ay < 40)) continue;
      candidates.push({ world, at: [x, y] });
    }
    candidates.sort((p, q) => p.at[1] - q.at[1]);
    const best = candidates.find((candidate) => isOnLand(candidate.world));
    if (best) labels.push({ text: t("minutes", {n: threshold}), at: best.at });
  }
  useScreenTransform();
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const { text, at } of labels) {
    drawHaloText(text, at[0], at[1], { font: "700 12px Inter, sans-serif", color: COLORS.contour, width: 5 });
  }
}

function drawStops() {
  const { stations } = app.data;
  if (app.includeBus) {
    ctx.fillStyle = "rgba(60, 60, 60, 0.45)";
    for (const station of stations) {
      if (station.rail) continue;
      const [x, y] = project(station.point);
      ctx.fillRect(x - 1, y - 1, 2, 2);
    }
  }
  const radius = app.view.scale > STOP_LABEL_SCALE ? 3.2 : 2.2;
  for (const station of stations) {
    if (!station.rail) continue;
    const [x, y] = project(station.point);
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fillStyle = "#fff";
    ctx.fill();
    ctx.lineWidth = 1.2;
    ctx.strokeStyle = "#333";
    ctx.stroke();
  }
  if (app.view.scale > STOP_LABEL_SCALE) {
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    for (const station of stations) {
      if (!station.rail) continue;
      const [x, y] = project(station.point);
      if (x < -50 || y < -20 || x > app.size.width + 50 || y > app.size.height + 20) continue;
      drawHaloText(station.name, x + 6, y, { font: "500 11px Inter, sans-serif", color: "#333" });
    }
  }
}

function drawCommuneNames() {
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const font = `600 ${app.view.scale > app.view.fitScale * 2 ? 13 : 10.5}px Inter, sans-serif`;
  const arrondissements = app.data.arrondissements ?? [];
  // Une commune découpée en arrondissements (Marseille) laisse la place aux noms de ses arrondissements.
  const communes = app.data.boroughs.filter((commune) => !arrondissements.some((a) => a.name.startsWith(`${commune.name} `)));
  // Sur la carte du pays, les cent communes se chevauchent : un nom qui touche un nom déjà posé est omis.
  ctx.font = font;
  const placed = [];
  for (const commune of [...communes, ...arrondissements]) {
    const [x, y] = project(commune.label);
    if (x < 0 || y < 0 || x > app.size.width || y > app.size.height) continue;
    const text = (commune.short ?? commune.name).toUpperCase();
    const half = ctx.measureText(text).width / 2 + 4;
    const box = [x - half, y - 9, x + half, y + 9];
    if (placed.some((other) => box[0] < other[2] && box[2] > other[0] && box[1] < other[3] && box[3] > other[1])) continue;
    placed.push(box);
    drawHaloText(text, x, y, { font, color: "rgba(40, 40, 40, 0.55)", halo: "rgba(255,255,255,0.6)" });
  }
}

function drawMarker(point, color, label) {
  const [x, y] = project(point);
  ctx.beginPath();
  ctx.arc(x, y, 15, 0, Math.PI * 2);
  ctx.fillStyle = `${color}2e`;
  ctx.fill();
  ctx.beginPath();
  ctx.arc(x, y, 8, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = "#fff";
  ctx.stroke();
  if (!label) return;
  ctx.font = "700 12px Inter, sans-serif";
  const width = ctx.measureText(label).width + 16;
  const left = clamp(x - width / 2, 6, app.size.width - width - 6);
  const top = y - 42;
  ctx.beginPath();
  ctx.roundRect(left, top, width, 22, 7);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.fillStyle = contrastText(color);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, left + width / 2, top + 11.5);
}

/** Itinéraire vers l'arrivée : trajets à la couleur de la ligne (d'arrêt en arrêt), marche en pointillé. */
function drawItinerary() {
  if (!app.to || !app.itinerary) return;
  const { graph } = app.model;
  const chain = app.itinerary.chain;
  const at = (state) => project(app.data.stations[graph.station[state]].point);
  const legs = [];
  if (!chain.length) {
    legs.push({ walk: true, points: [project(app.from.point), project(app.to.point)] });
  } else {
    legs.push({ walk: true, points: [project(app.from.point), at(chain[0])] });
    for (let i = 1; i < chain.length; i += 1) {
      const [a, b] = [chain[i - 1], chain[i]];
      if (graph.station[a] === graph.station[b]) continue;
      const ride = graph.route[a] === graph.route[b];
      const last = legs.at(-1);
      if (ride && !last.walk && last.route === graph.route[a]) last.points.push(at(b));
      else legs.push(ride ? { route: graph.route[a], points: [at(a), at(b)] } : { walk: true, points: [at(a), at(b)] });
    }
    legs.push({ walk: true, points: [at(chain.at(-1)), project(app.to.point)] });
  }
  const stroke = (points, color, width, dash = []) => {
    ctx.beginPath();
    points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.setLineDash(dash);
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke();
  };
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const leg of legs) stroke(leg.points, "rgba(255, 255, 255, 0.95)", leg.walk ? 5 : 8);
  for (const leg of legs) {
    if (leg.walk) stroke(leg.points, "#111111", 2.5, [1, 6]);
    else stroke(leg.points, app.data.routeInfo[leg.route]?.color ?? "#111111", 5);
  }
  ctx.setLineDash([]);
}

function render() {
  app.frameRequested = false;
  if (!app.data) return;
  const { width, height, dpr } = app.size;
  const px = 1 / app.view.scale;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  // Villes côtières : le fond est la mer, et les terres voisines sont dessinées par-dessus.
  const sea = app.data.meta.sea;
  ctx.fillStyle = sea ? COLORS.water : COLORS.background;
  ctx.fillRect(0, 0, width, height);

  useWorldTransform();
  if (sea) {
    ctx.fillStyle = COLORS.background;
    ctx.fill(app.paths.context);
  }
  ctx.fillStyle = COLORS.land;
  ctx.fill(app.paths.land, "evenodd");

  if (app.grid) {
    const [minX, minY, maxX, maxY] = app.data.meta.bounds;
    const [ox, oy] = app.offset;
    ctx.save();
    ctx.clip(app.paths.land, "evenodd");
    ctx.globalAlpha = HEAT_ALPHA;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    // L'image a sa ligne 0 au sud : avec l'axe y inversé, elle se dessine dans le bon sens.
    ctx.drawImage(app.heatCanvas, minX - ox, minY - oy, maxX - minX, maxY - minY);
    ctx.restore();
  }

  ctx.fillStyle = COLORS.park;
  for (const park of app.paths.parks) ctx.fill(park, "evenodd");
  ctx.fillStyle = COLORS.water;
  for (const water of app.paths.water) ctx.fill(water, "evenodd");
  ctx.strokeStyle = COLORS.communeLine;
  ctx.lineWidth = 1.1 * px;
  ctx.stroke(app.paths.communeLines);

  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const route of app.paths.routes) {
    ctx.strokeStyle = route.color;
    ctx.lineWidth = 3 * px;
    ctx.stroke(route.path);
  }

  drawIsochrones();
  useScreenTransform();
  drawCommuneNames();
  drawStops();
  drawItinerary();
  if (app.to) {
    const minutes = app.itinerary ? formatMinutes(app.itinerary.minutes) : null;
    drawMarker(app.to.point, COLORS.to, app.heatFrom === "to" ? `${t("arrival")} · ${minutes}` : minutes);
  }
  if (app.from) drawMarker(app.from.point, COLORS.from, t("departure"));
}

function requestRender() {
  if (app.frameRequested) return;
  app.frameRequested = true;
  requestAnimationFrame(render);
}

function resize() {
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const first = !app.size.width;
  const ratio = app.size.width ? rect.width / app.size.width : 1;
  app.size = { width: rect.width, height: rect.height, dpr };
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  if (!app.data) return;
  if (first) {
    fitView();
  } else {
    app.view.scale *= ratio;
    app.view.fitScale *= ratio;
    if (app.view.minScale) app.view.minScale *= ratio;
  }
  requestRender();
}

// --- État, panneau et URL -------------------------------------------------------

function nearestStopName(point) {
  return core.nearestStopName(app.data, point, RAIL_NAME_RADIUS);
}

function describePlace(point) {
  const stop = nearestStopName(point);
  const commune = communeAt(point);
  return commune && commune !== CITY.name ? t("near_commune", {name: stop, commune}) : t("near", {name: stop});
}

function heatSource() {
  return app.heatFrom === "to" && app.to ? app.to : app.from;
}

function recompute({ fast = false } = {}) {
  if (!app.from) return;
  app.solution = solveFrom(app.from.point);
  // Carte partant de l'arrivée : tant que l'arrivée et le réseau ne changent pas (glisser du départ), la grille reste.
  const key = heatSource() === app.from ? null : `${app.to.point}|${app.includeBus}`;
  if (!key || key !== app.heatKey || !app.grid) {
    app.heatSolution = key ? solveFrom(app.to.point) : app.solution;
    app.grid = computeGrid(app.heatSolution);
    paintHeat(app.grid, { fast });
  } else if (!fast) {
    paintHeat(app.grid);
  }
  app.heatKey = key;
  updatePanel();
  requestRender();
}

function setFrom(point, label = null, { quiet = false, fast = false } = {}) {
  if (!isOnLand(point)) return false;
  app.from = { point, label: label || describePlace(point) };
  recompute({ fast });
  if (!quiet) syncUrl();
  return true;
}

function setTo(point, label = null, { quiet = false, fast = false } = {}) {
  if (!isOnLand(point)) return false;
  app.to = { point, label: label || describePlace(point) };
  if (app.heatFrom === "to") {
    recompute({ fast });
  } else {
    updatePanel();
    requestRender();
  }
  if (!quiet) syncUrl();
  return true;
}

function removeTo() {
  app.to = null;
  setHeatFrom("from");
  syncUrl();
}

function setHeatFrom(source) {
  app.heatFrom = source === "to" && app.to ? "to" : "from";
  for (const button of $("heatFrom").querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String(button.dataset.source === app.heatFrom));
  }
  recompute();
}

function updatePanel() {
  $("tripFrom").textContent = app.from?.label ?? t("empty");
  const result = $("tripResult");
  if (!app.to || !app.solution) {
    app.itinerary = null;
    result.hidden = true;
    $("tripHint").hidden = false;
  } else {
    const itinerary = buildItinerary(app.solution, app.to.point);
    app.itinerary = itinerary;
    result.hidden = false;
    $("tripHint").hidden = true;
    $("tripTo").textContent = app.to.label;
    $("tripDuration").textContent = formatMinutes(itinerary.minutes);
    $("tripSteps").replaceChildren(
      ...itinerary.steps
        .filter((step) => step.kind === "ride" || step.minutes >= 0.5)
        .map((step) => {
          const item = document.createElement("li");
          const badge = document.createElement("span");
          badge.className = "badge";
          if (step.kind === "ride") {
            const info = app.data.routeInfo[step.route];
            badge.textContent = info.name;
            badge.style.background = info.color;
            badge.style.color = contrastText(info.color);
            badge.title = info.longName || routeLabel(step.route);
          } else {
            badge.classList.add("walk");
            badge.textContent = t("walk");
          }
          const text = document.createElement("span");
          text.textContent = step.kind === "ride" ? t("wait", {text: step.text, minutes: Math.round(step.wait)}) : step.text;
          const minutes = document.createElement("span");
          minutes.className = "minutes";
          minutes.textContent = formatMinutes(step.minutes);
          item.append(badge, text, minutes);
          return item;
        }),
    );
  }

  if (app.heatSolution) {
    const source = heatSource();
    const tram = app.data.stations.map((station, index) => ({ station, index })).filter(({ station }) => station.rail);
    const reachable = tram.filter(({ station, index }) => {
      const byFoot = walkMinutes(hypot(source.point, station.point));
      return Math.min(byFoot, app.heatSolution.stationTime[index]) <= REACH_MINUTES;
    }).length;
    const percent = tram.length ? Math.round((reachable / tram.length) * 100) : 0;
    const where = t(source === app.from ? "reach_from" : "reach_to");
    $("reach").textContent = t("reach", {percent, stations: CITY.railStations, minutes: REACH_MINUTES, where,
      modes: app.includeBus ? `${CITY.railNoun} + ${CITY.busNoun}` : CITY.railNoun});
  }
}

// Texte noir ou blanc selon le contraste WCAG (luminance relative), comme build_pages.py.
function contrastText(hex) {
  const rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const linear = rgb.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  const luminance = linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
  const onDark = (luminance + 0.05) / (0.0056 + 0.05);
  const onLight = 1.05 / (luminance + 0.05);
  return onDark >= onLight ? "#111" : "#fff";
}

function updateLegend() {
  const { gradient, ticks } = core.legend(app.maxMinutes, LAND_RGB, HEAT_ALPHA);
  $("legendBar").style.background = gradient;
  $("legendTicks").replaceChildren(...ticks.map(({ minutes, at }, i) => {
    const tick = document.createElement("span");
    tick.textContent = i === ticks.length - 1 ? t("minutes", {n: minutes}) : String(minutes);
    tick.style.left = `${at * 100}%`;
    return tick;
  }));
  $("maxValue").textContent = t("minutes", {n: app.maxMinutes});
}

function formatPair(point) {
  const { lat, lon } = toLatLon(point);
  return `${lat.toFixed(4)},${lon.toFixed(4)}`;
}

function parsePair(value) {
  const match = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(value || "");
  return match ? toWorld(Number(match[1]), Number(match[2])) : null;
}

function syncUrl() {
  const params = new URLSearchParams();
  if (app.from) params.set("from", formatPair(app.from.point));
  if (app.to) params.set("to", formatPair(app.to.point));
  if (app.to && app.heatFrom === "to") params.set("carte", "arrivee");
  if (!app.includeBus) params.set("bus", "0");
  if (app.maxMinutes !== DEFAULT_MAX) params.set("max", String(app.maxMinutes));
  // Isochrones choisies à la main : le lien les garde. Sinon, elles suivent le zoom.
  if (!app.autoIsochrones) params.set("iso", [...app.isochrones].sort((a, b) => a - b).join(",") || "0");
  const query = params.toString().replaceAll("%2C", ",");
  history.replaceState(null, "", query ? `?${query}` : location.pathname);
  for (const link of document.querySelectorAll("a[data-language], a[data-keep-state]")) link.search = location.search;
}

function restoreFromUrl() {
  const params = new URLSearchParams(location.search);
  app.includeBus = params.get("bus") !== "0";
  $("busToggle").checked = app.includeBus;
  const max = Number(params.get("max"));
  if (params.has("iso")) app.autoIsochrones = false;
  if (max >= 20 && max <= SCALE_MAX && max % 5 === 0) app.maxMinutes = max;
  $("maxRange").max = String(SCALE_MAX);
  $("maxRange").value = String(app.maxMinutes);
  if (params.has("iso")) {
    app.isochrones = [...new Set(params.get("iso").split(",").map(Number))].filter((value) => ISOCHRONE_OPTIONS.includes(value));
  }
  for (const input of $("isoToggles").querySelectorAll("input")) input.checked = app.isochrones.includes(Number(input.value));
  updateLegend();

  const from = parsePair(params.get("from"));
  if (!from || !setFrom(from, null, { quiet: true })) {
    setFrom(toWorld(DEFAULT_FROM.lat, DEFAULT_FROM.lon), DEFAULT_FROM.label, { quiet: true });
  }
  const to = parsePair(params.get("to"));
  if (to && setTo(to, null, { quiet: true }) && params.get("carte") === "arrivee") setHeatFrom("to");
}

function toast(message) {
  const element = $("toast");
  element.textContent = message;
  element.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    element.hidden = true;
  }, 2200);
}

// --- Interactions sur la carte ----------------------------------------------

function eventPoint(event) {
  const rect = canvas.getBoundingClientRect();
  return [event.clientX - rect.left, event.clientY - rect.top];
}

function pointerKind(event) {
  return event.pointerType === "mouse" ? "mouse" : "touch";
}

function markerAt(screen, kind = "mouse") {
  for (const key of ["to", "from"]) {
    if (app[key] && hypot(screen, project(app[key].point)) <= MARKER_HIT_RADIUS[kind]) return key;
  }
  return null;
}

canvas.addEventListener("pointerdown", (event) => {
  const screen = eventPoint(event);
  app.pointers.set(event.pointerId, screen);
  canvas.setPointerCapture(event.pointerId);
  if (app.pointers.size === 2) {
    const [a, b] = [...app.pointers.values()];
    app.drag = { kind: "pinch", distance: hypot(a, b) };
    return;
  }
  hideHover();
  const pointer = pointerKind(event);
  const marker = markerAt(screen, pointer);
  app.drag = marker
    ? { kind: "marker", marker, start: screen }
    : { kind: "pan", start: screen, last: screen, moved: false, slop: CLICK_SLOP[pointer] };
  // Saisir un marqueur recentre la heatmap sur lui, comme sur la version parisienne.
  if (marker && marker !== app.heatFrom) setHeatFrom(marker);
});

canvas.addEventListener("pointermove", (event) => {
  const screen = eventPoint(event);
  if (app.pointers.has(event.pointerId)) app.pointers.set(event.pointerId, screen);
  const drag = app.drag;

  if (!drag) {
    const marker = markerAt(screen);
    canvas.classList.toggle("over-marker", Boolean(marker));
    if (event.pointerType === "mouse" && !marker) showHover(screen);
    else hideHover();
    return;
  }
  if (drag.kind === "pinch" && app.pointers.size === 2) {
    const [a, b] = [...app.pointers.values()];
    const distance = hypot(a, b);
    zoomAt(distance / drag.distance, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
    drag.distance = distance;
  } else if (drag.kind === "marker") {
    // Un calcul par image au plus : les événements du pointeur arrivent plus vite que l'écran ne se redessine.
    drag.pending = unproject(...screen);
    if (!drag.frame) {
      drag.frame = requestAnimationFrame(() => {
        drag.frame = 0;
        if (app.drag !== drag) return;
        if (drag.marker === "from") setFrom(drag.pending, null, { quiet: true, fast: true });
        else setTo(drag.pending, null, { quiet: true, fast: true });
      });
    }
  } else if (drag.kind === "pan") {
    if (!drag.moved && hypot(screen, drag.start) < drag.slop) return;
    drag.moved = true;
    canvas.classList.add("panning");
    app.view.cx -= (screen[0] - drag.last[0]) / app.view.scale;
    app.view.cy += (screen[1] - drag.last[1]) / app.view.scale;
    clampView();
    drag.last = screen;
    requestRender();
  }
});

function endPointer(event) {
  app.pointers.delete(event.pointerId);
  const drag = app.drag;
  if (!drag) return;
  if (drag.kind === "pinch") {
    if (!app.pointers.size) app.drag = null;
    return;
  }
  app.drag = null;
  if (drag.frame) cancelAnimationFrame(drag.frame);
  canvas.classList.remove("panning");
  if (event.type === "pointercancel") {
    if (drag.kind === "marker") {
      recompute();
      syncUrl();
    }
    return;
  }
  if (drag.kind === "pan" && !drag.moved) {
    if (!setTo(unproject(...eventPoint(event)))) toast(t(`point_outside_${CITY.areaKey}`));
  } else if (drag.kind === "marker") {
    recompute();
    syncUrl();
  }
}

canvas.addEventListener("dblclick", (event) => {
  if (markerAt(eventPoint(event)) === "to") removeTo();
});

canvas.addEventListener("pointerup", endPointer);
canvas.addEventListener("pointercancel", endPointer);
canvas.addEventListener("pointerleave", hideHover);

// Temps lu au survol (souris) : la durée vers le point visé, depuis le point d'où part la carte des temps.
const hoverTip = $("hoverTime");
let hoverFrame = 0;
function showHover(screen) {
  app.hover = screen;
  if (hoverFrame) return;
  hoverFrame = requestAnimationFrame(() => {
    hoverFrame = 0;
    if (!app.hover || !app.heatSolution) return;
    const world = unproject(...app.hover);
    if (!isOnLand(world)) {
      hoverTip.hidden = true;
      return;
    }
    hoverTip.textContent = formatMinutes(travelTo(app.heatSolution, world).minutes);
    hoverTip.style.left = `${app.hover[0]}px`;
    hoverTip.style.top = `${app.hover[1]}px`;
    hoverTip.hidden = false;
  });
}

function hideHover() {
  app.hover = null;
  hoverTip.hidden = true;
}
canvas.addEventListener(
  "wheel",
  (event) => {
    event.preventDefault();
    const [x, y] = eventPoint(event);
    zoomAt(Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.0018)), x, y);
  },
  { passive: false },
);

// --- Commandes ----------------------------------------------------------------

// Changer de ville : le nom de la ville dans le titre ouvre un panneau avec recherche.
const cityPanel = $("cityPanel");
const cityTrigger = $("cityTrigger");
const citySearch = $("citySearch");
const cityItems = cityPanel ? [...cityPanel.querySelectorAll(".city-item")] : [];

function setCityPanel(open) {
  cityPanel.hidden = !open;
  cityTrigger.setAttribute("aria-expanded", String(open));
  if (open) {
    citySearch.value = "";
    filterCities();
    citySearch.focus();
  } else if (cityPanel.contains(document.activeElement)) {
    cityTrigger.focus();
  }
}

function filterCities() {
  // Recherche sur le début des mots : « s » donne Saint-Étienne et Strasbourg, « et » Saint-Étienne.
  const query = normalize(citySearch.value);
  for (const item of cityItems) item.hidden = !normalize(item.dataset.name).split(" ").some((word) => word.startsWith(query));
}

if (cityPanel) {
  cityTrigger.addEventListener("click", (event) => {
    event.stopPropagation();
    setCityPanel(cityPanel.hidden);
  });
  $("cityClose").addEventListener("click", () => setCityPanel(false));
  citySearch.addEventListener("input", filterCities);
  citySearch.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    const first = cityItems.find((item) => !item.hidden);
    if (first) location.href = first.href;
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !cityPanel.hidden) {
      setCityPanel(false);
      cityTrigger.focus();
    }
  });
  document.addEventListener("click", (event) => {
    if (!cityPanel.hidden && !cityPanel.contains(event.target)) setCityPanel(false);
  });
}

$("zoomIn").addEventListener("click", () => zoomAt(1.4, app.size.width / 2, app.size.height / 2));
$("zoomOut").addEventListener("click", () => zoomAt(1 / 1.4, app.size.width / 2, app.size.height / 2));
$("recenter").addEventListener("click", () => {
  fitView();
  requestRender();
});
// L'iPhone ne sait pas passer un élément de page en plein écran : on masque le bouton.
$("fullscreen").hidden = !document.fullscreenEnabled;
$("fullscreen").addEventListener("click", () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else stage.requestFullscreen?.();
});

$("busToggle").addEventListener("change", (event) => {
  app.includeBus = event.target.checked;
  recompute();
  syncUrl();
});

$("isoToggles").addEventListener("change", () => {
  app.autoIsochrones = false;
  app.isochrones = [...$("isoToggles").querySelectorAll("input:checked")].map((input) => Number(input.value));
  requestRender();
  syncUrl();
});

$("maxRange").addEventListener("input", (event) => {
  app.maxMinutes = Number(event.target.value);
  updateLegend();
  if (app.grid) paintHeat(app.grid);
  requestRender();
  syncUrl();
});

$("swap").addEventListener("click", () => {
  if (!app.to) {
    toast(t("place_arrival"));
    return;
  }
  [app.from, app.to] = [app.to, app.from];
  setHeatFrom("from");
  syncUrl();
});

$("removeTo").addEventListener("click", removeTo);
$("heatFrom").addEventListener("click", (event) => {
  const source = event.target.closest("button")?.dataset.source;
  if (source && source !== app.heatFrom) {
    setHeatFrom(source);
    syncUrl();
  }
});

$("locate").addEventListener("click", () => {
  if (!navigator.geolocation) {
    toast(t("geolocation_unavailable"));
    return;
  }
  navigator.geolocation.getCurrentPosition(
    ({ coords }) => {
      if (!setFrom(toWorld(coords.latitude, coords.longitude), t("my_position"))) toast(t(`position_outside_${CITY.areaKey}`));
    },
    (error) =>
      toast(
        error.code === error.PERMISSION_DENIED
          ? t("position_denied")
          : t("position_error"),
      ),
    // Sans délai maximal, certains navigateurs intégrés (X, Reddit…) n'appellent jamais aucun des deux rappels.
    { timeout: 10000, maximumAge: 60000 },
  );
});

$("share").addEventListener("click", async () => {
  const url = location.href;
  if (navigator.share) {
    try {
      await navigator.share({ title: document.title, url });
      return;
    } catch {
      /* partage annulé : on retombe sur la copie */
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    toast(t("link_copied"));
  } catch {
    toast(url);
  }
});

// --- Recherche d'adresse (Geoportail Luxembourg) ----------------------------

const searchInput = $("searchInput");
const searchResults = $("searchResults");
let searchTimer = null;
let searchController = null;
let searchSeq = 0; // chaque saisie ou validation périme les réponses précédentes

/** Arrêts de tram dont le nom contient tous les mots tapés. */
function searchStops(query) {
  const words = normalize(query).split(" ");
  return app.data.stations
    .filter((station) => station.rail && words.every((word) => normalize(station.name).includes(word)))
    .slice(0, 3)
    .map((station) => ({
      label: station.name,
      context: t("station_context", {lines: station.routes
        .filter((id) => app.data.routeInfo[id]?.rail)
        .map((id) => routeLabel(id))
        .join(", ")}),
      point: station.point,
    }));
}

async function searchAddress(query) {
  const stops = searchStops(query);
  searchController?.abort();
  searchController = new AbortController();
  const params = new URLSearchParams({ query, limit: "6" });
  let payload = { features: [] };
  try {
    const response = await fetch(`${GEOCODER_URL}?${params}`, { signal: searchController.signal, referrerPolicy: "no-referrer", credentials: "omit" });
    payload = await response.json();
  } catch (error) {
    if (error.name === "AbortError" || !stops.length) throw error;
  }
  const addresses = (Array.isArray(payload?.features) ? payload.features : [])
    .map((feature) => {
      const coordinates = featureCentre(feature);
      if (!coordinates) return null;
      const [lon, lat] = coordinates;
      // geoportail.lu mêle des noms de couches anglais et français (« nom_de_rue », « Commune »).
      const aliases = { Adresse: "address", nom_de_rue: "street", Rue: "street", Commune: "locality", commune: "locality", localite: "locality", "Localité": "locality" };
      const name = feature.properties?.layer_name || "";
      const layer = Object.hasOwn(aliases, name) ? aliases[name] : name;
      const known = ["address", "street", "locality", "lieu_dit"].includes(layer);
      return { label: feature.properties?.label || "", context: known ? t(`layer_${layer}`) : layer, point: toWorld(lat, lon) };
    })
    .filter((result) => result && isOnLand(result.point));
  return [...stops, ...addresses].slice(0, 7);
}

const searchStatus = $("searchStatus");

function showResults(results) {
  searchStatus.textContent = results.length ? "" : t("no_results");
  searchResults.replaceChildren(
    ...results.map((result) => {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = result.label;
      const context = document.createElement("small");
      context.textContent = result.context;
      button.append(context);
      button.addEventListener("click", () => chooseResult(result));
      item.append(button);
      return item;
    }),
  );
  searchResults.hidden = !results.length;
}

function chooseResult(result) {
  searchResults.hidden = true;
  searchInput.value = result.label;
  setFrom(result.point, result.label);
  const [sx, sy] = project(result.point);
  if (sx < 0 || sy < 0 || sx > app.size.width || sy > app.size.height) {
    [app.view.cx, app.view.cy] = result.point;
    requestRender();
  }
}

searchInput.addEventListener("input", () => {
  clearTimeout(searchTimer);
  const seq = ++searchSeq;
  const query = searchInput.value.trim();
  if (query.length < 3) {
    searchController?.abort();
    searchResults.hidden = true;
    searchStatus.textContent = "";
    return;
  }
  searchTimer = setTimeout(async () => {
    searchStatus.textContent = t("searching");
    try {
      const results = await searchAddress(query);
      if (seq === searchSeq) showResults(results);
    } catch (error) {
      if (error.name !== "AbortError" && seq === searchSeq) {
        searchResults.hidden = true;
        searchStatus.textContent = t("search_error");
      }
    }
  }, 250);
});

$("searchForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  clearTimeout(searchTimer);
  const seq = ++searchSeq;
  const query = searchInput.value.trim();
  if (query.length < 3) return;
  try {
    const results = await searchAddress(query);
    if (seq !== searchSeq) return;
    if (results.length) chooseResult(results[0]);
    else toast(t(`address_outside_${CITY.areaKey}`));
  } catch (error) {
    if (error.name !== "AbortError") toast(t("search_error"));
  }
});

document.addEventListener("click", (event) => {
  if (!$("searchForm").contains(event.target)) searchResults.hidden = true;
});

// --- Démarrage ----------------------------------------------------------------

async function init() {
  resize();
  const response = await fetch(DATA_URL);
  app.data = decode(await response.json());
  app.offset = [app.data.meta.bounds[0], app.data.meta.bounds[1]];
  app.model = createModel(app.data);
  app.graph = app.model.graph;
  app.paths = buildPaths(app.data);
  app.size.width = 0;
  resize();
  restoreFromUrl();
  new ResizeObserver(resize).observe(canvas);
  for (const control of document.querySelectorAll("[data-needs-data]")) control.disabled = false;
  $("mapCard").setAttribute("aria-busy", "false");
}

// Clavier : les flèches déplacent la carte, Entrée pose l'arrivée au centre, Maj + Entrée le départ.
canvas.addEventListener("keydown", (event) => {
  if (!app.data) return;
  const step = 40 / app.view.scale;
  const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
  if (moves[event.key]) {
    app.view.cx += moves[event.key][0];
    app.view.cy += moves[event.key][1];
    clampView();
    requestRender();
  } else if (event.key === "Enter") {
    const center = unproject(app.size.width / 2, app.size.height / 2);
    const placed = event.shiftKey ? setFrom(center) : setTo(center);
    if (!placed) toast(t(`point_outside_${CITY.areaKey}`));
  } else {
    return;
  }
  event.preventDefault();
});

init().catch((error) => {
  console.error(error);
  $("tripFrom").textContent = t("load_error");
  $("tripHint").textContent = t("load_retry");
});
