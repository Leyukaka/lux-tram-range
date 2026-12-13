import * as THREE from "./vendor/three-0.186.1/three.module.js";
import { OrbitControls } from "./vendor/three-0.186.1/addons/OrbitControls.js";
import { Line2 } from "./vendor/three-0.186.1/addons/Line2.js";
import { LineGeometry } from "./vendor/three-0.186.1/addons/LineGeometry.js";
import { LineMaterial } from "./vendor/three-0.186.1/addons/LineMaterial.js";
import { decode } from "./data-format.mjs";
import { createModel, hypot } from "./solver.mjs";
import * as core from "./map-core.mjs";
// Vue 3D (essai, R17) : la carte des temps posée sur le relief LiDAR, avec le tram, les trains et les lignes de la
// Ville. Les temps, la carte de chaleur, les isochrones et l'itinéraire viennent des mêmes fonctions que la 2D.

const I18N = JSON.parse(document.getElementById("i18n").textContent);
function t(key, vars = {}) {
  const text = I18N.messages[key] ?? I18N.fallback[key] ?? key;
  return text.replace(/\{(\w+)\}/g, (_, name) => String(vars[name] ?? `{${name}}`));
}
const CITY = JSON.parse(document.getElementById("city-config").textContent);
const dataUrl = (name, version) => new URL(`./data/${name}.json?v=${version}`, import.meta.url);
const GEOCODER_URL = "https://map.geoportail.lu/fulltextsearch";

// Couleurs fixes en minutes (map-core.mjs) ; le curseur règle seulement jusqu'où la carte est colorée.
const DEFAULT_MAX = CITY.defaultMax ?? 90;
const SCALE_MAX = CITY.scaleMax ?? 120;
const ISOCHRONE_OPTIONS = [15, 30, 45, 60];
const REACH_MINUTES = 30;
const HEAT_ALPHA = { day: 0.78, night: 0.88 };
const LAND_RGB = { day: [228, 226, 220], night: [16, 21, 31] }; // COLORS.*.land, pour la légende
const BASE_HEIGHT = 100; // mètres : le relief est exagéré au-dessus de ce niveau
const NODATA_HEIGHT = 60; // hors du pays : le socle descend sous le relief
const BRIDGE_REACH = 300; // mètres de part et d'autre : une ligne garde la hauteur des rives pour franchir une vallée
const LINE_LIFT = 8;
const CLICK_SLOP = { mouse: 5, touch: 12 };
const MOBILE = matchMedia("(pointer: coarse)").matches || Math.min(screen.width, screen.height) < 700;
const MAX_VEHICLES = MOBILE ? 120 : 300;
const IDLE_MS = 20000; // véhicules figés après 20 s sans geste : pas de rendu permanent pour rien
const MAX_LANDMARKS = MOBILE ? 10 : 16;

const COLORS = {
  day: { background: "#f1efe9", land: "#e4e2dc", water: "#bcd7e8", waterMask: "rgba(188, 215, 232, 0.5)", park: "rgba(120, 180, 90, 0.18)", outline: "rgba(255, 255, 255, 0.9)", contour: "#111111", halo: "#ffffff", from: "#3aa70b", to: "#111111", route: "#111111" },
  night: { background: "#070a10", land: "#10151f", water: "#0a1626", waterMask: "rgba(10, 22, 38, 0.5)", park: "rgba(80, 140, 90, 0.12)", outline: "rgba(150, 170, 200, 0.35)", contour: "#e8e8e8", halo: "#070a10", from: "#59e21c", to: "#ffffff", route: "#ffffff" },
};
// Bus de la Ville : 12 teintes par numéro de ligne, voisines éloignées (des lignes distantes de 12 partagent une teinte :
// cliquer une pastille isole sa ligne).
const BUS_COLORS = ["#1565C0", "#EF6C00", "#00838F", "#C62828", "#2E7D32", "#AD1457", "#283593", "#F9A825", "#00897B", "#6D4C41", "#D81B60", "#558B2F"];

const $ = (id) => document.getElementById(id);
const canvas = $("sceneCanvas");
const stage = $("mapStage");

const app = {
  data: null,
  model: null,
  lines: null,
  terrain: {},
  from: null,
  to: null,
  includeBus: true,
  showNightLines: false,
  showBusLines: true,
  relief: "auto", // exagération du relief : "auto" (selon la distance) ou un facteur fixe
  // Coupés par défaut sur mobile (batterie) et si l'utilisateur demande moins d'animations.
  showVehicles: !MOBILE && !matchMedia("(prefers-reduced-motion: reduce)").matches,
  isolated: null, // ligne de la Ville isolée par sa pastille (affichage seul)
  night: false,
  heatFrom: "from", // la carte des temps part du départ ou de l'arrivée, comme en 2D (carte=arrivee)
  maxMinutes: DEFAULT_MAX,
  autoIsochrones: true, // 15/30 sur la ville, 30/60 sur le pays, tant que l'utilisateur ne les choisit pas
  isochrones: [15, 30],
  heatKey: null,
  itinerary: null,
  solution: null,
  grid: null,
};

// --- Textes et petites fonctions ------------------------------------------------

function formatMinutes(minutes) {
  if (!Number.isFinite(minutes)) return t("empty");
  if (minutes < 1) return t("under_minute");
  if (minutes < 60) return t("minutes", {n: Math.round(minutes)});
  const hours = Math.floor(minutes / 60);
  return t("hours", {hours, minutes: String(Math.round(minutes - hours * 60)).padStart(2, "0")});
}

// Texte noir ou blanc selon le contraste WCAG, comme site/app.js et build_pages.py.
function contrastText(hex) {
  const rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const linear = rgb.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  const luminance = linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
  return (luminance + 0.05) / (0.0056 + 0.05) >= 1.05 / (luminance + 0.05) ? "#111" : "#fff";
}

function lighten(hex, amount) {
  const c = new THREE.Color(hex);
  return "#" + c.lerp(new THREE.Color("#ffffff"), amount).getHexString();
}

const toWorld = (lat, lon) => core.toWorld(app.data.meta, lat, lon);
const toLatLon = (point) => core.toLatLon(app.data.meta, point);
const palette = () => (app.night ? COLORS.night : COLORS.day);

function toast(message) {
  const element = $("toast");
  element.textContent = message;
  element.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (element.hidden = true), 2600);
}

function fail(message) {
  $("fallbackText").textContent = message;
  $("fallback3d").hidden = false;
  $("mapCard").setAttribute("aria-busy", "false");
}

// --- Relief -----------------------------------------------------------------------

/** Grille de hauteurs (mètres, NaN hors du pays) depuis le fichier de build_terrain.py. */
function decodeTerrain(raw) {
  const { cols, rows, bounds } = raw;
  const heights = new Float32Array(cols * rows);
  raw.rowsDelta.forEach((row, r) => {
    let value = 0;
    row.forEach((delta, c) => {
      value = c === 0 ? delta : value + delta;
      heights[r * cols + c] = value === 0 ? NaN : value / 10;
    });
  });
  return { cols, rows, bounds, heights };
}

function sampleGrid(grid, x, y) {
  const [left, bottom, right, top] = grid.bounds;
  const fx = ((x - left) / (right - left)) * grid.cols - 0.5;
  const fy = ((y - bottom) / (top - bottom)) * grid.rows - 0.5;
  if (fx < 0 || fy < 0 || fx > grid.cols - 1 || fy > grid.rows - 1) return NaN;
  const c = Math.min(Math.floor(fx), grid.cols - 2);
  const r = Math.min(Math.floor(fy), grid.rows - 2);
  const u = fx - c;
  const v = fy - r;
  const at = (rr, cc) => grid.heights[rr * grid.cols + cc];
  const h00 = at(r, c), h01 = at(r, c + 1), h10 = at(r + 1, c), h11 = at(r + 1, c + 1);
  if (h00 !== h00 || h01 !== h01 || h10 !== h10 || h11 !== h11) {
    const valid = [h00, h01, h10, h11].filter((h) => h === h);
    return valid.length ? valid.reduce((a, b) => a + b, 0) / valid.length : NaN;
  }
  return (h00 * (1 - u) + h01 * u) * (1 - v) + (h10 * (1 - u) + h11 * u) * v;
}

/** Altitude d'un point du monde : la grille fine de la ville, sinon celle du pays. */
function groundHeight(x, y) {
  const fine = sampleGrid(app.terrain.city, x, y);
  if (fine === fine) return fine;
  const coarse = sampleGrid(app.terrain.country, x, y);
  return coarse === coarse ? coarse : NODATA_HEIGHT;
}

// --- Scène --------------------------------------------------------------------------

