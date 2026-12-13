import * as THREE from "./vendor/three-0.186.1/three.module.js";
import { OrbitControls } from "./vendor/three-0.186.1/addons/OrbitControls.js";
import { decode } from "./data-format.mjs";
import { createModel, hypot } from "./solver.mjs";
import * as core from "./map-core.mjs";
import * as search from "./search.mjs";
import { Strokes, strokeList, decodeTerrain, paintBase, baseTexture, timeTexture, fillTimeTexture, groundMesh } from "./wow-gl.mjs";

// Essai « graphique de marche en relief » : la carte reste à plat, la hauteur est le temps. Chaque meilleur trajet
// depuis le départ est un fil qui monte d'une hauteur fixe par minute : couché quand on roule vite, droit quand on
// attend. Les durées, la grille, les isochrones et l'itinéraire viennent de solver.mjs et map-core.mjs, comme en 2D.

const I18N = JSON.parse(document.getElementById("i18n").textContent);
function t(key, vars = {}) {
  const text = I18N.messages[key] ?? I18N.fallback[key] ?? key;
  return text.replace(/\{(\w+)\}/g, (_, name) => String(vars[name] ?? `{${name}}`));
}
const CITY = JSON.parse(document.getElementById("city-config").textContent);
const dataUrl = (name, version) => new URL(`./data/${name}.json?v=${version}`, import.meta.url);
const $ = (id) => document.getElementById(id);

const DEFAULT_BUDGET = 45;
const MOBILE = matchMedia("(pointer: coarse)").matches || Math.min(screen.width, screen.height) < 700;
const CALM = matchMedia("(prefers-reduced-motion: reduce)").matches;
const VIEW_HEIGHT = 100000; // mètres vus en hauteur au zoom 1
const CAMERA_DISTANCE = 250000;
const RELIEF_ANGLE = 0.9; // radians depuis la verticale : la vue en relief
const CLICK_SLOP = { mouse: 5, touch: 12 };

// Encre, papier, un seul rouge (vous et votre trajet), un ocre (l'attente), un bleu (l'eau).
const HEX = { ink: "#1b1f2a", accent: "#d4412a", ochre: "#b87a1d", water: "#5f93ab", paper: "#f6f2e9", rail: "#3a3f4c", outside: "#ebe7dd" };
const INK = 0, ACCENT = 1, OCHRE = 2, WATER = 3, PAPER = 4, RAIL = 5;
const PALETTE = ["ink", "accent", "ochre", "water", "paper", "rail", "ink", "ink"].map((name) => new THREE.Color(HEX[name]));
const LOOK = {
  country: { paper: [246, 242, 233], shadow: [92, 102, 128], highlight: [255, 254, 250], exaggeration: 2.6, span: 1, shadowGain: 1.25, highlightGain: 0.9, water: "#a9c6d3", waterEdge: "#7ea7ba", park: "rgba(118, 150, 96, 0.16)" },
  city: { paper: [246, 242, 233], shadow: [92, 102, 128], highlight: [255, 254, 250], exaggeration: 1.5, span: 2, shadowGain: 1.0, highlightGain: 0.7, water: "#a9c6d3", waterEdge: "#7ea7ba", park: "rgba(118, 150, 96, 0.2)" },
};
// Villes nommées d'abord quand on voit tout le pays ; les autres communes suivent en se rapprochant.
const TOWNS = ["Luxembourg", "Esch-sur-Alzette", "Ettelbruck", "Wiltz", "Echternach", "Clervaux", "Grevenmacher", "Differdange", "Dudelange", "Diekirch", "Remich", "Mersch", "Troisvierges", "Vianden", "Redange-sur-Attert", "Pétange", "Junglinster", "Mondorf-les-Bains", "Steinfort", "Bettembourg", "Larochette", "Mamer"];

const canvas = $("scene");
const stage = $("stage");
const labelLayer = $("labels");

const app = {
  data: null,
  model: null,
  from: null,
  to: null,
  includeBus: true,
  budget: DEFAULT_BUDGET,
  shown: 0, // budget dessiné, animé vers `budget`
  pose: "to",
  relief: true,
  solution: null,
  grid: null,
  itinerary: null,
  legs: [],
  places: [],
  isoAnchors: new Map(),
  hover: null,
  ready: false,
};

// --- Textes ---------------------------------------------------------------------------

function formatMinutes(minutes) {
  if (!Number.isFinite(minutes)) return t("empty");
  if (minutes < 1) return t("under_minute");
  if (minutes < 60) return t("minutes", { n: Math.round(minutes) });
  const hours = Math.floor(minutes / 60);
  return t("hours", { hours, minutes: String(Math.round(minutes - hours * 60)).padStart(2, "0") });
}

let toastTimer = null;
function toast(message) {
  const element = $("toast");
  element.textContent = message;
  element.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (element.hidden = true), 3200);
}

function fail(message) {
  $("fallbackText").textContent = message;
  $("fallback").hidden = false;
  canvas.hidden = true;
  labelLayer.hidden = true;
}

function describePlace(point) {
  const stop = core.nearestStopName(app.data, point, 400);
  const commune = core.communeAt(app.data, point);
  return commune && commune !== CITY.name ? t("near_commune", { name: stop, commune }) : t("near", { name: stop });
}

function routeLabel(routeId) {
  const info = app.data.routeInfo[routeId];
  return info ? `${t(`mode_${info.mode}`)} ${info.name}` : "";
}

