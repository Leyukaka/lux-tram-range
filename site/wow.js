import * as THREE from "./vendor/three-0.186.1/three.module.js";
import { OrbitControls } from "./vendor/three-0.186.1/addons/OrbitControls.js";
import { decode } from "./data-format.mjs";
import { createModel, hypot } from "./solver.mjs";
import * as core from "./map-core.mjs";
import * as search from "./search.mjs";
import { createRoads, CAR } from "./car.mjs";
import { Strokes, strokeList, decodeTerrain, paintBase, baseTexture, timeTexture, fillTimeTexture, groundUniforms, groundMaterial, groundMesh } from "./wow-gl.mjs";
import { PhotoTiles } from "./wow-tiles.mjs";

// Essai « graphique de marche en relief » : la carte reste à plat, la hauteur est le temps. Chaque meilleur trajet
// depuis le départ est un fil qui monte d'une hauteur fixe par minute : couché quand on roule vite, droit quand on
// attend. Les durées en transports, la grille, les isochrones et l'itinéraire viennent de solver.mjs et map-core.mjs,
// comme en 2D ; la voiture, pour comparer, vient de car.mjs (graphe routier OpenStreetMap, sans bouchons).

const I18N = JSON.parse(document.getElementById("i18n").textContent);
function t(key, vars = {}) {
  const text = I18N.messages[key] ?? I18N.fallback[key] ?? key;
  return text.replace(/\{(\w+)\}/g, (_, name) => String(vars[name] ?? `{${name}}`));
}
const CITY = JSON.parse(document.getElementById("city-config").textContent);
const dataUrl = (name, version) => new URL(`./data/${name}.json?v=${version}`, import.meta.url);
const $ = (id) => document.getElementById(id);
const LANG = document.documentElement.lang;

const DEFAULT_BUDGET = 45;
const MOBILE = matchMedia("(pointer: coarse)").matches || Math.min(screen.width, screen.height) < 700;
const CALM = matchMedia("(prefers-reduced-motion: reduce)").matches;
const VIEW_HEIGHT = 100000; // mètres vus en hauteur au zoom 1
const CAMERA_DISTANCE = 250000;
const TILTS = [0.62, 0.9, 1.14]; // inclinaisons proposées, en radians depuis la verticale
const START_AZIMUTH = -0.34;
const CLICK_SLOP = { mouse: 5, touch: 12 };

// Indices des couleurs de trait : encre, le rouge du fil choisi, l'attente, l'eau, le papier (liseré), les voies au
// sol, puis une teinte par mode.
const INK = 0, ACCENT = 1, OCHRE = 2, WATER = 3, PAPER = 4, RAIL = 5, TRAIN = 6, TRAM = 7, BUS = 8, CARS = 9, WALK = 10;
const STROKE_NAMES = ["ink", "accent", "ochre", "water", "paper", "rail", "train", "tram", "bus", "car", "walk", "ink"];
const PALETTE = STROKE_NAMES.map(() => new THREE.Color());
// Deux planches : papier clair, ou nuit. Les temps au sol vont du jaune paille au bleu lavande, un ton par quart
// d'heure ; la photo aérienne se lit toujours avec la planche de nuit (traits clairs sur fond sombre).
const THEMES = {
  light: {
    strokes: { ink: "#1b1f2a", accent: "#d4412a", ochre: "#b87a1d", water: "#5f93ab", paper: "#f6f2e9", rail: "#3a3f4c", train: "#1c2d55", tram: "#8d3a7c", bus: "#23786b", car: "#2a5fc4", walk: "#5a5f6c" },
    outside: "#ebe7dd",
    paper: "#f6f2e9",
    bands: ["#f7d983", "#f6c796", "#efb1a0", "#dfa5b6", "#c7a4c9", "#aaa8cf", "#93afcb", "#88b5c4"],
    veil: "#d3d5da",
    line: "#1b1f2a",
    look: {
      country: { paper: [246, 242, 233], shadow: [92, 102, 128], highlight: [255, 254, 250], exaggeration: 2.6, span: 1, shadowGain: 1.25, highlightGain: 0.9, water: "#a9c6d3", waterEdge: "#7ea7ba", park: "rgba(118, 150, 96, 0.16)" },
      city: { paper: [246, 242, 233], shadow: [92, 102, 128], highlight: [255, 254, 250], exaggeration: 1.5, span: 2, shadowGain: 1.0, highlightGain: 0.7, water: "#a9c6d3", waterEdge: "#7ea7ba", park: "rgba(118, 150, 96, 0.2)" },
    },
  },
  dark: {
    strokes: { ink: "#ece7db", accent: "#ff6f52", ochre: "#f0b243", water: "#4d93ad", paper: "#12151a", rail: "#8f96a3", train: "#f3eee2", tram: "#e58fcf", bus: "#5fd0b9", car: "#78aaff", walk: "#a9aeb8" },
    outside: "#0f1115",
    paper: "#2e343f",
    bands: ["#8f7630", "#8f5f3c", "#874c49", "#754663", "#5e4a7a", "#4a5182", "#3d5c82", "#36637b"],
    veil: "#b4b7c2",
    line: "#f1ecdf",
    look: {
      country: { paper: [46, 52, 63], shadow: [15, 17, 23], highlight: [92, 101, 118], exaggeration: 2.6, span: 1, shadowGain: 1.2, highlightGain: 1.0, water: "#17323f", waterEdge: "#2b5669", park: "rgba(96, 150, 100, 0.12)" },
      city: { paper: [46, 52, 63], shadow: [15, 17, 23], highlight: [92, 101, 118], exaggeration: 1.5, span: 2, shadowGain: 1.0, highlightGain: 0.8, water: "#17323f", waterEdge: "#2b5669", park: "rgba(96, 150, 100, 0.16)" },
    },
  },
};
// Villes nommées d'abord quand on voit tout le pays ; les autres communes suivent en se rapprochant.
const TOWNS = ["Luxembourg", "Esch-sur-Alzette", "Ettelbruck", "Wiltz", "Echternach", "Clervaux", "Grevenmacher", "Differdange", "Dudelange", "Diekirch", "Remich", "Mersch", "Troisvierges", "Vianden", "Redange-sur-Attert", "Pétange", "Junglinster", "Mondorf-les-Bains", "Steinfort", "Bettembourg", "Larochette", "Mamer"];