let renderer;
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(40, 1, 20, 500000);
const relief = new THREE.Group(); // échelle verticale = exagération du relief
scene.add(relief);
const hemisphere = new THREE.HemisphereLight("#ffffff", "#8a8f86", 2.2);
const sun = new THREE.DirectionalLight("#fff4e0", 1.1);
sun.position.set(-1, 1.2, -0.8); // nord-ouest, convention cartographique
scene.add(hemisphere, sun);
let controls;
let origin = [0, 0];
const lineMaterials = new Set();
const surfaces = []; // { bounds, mesh, canvas, base, texture }
let lineGroup = new THREE.Group();
let routeGroup = new THREE.Group();
let vehicles = null;
relief.add(lineGroup, routeGroup);

const toScene = (x, y, h) => new THREE.Vector3(x - origin[0], h - BASE_HEIGHT, -(y - origin[1]));

function buildSurface(bounds, cols, rows, under = null) {
  const [left, bottom, right, top] = bounds;
  // Sous l'emprise de la ville (rétrécie d'une maille), le maillage grossier du pays passe 150 m plus bas : sinon ses
  // facettes percent le maillage fin dans les vallées.
  const margin = Math.max((right - left) / (cols - 1), (top - bottom) / (rows - 1));
  const hidden = (x, y) => under && x > under[0] + margin && x < under[2] - margin && y > under[1] + margin && y < under[3] - margin;
  const positions = new Float32Array(cols * rows * 3);
  const uvs = new Float32Array(cols * rows * 2);
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const x = left + ((right - left) * c) / (cols - 1);
      const y = bottom + ((top - bottom) * r) / (rows - 1);
      const i = r * cols + c;
      const p = toScene(x, y, groundHeight(x, y) - (hidden(x, y) ? 150 : 0));
      positions.set([p.x, p.y, p.z], i * 3);
      uvs.set([c / (cols - 1), r / (rows - 1)], i * 2);
    }
  }
  const index = new Uint32Array((cols - 1) * (rows - 1) * 6);
  let k = 0;
  for (let r = 0; r < rows - 1; r += 1) {
    for (let c = 0; c < cols - 1; c += 1) {
      const a = r * cols + c;
      index.set([a, a + 1, a + cols, a + 1, a + cols + 1, a + cols], k);
      k += 6;
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(index, 1));
  geometry.computeVertexNormals();
  return geometry;
}

// Le sol est peint dans un shader, pour chaque pixel : fond (terre, eau, parcs, limites) depuis une texture fixe,
// ombrage tiré de la grille de relief (10 m en ville), carte des temps et isochrones tirées de la grille des temps
// (même calcul et même palette que la 2D, interpolées sur le GPU : nettes à tous les zooms, traits de 2 px).
const TERRAIN_VERTEX = `
  varying vec2 vLocal;
  varying vec2 vUv;
  varying float vDepth;
  void main() {
    vLocal = vec2(position.x, -position.z);
    vUv = uv;
    vec4 view = modelViewMatrix * vec4(position, 1.0);
    vDepth = -view.z;
    gl_Position = projectionMatrix * view;
  }
`;

const TERRAIN_FRAGMENT = `
  uniform sampler2D baseMap;
  uniform sampler2D heightMap;
  uniform sampler2D heatMap;
  uniform vec4 heightRect;
  uniform vec2 heightCell;
  uniform vec4 heatRect;
  uniform float exaggeration;
  uniform vec3 sunDirection;
  uniform vec2 shade;
  uniform float maxMinutes;
  uniform float beyondFade;
  uniform float heatAlpha;
  uniform float heatOn;
  uniform vec3 stops[7];
  uniform float stopAt[7];
  uniform vec4 isochrones;
  uniform vec3 contourColor;
  uniform vec3 haloColor;
  uniform vec3 backgroundColor;
  uniform vec2 fog;
  varying vec2 vLocal;
  varying vec2 vUv;
  varying float vDepth;

  vec3 palette(float minutes) {
    minutes = max(minutes, 0.0);
    for (int i = 1; i < 7; i++) {
      if (minutes <= stopAt[i]) return mix(stops[i - 1], stops[i], (minutes - stopAt[i - 1]) / (stopAt[i] - stopAt[i - 1]));
    }
    return stops[6];
  }

  void main() {
    vec4 base = texture2D(baseMap, vUv);
    vec3 color = base.a < 0.25 ? backgroundColor : base.rgb;
    float land = step(0.75, base.a);

    vec2 h = (vLocal - heightRect.xy) / (heightRect.zw - heightRect.xy);
    vec2 texel = 1.0 / vec2(textureSize(heightMap, 0));
    float hl = texture2D(heightMap, h - vec2(texel.x, 0.0)).r;
    float hr = texture2D(heightMap, h + vec2(texel.x, 0.0)).r;
    float hd = texture2D(heightMap, h - vec2(0.0, texel.y)).r;
    float hu = texture2D(heightMap, h + vec2(0.0, texel.y)).r;
    vec3 normal = normalize(vec3((hl - hr) * exaggeration / (2.0 * heightCell.x), 1.0, (hu - hd) * exaggeration / (2.0 * heightCell.y)));
    float light = clamp(dot(normal, sunDirection), 0.0, 1.0);
    // Ombrage relatif au sol plat (1 à plat) : fort sur le fond nu, adouci sous la carte des temps pour que les
    // couleurs gardent leur sens (environ 15 %).
    float relief = min(mix(shade.x, shade.y, light) / mix(shade.x, shade.y, sunDirection.y), 1.12);

    vec4 heat = texture2D(heatMap, (vLocal - heatRect.xy) / (heatRect.zw - heatRect.xy));
    float painted = 0.0;
    if (heatOn > 0.5 && land > 0.5 && heat.g >= 0.25) {
      float minutes = heat.r / heat.g;
      float beyond = minutes / maxMinutes - 1.0;
      float alpha = beyond <= 0.0 ? 1.0 : clamp(1.0 - beyond / beyondFade, 0.0, 1.0);
      painted = heatAlpha * alpha;
      color = mix(color, palette(minutes), painted);
    }
    color *= mix(relief, 1.0 + (relief - 1.0) * 0.45, painted);

    if (land > 0.5 && heat.g > 0.99) {
      float s = heat.b;
      float width = max(fwidth(s), 1e-4);
      for (int i = 0; i < 4; i++) {
        float level = isochrones[i];
        if (level <= 0.0) continue;
        float d = abs(s - level) / width;
        if (d < 1.1) color = contourColor;
        else if (d < 2.3) color = mix(haloColor, color, 0.25);
      }
    }
    color = mix(color, backgroundColor, smoothstep(fog.x, fog.y, vDepth));
    gl_FragColor = vec4(color, 1.0);
  }
`;

const toHalf = THREE.DataUtils.toHalfFloat;