// --- Scène ------------------------------------------------------------------------------

let renderer = null;
let controls = null;
let origin = [0, 0];
const scene = new THREE.Scene();
const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 1000, 700000);
const shared = {
  viewport: { value: new THREE.Vector2(1, 1) },
  pixelRatio: { value: 1 },
  budget: { value: 0 },
  time: { value: null },
  timeBounds: { value: new THREE.Vector4() },
};
// Les fils : y en minutes, mis à l'échelle (mètres par minute) par le groupe.
const threads = new THREE.Group();
const flat = new THREE.Group();
scene.add(flat, threads);
const strokes = {
  rivers: new Strokes(PALETTE, shared, { order: 2, clip: false }),
  rails: new Strokes(PALETTE, shared, { order: 3, clip: false }),
  treeShadow: new Strokes(PALETTE, shared, { order: 4, flatten: 1, opacity: 0.4 }),
  tripShadow: new Strokes(PALETTE, shared, { order: 5, flatten: 1, opacity: 0.55, clip: false }),
  tree: new Strokes(PALETTE, shared, { order: 6, fade: 4 }),
  pole: new Strokes(PALETTE, shared, { order: 7 }),
  trip: new Strokes(PALETTE, shared, { order: 8, clip: false }),
  probe: new Strokes(PALETTE, shared, { order: 9, clip: false }),
};
flat.add(strokes.rivers, strokes.rails);
threads.add(strokes.treeShadow, strokes.tripShadow, strokes.tree, strokes.pole, strokes.trip, strokes.probe);

const scenePoint = (point, minutes = 0) => [point[0] - origin[0], minutes, -(point[1] - origin[1])];
const toWorld = (lat, lon) => core.toWorld(app.data.meta, lat, lon);

function viewHeight() {
  return VIEW_HEIGHT / camera.zoom;
}

/** Mètres de hauteur par minute : suit le zoom pour que le graphique tienne dans la vue, de la ville au pays. */
function metersPerMinute() {
  return core.clamp(160 * (viewHeight() / 52000) ** 0.55, 45, 240);
}

let renderQueued = false;
function requestRender() {
  if (renderQueued || !renderer) return;
  renderQueued = true;
  requestAnimationFrame(renderFrame);
}

function renderFrame(now) {
  renderQueued = false;
  if (stepAnimations(now)) requestRender();
  controls.update();
  threads.scale.y = metersPerMinute();
  shared.budget.value = app.shown;
  renderer.render(scene, camera);
  placeLabels();
}

function resize() {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const ratio = Math.min(devicePixelRatio || 1, 2);
  renderer.setPixelRatio(ratio);
  renderer.setSize(width, height, false);
  shared.viewport.value.set(width * ratio, height * ratio);
  // Sur un petit écran la carte est plus petite : les traits s'affinent avec elle.
  shared.pixelRatio.value = ratio * core.clamp(width / 900, 0.72, 1);
  const half = VIEW_HEIGHT / 2;
  camera.top = half;
  camera.bottom = -half;
  camera.right = (half * width) / height;
  camera.left = -camera.right;
  camera.updateProjectionMatrix();
  requestRender();
}

/** Point du sol sous un point de l'écran (coordonnées du monde), ou null. */
const raycaster = new THREE.Raycaster();
const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
function groundAt(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, 1 - ((clientY - rect.top) / rect.height) * 2);
  raycaster.setFromCamera(ndc, camera);
  const hit = raycaster.ray.intersectPlane(groundPlane, new THREE.Vector3());
  return hit ? [hit.x + origin[0], -hit.z + origin[1]] : null;
}

const projected = new THREE.Vector3();
/** Position à l'écran d'un point du monde à une hauteur en minutes. */
function screenOf(point, minutes = 0) {
  projected.set(point[0] - origin[0], minutes * threads.scale.y, -(point[1] - origin[1])).project(camera);
  return [((projected.x + 1) / 2) * canvas.clientWidth, ((1 - projected.y) / 2) * canvas.clientHeight];
}

// --- Caméra : angle animé (plan ou relief) ------------------------------------------------

const spherical = new THREE.Spherical();
const offset = new THREE.Vector3();
function cameraAngles() {
  offset.copy(camera.position).sub(controls.target);
  spherical.setFromVector3(offset);
  return { phi: spherical.phi, theta: spherical.theta };
}

function setCameraAngles(phi, theta) {
  spherical.set(CAMERA_DISTANCE, Math.max(0.0005, phi), theta);
  offset.setFromSpherical(spherical);
  camera.position.copy(controls.target).add(offset);
  camera.lookAt(controls.target);
}

const animations = new Map();
const ease = (x) => 1 - (1 - x) ** 3;
/** Anime une valeur de 0 à 1 (une animation par nom ; la nouvelle remplace l'ancienne). */
function animate(name, duration, step) {
  if (CALM || duration <= 0) {
    animations.delete(name);
    step(1);
    requestRender();
    return;
  }
  animations.set(name, { start: null, duration, step });
  requestRender();
}

function stepAnimations(now) {
  for (const [name, animation] of animations) {
    animation.start ??= now;
    const progress = Math.min(1, (now - animation.start) / animation.duration);
    animation.step(ease(progress));
    if (progress >= 1) animations.delete(name);
  }
  return animations.size > 0;
}