const canvas = $("scene");
const stage = $("stage");
const labelLayer = $("labels");

const app = {
  data: null,
  model: null,
  roads: null, // graphe routier, chargé quand la voiture est cochée
  from: null,
  to: null,
  modes: { rail: true, bus: false, car: false },
  budget: DEFAULT_BUDGET,
  shown: 0, // budget dessiné, animé vers `budget`
  pose: "to",
  relief: true,
  tilt: 1,
  theme: "dark",
  themeChosen: false,
  photo: false,
  solution: null,
  grid: null,
  itinerary: null,
  legs: [],
  car: null, // { solution, grid, trip } quand la voiture est affichée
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

/** Famille d'une ligne pour sa couleur : train, tram (et funiculaire), bus. */
function routeFamily(routeId) {
  const mode = app.data.routeInfo[routeId]?.mode;
  return mode === "train" ? "train" : mode === "tram" || mode === "funicular" ? "tram" : "bus";
}
const FAMILY_COLOR = { train: TRAIN, tram: TRAM, bus: BUS };

// --- Scène ------------------------------------------------------------------------------

let renderer = null;
let controls = null;
let origin = [0, 0];
let tiles = null;
let tilesDirty = true;
const painted = []; // fonds dessinés : { terrain, size, texture, kind }
const scene = new THREE.Scene();
const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 1000, 700000);
const shared = {
  viewport: { value: new THREE.Vector2(1, 1) },
  pixelRatio: { value: 1 },
  budget: { value: 0 },
  time: { value: null },
  timeBounds: { value: new THREE.Vector4() },
};
const ground = groundUniforms();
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
  if (renderQueued || !controls) return;
  renderQueued = true;
  requestAnimationFrame(renderFrame);
}