/** Texture de hauteurs (mètres au-dessus de BASE_HEIGHT, demi-flottants filtrables) d'une grille de relief. */
function heightTexture(grid) {
  const data = new Uint16Array(grid.cols * grid.rows);
  grid.heights.forEach((h, i) => (data[i] = toHalf((h === h ? h : NODATA_HEIGHT) - BASE_HEIGHT)));
  const texture = new THREE.DataTexture(data, grid.cols, grid.rows, THREE.RedFormat, THREE.HalfFloatType);
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

// Valeurs sRGB brutes, sans passer par THREE.Color (qui les linéarise) : le shader écrit tel quel, comme le fond de scène.
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
const heatTexture = { texture: null };

function sharedUniforms() {
  return {
    heatMap: { value: null },
    heatRect: { value: new THREE.Vector4() },
    exaggeration: { value: 1 },
    sunDirection: { value: new THREE.Vector3(-1, 1.1, -1).normalize() },
    shade: { value: new THREE.Vector2(0.62, 1.1) },
    maxMinutes: { value: DEFAULT_MAX },
    beyondFade: { value: core.BEYOND_FADE },
    heatAlpha: { value: HEAT_ALPHA.day },
    heatOn: { value: 1 },
    stops: { value: core.PALETTE.map(([, c]) => new THREE.Vector3(...c.map((v) => v / 255))) },
    stopAt: { value: core.PALETTE.map(([stop]) => stop) },
    isochrones: { value: new THREE.Vector4() },
    contourColor: { value: new THREE.Vector3() },
    haloColor: { value: new THREE.Vector3() },
    backgroundColor: { value: new THREE.Vector3() },
    fog: { value: new THREE.Vector2(1e9, 2e9) },
  };
}
const uniforms = sharedUniforms();

function addSurface(bounds, step, maxTexture, behind, under = null, grid = null) {
  const cols = Math.round((bounds[2] - bounds[0]) / step) + 1;
  const rows = Math.round((bounds[3] - bounds[1]) / step) + 1;
  const baseCanvas = document.createElement("canvas");
  const fit = maxTexture / Math.max(bounds[2] - bounds[0], bounds[3] - bounds[1]);
  baseCanvas.width = Math.round((bounds[2] - bounds[0]) * fit);
  baseCanvas.height = Math.round((bounds[3] - bounds[1]) * fit);
  const base = new THREE.CanvasTexture(baseCanvas);
  base.colorSpace = THREE.NoColorSpace;
  base.premultiplyAlpha = false;
  base.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  const [ol, ob, or_, ot] = grid.bounds;
  const material = new THREE.ShaderMaterial({
    vertexShader: TERRAIN_VERTEX,
    fragmentShader: TERRAIN_FRAGMENT,
    uniforms: {
      ...uniforms,
      baseMap: { value: base },
      heightMap: { value: heightTexture(grid) },
      heightRect: { value: new THREE.Vector4(ol - origin[0], ob - origin[1], or_ - origin[0], ot - origin[1]) },
      heightCell: { value: new THREE.Vector2((or_ - ol) / grid.cols, (ot - ob) / grid.rows) },
    },
  });
  if (behind) Object.assign(material, { polygonOffset: true, polygonOffsetFactor: 2, polygonOffsetUnits: 2 });
  const mesh = new THREE.Mesh(buildSurface(bounds, cols, rows, under), material);
  relief.add(mesh);
  const surface = { bounds, mesh, canvas: baseCanvas, texture: base };
  surfaces.push(surface);
  return surface;
}

/** Transforme le contexte 2D d'une texture en coordonnées monde (mètres, nord en haut). */
function worldTransform(ctx, surface) {
  const [left, bottom, right, top] = surface.bounds;
  const sx = surface.canvas.width / (right - left);
  const sy = surface.canvas.height / (top - bottom);
  ctx.setTransform(sx, 0, 0, -sy, -left * sx, top * sy);
  return sx;
}

function ringPath(path, ring) {
  ring.forEach(([x, y], i) => (i ? path.lineTo(x, y) : path.moveTo(x, y)));
  path.closePath();
}

/** Fond fixe d'une surface : terre et parcs opaques (la carte des temps s'y pose), eau à demi, hors du pays transparent. */
function paintBase(surface) {
  const colors = palette();
  const ctx = surface.canvas.getContext("2d");
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, surface.canvas.width, surface.canvas.height);
  const scale = worldTransform(ctx, surface);
  const land = new Path2D();
  for (const commune of app.data.boroughs) for (const polygon of commune.polygons) for (const ring of polygon) ringPath(land, ring);
  ctx.fillStyle = colors.land;
  ctx.fill(land, "evenodd");
  const parks = new Path2D();
  for (const polygon of app.data.parks) for (const ring of polygon) ringPath(parks, ring);
  ctx.fillStyle = colors.park;
  ctx.fill(parks, "evenodd");
  const water = new Path2D();
  for (const polygon of app.data.water) for (const ring of polygon) ringPath(water, ring);
  // L'eau efface la terre (destination-out), puis est peinte à demi transparente : le shader n'y pose pas les temps.
  ctx.globalCompositeOperation = "destination-out";
  ctx.fill(water, "evenodd");
  ctx.globalCompositeOperation = "source-over";
  ctx.fillStyle = colors.waterMask;
  ctx.fill(water, "evenodd");
  const outlines = new Path2D();
  for (const commune of app.data.boroughs) for (const ring of commune.outline) ringPath(outlines, ring);
  ctx.strokeStyle = colors.outline;
  ctx.lineWidth = 1.2 / scale;
  ctx.stroke(outlines);
  surface.texture.needsUpdate = true;
}

/** Envoie au GPU la grille des temps : R = temps x validité, G = validité, B = temps lissé (isochrones). */
function paintSurfaces() {
  if (!app.grid) return;
  const { cols, rows, times, smooth } = app.grid;
  const filled = core.fillGaps(times, cols, rows, 2); // comme heatPixels : un cran hors de la terre
  const data = new Uint16Array(cols * rows * 4);
  for (let i = 0; i < cols * rows; i += 1) {
    const valid = filled[i] === filled[i] ? 1 : 0;
    data[i * 4] = toHalf(valid ? filled[i] : 0);
    data[i * 4 + 1] = toHalf(valid);
    data[i * 4 + 2] = toHalf(smooth[i] === smooth[i] ? smooth[i] : 999);
    data[i * 4 + 3] = toHalf(1);
  }
  if (!heatTexture.texture || heatTexture.texture.image.width !== cols) {
    heatTexture.texture?.dispose();
    heatTexture.texture = new THREE.DataTexture(data, cols, rows, THREE.RGBAFormat, THREE.HalfFloatType);
    heatTexture.texture.magFilter = THREE.LinearFilter;
    heatTexture.texture.minFilter = THREE.LinearFilter;
  } else {
    heatTexture.texture.image.data = data;
  }
  heatTexture.texture.needsUpdate = true;
  const [left, bottom, right, top] = app.data.meta.bounds;
  uniforms.heatMap.value = heatTexture.texture;
  uniforms.heatRect.value.set(left - origin[0], bottom - origin[1], right - origin[0], top - origin[1]);
  updateUniforms();
}

/** Échelle, isochrones et couleurs d'ambiance du shader. */
function updateUniforms() {
  const colors = palette();
  uniforms.maxMinutes.value = app.maxMinutes;
  const levels = [...app.isochrones].slice(0, 4);
  uniforms.isochrones.value.set(levels[0] ?? 0, levels[1] ?? 0, levels[2] ?? 0, levels[3] ?? 0);
  uniforms.heatAlpha.value = app.night ? HEAT_ALPHA.night : HEAT_ALPHA.day;
  uniforms.contourColor.value.set(...rgb(colors.contour));
  uniforms.haloColor.value.set(...rgb(colors.halo));
  uniforms.backgroundColor.value.set(...rgb(colors.background));
  uniforms.shade.value.set(...(app.night ? [0.55, 1.15] : [0.62, 1.1]));
  requestRender();
}

// --- Lignes ------------------------------------------------------------------------

/** Hauteur d'une ligne : celle des rives pour franchir une vallée (maximum à gauche et à droite sur BRIDGE_REACH). */
function lineHeights(points) {
  const ground = points.map(([x, y]) => groundHeight(x, y));
  const along = [0];
  for (let i = 1; i < points.length; i += 1) along.push(along[i - 1] + hypot(points[i - 1], points[i]));
  return ground.map((h, i) => {
    let left = h;
    let right = h;
    for (let k = i; k >= 0 && along[i] - along[k] <= BRIDGE_REACH; k -= 1) left = Math.max(left, ground[k]);
    for (let k = i; k < ground.length && along[k] - along[i] <= BRIDGE_REACH; k += 1) right = Math.max(right, ground[k]);
    return Math.max(h, Math.min(left, right)) + LINE_LIFT;
  });
}

function densify(points, step) {
  const out = [points[0]];
  for (let i = 1; i < points.length; i += 1) {
    const [ax, ay] = points[i - 1];
    const [bx, by] = points[i];
    const n = Math.ceil(Math.hypot(bx - ax, by - ay) / step);
    for (let k = 1; k <= n; k += 1) out.push([ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n]);
  }
  return out;
}

function lineMaterial(color, width, extra = {}) {
  const material = new LineMaterial({ color, linewidth: width, worldUnits: false, ...extra });
  material.resolution.set(canvas.clientWidth, canvas.clientHeight);
  lineMaterials.add(material);
  return material;
}

/** Libère les géométries (partagées par le liseré et la ligne) et les matériaux d'un groupe avant de le remplacer. */
function disposeGroup(group) {
  const geometries = new Set();
  group.traverse((object) => {
    if (object.geometry) geometries.add(object.geometry);
    if (object.material) {
      lineMaterials.delete(object.material);
      object.material.dispose();
    }
  });
  for (const geometry of geometries) geometry.dispose();
}