function tiltTo(relief, duration = 1100) {
  app.relief = relief;
  const start = cameraAngles();
  const end = relief ? RELIEF_ANGLE : 0.0005;
  animate("tilt", duration, (k) => setCameraAngles(start.phi + (end - start.phi) * k, start.theta));
  $("viewToggle").setAttribute("aria-pressed", String(relief));
  $("viewToggle").textContent = t(relief ? "wow_view_plan" : "wow_view_relief");
}

/** Le graphique pousse : le budget dessiné monte de zéro jusqu'au budget choisi. */
function grow(duration = 1500) {
  const target = app.budget;
  animate("grow", duration, (k) => {
    app.shown = target * k;
  });
}

// --- Calcul -------------------------------------------------------------------------------

function buildTree() {
  const { graph } = app.model;
  const { dist, prev, seedWalk, stationBest } = app.solution;
  const stations = app.data.stations;
  // Seuls les états qui mènent au meilleur temps d'un arrêt : l'arbre des plus courts chemins utiles.
  const used = new Uint8Array(graph.count);
  for (let station = 0; station < stations.length; station += 1) {
    for (let state = stationBest[station]; state !== -1 && !used[state]; state = prev[state]) used[state] = 1;
  }
  const at = (state, minutes) => scenePoint(stations[graph.station[state]].point, minutes);
  const root = scenePoint(app.from.point, 0);
  const list = strokeList();
  for (const railPass of [false, true]) {
    for (let state = 0; state < graph.count; state += 1) {
      if (!used[state] || !graph.isBus[state] === !railPass) continue;
      const before = prev[state];
      if (before === -1) {
        list.add(root, at(state, seedWalk[state]), 1, INK, 5, 0.5);
        list.add(at(state, seedWalk[state]), at(state, dist[state]), 1.2, OCHRE, 0, 0.8);
      } else if (graph.station[before] === graph.station[state]) {
        list.add(at(before, dist[before]), at(state, dist[state]), 1.2, OCHRE, 0, 0.8);
      } else if (graph.route[before] === graph.route[state]) {
        if (railPass) list.add(at(before, dist[before]), at(state, dist[state]), 2.1, INK, 0, 0.95);
        else list.add(at(before, dist[before]), at(state, dist[state]), 1, INK, 0, 0.3);
      } else {
        list.add(at(before, dist[before]), at(state, dist[state]), 1, INK, 5, 0.5);
      }
    }
  }
  strokes.treeShadow.set(list);
  // Un fil à plomb sous chaque gare atteinte : il relie l'instant d'arrivée, en l'air, au lieu, sur la carte.
  stations.forEach((station, index) => {
    const minutes = app.solution.stationTime[index];
    if (!station.rail || !Number.isFinite(minutes)) return;
    list.add(scenePoint(station.point, 0), scenePoint(station.point, minutes), 1, INK, 2.5, 0.55, minutes);
  });
  strokes.tree.set(list);

  const pole = strokeList();
  pole.add(root, [root[0], 240, root[2]], 1.2, INK, 0, 0.9);
  strokes.pole.set(pole);
}

/** Le trajet choisi, tronçon par tronçon : extrémités (monde), instants (minutes) et nature. */
function tripLegs(itinerary, to) {
  const { graph } = app.model;
  const { dist, seedWalk } = app.solution;
  const { chain } = itinerary;
  const at = (state) => app.data.stations[graph.station[state]].point;
  if (!chain.length) return [{ kind: "walk", a: app.from.point, ta: 0, b: to, tb: itinerary.minutes, meters: itinerary.minutes * app.data.meta.walkMetersPerMinute }];
  const legs = [];
  const first = chain[0];
  legs.push({ kind: "walk", a: app.from.point, ta: 0, b: at(first), tb: seedWalk[first], meters: seedWalk[first] * app.data.meta.walkMetersPerMinute });
  legs.push({ kind: "wait", a: at(first), ta: seedWalk[first], b: at(first), tb: dist[first], meters: 0 });
  for (let i = 1; i < chain.length; i += 1) {
    const before = chain[i - 1];
    const state = chain[i];
    const kind = graph.station[before] === graph.station[state] ? "wait" : graph.route[before] === graph.route[state] ? "ride" : "walk";
    legs.push({ kind, a: at(before), ta: dist[before], b: at(state), tb: dist[state], meters: hypot(at(before), at(state)), route: graph.route[state] });
  }
  const last = chain[chain.length - 1];
  const out = dist[last] + graph.access[last];
  legs.push({ kind: "walk", a: at(last), ta: dist[last], b: to, tb: itinerary.minutes, meters: (itinerary.minutes - out) * app.data.meta.walkMetersPerMinute });
  return legs;
}

function buildTrip() {
  const list = strokeList();
  if (app.to && app.itinerary) {
    const style = { ride: [3.8, ACCENT, 0], walk: [2.2, ACCENT, 6], wait: [2.6, OCHRE, 0] };
    for (const casing of [true, false]) {
      for (const leg of app.legs) {
        const [width, color, dash] = style[leg.kind];
        if (casing && dash) continue;
        list.add(scenePoint(leg.a, leg.ta), scenePoint(leg.b, leg.tb), casing ? width + 3 : width, casing ? PAPER : color, dash, casing ? 0.92 : 1);
      }
    }
    // Le fil à plomb : de l'instant d'arrivée jusqu'au lieu, sur la carte.
    list.add(scenePoint(app.to.point, 0), scenePoint(app.to.point, app.itinerary.minutes), 1.2, ACCENT, 4, 1);
  }
  strokes.trip.set(list);
  strokes.tripShadow.set(list);
}