function renderFrame(now) {
  renderQueued = false;
  if (stepAnimations(now)) requestRender();
  // L'inertie des gestes : tant que la caméra bouge encore, une image de plus.
  if (controls.update()) requestRender();
  keepMapInView();
  threads.scale.y = metersPerMinute();
  shared.budget.value = app.shown;
  ground.uDash.value = viewHeight() / 55;
  if (tilesDirty) updateTiles();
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
  tilesDirty = true;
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

// --- Caméra : gestes de carte, angles animés, carte gardée à l'écran -------------------------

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

/** Le centre de la vue ne sort jamais du pays : la carte ne peut pas se perdre hors de l'écran. */
function keepMapInView() {
  const [left, bottom, right, top] = app.data.meta.bounds;
  // De loin, la marge se resserre : le pays reste au milieu ; de près, on peut aller jusqu'aux frontières.
  const inset = (size) => Math.min(viewHeight() * 0.35, size * 0.3);
  const dx = inset(right - left);
  const dy = inset(top - bottom);
  const x = core.clamp(controls.target.x, left + dx - origin[0], right - dx - origin[0]);
  const z = core.clamp(controls.target.z, -(top - dy - origin[1]), -(bottom + dy - origin[1]));
  if (x === controls.target.x && z === controls.target.z && controls.target.y === 0) return;
  camera.position.x += x - controls.target.x;
  camera.position.z += z - controls.target.z;
  camera.position.y -= controls.target.y;
  controls.target.set(x, 0, z);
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
  tilesDirty ||= animations.size > 0;
  return animations.size > 0;
}

function tiltTo(relief, duration = 1100) {
  app.relief = relief;
  const start = cameraAngles();
  const end = relief ? TILTS[app.tilt] : 0.0005;
  animate("tilt", duration, (k) => setCameraAngles(start.phi + (end - start.phi) * k, start.theta));
  $("viewToggle").setAttribute("aria-pressed", String(!relief));
}

function zoomBy(factor) {
  const start = camera.zoom;
  const end = core.clamp(start * factor, controls.minZoom, controls.maxZoom);
  animate("zoom", 260, (k) => {
    camera.zoom = start + (end - start) * k;
    camera.updateProjectionMatrix();
  });
}

function startZoom() {
  const aspect = canvas.clientWidth / canvas.clientHeight;
  return VIEW_HEIGHT / Math.max(52000, 44000 / aspect);
}

/** Cadrage de départ : le départ un peu sous le centre, de quoi voir ce que le budget atteint. */
function startTarget(zoom) {
  const aspect = canvas.clientWidth / canvas.clientHeight;
  const [x, , z] = scenePoint(app.from.point);
  return [x, z - (VIEW_HEIGHT / zoom) * (aspect < 1 ? 0.2 : 0.12)];
}

function recenter() {
  const zoom = startZoom();
  const [x, z] = startTarget(zoom);
  const from = { x: controls.target.x, z: controls.target.z, zoom: camera.zoom, ...cameraAngles() };
  const phi = app.relief ? TILTS[app.tilt] : 0.0005;
  animate("tilt", 700, (k) => {
    controls.target.set(from.x + (x - from.x) * k, 0, from.z + (z - from.z) * k);
    camera.zoom = from.zoom + (zoom - from.zoom) * k;
    camera.updateProjectionMatrix();
    setCameraAngles(from.phi + (phi - from.phi) * k, from.theta + (START_AZIMUTH - from.theta) * k);
  });
}

/** Le graphique pousse : le budget dessiné monte de zéro jusqu'au budget choisi. */
function grow(duration = 1500) {
  const target = app.budget;
  animate("grow", duration, (k) => {
    app.shown = target * k;
  });
}

// --- Thème, fond dessiné ou photo ---------------------------------------------------------

/** La planche de la scène : nuit si le thème est sombre ou si la photo aérienne est affichée. */
function sceneTheme() {
  return THEMES[app.theme === "dark" || app.photo ? "dark" : "light"];
}

let paintedFor = null;

// Les couleurs des quarts d'heure telles qu'on les voit : planche du thème, ou voile clair sur la photo.
const bandColors = () => (app.photo ? THEMES.light.bands : THEMES[app.theme].bands);

// Sous le curseur du budget : un pavé de couleur par quart d'heure, éteint au-delà du budget.
function paintBudgetBands() {
  const colors = bandColors();
  const cells = [];
  for (let start = 0; start < 120; start += 15) {
    const from = Math.max(start, 10);
    const cell = document.createElement("span");
    cell.style.left = `calc(9px + (100% - 18px) * ${(from - 10) / 110})`;
    cell.style.width = `calc((100% - 18px) * ${(start + 15 - from) / 110} - 2px)`;
    cell.style.background = colors[start / 15];
    cell.classList.toggle("off", start >= app.budget);
    cells.push(cell);
  }
  $("budgetBands").replaceChildren(...cells);
}

function applyTheme() {
  const theme = sceneTheme();
  document.documentElement.dataset.theme = app.theme;
  stage.classList.toggle("night", theme === THEMES.dark);
  stage.classList.toggle("photo", app.photo);
  $("themeToggle").textContent = t(app.theme === "dark" ? "wow_theme_light" : "wow_theme_dark");
  for (const button of $("groundMode").querySelectorAll("button")) button.setAttribute("aria-pressed", String((button.dataset.ground === "photo") === app.photo));
  $("photoCredit").hidden = !app.photo;
  STROKE_NAMES.forEach((name, index) => PALETTE[index].set(theme.strokes[name]));
  const paper = new THREE.Color(theme.paper);
  theme.bands.forEach((hex, index) => {
    const band = new THREE.Color(hex);
    ground.uBands.value[index].setRGB(band.r / paper.r, band.g / paper.g, band.b / paper.b, THREE.LinearSRGBColorSpace);
  });
  ground.uOutside.value.set(theme.outside);
  ground.uVeil.value.set(theme.veil);
  ground.uLine.value.set(theme.line);
  ground.uCar.value.set(theme.strokes.car);
  // Photo : pleines couleurs à portée, assombrie et à demi désaturée au-delà. Un peu retenue la nuit.
  ground.uPhotoTone.value.set(1, app.theme === "dark" ? 0.9 : 1.08, 0.45, app.theme === "dark" ? 0.4 : 0.5);
  THEMES.light.bands.forEach((hex, index) => ground.uWash.value[index].set(hex));
  paintBudgetBands();
  $("bandKey").replaceChildren(...bandColors().slice(0, 7).map((hex, index) => {
    const swatch = document.createElement("span");
    swatch.style.borderTopColor = hex;
    swatch.textContent = String(index * 15);
    return swatch;
  }));
  if (!renderer) return;
  renderer.setClearColor(new THREE.Color(theme.outside));
  if (paintedFor !== theme) {
    paintedFor = theme;
    for (const base of painted) {
      paintBase(app.data, base.terrain, base.size, theme.look[base.kind], base.texture.image);
      base.texture.needsUpdate = true;
    }
  }
  if (tiles) tiles.group.visible = app.photo;
  tilesDirty = true;
  requestRender();
}

async function showPhoto(on) {
  app.photo = on && Boolean(CITY.orthoVersion);
  if (app.photo && !tiles) {
    const manifest = await fetch(dataUrl(`ortho/${CITY.slug}`, CITY.orthoVersion)).then((response) => response.json());
    tiles = new PhotoTiles({
      manifest,
      url: (z, x, y) => new URL(`./data/ortho/${CITY.slug}/${z}/${x}/${y}.jpg?v=${CITY.orthoVersion}`, import.meta.url).href,
      place: (lat, lon) => scenePoint(toWorld(lat, lon)),
      material: (texture) => groundMaterial(texture, origin, shared, ground, true),
      changed: requestRender,
      maxTiles: MOBILE ? 70 : 180,
      anisotropy: Math.min(4, renderer.capabilities.getMaxAnisotropy()),
    });
    flat.add(tiles.group);
  }
  applyTheme();
  syncUrl();
}

function updateTiles() {
  tilesDirty = false;
  if (!tiles || !app.photo) return;
  const rect = canvas.getBoundingClientRect();
  const corners = [[rect.left, rect.top], [rect.right, rect.top], [rect.right, rect.bottom], [rect.left, rect.bottom]].map(([x, y]) => groundAt(x, y)).filter(Boolean);
  if (corners.length < 4) return;
  const xs = corners.map((point) => point[0]);
  const ys = corners.map((point) => point[1]);
  const low = core.toLatLon(app.data.meta, [Math.min(...xs), Math.min(...ys)]);
  const high = core.toLatLon(app.data.meta, [Math.max(...xs), Math.max(...ys)]);
  tiles.update(low.lat, low.lon, high.lat, high.lon, viewHeight() / (canvas.clientHeight * Math.min(devicePixelRatio || 1, 2)));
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
  const ride = { bus: [1, BUS, 0.5], tram: [2, TRAM, 0.95], train: [2.1, TRAIN, 0.95] };
  // Les bus d'abord, le rail par-dessus.
  for (const pass of ["bus", "tram", "train"]) {
    for (let state = 0; state < graph.count; state += 1) {
      if (!used[state] || routeFamily(graph.route[state]) !== pass) continue;
      const before = prev[state];
      if (before === -1) {
        list.add(root, at(state, seedWalk[state]), 1, WALK, 5, 0.6);
        list.add(at(state, seedWalk[state]), at(state, dist[state]), 1.2, OCHRE, 0, 0.8);
      } else if (graph.station[before] === graph.station[state]) {
        list.add(at(before, dist[before]), at(state, dist[state]), 1.2, OCHRE, 0, 0.8);
      } else if (graph.route[before] === graph.route[state]) {
        const [width, color, alpha] = ride[pass];
        list.add(at(before, dist[before]), at(state, dist[state]), width, color, 0, alpha);
      } else {
        list.add(at(before, dist[before]), at(state, dist[state]), 1, WALK, 5, 0.6);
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
  const walkSpeed = app.data.meta.walkMetersPerMinute;
  const at = (state) => app.data.stations[graph.station[state]].point;
  if (!chain.length) return [{ kind: "walk", a: app.from.point, ta: 0, b: to, tb: itinerary.minutes, meters: itinerary.minutes * walkSpeed }];
  const legs = [];
  const first = chain[0];
  legs.push({ kind: "walk", a: app.from.point, ta: 0, b: at(first), tb: seedWalk[first], meters: seedWalk[first] * walkSpeed });
  legs.push({ kind: "wait", a: at(first), ta: seedWalk[first], b: at(first), tb: dist[first], meters: 0 });
  for (let i = 1; i < chain.length; i += 1) {
    const before = chain[i - 1];
    const state = chain[i];
    const kind = graph.station[before] === graph.station[state] ? "wait" : graph.route[before] === graph.route[state] ? "ride" : "walk";
    legs.push({ kind, a: at(before), ta: dist[before], b: at(state), tb: dist[state], meters: hypot(at(before), at(state)), route: graph.route[state] });
  }
  const last = chain[chain.length - 1];
  const out = dist[last] + graph.access[last];
  legs.push({ kind: "walk", a: at(last), ta: dist[last], b: to, tb: itinerary.minutes, meters: (itinerary.minutes - out) * walkSpeed });
  return legs;
}

function buildTrip() {
  const list = strokeList();
  if (app.to && app.itinerary) {
    const style = { ride: [3.8, ACCENT, 0], walk: [2.2, ACCENT, 6], wait: [2.6, OCHRE, 0], drive: [3, CARS, 0], park: [1.8, CARS, 3] };
    const car = (app.car?.trip?.legs ?? []).map((leg) => ({ ...leg, kind: leg.kind === "wait" ? "park" : leg.kind }));
    // La voiture dessous, le fil choisi dessus ; chaque fil d'abord en liseré, puis en couleur.
    for (const legs of [car, app.legs]) {
      for (const casing of [true, false]) {
        for (const leg of legs) {
          const [width, color, dash] = style[leg.kind];
          if (casing && dash) continue;
          list.add(scenePoint(leg.a, leg.ta), scenePoint(leg.b, leg.tb), casing ? width + 3 : width, casing ? PAPER : color, dash, casing ? 0.92 : 1);
        }
      }
    }
    // Le fil à plomb : de l'instant d'arrivée jusqu'au lieu, sur la carte.
    const top = Math.max(app.itinerary.minutes, Number.isFinite(app.car?.trip?.minutes) ? app.car.trip.minutes : 0);
    list.add(scenePoint(app.to.point, 0), scenePoint(app.to.point, top), 1.2, ACCENT, 4, 1);
  }
  strokes.trip.set(list);
  strokes.tripShadow.set(list);
}

/** Valeur d'une grille (temps en transports ou en voiture) sous un point, ou NaN hors de la terre. */
function gridValue(values, point) {
  const { bounds, gridCols: cols, gridRows: rows } = app.data.meta;
  const col = Math.floor(((point[0] - bounds[0]) / (bounds[2] - bounds[0])) * cols);
  const row = Math.floor(((point[1] - bounds[1]) / (bounds[3] - bounds[1])) * rows);
  if (col < 0 || row < 0 || col >= cols || row >= rows) return NaN;
  return values[row * cols + col];
}

function recompute() {
  app.solution = app.model.solveFrom(app.from.point, { includeBus: app.modes.bus, includeRail: app.modes.rail });
  app.grid = core.computeGrid(app.model, app.data, app.solution);
  const { cols, rows } = app.grid;
  app.car = null;
  if (app.modes.car && app.roads) {
    const solution = app.roads.solveFrom(app.from.point);
    app.car = { solution, grid: app.roads.gridTimes(solution, app.data), trip: null };
  }
  // Hors de la terre, les valeurs des rives sont prolongées : pas de fausse courbe le long des frontières.
  fillTimeTexture(
    shared.time.value,
    core.fillGaps(app.grid.times, cols, rows, 10),
    core.fillGaps(app.grid.smooth, cols, rows, 10),
    app.car ? core.fillGaps(core.smoothGrid(core.smoothGrid(app.car.grid, cols, rows), cols, rows), cols, rows, 10) : null,
  );
  ground.uCarOn.value = app.car ? 1 : 0;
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
    if (app.car) app.car.trip = app.roads.legsTo(app.car.solution, app.to.point);
  } else {
    app.itinerary = null;
    app.legs = [];
    if (app.car) app.car.trip = null;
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

/** Coche ou décoche un mode. La voiture charge son graphe routier la première fois. */
async function setMode(mode, on) {
  app.modes[mode] = on;
  if (!app.modes.rail && !app.modes.bus) {
    app.modes[mode] = true;
    $(`${mode}Toggle`).checked = true;
    return toast(t("wow_need_mode"));
  }
  if (mode === "car" && on && !app.roads) {
    $("carNote").textContent = t("wow_car_loading");
    try {
      const response = await fetch(dataUrl(`${CITY.slug}-roads`, CITY.roadsVersion));
      if (!response.ok) throw new Error(`routes: ${response.status}`);
      app.roads = createRoads(await response.json());
    } catch (error) {
      console.error(error);
      app.modes.car = false;
      $("carToggle").checked = false;
      $("carNote").textContent = "";
      return toast(t("load_error"));
    }
  }
  $("carNote").textContent = app.modes.car ? t("wow_car_note", { flow: 85, start: CAR.startMinutes, park: CAR.parkMinutes }) : "";
  $("carKey").hidden = !app.modes.car;
  if (!app.from) return undefined;
  recompute();
  if (mode !== "car") grow(900);
  syncUrl();
  requestRender();
  return undefined;
}

// --- Panneaux -----------------------------------------------------------------------------

function updateReach() {
  if (!app.grid) return;
  let land = 0;
  let reached = 0;
  let byCar = 0;
  app.grid.times.forEach((minutes, index) => {
    if (minutes !== minutes) return;
    land += 1;
    if (minutes <= app.budget) reached += 1;
    if (app.car && app.car.grid[index] <= app.budget) byCar += 1;
  });
  let stops = 0;
  for (const minutes of app.solution.stationTime) if (minutes <= app.budget) stops += 1;
  const cell = ((app.data.meta.bounds[2] - app.data.meta.bounds[0]) / app.data.meta.gridCols / 1000) ** 2;
  $("budgetValue").textContent = String(app.budget);
  $("reachShare").textContent = `${Math.round((reached / land) * 100)} %`;
  $("reachText").textContent = t("wow_reach", { km: Math.round(reached * cell).toLocaleString(LANG), stops: stops.toLocaleString(LANG), total: app.data.stations.length.toLocaleString(LANG) });
  $("carReach").hidden = !app.car;
  if (app.car) $("carReach").textContent = t("wow_car_reach", { percent: Math.round((byCar / land) * 100) });
}

const SVG = "http://www.w3.org/2000/svg";
function svg(name, attributes = {}, text = null) {
  const element = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
  if (text !== null) element.textContent = text;
  return element;
}

/** Le fil déplié : distance parcourue à l'horizontale, minutes à la verticale, comme un graphique de marche.
 * Avec la voiture, son fil est tracé sur les mêmes axes. */
function drawChart() {
  const chart = $("tripChart");
  chart.replaceChildren();
  const carTrip = Number.isFinite(app.car?.trip?.minutes) ? app.car.trip : null;
  const length = (legs) => legs.reduce((sum, leg) => sum + leg.meters, 0);
  const total = Math.max(app.itinerary.minutes, carTrip?.minutes ?? 0);
  const meters = Math.max(length(app.legs), carTrip ? length(carTrip.legs) : 0) || 1;
  const box = { left: 30, right: 306, top: 12, bottom: 132 };
  const x = (m) => box.left + (m / meters) * (box.right - box.left);
  const y = (minutes) => box.bottom - (minutes / total) * (box.bottom - box.top);
  const step = total > 90 ? 30 : total > 40 ? 15 : total > 15 ? 10 : 5;
  for (let minutes = 0; minutes <= total; minutes += step) {
    chart.append(svg("line", { x1: box.left, x2: box.right, y1: y(minutes), y2: y(minutes), class: minutes ? "grid" : "axis" }));
    chart.append(svg("text", { x: box.left - 6, y: y(minutes) + 3.5, class: "tick", "text-anchor": "end" }, String(minutes)));
  }
  chart.append(svg("text", { x: box.left, y: 148, class: "tick" }, "0 km"));
  chart.append(svg("text", { x: box.right, y: 148, class: "tick", "text-anchor": "end" }, `${(meters / 1000).toLocaleString(LANG, { maximumFractionDigits: 1 })} km`));
  if (carTrip) {
    let run = 0;
    const points = [`${x(0)},${y(0)}`];
    for (const leg of carTrip.legs) {
      run += leg.meters;
      points.push(`${x(run).toFixed(1)},${y(leg.tb).toFixed(1)}`);
    }
    chart.append(svg("polyline", { points: points.join(" "), class: "leg car" }));
    chart.append(svg("circle", { cx: x(run), cy: y(carTrip.minutes), r: 3, class: "dot car" }));
  }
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
  chart.append(svg("circle", { cx: x(run), cy: y(app.itinerary.minutes), r: 3.2, class: "dot to" }));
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
  const carMinutes = app.car?.trip?.minutes;
  $("tripCar").hidden = !Number.isFinite(carMinutes);
  if (Number.isFinite(carMinutes)) {
    const gap = Math.round(app.itinerary.minutes) - Math.round(carMinutes);
    $("tripCarMinutes").textContent = formatMinutes(carMinutes);
    $("tripCarGap").textContent = gap > 0 ? t("wow_car_faster", { minutes: gap }) : gap < 0 ? t("wow_car_slower", { minutes: -gap }) : t("wow_car_same");
  }
  drawChart();
  $("tripSteps").replaceChildren(...app.itinerary.steps.map((step) => {
    const item = document.createElement("li");
    item.className = step.kind;
    const text = document.createElement("span");
    text.className = "step-text";
    if (step.kind === "ride") {
      const badge = document.createElement("b");
      badge.className = routeFamily(step.route);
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
    const groundPoint = screenOf(app.to.point);
    label("toGround", "pin to", groundPoint, []);
    reserve(groundPoint, 24, 24);
    const at = screenOf(app.to.point, app.itinerary.minutes);
    label("toFlag", "flag", at, [formatMinutes(app.itinerary.minutes), app.to.label.length > 34 ? `${app.to.label.slice(0, 32)}…` : app.to.label]);
    reserve([at[0] + 70, at[1] - 30], 170, 50);
    if (Number.isFinite(app.car?.trip?.minutes)) {
      const carAt = screenOf(app.to.point, app.car.trip.minutes);
      label("carFlag", "flag car", carAt, [formatMinutes(app.car.trip.minutes), t("wow_car")]);
      reserve([carAt[0] - 45, carAt[1] - 20], 90, 40);
    }
  }
  if (app.hover) {
    const at = screenOf(app.hover.point, app.hover.minutes);
    const car = app.car ? gridValue(app.car.grid, app.hover.point) : NaN;
    label("hover", app.hover.minutes > app.budget ? "probe beyond" : "probe", at, [formatMinutes(app.hover.minutes), car === car ? t("wow_car_short", { time: formatMinutes(car) }) : ""]);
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
  if (!app.ready) return;
  const params = new URLSearchParams();
  if (app.from) params.set("from", formatPair(app.from.point));
  if (app.to) params.set("to", formatPair(app.to.point));
  if (app.modes.bus) params.set("bus", "1");
  if (!app.modes.rail) params.set("rail", "0");
  if (app.modes.car) params.set("car", "1");
  if (app.budget !== DEFAULT_BUDGET) params.set("max", String(app.budget));
  if (!app.photo) params.set("fond", "relief");
  if (app.themeChosen) params.set("theme", app.theme);
  const query = params.toString().replaceAll("%2C", ",");
  history.replaceState(null, "", query ? `?${query}` : location.pathname);
  for (const link of document.querySelectorAll("a[data-language], a[data-keep-state]")) link.search = location.search;
}

async function restoreFromUrl() {
  const params = new URLSearchParams(location.search);
  app.modes.bus = params.get("bus") === "1";
  app.modes.rail = params.get("rail") !== "0" || !app.modes.bus;
  $("busToggle").checked = app.modes.bus;
  $("railToggle").checked = app.modes.rail;
  const max = Number(params.get("max"));
  if (max >= 10 && max <= 120 && max % 5 === 0) app.budget = max;
  $("budgetRange").value = String(app.budget);
  paintBudgetBands();
  const from = parsePair(params.get("from"));
  if (!from || !setFrom(from)) setFrom(toWorld(CITY.defaultFrom.lat, CITY.defaultFrom.lon), CITY.defaultFrom.label);
  const to = parsePair(params.get("to"));
  if (to) setTo(to);
  if (params.get("car") === "1") {
    $("carToggle").checked = true;
    setMode("car", true);
  }
  if (params.get("fond") !== "relief") await showPhoto(true);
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
canvas.addEventListener("contextmenu", (event) => event.preventDefault());
canvas.addEventListener("keydown", (event) => {
  if (event.key === "+" || event.key === "=") zoomBy(1.5);
  else if (event.key === "-") zoomBy(1 / 1.5);
});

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
  const minutes = point ? gridValue(app.grid.times, point) : NaN;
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
  paintBudgetBands();
  animations.delete("grow");
  app.shown = app.budget;
  updateReach();
  syncUrl();
  requestRender();
});
for (const mode of ["rail", "bus", "car"]) $(`${mode}Toggle`).addEventListener("change", (event) => setMode(mode, event.target.checked));
$("viewToggle").addEventListener("click", () => tiltTo(!app.relief));
$("tiltButton").addEventListener("click", () => {
  if (app.relief) app.tilt = (app.tilt + 1) % TILTS.length;
  tiltTo(true, 600);
});
$("zoomIn").addEventListener("click", () => zoomBy(1.6));
$("zoomOut").addEventListener("click", () => zoomBy(1 / 1.6));
$("recenter").addEventListener("click", recenter);
$("removeTo").addEventListener("click", removeTo);
$("swapFields").addEventListener("click", swapTrip);
$("replay").addEventListener("click", () => {
  app.shown = 0;
  grow(2600);
});
$("themeToggle").addEventListener("click", () => {
  app.theme = app.theme === "dark" ? "light" : "dark";
  app.themeChosen = true;
  applyTheme();
  syncUrl();
});
for (const button of $("groundMode").querySelectorAll("button")) button.addEventListener("click", () => showPhoto(button.dataset.ground === "photo"));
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

// Le thème s'applique avant le chargement : la page ne clignote pas en clair la nuit.
const urlTheme = new URLSearchParams(location.search).get("theme");
if (urlTheme === "dark" || urlTheme === "light") {
  app.theme = urlTheme;
  app.themeChosen = true;
}
applyTheme();
if (!CITY.orthoVersion) $("groundMode").hidden = true;
if (!CITY.roadsVersion) $("carToggle").closest("label").hidden = true;

async function init() {
  if (!document.createElement("canvas").getContext("webgl2")) return fail(t("webgl_missing"));
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, failIfMajorPerformanceCaveat: false });
  } catch {
    return fail(t("webgl_missing"));
  }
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

  // Fonds dessinés : le pays à environ 30 m par pixel, la ville à 5 m (10 m sur mobile). Repeints au changement de thème.
  const maxTexture = renderer.capabilities.maxTextureSize;
  const theme = sceneTheme();
  paintedFor = theme;
  for (const [kind, raw, size] of [["country", country, MOBILE ? 2048 : 2880], ["city", city, MOBILE ? 1024 : 2048]]) {
    const terrain = decodeTerrain(raw);
    const texture = baseTexture(paintBase(app.data, terrain, Math.min(maxTexture, size), theme.look[kind]), renderer);
    painted.push({ kind, terrain, size: Math.min(maxTexture, size), texture });
    if (kind === "country") ground.uMask.value = texture;
    flat.add(groundMesh(terrain.bounds, origin, groundMaterial(texture, origin, shared, ground, false), kind === "country" ? 0 : 1));
  }
  buildGroundLines();
  preparePlaces();

  // Gestes de carte : glisser déplace, la molette ou le pincement zoome sous le pointeur, le clic droit ou deux
  // doigts tournent et inclinent, dans des bornes. Une inertie légère prolonge le geste.
  controls = new OrbitControls(camera, canvas);
  controls.enableDamping = !CALM;
  controls.dampingFactor = 0.16;
  controls.screenSpacePanning = false;
  controls.mouseButtons = { LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.ROTATE };
  controls.touches = { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_ROTATE };
  controls.zoomToCursor = true;
  controls.zoomSpeed = 1.3;
  controls.rotateSpeed = 0.6;
  controls.minZoom = 0.85;
  controls.maxZoom = 24;
  controls.maxPolarAngle = THREE.MathUtils.degToRad(70);
  controls.minAzimuthAngle = -1.35;
  controls.maxAzimuthAngle = 1.35;
  controls.keyPanSpeed = 24;
  controls.listenToKeyEvents(canvas);
  controls.addEventListener("change", () => {
    tilesDirty = true;
    requestRender();
  });
  controls.addEventListener("start", () => {
    animations.delete("tilt");
    animations.delete("reveal");
    animations.delete("zoom");
  });

  new ResizeObserver(resize).observe(canvas);
  resize();
  app.ready = true;
  applyTheme();
  await restoreFromUrl();
  syncUrl();

  camera.zoom = startZoom();
  camera.updateProjectionMatrix();
  const [x, z] = startTarget(camera.zoom);
  controls.target.set(x, 0, z);
  // L'entrée : la carte vue de dessus bascule, et le graphique pousse depuis le départ.
  setCameraAngles(0.0005, START_AZIMUTH);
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