function addLine(group, positions, color, width, { halo = true, glow = false, order = 0, opacity = 1, dashed = false } = {}) {
  const geometry = new LineGeometry();
  geometry.setPositions(positions);
  if (dashed) {
    // Marche en pointillé (tirets en mètres) ; le liseré reste plein dessous.
    const under = new Line2(geometry, lineMaterial(palette().halo, width + 2, { depthWrite: false }));
    under.renderOrder = order;
    group.add(under);
    const line = new Line2(geometry, lineMaterial(color, width, { dashed: true, dashSize: 18, gapSize: 22 }));
    line.computeLineDistances();
    line.renderOrder = order + 1;
    group.add(line);
    return;
  }
  const colors = palette();
  if (glow) {
    // Lueur de nuit : un trait large et transparent sous la ligne, sans mélange additif (qui sature en blanc).
    const light = new Line2(geometry, lineMaterial(color, width * 3, { transparent: true, opacity: 0.18, depthWrite: false }));
    light.renderOrder = order;
    group.add(light);
  } else if (halo) {
    // Le liseré n'écrit pas la profondeur : la ligne de couleur, dessinée après, passe toujours dessus.
    const under = new Line2(geometry, lineMaterial(colors.halo, width + 1.5, { depthWrite: false }));
    under.renderOrder = order;
    group.add(under);
  }
  const line = new Line2(geometry, lineMaterial(color, width, opacity < 1 ? { transparent: true, opacity, depthWrite: false } : {}));
  line.renderOrder = order + 1;
  group.add(line);
}

/** Tracés en coordonnées de scène, calculés une fois (le relief ne change pas). */
function inCity([x, y]) {
  const [left, bottom, right, top] = app.terrain.city.bounds;
  return x >= left && x <= right && y >= bottom && y <= top;
}

function prepareLines() {
  const shapes = [];
  const toPositions = (points) => {
    const dense = densify(points, 60).filter((point, i, all) => i === 0 || i === all.length - 1 || inCity(point) || i % 3 === 0);
    const heights = lineHeights(dense);
    const positions = [];
    dense.forEach(([x, y], i) => {
      const p = toScene(x, y, heights[i]);
      positions.push(p.x, p.y, p.z);
    });
    return { dense, positions };
  };
  // Les variantes de trains (par terminus) roulent souvent sur les mêmes voies : une variante dont 90 % du tracé
  // passe dans des cases de 60 m déjà couvertes n'est pas redessinée (moins de triangles, pas de scintillement).
  const covered = new Set();
  const cellOf = ([x, y]) => `${Math.floor(x / 60)},${Math.floor(y / 60)}`;
  const routes = [...app.data.routes].sort((a, b) => b.points.length - a.points.length);
  for (const route of routes) {
    const info = app.data.routeInfo[route.id];
    if (!info) continue;
    const kind = info.mode === "train" ? "train" : "tram";
    if (kind === "train") {
      const dense = densify(route.points, 30);
      if (dense.filter((point) => covered.has(cellOf(point))).length >= dense.length * 0.9) continue;
      for (const point of dense) covered.add(cellOf(point));
    }
    shapes.push({ kind, name: info.name, routeId: route.id, color: info.color, ...toPositions(route.points) });
  }
  const [vl, vb, vr, vt] = app.data.meta.viewBounds;
  const centre = [(vl + vr) / 2, (vb + vt) / 2];
  for (const line of app.lines.lines) {
    const number = parseInt(line.name.replace(/\D/g, ""), 10) || 0;
    const color = BUS_COLORS[number % BUS_COLORS.length];
    line.color = color;
    line.shapes.forEach((flat, direction) => {
      const points = [];
      let x = 0;
      let y = 0;
      for (let i = 0; i < flat.length; i += 2) {
        x += flat[i];
        y += flat[i + 1];
        points.push([x, y]);
      }
      const shape = { kind: line.night ? "night" : "bus", name: line.name, color, headway: line.headways?.[direction] ?? null, ...toPositions(points) };
      shape.centreDistance = shape.dense.reduce((sum, point) => sum + hypot(point, centre), 0) / shape.dense.length;
      shapes.push(shape);
    });
  }
  // Intervalle des lignes ferrées : deux fois l'attente moyenne au départ (horaire réel du graphe).
  const waits = new Map();
  app.data.routeStates.forEach((state) => {
    if (state.wait >= 99) return; // état de descente (ALIGHT_WAIT de build_data.py), pas une attente
    if (!waits.has(state.routeId)) waits.set(state.routeId, []);
    waits.get(state.routeId).push(state.wait);
  });
  for (const shape of shapes) {
    if (!shape.routeId) continue;
    const values = (waits.get(shape.routeId) ?? []).sort((a, b) => a - b);
    shape.headway = values.length ? Math.max(3, Math.round(values[Math.floor(values.length / 2)] * 2)) : null;
  }
  app.shapes = shapes;
}

function drawLines() {
  relief.remove(lineGroup);
  disposeGroup(lineGroup);
  lineGroup = new THREE.Group();
  const night = app.night;
  for (const shape of app.shapes) {
    const bus = shape.kind === "bus" || shape.kind === "night";
    const chosen = app.isolated && bus && shape.name === app.isolated;
    if (!chosen) {
      if (shape.kind === "night" && !app.showNightLines) continue;
      if (bus && (!app.includeBus || !app.showBusLines || app.isolated)) continue;
    }
    const base = shape.kind === "train" && night ? "#B0BEC5" : shape.color;
    const color = night ? lighten(base, 0.35) : base;
    const width = chosen ? 4 : { tram: 3.5, train: 2.5, bus: 1.4, night: 1.2 }[shape.kind];
    const order = chosen ? 12 : { bus: 2, night: 2, train: 6, tram: 8 }[shape.kind];
    // Ligne isolée : elle seule parmi les bus, tram et trains atténués.
    const opacity = chosen ? 1 : app.isolated ? 0.3 : bus ? 0.7 : 1;
    addLine(lineGroup, shape.positions, color, width, { glow: night && !bus && !app.isolated, halo: chosen || (!bus && !app.isolated), order, opacity });
  }
  relief.add(lineGroup);
  buildVehicles();
  requestRender();
}

// --- Véhicules (illustratifs) -------------------------------------------------------

const SPEED = { bus: 330, tram: 370, train: 1000 }; // mètres par minute

function buildVehicles() {
  if (vehicles) {
    relief.remove(vehicles.mesh);
    vehicles.mesh.geometry.dispose();
    vehicles.mesh.material.dispose();
    vehicles = null;
  }
  if (!app.showVehicles) return updateLoop();
  const runs = [];
  for (const shape of app.shapes) {
    if (!shape.headway || shape.kind === "night") continue;
    // Les véhicules suivent les lignes affichées : bus masqués ou ligne isolée, les autres bus disparaissent.
    if (shape.kind === "bus" && (!app.includeBus || (app.isolated ? shape.name !== app.isolated : !app.showBusLines))) continue;
    const along = [0];
    for (let i = 1; i < shape.dense.length; i += 1) along.push(along[i - 1] + hypot(shape.dense[i - 1], shape.dense[i]));
    const length = along.at(-1);
    const speed = SPEED[shape.kind];
    const count = Math.ceil(length / speed / shape.headway);
    for (let k = 0; k < count; k += 1) runs.push({ shape, along, length, speed, offset: k * shape.headway * speed });
  }
  // Plafond : on garde d'abord tram et trains, puis les bus des lignes les plus proches du centre de la ville.
  runs.sort((a, b) => (a.shape.kind === "bus") - (b.shape.kind === "bus") || (a.shape.centreDistance ?? 0) - (b.shape.centreDistance ?? 0));
  const kept = runs.slice(0, MAX_VEHICLES);
  const mesh = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 12, 8), new THREE.MeshBasicMaterial({ color: "#ffffff" }), kept.length);
  kept.forEach((run, i) => mesh.setColorAt(i, new THREE.Color(app.night ? "#fff3d6" : run.shape.color)));
  mesh.frustumCulled = false;
  relief.add(mesh);
  vehicles = { mesh, runs: kept, started: performance.now() };
  updateLoop();
}

const dummy = new THREE.Object3D();
function moveVehicles(now) {
  if (!vehicles) return;
  const minutes = (now - vehicles.started) / 1000; // 1 s à l'écran = 1 min
  const size = Math.max(5, camera.position.distanceTo(controls.target) * 0.0022);
  vehicles.runs.forEach((run, i) => {
    const s = (minutes * run.speed + run.offset) % (run.length + run.shape.headway * run.speed * 0.5);
    const { positions } = run.shape;
    let k = 1;
    while (k < run.along.length - 1 && run.along[k] < s) k += 1;
    if (s > run.length) {
      dummy.scale.setScalar(0.0001);
    } else {
      const f = (s - run.along[k - 1]) / Math.max(1e-6, run.along[k] - run.along[k - 1]);
      dummy.position.set(
        positions[(k - 1) * 3] + (positions[k * 3] - positions[(k - 1) * 3]) * f,
        positions[(k - 1) * 3 + 1] + (positions[k * 3 + 1] - positions[(k - 1) * 3 + 1]) * f + 6,
        positions[(k - 1) * 3 + 2] + (positions[k * 3 + 2] - positions[(k - 1) * 3 + 2]) * f,
      );
      dummy.scale.set(size, size / relief.scale.y, size);
    }
    dummy.updateMatrix();
    vehicles.mesh.setMatrixAt(i, dummy.matrix);
  });
  vehicles.mesh.instanceMatrix.needsUpdate = true;
}