/** Temps de la grille sous un point (la valeur que colore le sol), ou NaN hors de la terre. */
function gridMinutes(point) {
  const { bounds, gridCols: cols, gridRows: rows } = app.data.meta;
  const col = Math.floor(((point[0] - bounds[0]) / (bounds[2] - bounds[0])) * cols);
  const row = Math.floor(((point[1] - bounds[1]) / (bounds[3] - bounds[1])) * rows);
  if (col < 0 || row < 0 || col >= cols || row >= rows) return NaN;
  return app.grid.times[row * cols + col];
}

function recompute() {
  app.solution = app.model.solveFrom(app.from.point, { includeBus: app.includeBus });
  app.grid = core.computeGrid(app.model, app.data, app.solution);
  // Hors de la terre, les valeurs des rives sont prolongées : pas de fausse courbe le long des frontières.
  const { cols, rows } = app.grid;
  fillTimeTexture(shared.time.value, core.fillGaps(app.grid.times, cols, rows, 10), core.fillGaps(app.grid.smooth, cols, rows, 10));
  buildTree();
  for (const place of app.places) {
    place.minutes = place.station >= 0 ? app.solution.stationTime[place.station] : app.model.travelTo(app.solution, place.point).minutes;
  }
  app.isoAnchors.clear();
  refreshTrip();
  updateReach();
}

function refreshTrip() {
  if (app.to) {
    app.itinerary = core.buildItinerary(app.model, app.data, app.solution, app.to.point, t);
    app.legs = tripLegs(app.itinerary, app.to.point);
  } else {
    app.itinerary = null;
    app.legs = [];
  }
  buildTrip();
  updateTripPanel();
}

function setFrom(point, label = null, { live = false } = {}) {
  if (!core.isOnLand(app.data, point)) return false;
  app.from = { point, label: label ?? describePlace(point) };
  fromField.set(app.from.label);
  recompute();
  if (!live) {
    grow();
    syncUrl();
  }
  requestRender();
  return true;
}

function setTo(point, label = null) {
  if (!core.isOnLand(app.data, point)) return false;
  app.to = { point, label: label ?? describePlace(point) };
  toField.set(app.to.label);
  refreshTrip();
  syncUrl();
  requestRender();
  return true;
}

function removeTo() {
  app.to = null;
  toField.set("");
  refreshTrip();
  syncUrl();
  requestRender();
}

function swapTrip() {
  if (!app.to) return toast(t("place_arrival"));
  const { from, to } = app;
  app.to = { point: from.point, label: from.label };
  toField.set(app.to.label);
  setFrom(to.point, to.label);
}

// --- Panneaux -----------------------------------------------------------------------------

function updateReach() {
  if (!app.grid) return;
  let land = 0;
  let reached = 0;
  for (const minutes of app.grid.times) {
    if (minutes !== minutes) continue;
    land += 1;
    if (minutes <= app.budget) reached += 1;
  }
  let stops = 0;
  for (const minutes of app.solution.stationTime) if (minutes <= app.budget) stops += 1;
  const cell = ((app.data.meta.bounds[2] - app.data.meta.bounds[0]) / app.data.meta.gridCols / 1000) ** 2;
  $("budgetValue").textContent = String(app.budget);
  $("reachShare").textContent = `${Math.round((reached / land) * 100)} %`;
  $("reachText").textContent = t("wow_reach", { km: Math.round(reached * cell).toLocaleString(document.documentElement.lang), stops: stops.toLocaleString(document.documentElement.lang), total: app.data.stations.length.toLocaleString(document.documentElement.lang) });
}

const SVG = "http://www.w3.org/2000/svg";
function svg(name, attributes = {}, text = null) {
  const element = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
  if (text !== null) element.textContent = text;
  return element;
}

/** Le fil déplié : distance parcourue à l'horizontale, minutes à la verticale, comme un graphique de marche. */
function drawChart() {
  const chart = $("tripChart");
  chart.replaceChildren();
  const total = app.itinerary.minutes;
  const meters = app.legs.reduce((sum, leg) => sum + leg.meters, 0) || 1;
  const box = { left: 30, right: 306, top: 12, bottom: 132 };
  const x = (m) => box.left + (m / meters) * (box.right - box.left);
  const y = (minutes) => box.bottom - (minutes / total) * (box.bottom - box.top);
  const step = total > 90 ? 30 : total > 40 ? 15 : total > 15 ? 10 : 5;
  for (let minutes = 0; minutes <= total; minutes += step) {
    chart.append(svg("line", { x1: box.left, x2: box.right, y1: y(minutes), y2: y(minutes), class: minutes ? "grid" : "axis" }));
    chart.append(svg("text", { x: box.left - 6, y: y(minutes) + 3.5, class: "tick", "text-anchor": "end" }, String(minutes)));
  }
  chart.append(svg("line", { x1: box.left, x2: box.right, y1: y(total), y2: y(total), class: "total" }));
  chart.append(svg("text", { x: box.left, y: 148, class: "tick" }, "0 km"));
  chart.append(svg("text", { x: box.right, y: 148, class: "tick", "text-anchor": "end" }, `${(meters / 1000).toLocaleString(document.documentElement.lang, { maximumFractionDigits: 1 })} km`));
  let run = 0;
  let labelled = null;
  for (const leg of app.legs) {
    const x1 = x(run);
    run += leg.meters;
    const x2 = x(run);
    chart.append(svg("line", { x1, x2, y1: y(leg.ta), y2: y(leg.tb), class: `leg ${leg.kind}` }));
    if (leg.kind !== "ride") labelled = null;
    else if (labelled !== leg.route) {
      labelled = leg.route;
      const name = app.data.routeInfo[leg.route]?.name ?? "";
      chart.append(svg("text", { x: x1 + 5, y: y(leg.ta) + 12, class: "line-name" }, name));
    }
  }
  chart.append(svg("circle", { cx: x(0), cy: y(0), r: 3.2, class: "dot from" }));
  chart.append(svg("circle", { cx: x(meters), cy: y(total), r: 3.2, class: "dot to" }));
}

function updateTripPanel() {
  const panel = $("trip");
  panel.hidden = !app.to;
  $("tripEmpty").hidden = Boolean(app.to);
  if (!app.to) return;
  $("tripTo").textContent = app.to.label;
  $("tripMinutes").textContent = formatMinutes(app.itinerary.minutes);
  const waiting = app.legs.filter((leg) => leg.kind === "wait").reduce((sum, leg) => sum + leg.tb - leg.ta, 0);
  const riding = app.legs.filter((leg) => leg.kind === "ride").reduce((sum, leg) => sum + leg.tb - leg.ta, 0);
  const walking = Math.max(0, app.itinerary.minutes - waiting - riding);
  $("tripSplit").textContent = app.itinerary.chain.length ? t("wow_split", { ride: Math.round(riding), wait: Math.round(waiting), walk: Math.round(walking) }) : t("walk_all");
  drawChart();
  $("tripSteps").replaceChildren(...app.itinerary.steps.map((step) => {
    const item = document.createElement("li");
    item.className = step.kind;
    const text = document.createElement("span");
    text.className = "step-text";
    if (step.kind === "ride") {
      const badge = document.createElement("b");
      badge.textContent = app.data.routeInfo[step.route]?.name ?? "";
      badge.title = routeLabel(step.route);
      text.append(badge, ` ${step.text}`);
      if (step.wait >= 0.5) {
        const wait = document.createElement("small");
        wait.textContent = t("wow_wait", { minutes: Math.round(step.wait) });
        text.append(wait);
      }
    } else text.textContent = step.text;
    const minutes = document.createElement("span");
    minutes.className = "step-minutes";
    minutes.textContent = formatMinutes(step.minutes);
    item.append(text, minutes);
    return item;
  }));
}

// --- Étiquettes ---------------------------------------------------------------------------

const labelPool = new Map();
let labelsUsed = new Set();
function label(key, kind, at, parts) {
  let element = labelPool.get(key);
  if (!element) {
    element = document.createElement("div");
    labelPool.set(key, element);
    labelLayer.append(element);
  }
  const signature = `${kind}|${parts.join("|")}`;
  if (element.dataset.signature !== signature) {
    element.dataset.signature = signature;
    element.className = `label ${kind}`;
    element.replaceChildren(...parts.filter((part) => part !== "").map((part, i) => {
      const span = document.createElement(i ? "i" : "b");
      span.textContent = part;
      return span;
    }));
  }
  element.style.transform = `translate(${at[0].toFixed(1)}px, ${at[1].toFixed(1)}px)`;
  element.hidden = false;
  labelsUsed.add(key);
}

/** Point d'une isochrone où poser son étiquette : le plus proche du départ, à l'est si possible. */
function isoAnchor(level) {
  if (app.isoAnchors.has(level)) return app.isoAnchors.get(level);
  const segments = (app.grid.contours[level] ??= core.contourSegments(app.data.meta.bounds, app.grid, level));
  const [fx, fy] = app.from.point;
  let best = null;
  let bestScore = Infinity;
  for (const [a, b] of segments) {
    const point = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const dx = point[0] - fx;
    const dy = point[1] - fy;
    const score = Math.hypot(dx, dy) * (dx > 0 && Math.abs(dy) < dx * 0.7 ? 1 : 3);
    if (score < bestScore && core.isOnLand(app.data, point)) {
      bestScore = score;
      best = point;
    }
  }
  app.isoAnchors.set(level, best);
  return best;
}