// --- Itinéraire et repères ----------------------------------------------------------

function drawRoute() {
  relief.remove(routeGroup);
  disposeGroup(routeGroup);
  routeGroup = new THREE.Group();
  if (app.to && app.itinerary) {
    for (const leg of routeLegs(app.itinerary)) {
      const dense = densify(leg.points, 40);
      const heights = lineHeights(dense);
      const positions = [];
      dense.forEach(([x, y], i) => {
        const p = toScene(x, y, heights[i] + 14);
        positions.push(p.x, p.y, p.z);
      });
      if (leg.walk) addLine(routeGroup, positions, palette().route, 2.5, { halo: true, order: 20, dashed: true });
      else addLine(routeGroup, positions, app.data.routeInfo[leg.route]?.color ?? palette().route, 5, { halo: true, order: 22 });
    }
  }
  relief.add(routeGroup);
}

/** Tronçons de l'itinéraire : trajets d'arrêt en arrêt (une ligne par tronçon), marche entre les deux. */
function routeLegs(itinerary) {
  const { graph } = app.model;
  const chain = itinerary.chain;
  const at = (state) => app.data.stations[graph.station[state]].point;
  if (!chain.length) return [{ walk: true, points: [app.from.point, app.to.point] }];
  const legs = [{ walk: true, points: [app.from.point, at(chain[0])] }];
  for (let i = 1; i < chain.length; i += 1) {
    const [a, b] = [chain[i - 1], chain[i]];
    if (graph.station[a] === graph.station[b]) continue;
    const ride = graph.route[a] === graph.route[b];
    const last = legs.at(-1);
    if (ride && !last.walk && last.route === graph.route[a]) last.points.push(at(b));
    else legs.push(ride ? { route: graph.route[a], points: [at(a), at(b)] } : { walk: true, points: [at(a), at(b)] });
  }
  legs.push({ walk: true, points: [at(chain.at(-1)), app.to.point] });
  return legs;
}

const labels = {};
function label(key, text, color) {
  if (!labels[key]) {
    labels[key] = document.createElement("div");
    labels[key].className = "label-3d";
    $("labels3d").append(labels[key]);
  }
  labels[key].textContent = text;
  labels[key].style.borderLeft = `4px solid ${color}`;
  return labels[key];
}

function placeLabels() {
  const marks = [["from", app.from, t("departure"), palette().from]];
  if (app.to && Number.isFinite(app.toMinutes)) marks.push(["to", app.to, `${t("arrival")} · ${formatMinutes(app.toMinutes)}`, palette().to]);
  for (const key of ["from", "to"]) if (labels[key]) labels[key].hidden = true;
  for (const [key, mark, text, color] of marks) {
    if (!mark) continue;
    const element = label(key, text, color);
    const point = toScene(mark.point[0], mark.point[1], groundHeight(...mark.point) + 20);
    point.y *= relief.scale.y;
    point.project(camera);
    const visible = point.z < 1 && Math.abs(point.x) <= 1.1 && Math.abs(point.y) <= 1.1;
    element.hidden = !visible;
    element.style.left = `${((point.x + 1) / 2) * canvas.clientWidth}px`;
    element.style.top = `${((1 - point.y) / 2) * canvas.clientHeight}px`;
    mark.screen = visible ? [((point.x + 1) / 2) * canvas.clientWidth, ((1 - point.y) / 2) * canvas.clientHeight] : null;
  }
}

// --- Calcul -----------------------------------------------------------------------

function describePlace(point) {
  const stop = core.nearestStopName(app.data, point, 400);
  const commune = core.communeAt(app.data, point);
  return commune && commune !== CITY.name ? t("near_commune", {name: stop, commune}) : t("near", {name: stop});
}

function heatSource() {
  return app.heatFrom === "to" && app.to ? app.to : app.from;
}

function recompute({ fast = false } = {}) {
  if (!app.from) return;
  app.solution = app.model.solveFrom(app.from.point, { includeBus: app.includeBus });
  // Carte partant de l'arrivée : tant que l'arrivée et le réseau ne changent pas (glisser du départ), la grille reste.
  const source = heatSource();
  const key = source === app.from ? null : `${source.point}|${app.includeBus}`;
  if (!key || key !== app.heatKey || !app.grid) {
    app.heatSolution = key ? app.model.solveFrom(source.point, { includeBus: app.includeBus }) : app.solution;
    app.grid = core.computeGrid(app.model, app.data, app.heatSolution);
    paintSurfaces();
  }
  app.heatKey = key;
  if (!fast || app.to) {
    updatePanel();
    drawRoute();
  }
  requestRender();
}

function setFrom(point, labelText = null, { fast = false } = {}) {
  if (!core.isOnLand(app.data, point)) return false;
  app.from = { point, label: labelText ?? describePlace(point) };
  recompute({ fast });
  if (!fast) syncUrl();
  return true;
}

function setTo(point, labelText = null, { quiet = false, fast = false } = {}) {
  if (!core.isOnLand(app.data, point)) return false;
  app.to = { point, label: labelText ?? describePlace(point) };
  if (app.heatFrom === "to") recompute({ fast });
  else {
    updatePanel();
    drawRoute();
  }
  if (!quiet && !fast) syncUrl();
  requestRender();
  return true;
}

function setHeatFrom(source) {
  app.heatFrom = source === "to" && app.to ? "to" : "from";
  for (const button of $("heatFrom").querySelectorAll("button")) button.setAttribute("aria-pressed", String(button.dataset.source === app.heatFrom));
  recompute();
}

function routeLabel(routeId) {
  const info = app.data.routeInfo[routeId];
  return `${t(`mode_${info.mode}`)} ${info.name}`;
}

function updatePanel() {
  $("tripFrom").textContent = app.from?.label ?? t("empty");
  const result = $("tripResult");
  if (!app.to || !app.solution) {
    app.itinerary = null;
    result.hidden = true;
    $("tripHint").hidden = false;
  } else {
    const itinerary = core.buildItinerary(app.model, app.data, app.solution, app.to.point, t);
    app.itinerary = itinerary;
    app.toMinutes = itinerary.minutes;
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
    const rail = app.data.stations.map((station, index) => ({ station, index })).filter(({ station }) => station.rail);
    const reachable = rail.filter(({ station, index }) => Math.min(app.model.walkMinutes(hypot(source.point, station.point)), app.heatSolution.stationTime[index]) <= REACH_MINUTES).length;
    const percent = rail.length ? Math.round((reachable / rail.length) * 100) : 0;
    $("reach").textContent = t("reach", {percent, stations: CITY.railStations, minutes: REACH_MINUTES, where: t(source === app.from ? "reach_from" : "reach_to"),
      modes: app.includeBus ? `${CITY.railNoun} + ${CITY.busNoun}` : CITY.railNoun});
  }
}

function updateLegend() {
  const ambiance = app.night ? "night" : "day";
  const { gradient, ticks } = core.legend(app.maxMinutes, LAND_RGB[ambiance], HEAT_ALPHA[ambiance]);
  $("legendBar").style.background = gradient;
  $("legendTicks").replaceChildren(...ticks.map(({ minutes, at }, i) => {
    const tick = document.createElement("span");
    tick.textContent = i === ticks.length - 1 ? t("minutes", {n: minutes}) : String(minutes);
    tick.style.left = `${at * 100}%`;
    return tick;
  }));
  $("maxValue").textContent = t("minutes", {n: app.maxMinutes});
}

// --- URL ----------------------------------------------------------------------------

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
  if (!app.autoIsochrones) params.set("iso", [...app.isochrones].sort((a, b) => a - b).join(",") || "0");
  if (app.night) params.set("ambiance", "nuit");
  if (app.showNightLines) params.set("cn", "1");
  const query = params.toString().replaceAll("%2C", ",");
  history.replaceState(null, "", query ? `?${query}` : location.pathname);
  for (const link of document.querySelectorAll("a[data-language], a[data-keep-state]")) link.search = location.search;
}

function restoreFromUrl() {
  const params = new URLSearchParams(location.search);
  app.includeBus = params.get("bus") !== "0";
  $("busToggle").checked = app.includeBus;
  app.night = params.get("ambiance") === "nuit";
  app.showNightLines = params.get("cn") === "1";
  $("nightLinesToggle").checked = app.showNightLines;
  $("vehiclesToggle").checked = app.showVehicles;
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
  setAmbiance(app.night, { quiet: true });
  const from = parsePair(params.get("from"));
  if (!from || !setFrom(from)) setFrom(toWorld(CITY.defaultFrom.lat, CITY.defaultFrom.lon), CITY.defaultFrom.label);
  const to = parsePair(params.get("to"));
  if (to && setTo(to, null, { quiet: true }) && params.get("carte") === "arrivee") setHeatFrom("to");
  syncUrl();
}