function placeLabels() {
  if (!app.ready || !app.from) return;
  labelsUsed = new Set();
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const boxes = [];
  const reserve = (at, w, h) => boxes.push([at[0] - w / 2, at[1] - h / 2, at[0] + w / 2, at[1] + h / 2]);
  const free = (box) => box[0] > 4 && box[2] < width - 4 && box[1] > 4 && box[3] < height - 4 && !boxes.some((o) => box[0] < o[2] && box[2] > o[0] && box[1] < o[3] && box[3] > o[1]);

  // Le départ, son mât gradué en minutes, l'arrivée et son instant.
  const fromAt = screenOf(app.from.point);
  label("from", "pin from", fromAt, []);
  reserve(fromAt, 30, 30);
  const top = Math.min(app.shown, app.budget);
  if (camera.position.y < CAMERA_DISTANCE * 0.985 && top > 4) {
    for (let minutes = 15; minutes < top - 4; minutes += 15) {
      const at = screenOf(app.from.point, minutes);
      label(`tick${minutes}`, "tick", at, [String(minutes)]);
      reserve(at, 40, 14);
    }
    const at = screenOf(app.from.point, top);
    label("poleTop", "tick top", at, [t("minutes", { n: Math.round(top) })]);
    reserve(at, 70, 18);
  }
  if (app.to && app.itinerary) {
    const ground = screenOf(app.to.point);
    label("toGround", "pin to", ground, []);
    reserve(ground, 24, 24);
    const at = screenOf(app.to.point, app.itinerary.minutes);
    label("toFlag", "flag", at, [formatMinutes(app.itinerary.minutes), app.to.label.length > 34 ? `${app.to.label.slice(0, 32)}…` : app.to.label]);
    reserve([at[0] + 70, at[1] - 16], 170, 44);
  }
  if (app.hover) {
    const at = screenOf(app.hover.point, app.hover.minutes);
    label("hover", app.hover.minutes > app.budget ? "probe beyond" : "probe", at, [formatMinutes(app.hover.minutes)]);
  }

  // Isochrones : le nom de chaque courbe, posé dessus.
  if (app.grid && !animations.has("grow")) {
    for (let level = 15; level <= app.budget; level += 15) {
      const anchor = isoAnchor(level);
      if (!anchor) continue;
      const at = screenOf(anchor);
      const box = [at[0] - 22, at[1] - 8, at[0] + 22, at[1] + 8];
      if (!free(box)) continue;
      boxes.push(box);
      label(`iso${level}`, level === app.budget ? "iso limit" : "iso", at, [t("minutes", { n: level })]);
    }
  }

  // Villes, communes, gares : le nom et le temps depuis le départ. Les grandes villes d'abord.
  const span = viewHeight();
  const limit = MOBILE ? 12 : 26;
  let placed = 0;
  for (const place of app.places) {
    if (placed >= limit) break;
    if (place.rank === 1 && span > 55000) continue;
    if (place.rank === 2 && span > 22000) continue;
    const at = screenOf(place.point);
    const box = [at[0] - 8, at[1] - 9, at[0] + place.name.length * (place.rank ? 6.2 : 8.4) + 38, at[1] + 9];
    if (!free(box)) continue;
    boxes.push(box);
    placed += 1;
    const reached = place.minutes <= app.shown;
    label(`place${place.id}`, `place rank${place.rank}${reached ? "" : " beyond"}`, at, [place.name, place.minutes <= 120 ? String(Math.round(place.minutes)) : ""]);
  }
  for (const [key, element] of labelPool) if (!labelsUsed.has(key)) element.hidden = true;
}