// --- Ambiance, échelle, rendu ---------------------------------------------------------

function setAmbiance(night, { quiet = false } = {}) {
  app.night = night;
  const colors = palette();
  scene.background = new THREE.Color(colors.background);
  scene.fog = new THREE.Fog(colors.background, 1, 2);
  stage.classList.toggle("night", night);
  // La nuit vient des couleurs de la texture, pas de l'éclairage : la carte des temps garde ses teintes.
  hemisphere.color.set(night ? "#dfe6ff" : "#ffffff");
  hemisphere.groundColor.set(night ? "#5a6070" : "#8a8f86");
  sun.color.set(night ? "#c9d6ff" : "#fff4e0");
  for (const button of $("ambiance").querySelectorAll("button")) button.setAttribute("aria-pressed", String((button.dataset.ambiance === "nuit") === night));
  for (const surface of surfaces) paintBase(surface);
  if (app.shapes) drawLines();
  updateUniforms();
  updateLegend();
  drawRoute();
  if (!quiet) syncUrl();
}

function viewDistance() {
  return camera.position.distanceTo(controls.target);
}

const decimal = new Intl.NumberFormat(document.documentElement.lang, { maximumFractionDigits: 1 });

function smoothstep(a, b, x) {
  const k = core.clamp((x - a) / (b - a), 0, 1);
  return k * k * (3 - 2 * k);
}

/** Exagération du relief, brouillard et échelle des temps selon la distance de la caméra. */
function followCamera() {
  const distance = viewDistance();
  const exaggeration = app.relief === "auto" ? 1.5 + smoothstep(3000, 12000, distance) : Number(app.relief);
  uniforms.exaggeration.value = exaggeration;
  relief.scale.y = exaggeration;
  // La cible reste au-dessus de la carte : on ne peut pas la perdre hors de l'écran.
  const [bl, bb, br, bt] = app.data.meta.bounds;
  const tx = core.clamp(controls.target.x, bl - origin[0], br - origin[0]) - controls.target.x;
  const tz = core.clamp(controls.target.z, -(bt - origin[1]), -(bb - origin[1])) - controls.target.z;
  if (tx || tz) {
    controls.target.x += tx;
    controls.target.z += tz;
    camera.position.x += tx;
    camera.position.z += tz;
  }
  const ground = (groundHeight(controls.target.x + origin[0], -controls.target.z + origin[1]) - BASE_HEIGHT) * exaggeration;
  const lift = ground - controls.target.y;
  if (Math.abs(lift) > 1) {
    controls.target.y += lift;
    camera.position.y += lift;
  }
  const below = (groundHeight(camera.position.x + origin[0], -camera.position.z + origin[1]) - BASE_HEIGHT) * exaggeration + 30 - camera.position.y;
  if (below > 0) camera.position.y += below;
  $("exaggeration").textContent = t("relief_exaggeration", {n: decimal.format(exaggeration)});
  const top = camera.position.y > 0 && Math.abs(camera.position.x - controls.target.x) + Math.abs(camera.position.z - controls.target.z) < distance * 0.05;
  scene.fog.near = top ? 1e9 : distance * 2.5;
  scene.fog.far = top ? 2e9 : distance * 6;
  uniforms.fog.value.set(scene.fog.near, scene.fog.far);
  if (app.autoIsochrones && app.grid) {
    const visibleKm = (2 * distance * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * camera.aspect) / 1000;
    const isochrones = core.zoomIsochrones(visibleKm, app.isochrones);
    if (isochrones.join() !== app.isochrones.join()) {
      app.isochrones = isochrones;
      for (const input of $("isoToggles").querySelectorAll("input")) input.checked = isochrones.includes(Number(input.value));
      updateUniforms();
    }
  }
}

let frameRequested = false;
let looping = false;
let lastActive = performance.now();
let onScreen = true;
function renderFrame(now = performance.now()) {
  frameRequested = false;
  controls.update();
  followCamera();
  if (vehicles) moveVehicles(now);
  renderer.render(scene, camera);
  placeLabels();
  placeLandmarks();
}

/** Un geste réveille l'animation des véhicules (figée après IDLE_MS sans geste). */
function wake() {
  lastActive = performance.now();
  if (!looping && renderer) updateLoop();
}

function requestRender() {
  if (!renderer || frameRequested || looping) return;
  frameRequested = true;
  requestAnimationFrame(renderFrame);
}

function updateLoop() {
  const wanted = Boolean(vehicles && renderer) && !document.hidden && onScreen && performance.now() - lastActive < IDLE_MS;
  if (wanted === looping) return;
  looping = wanted;
  let last = 0;
  renderer.setAnimationLoop(wanted ? (now) => {
    // Pendant un geste, chaque image ; sinon 30 images par seconde suffisent aux véhicules.
    const active = performance.now() - lastActive < 400;
    if (!active && now - last < 1000 / 30) return;
    last = now;
    renderFrame(now);
    if (performance.now() - lastActive >= IDLE_MS) updateLoop();
  } : null);
  if (!wanted) requestRender();
}

function resize() {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  renderer.setPixelRatio(Math.min(devicePixelRatio, MOBILE ? 1.5 : 2));
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  for (const material of lineMaterials) material.resolution.set(width, height);
  requestRender();
}

// --- Pointeur : clic sur le relief, glisser du départ ------------------------------------

/** Point du sol sous le pointeur : marche le long du rayon jusqu'à passer sous le relief, puis dichotomie. */
function groundAt(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
  const ray = new THREE.Raycaster();
  ray.setFromCamera(ndc, camera);
  const o = ray.ray.origin;
  const d = ray.ray.direction;
  const e = relief.scale.y;
  const above = (s) => {
    const x = o.x + d.x * s + origin[0];
    const y = -(o.z + d.z * s) + origin[1];
    return o.y + d.y * s - (groundHeight(x, y) - BASE_HEIGHT) * e;
  };
  const step = Math.max(15, viewDistance() / 400);
  let previous = 0;
  const reach = Math.min(400000, viewDistance() * 12);
  for (let s = step; s < reach; s += step) {
    if (above(s) < 0) {
      let lo = previous;
      let hi = s;
      for (let k = 0; k < 20; k += 1) {
        const mid = (lo + hi) / 2;
        if (above(mid) < 0) hi = mid;
        else lo = mid;
      }
      return [o.x + d.x * hi + origin[0], -(o.z + d.z * hi) + origin[1]];
    }
    previous = s;
  }
  return null;
}

let press = null;
let dragFrame = 0;

/** Marqueur (départ ou arrivée) sous un point de l'écran. */
function markerAt(at, kind) {
  const radius = kind === "touch" ? 30 : 18;
  for (const key of ["to", "from"]) {
    const screen = app[key]?.screen;
    if (screen && Math.hypot(at[0] - screen[0], at[1] - screen[1]) <= radius) return key;
  }
  return null;
}

canvas.addEventListener("pointerdown", (event) => {
  if (!app.data) return;
  wake();
  hideHover();
  if (press) {
    // Deuxième doigt : pendant un glisser de marqueur il est ignoré ; sinon c'est un pincement, pas un clic.
    if (!press.dragging) press.moved = true;
    return;
  }
  const rect = canvas.getBoundingClientRect();
  const at = [event.clientX - rect.left, event.clientY - rect.top];
  const kind = event.pointerType === "touch" ? "touch" : "mouse";
  const marker = event.button === 0 ? markerAt(at, kind) : null;
  press = { id: event.pointerId, at, kind, moved: false, dragging: marker, button: event.button, start: marker ? { ...app[marker] } : null };
  if (marker) {
    controls.enabled = false;
    canvas.classList.add("dragging");
    canvas.setPointerCapture(event.pointerId);
  }
});

canvas.addEventListener("pointermove", (event) => {
  if (event.buttons) wake();
  const rect = canvas.getBoundingClientRect();
  const at = [event.clientX - rect.left, event.clientY - rect.top];
  if (!press) {
    const marker = markerAt(at, "mouse");
    canvas.classList.toggle("over-marker", Boolean(marker));
    if (event.pointerType === "mouse" && !marker && !event.buttons) showHover(event.clientX, event.clientY, at);
    else hideHover();
    return;
  }
  if (event.pointerId !== press.id) return;
  if (Math.hypot(at[0] - press.at[0], at[1] - press.at[1]) > CLICK_SLOP[press.kind]) press.moved = true;
  if (press.dragging && press.moved) {
    cancelAnimationFrame(dragFrame);
    const { clientX, clientY } = event;
    const marker = press.dragging;
    dragFrame = requestAnimationFrame(() => {
      const point = groundAt(clientX, clientY);
      if (!point) return;
      if (marker === "from") setFrom(point, null, { fast: true });
      else setTo(point, null, { fast: true });
    });
  }
});

/** Fin d'un glisser de marqueur : le point relâché devient le départ (ou l'arrivée) complet (panneau, itinéraire,
 * URL) ; hors du pays ou glisser annulé, le point d'avant revient. */
function endDrag(event, cancelled) {
  controls.enabled = true;
  canvas.classList.remove("dragging");
  cancelAnimationFrame(dragFrame);
  const set = press.dragging === "from" ? setFrom : setTo;
  const point = cancelled || !press.moved ? null : groundAt(event.clientX, event.clientY);
  if (point && set(point)) return;
  if (point) toast(t(`point_outside_${CITY.areaKey}`));
  set(press.start.point, press.start.label);
}

canvas.addEventListener("pointercancel", (event) => {
  if (!press || event.pointerId !== press.id) return;
  if (press.dragging) endDrag(event, true);
  press = null;
});

canvas.addEventListener("pointerup", (event) => {
  if (!press || event.pointerId !== press.id) return;
  const { dragging, moved, button } = press;
  if (dragging) {
    endDrag(event, false);
    press = null;
    return;
  }
  press = null;
  if (moved || button !== 0) return;
  const point = groundAt(event.clientX, event.clientY);
  if (!point || !setTo(point)) toast(t(`point_outside_${CITY.areaKey}`));
});

canvas.addEventListener("wheel", wake, { passive: true });
canvas.addEventListener("pointerleave", hideHover);

// Temps lu au survol (souris) : la durée vers le point visé, depuis le point d'où part la carte des temps.
const hoverTip = $("hoverTime");
let hoverFrame = 0;
let hoverAt = null;
function showHover(clientX, clientY, at) {
  hoverAt = { clientX, clientY, at };
  if (hoverFrame) return;
  hoverFrame = requestAnimationFrame(() => {
    hoverFrame = 0;
    if (!hoverAt || !app.heatSolution) return;
    const point = groundAt(hoverAt.clientX, hoverAt.clientY);
    if (!point || !core.isOnLand(app.data, point)) {
      hoverTip.hidden = true;
      return;
    }
    hoverTip.textContent = formatMinutes(app.model.travelTo(app.heatSolution, point).minutes);
    hoverTip.style.left = `${hoverAt.at[0]}px`;
    hoverTip.style.top = `${hoverAt.at[1]}px`;
    hoverTip.hidden = false;
  });
}

function hideHover() {
  hoverAt = null;
  hoverTip.hidden = true;
}

// --- Repères : communes de loin, gares et arrêts ferrés de près, étiquettes des isochrones -------------

const landmarkPool = [];

/** Position à l'écran d'un point du monde posé sur le relief, ou null hors de l'écran. */
function screenOf(point, lift = 20) {
  const v = toScene(point[0], point[1], groundHeight(point[0], point[1]) + lift);
  v.y *= relief.scale.y;
  v.project(camera);
  if (v.z >= 1 || Math.abs(v.x) > 1 || Math.abs(v.y) > 1) return null;
  return [((v.x + 1) / 2) * canvas.clientWidth, ((1 - v.y) / 2) * canvas.clientHeight];
}

function placeLandmarks() {
  if (!app.data) return;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const distance = viewDistance();
  const boxes = [];
  // Les étiquettes du départ et de l'arrivée sont posées au-dessus de leur point : on leur laisse la place.
  for (const key of ["from", "to"]) {
    const screen = app[key]?.screen;
    if (screen) boxes.push([screen[0] - 70, screen[1] - 34, screen[0] + 70, screen[1] + 14]);
  }
  const placed = [];
  const tryPlace = (kind, text, at, max = MAX_LANDMARKS) => {
    if (!at || placed.length >= max) return false;
    const half = text.length * (kind === "commune" ? 3.6 : 3.3) + 8;
    const box = [at[0] - half, at[1] - 10, at[0] + half, at[1] + 10];
    if (box[0] < 4 || box[2] > width - 4 || box[1] < 4 || box[3] > height - 4) return false;
    if (boxes.some((o) => box[0] < o[2] && box[2] > o[0] && box[1] < o[3] && box[3] > o[1])) return false;
    boxes.push(box);
    placed.push({ kind, text, at });
    return true;
  };
  // Isochrones : sur le point le plus haut à l'écran de chaque courbe (le plus au nord en vue de dessus).
  if (app.grid && uniforms.heatOn.value) {
    for (const level of [...app.isochrones].sort((a, b) => a - b)) {
      const segments = (app.grid.contours[level] ??= core.contourSegments(app.data.meta.bounds, app.grid, level));
      const stride = Math.max(1, Math.floor(segments.length / 400));
      const candidates = [];
      for (let i = 0; i < segments.length; i += stride) {
        const [a, b] = segments[i];
        const world = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        const at = screenOf(world, 10);
        if (at && at[1] > 40 && at[0] > 50 && at[0] < width - 50) candidates.push({ world, at });
      }
      candidates.sort((p, q) => p.at[1] - q.at[1]);
      for (const candidate of candidates.slice(0, 12)) {
        if (core.isOnLand(app.data, candidate.world) && tryPlace("iso", t("minutes", {n: level}), candidate.at)) break;
      }
    }
  }
  // Gares et arrêts ferrés de près, les plus proches du centre de la vue d'abord.
  if (distance < 20000) {
    const target = [controls.target.x + origin[0], -controls.target.z + origin[1]];
    app.railStations ??= app.data.stations.filter((station) => station.rail);
    const near = app.railStations.map((station) => ({ station, d: hypot(station.point, target) })).sort((a, b) => a.d - b.d).slice(0, 40);
    for (const { station } of near) tryPlace("station", station.name, screenOf(station.point, 12));
  }
  // Communes de loin.
  if (distance > 9000) {
    for (const commune of app.data.boroughs) tryPlace("commune", (commune.short ?? commune.name).toUpperCase(), screenOf(commune.label, 30));
  }
  placed.forEach(({ kind, text, at }, i) => {
    let element = landmarkPool[i];
    if (!element) {
      element = document.createElement("div");
      $("labels3d").append(element);
      landmarkPool.push(element);
    }
    element.className = `landmark-3d ${kind}`;
    if (element.textContent !== text) element.textContent = text;
    element.style.left = `${at[0]}px`;
    element.style.top = `${at[1]}px`;
    element.hidden = false;
  });
  for (let i = placed.length; i < landmarkPool.length; i += 1) landmarkPool[i].hidden = true;
}

// --- Commandes --------------------------------------------------------------------------

$("busToggle").addEventListener("change", (event) => {
  if (!app.data) return;
  app.includeBus = event.target.checked;
  drawLines();
  recompute();
  syncUrl();
});

$("busLinesToggle").addEventListener("change", (event) => {
  if (!app.data) return;
  app.showBusLines = event.target.checked;
  drawLines();
});

$("heatToggle").addEventListener("change", (event) => {
  if (!app.data) return;
  uniforms.heatOn.value = event.target.checked ? 1 : 0;
  requestRender();
});

$("reliefSelect").addEventListener("change", (event) => {
  if (!app.data) return;
  app.relief = event.target.value;
  requestRender();
});

$("nightLinesToggle").addEventListener("change", (event) => {
  if (!app.data) return;
  app.showNightLines = event.target.checked;
  drawLines();
  syncUrl();
});

$("vehiclesToggle").addEventListener("change", (event) => {
  if (!app.data) return;
  app.showVehicles = event.target.checked;
  buildVehicles();
  requestRender();
});

$("isoToggles").addEventListener("change", () => {
  if (!app.data) return;
  app.autoIsochrones = false;
  app.isochrones = [...$("isoToggles").querySelectorAll("input:checked")].map((input) => Number(input.value));
  updateUniforms();
  syncUrl();
});

$("maxRange").addEventListener("input", (event) => {
  if (!app.data) return;
  app.maxMinutes = Number(event.target.value);
  updateLegend();
  updateUniforms();
  syncUrl();
});

$("ambiance").addEventListener("click", (event) => {
  if (!app.data) return;
  const value = event.target.closest("button")?.dataset.ambiance;
  if (value && (value === "nuit") !== app.night) setAmbiance(value === "nuit");
});

$("removeTo").addEventListener("click", () => {
  app.to = null;
  if (app.heatFrom === "to") setHeatFrom("from");
  drawRoute();
  updatePanel();
  syncUrl();
  requestRender();
});