function preparePlaces() {
  const stations = app.data.stations;
  const stationOf = (name) => stations.findIndex((station) => station.rail && (station.name === `${name}, Gare` || station.name === `${name}, Gare Centrale`));
  const places = [];
  const taken = new Set();
  const communes = [...app.data.boroughs].sort((a, b) => {
    const ia = TOWNS.indexOf(a.name);
    const ib = TOWNS.indexOf(b.name);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  for (const commune of communes) {
    const station = stationOf(commune.name);
    if (station >= 0) taken.add(station);
    places.push({ id: `c${commune.name}`, name: commune.short ?? commune.name, point: station >= 0 ? stations[station].point : commune.label, station, rank: TOWNS.includes(commune.name) ? 0 : 1, minutes: NaN });
  }
  // Gares et stations de tram, de près : sans le suffixe « Gare », que le signe dit déjà.
  stations.forEach((station, index) => {
    if (!station.rail || taken.has(index)) return;
    places.push({ id: `s${index}`, name: station.name.replace(/, Gare$/, "").replace(/^(Luxembourg|Kirchberg|Centre), /, ""), point: station.point, station: index, rank: 2, minutes: NaN });
  });
  app.places = places;
}

// --- Fond : rivières et voies ferrées ------------------------------------------------------

function buildGroundLines() {
  const rivers = strokeList();
  for (const line of app.data.rivers ?? []) {
    for (let i = 1; i < line.length; i += 1) rivers.add(scenePoint(line[i - 1]), scenePoint(line[i]), 1.5, WATER, 0, 0.9);
  }
  strokes.rivers.set(rivers);
  // Les tracés ferrés se recouvrent d'une ligne à l'autre : chaque tronçon n'est dessiné qu'une fois.
  const rails = strokeList();
  const seen = new Set();
  for (const route of app.data.routes ?? []) {
    if (!app.data.routeInfo[route.id]?.rail) continue;
    for (let i = 1; i < route.points.length; i += 1) {
      const a = route.points[i - 1];
      const b = route.points[i];
      const ka = `${Math.round(a[0] / 20)},${Math.round(a[1] / 20)}`;
      const kb = `${Math.round(b[0] / 20)},${Math.round(b[1] / 20)}`;
      const key = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
      if (ka === kb || seen.has(key)) continue;
      seen.add(key);
      rails.add(scenePoint(a), scenePoint(b), 1.1, RAIL, 0, 0.55);
    }
  }
  strokes.rails.set(rails);
}

// --- URL ----------------------------------------------------------------------------------

function formatPair(point) {
  const { lat, lon } = core.toLatLon(app.data.meta, point);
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
  if (!app.includeBus) params.set("bus", "0");
  if (app.budget !== DEFAULT_BUDGET) params.set("max", String(app.budget));
  const query = params.toString().replaceAll("%2C", ",");
  history.replaceState(null, "", query ? `?${query}` : location.pathname);
  for (const link of document.querySelectorAll("a[data-language], a[data-keep-state]")) link.search = location.search;
}

function restoreFromUrl() {
  const params = new URLSearchParams(location.search);
  app.includeBus = params.get("bus") !== "0";
  $("busToggle").checked = app.includeBus;
  const max = Number(params.get("max"));
  if (max >= 10 && max <= 120 && max % 5 === 0) app.budget = max;
  $("budgetRange").value = String(app.budget);
  const from = parsePair(params.get("from"));
  if (!from || !setFrom(from)) setFrom(toWorld(CITY.defaultFrom.lat, CITY.defaultFrom.lon), CITY.defaultFrom.label);
  const to = parsePair(params.get("to"));
  if (to) setTo(to);
  syncUrl();
}

// --- Gestes ---------------------------------------------------------------------------------

let press = null;
canvas.addEventListener("pointerdown", (event) => {
  press = { x: event.clientX, y: event.clientY, id: event.pointerId, time: performance.now() };
  stage.classList.add("touched"); // le mode d'emploi s'efface au premier geste
  clearHover();
});
canvas.addEventListener("pointerup", (event) => {
  if (!press || press.id !== event.pointerId || !app.ready) return;
  const slop = CLICK_SLOP[event.pointerType === "touch" ? "touch" : "mouse"];
  const moved = Math.hypot(event.clientX - press.x, event.clientY - press.y);
  const held = performance.now() - press.time;
  press = null;
  if (moved > slop || held > 600 || event.button !== 0) return;
  const point = groundAt(event.clientX, event.clientY);
  if (!point) return;
  const done = app.pose === "from" ? setFrom(point) : setTo(point);
  if (!done) toast(t("point_outside_country"));
});
canvas.addEventListener("pointercancel", () => (press = null));

function clearHover() {
  if (!app.hover) return;
  app.hover = null;
  strokes.probe.set(strokeList());
  requestRender();
}

// La sonde : sous le pointeur, un fil à plomb monte jusqu'à l'instant où l'on y arrive.
canvas.addEventListener("pointermove", (event) => {
  if (event.pointerType !== "mouse" || event.buttons || !app.ready || !app.grid) return;
  const point = groundAt(event.clientX, event.clientY);
  const minutes = point ? gridMinutes(point) : NaN;
  if (!(minutes === minutes)) return clearHover();
  app.hover = { point, minutes };
  const list = strokeList();
  list.add(scenePoint(point, 0), scenePoint(point, minutes), 1, INK, 3, 0.8);
  strokes.probe.set(list);
  requestRender();
});
canvas.addEventListener("pointerleave", clearHover);

// Le départ se déplace en glissant son point : le graphique se recalcule sous le doigt.
let dragging = null;
let dragPending = null;
labelLayer.addEventListener("pointerdown", (event) => {
  const pin = event.target.closest(".pin.from");
  if (!pin || !app.ready) return;
  event.preventDefault();
  dragging = event.pointerId;
  pin.setPointerCapture(event.pointerId);
  pin.classList.add("dragging");
  app.shown = app.budget;
  animations.delete("grow");
});
labelLayer.addEventListener("pointermove", (event) => {
  if (dragging !== event.pointerId) return;
  const first = !dragPending;
  dragPending = [event.clientX, event.clientY];
  if (!first) return;
  requestAnimationFrame(() => {
    const point = groundAt(dragPending[0], dragPending[1] + 2);
    dragPending = null;
    if (point && dragging !== null) setFrom(point, null, { live: true });
  });
});
const endDrag = (event) => {
  if (dragging !== event.pointerId) return;
  dragging = null;
  event.target.closest(".pin")?.classList.remove("dragging");
  syncUrl();
};
labelLayer.addEventListener("pointerup", endDrag);
labelLayer.addEventListener("pointercancel", endDrag);

$("budgetRange").addEventListener("input", (event) => {
  app.budget = Number(event.target.value);
  animations.delete("grow");
  app.shown = app.budget;
  updateReach();
  syncUrl();
  requestRender();
});
$("busToggle").addEventListener("change", (event) => {
  app.includeBus = event.target.checked;
  recompute();
  grow(900);
  syncUrl();
});
$("viewToggle").addEventListener("click", () => tiltTo(!app.relief));
$("removeTo").addEventListener("click", removeTo);
$("swapFields").addEventListener("click", swapTrip);
$("replay").addEventListener("click", () => {
  app.shown = 0;
  grow(2600);
});
for (const button of $("poseMode").querySelectorAll("button")) {
  button.addEventListener("click", () => {
    app.pose = button.dataset.pose;
    for (const other of $("poseMode").querySelectorAll("button")) other.setAttribute("aria-pressed", String(other === button));
  });
}
$("searchForm").addEventListener("submit", (event) => event.preventDefault());

/** Ramène un lieu choisi dans la vue. */
function reveal(point) {
  const at = screenOf(point);
  if (at[0] > 40 && at[0] < canvas.clientWidth - 40 && at[1] > 40 && at[1] < canvas.clientHeight - 40) return;
  const [x, , z] = scenePoint(point);
  const start = controls.target.clone();
  const angles = cameraAngles();
  animate("reveal", 700, (k) => {
    controls.target.set(start.x + (x - start.x) * k, 0, start.z + (z - start.z) * k);
    setCameraAngles(angles.phi, angles.theta);
  });
}

function chooseFor(kind) {
  return (result) => {
    const set = kind === "from" ? setFrom : setTo;
    if (result.position) {
      search.locate(t, (lat, lon) => {
        const point = toWorld(lat, lon);
        if (!set(point, t("my_position"))) toast(t("position_outside_country"));
        else reveal(point);
      }, toast);
      return;
    }
    if (set(result.point, result.label)) reveal(result.point);
  };
}

const fieldOptions = {
  status: $("searchStatus"),
  t,
  places: (query) => search.railStops(app.data, query, (station) => t("station_context", { lines: station.routes.filter((id) => app.data.routeInfo[id]?.rail).map(routeLabel).join(", ") })),
  geocode: (lat, lon) => toWorld(lat, lon),
  onLand: (point) => core.isOnLand(app.data, point),
};
const fromField = search.placeField({ ...fieldOptions, input: $("fromInput"), list: $("fromResults"),
  extras: () => [{ label: t("from_position"), context: "", position: "from" }], choose: chooseFor("from") });
const toField = search.placeField({ ...fieldOptions, input: $("toInput"), list: $("toResults"),
  extras: () => [{ label: t("to_position"), context: "", position: "to" }], choose: chooseFor("to"),
  detail: (result) => (app.solution ? formatMinutes(app.model.travelTo(app.solution, result.point).minutes) : null),
  cleared: () => app.to && removeTo() });

// --- Démarrage ------------------------------------------------------------------------------

async function init() {
  if (!document.createElement("canvas").getContext("webgl2")) return fail(t("webgl_missing"));
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, failIfMajorPerformanceCaveat: false });
  } catch {
    return fail(t("webgl_missing"));
  }
  renderer.setClearColor(new THREE.Color(HEX.outside));
  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    fail(t("context_lost"));
  });
  const load = (name, version) => fetch(dataUrl(name, version)).then((response) => {
    if (!response.ok) throw new Error(`${name}: ${response.status}`);
    return response.json();
  });
  const [data, country, city] = await Promise.all([
    load(CITY.slug, CITY.dataVersion),
    load(`terrain/${CITY.slug}-country`, CITY.terrainVersions.country),
    load(`terrain/${CITY.slug}-city`, CITY.terrainVersions.city),
  ]);
  app.data = decode(data);
  app.model = createModel(app.data);
  const { bounds, gridCols, gridRows } = app.data.meta;
  origin = [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2];
  shared.time.value = timeTexture(gridCols, gridRows);
  shared.timeBounds.value.set(bounds[0], bounds[1], bounds[2] - bounds[0], bounds[3] - bounds[1]);

  // Fonds peints une fois : le pays à environ 30 m par pixel, la ville à 5 m (10 m sur mobile).
  const colors = { outside: new THREE.Color(HEX.outside), sun: new THREE.Color("#f3c969"), veil: new THREE.Color("#d3d5da"), ink: new THREE.Color(HEX.ink) };
  const maxTexture = renderer.capabilities.maxTextureSize;
  const countryTerrain = decodeTerrain(country);
  const cityTerrain = decodeTerrain(city);
  const countryMap = baseTexture(paintBase(app.data, countryTerrain, Math.min(maxTexture, MOBILE ? 2048 : 2880), LOOK.country), renderer);
  const cityMap = baseTexture(paintBase(app.data, cityTerrain, Math.min(maxTexture, MOBILE ? 1024 : 2048), LOOK.city), renderer);
  flat.add(groundMesh(countryTerrain.bounds, origin, countryMap, shared, colors, 0));
  flat.add(groundMesh(cityTerrain.bounds, origin, cityMap, shared, colors, 1));
  buildGroundLines();
  preparePlaces();

  controls = new OrbitControls(camera, canvas);
  controls.enableDamping = false;
  controls.screenSpacePanning = false;
  controls.mouseButtons = { LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.ROTATE };
  controls.touches = { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_ROTATE };
  controls.zoomToCursor = true;
  controls.minZoom = 0.9;
  controls.maxZoom = 22;
  controls.maxPolarAngle = THREE.MathUtils.degToRad(74);
  controls.addEventListener("change", requestRender);
  controls.addEventListener("start", () => {
    animations.delete("tilt");
    animations.delete("reveal");
  });

  new ResizeObserver(resize).observe(canvas);
  resize();
  app.ready = true;
  restoreFromUrl();

  // Cadrage de départ : le départ un peu sous le centre, de quoi voir tout ce que le budget atteint.
  const aspect = canvas.clientWidth / canvas.clientHeight;
  camera.zoom = VIEW_HEIGHT / Math.max(52000, 44000 / aspect);
  camera.updateProjectionMatrix();
  const [x, , z] = scenePoint(app.from.point);
  controls.target.set(x, 0, z - viewHeight() * (aspect < 1 ? 0.2 : 0.12));
  // L'entrée : la carte vue de dessus bascule, et le graphique pousse depuis le départ.
  setCameraAngles(0.0005, -0.34);
  app.shown = 0;
  tiltTo(true, 2400);
  grow(2800);
  for (const control of document.querySelectorAll("[data-needs-data]")) control.disabled = false;
  stage.setAttribute("aria-busy", "false");
  document.body.classList.add("ready");
}

init().catch((error) => {
  console.error(error);
  fail(`${t("load_error")} ${t("load_retry")}`);
});