$("heatFrom").addEventListener("click", (event) => {
  if (!app.data) return;
  const source = event.target.closest("button")?.dataset.source;
  if (source && source !== app.heatFrom) {
    setHeatFrom(source);
    syncUrl();
  }
});

$("topView").addEventListener("click", () => {
  if (!app.data) return;
  const distance = viewDistance();
  camera.position.set(controls.target.x, controls.target.y + distance, controls.target.z + 0.001);
  camera.up.set(0, 1, 0);
  controls.update();
  requestRender();
});

$("fullscreen").addEventListener("click", () => {
  if (document.fullscreenElement) document.exitFullscreen?.();
  else stage.requestFullscreen?.().catch(() => {});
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

document.addEventListener("visibilitychange", () => renderer && updateLoop());
// Carte sortie de l'écran (page défilée) : l'animation s'arrête.
new IntersectionObserver(([entry]) => {
  onScreen = entry.isIntersecting;
  if (renderer) updateLoop();
}).observe(canvas);

// Clavier, comme la 2D : les flèches déplacent la vue, Entrée pose l'arrivée au centre, Maj + Entrée le départ.
canvas.addEventListener("keydown", (event) => {
  if (!app.data) return;
  wake();
  const forward = new THREE.Vector3().subVectors(controls.target, camera.position).setY(0);
  if (forward.lengthSq() < 1) forward.set(0, 0, -1);
  forward.normalize().multiplyScalar(viewDistance() * 0.08);
  const right = new THREE.Vector3(-forward.z, 0, forward.x);
  const moves = { ArrowUp: forward, ArrowDown: forward.clone().negate(), ArrowRight: right, ArrowLeft: right.clone().negate() };
  if (moves[event.key]) {
    camera.position.add(moves[event.key]);
    controls.target.add(moves[event.key]);
    requestRender();
  } else if (event.key === "Enter") {
    const rect = canvas.getBoundingClientRect();
    const centre = groundAt(rect.left + rect.width / 2, rect.top + rect.height / 2);
    const placed = centre && (event.shiftKey ? setFrom(centre) : setTo(centre));
    if (!placed) toast(t(`point_outside_${CITY.areaKey}`));
  } else {
    return;
  }
  event.preventDefault();
});

// --- Recherche d'adresse (même logique que la 2D) ----------------------------------------

const searchInput = $("searchInput");
const searchResults = $("searchResults");
const searchStatus = $("searchStatus");
let searchTimer = null;
let searchController = null;
let searchSeq = 0; // chaque saisie ou validation périme les réponses précédentes

function searchStops(query) {
  const words = core.normalize(query).split(" ");
  return app.data.stations
    .filter((station) => station.rail && words.every((word) => core.normalize(station.name).includes(word)))
    .slice(0, 3)
    .map((station) => ({
      label: station.name,
      context: t("station_context", {lines: station.routes.filter((id) => app.data.routeInfo[id]?.rail).map((id) => routeLabel(id)).join(", ")}),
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
  const aliases = { Adresse: "address", nom_de_rue: "street", Rue: "street", Commune: "locality", commune: "locality", localite: "locality", "Localité": "locality" };
  const addresses = (Array.isArray(payload?.features) ? payload.features : [])
    .map((feature) => {
      const coordinates = core.featureCentre(feature);
      if (!coordinates) return null;
      const [lon, lat] = coordinates;
      const name = feature.properties?.layer_name || "";
      const layer = Object.hasOwn(aliases, name) ? aliases[name] : name;
      const known = ["address", "street", "locality", "lieu_dit"].includes(layer);
      return { label: feature.properties?.label || "", context: known ? t(`layer_${layer}`) : layer, point: toWorld(lat, lon) };
    })
    .filter((result) => result && core.isOnLand(app.data, result.point));
  return [...stops, ...addresses].slice(0, 7);
}

function chooseResult(result) {
  searchResults.hidden = true;
  searchInput.value = result.label;
  if (!setFrom(result.point, result.label)) return;
  const target = toScene(result.point[0], result.point[1], groundHeight(...result.point));
  target.y *= relief.scale.y;
  const offset = camera.position.clone().sub(controls.target);
  controls.target.copy(target);
  camera.position.copy(target).add(offset);
  requestRender();
}

function showResults(results) {
  searchStatus.textContent = results.length ? "" : t("no_results");
  searchResults.replaceChildren(...results.map((result) => {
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
  }));
  searchResults.hidden = !results.length;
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

// --- Démarrage ----------------------------------------------------------------------------

/** Pastilles des lignes de la Ville : un clic isole la ligne sur la carte (affichage seul), un second la relâche. */
function cityLineChips() {
  const chips = app.lines.lines.map((line) => {
    const badge = document.createElement("button");
    badge.type = "button";
    badge.className = "line-badge";
    badge.textContent = line.name;
    badge.style.background = line.color;
    badge.style.color = contrastText(line.color);
    badge.title = t("isolate_line", {name: line.name}) + (line.night ? ` ${t("night_lines_note")}` : "");
    badge.setAttribute("aria-pressed", "false");
    badge.addEventListener("click", () => {
      app.isolated = app.isolated === line.name ? null : line.name;
      for (const chip of chips) chip.setAttribute("aria-pressed", String(chip.textContent === app.isolated));
      drawLines();
      wake();
    });
    return badge;
  });
  $("cityLineChips").replaceChildren(...chips);
}

async function init() {
  if (!document.createElement("canvas").getContext("webgl2")) {
    fail(t("webgl_missing"));
    return;
  }
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, failIfMajorPerformanceCaveat: false });
  } catch {
    fail(t("webgl_missing"));
    return;
  }
  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    renderer.setAnimationLoop(null);
    fail(t("context_lost"));
  });
  const load = (name, version) => fetch(dataUrl(name, version)).then((response) => {
    if (!response.ok) throw new Error(`${name}: ${response.status}`);
    return response.json();
  });
  const [data, lines, country, city] = await Promise.all([
    load(CITY.slug, CITY.dataVersion),
    load(`${CITY.slug}-lines`, CITY.linesVersion),
    load(`terrain/${CITY.slug}-country`, CITY.terrainVersions.country),
    load(`terrain/${CITY.slug}-city`, CITY.terrainVersions.city),
  ]);
  app.data = decode(data);
  app.model = createModel(app.data);
  app.lines = lines;
  app.terrain = { country: decodeTerrain(country), city: decodeTerrain(city) };
  const [left, bottom, right, top] = app.data.meta.bounds;
  origin = [(left + right) / 2, (bottom + top) / 2];

  // Fonds fixes : pays à environ 25 m par pixel, ville à 5 m ; temps et ombrage viennent des grilles, dans le shader.
  const maxTexture = Math.min(renderer.capabilities.maxTextureSize, MOBILE ? 2048 : 3072);
  addSurface(app.data.meta.bounds, MOBILE ? 400 : 250, maxTexture, true, app.terrain.city.bounds, app.terrain.country);
  addSurface(app.terrain.city.bounds, MOBILE ? 50 : 30, Math.min(maxTexture, 2048), false, null, app.terrain.city);

  controls = new OrbitControls(camera, canvas);
  controls.enableDamping = false;
  controls.screenSpacePanning = false;
  controls.mouseButtons = { LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.ROTATE };
  controls.touches = { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_ROTATE };
  controls.zoomToCursor = true; // comme la 2D : la molette zoome sous le pointeur
  // La grille des temps est à 200 m : plus près, on ne verrait que deux ou trois cases.
  controls.minDistance = 1000;
  controls.maxDistance = 120000;
  controls.maxPolarAngle = THREE.MathUtils.degToRad(80);
  controls.addEventListener("change", requestRender);
  controls.addEventListener("start", wake);
  const [vl, vb, vr, vt] = app.data.meta.viewBounds;
  const centre = [(vl + vr) / 2, (vb + vt) / 2];
  const target = toScene(centre[0], centre[1], groundHeight(...centre));
  controls.target.copy(target);
  camera.position.set(target.x - 2500, target.y + 9000, target.z + 9000);

  for (const surface of surfaces) paintBase(surface);
  prepareLines();
  cityLineChips();
  new ResizeObserver(resize).observe(canvas);
  resize();
  restoreFromUrl();
  for (const control of document.querySelectorAll("[data-needs-data]")) control.disabled = false;
  $("mapCard").setAttribute("aria-busy", "false");
}

init().catch((error) => {
  console.error(error);
  $("tripFrom").textContent = t("load_error");
  $("tripHint").textContent = t("load_retry");
  fail(`${t("load_error")} ${t("load_retry")}`);
});
