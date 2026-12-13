// Briques de dessin de la page /wow/ : traits d'épaisseur constante à l'écran, fond de carte peint (relief ombré,
// eau) et matériau du sol qui éclaire ce qui est à portée. Aucun calcul de temps ici : la grille vient de map-core.mjs.
import * as THREE from "./vendor/three-0.186.1/three.module.js";

// --- Traits ---------------------------------------------------------------------------
// Un segment = un quadrilatère instancié, élargi en pixels dans le vertex shader. La hauteur (y) est en minutes :
// l'échelle verticale du groupe la convertit en mètres, et le shader coupe ce qui dépasse le budget.

const STROKE_VERTEX = /* glsl */ `
  attribute vec3 aA;
  attribute vec3 aB;
  attribute float aBorn; // minute à partir de laquelle le segment existe (fil à plomb d'une gare atteinte)
  attribute vec4 aStyle; // largeur (px), indice de couleur, période des tirets (px, 0 = plein), opacité
  uniform vec2 uViewport;
  uniform float uPixelRatio;
  uniform float uFlatten; // 1 : projeté au sol (l'ombre du graphique)
  varying float vMinutes;
  varying float vAlong;
  varying float vSide;
  varying float vWidth;
  varying vec4 vStyle;
  void main() {
    vec3 a = aA;
    vec3 b = aB;
    vMinutes = max(aBorn, mix(a.y, b.y, position.x));
    a.y *= 1.0 - uFlatten;
    b.y *= 1.0 - uFlatten;
    vec4 ca = projectionMatrix * modelViewMatrix * vec4(a, 1.0);
    vec4 cb = projectionMatrix * modelViewMatrix * vec4(b, 1.0);
    vec2 halfView = uViewport * 0.5;
    vec2 sa = ca.xy / ca.w * halfView;
    vec2 sb = cb.xy / cb.w * halfView;
    vec2 dir = sb - sa;
    float len = length(dir);
    dir = len > 1e-4 ? dir / len : vec2(0.0, 1.0);
    vec2 normal = vec2(-dir.y, dir.x);
    float width = aStyle.x * uPixelRatio + 1.5; // 1,5 px de plus pour l'adoucissement des bords
    vec4 c = mix(ca, cb, position.x);
    vec2 offset = normal * position.y * width * 0.5 + dir * (position.x * 2.0 - 1.0) * width * 0.35;
    c.xy += offset / halfView * c.w;
    gl_Position = c;
    vAlong = position.x * len;
    vSide = position.y;
    vWidth = width;
    vStyle = aStyle;
  }
`;

const STROKE_FRAGMENT = /* glsl */ `
  uniform vec3 uColors[12];
  uniform float uBudget;
  uniform float uOpacity;
  uniform float uPixelRatio;
  uniform float uFade; // minutes sur lesquelles le trait s'efface avant la coupe
  varying float vMinutes;
  varying float vAlong;
  varying float vSide;
  varying float vWidth;
  varying vec4 vStyle;
  void main() {
    if (vMinutes > uBudget) discard;
    float alpha = vStyle.w * uOpacity;
    alpha *= clamp((1.0 - abs(vSide)) * vWidth * 0.5, 0.0, 1.0);
    if (vStyle.z > 0.0) {
      float period = vStyle.z * uPixelRatio;
      alpha *= step(mod(vAlong, period), period * 0.55);
    }
    if (uFade > 0.0) alpha *= mix(0.35, 1.0, clamp((uBudget - vMinutes) / uFade, 0.0, 1.0));
    if (alpha < 0.01) discard;
    int index = int(vStyle.y + 0.5);
    vec3 color = uColors[0];
    for (int i = 1; i < 12; i += 1) if (i == index) color = uColors[i];
    gl_FragColor = vec4(color, alpha);
    #include <colorspace_fragment>
  }
`;

/** Accumule des segments : add(a, b, largeur, couleur, tirets, opacité), a et b = [x, minutes, z]. */
export function strokeList() {
  const a = [];
  const b = [];
  const style = [];
  const born = [];
  return {
    a, b, style, born,
    get count() {
      return style.length / 4;
    },
    add(p, q, width, color, dash = 0, alpha = 1, since = 0) {
      a.push(p[0], p[1], p[2]);
      b.push(q[0], q[1], q[2]);
      style.push(width, color, dash, alpha);
      born.push(since);
    },
  };
}

export class Strokes extends THREE.Mesh {
  constructor(palette, shared, { flatten = 0, opacity = 1, fade = 0, order = 0, clip = true } = {}) {
    const material = new THREE.ShaderMaterial({
      vertexShader: STROKE_VERTEX,
      fragmentShader: STROKE_FRAGMENT,
      uniforms: {
        uColors: { value: palette },
        uViewport: shared.viewport,
        uPixelRatio: shared.pixelRatio,
        uBudget: clip ? shared.budget : { value: 1e9 },
        uFlatten: { value: flatten },
        uOpacity: { value: opacity },
        uFade: { value: fade },
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    super(new THREE.InstancedBufferGeometry(), material);
    this.frustumCulled = false;
    this.renderOrder = order;
    this.visible = false;
  }

  /** Remplace les segments (liste de strokeList, ou la géométrie d'un autre Strokes pour la partager). */
  set(list) {
    this.geometry.dispose();
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute([0, -1, 0, 1, -1, 0, 1, 1, 0, 0, 1, 0], 3));
    geometry.setIndex([0, 1, 2, 0, 2, 3]);
    geometry.setAttribute("aA", new THREE.InstancedBufferAttribute(new Float32Array(list.a), 3));
    geometry.setAttribute("aB", new THREE.InstancedBufferAttribute(new Float32Array(list.b), 3));
    geometry.setAttribute("aBorn", new THREE.InstancedBufferAttribute(new Float32Array(list.born), 1));
    geometry.setAttribute("aStyle", new THREE.InstancedBufferAttribute(new Float32Array(list.style), 4));
    geometry.instanceCount = list.count;
    this.geometry = geometry;
    this.visible = list.count > 0;
  }
}

// --- Fond de carte peint ------------------------------------------------------------------

/** Grille de hauteurs (mètres, NaN hors du pays) depuis le fichier de build_terrain.py. */
export function decodeTerrain(raw) {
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

/** Relief ombré façon carte imprimée : lumière du nord-ouest, ombres bleutées, crêtes claires. Ligne 0 au nord. */
function shadedRelief(terrain, look) {
  const { cols, rows, heights, bounds } = terrain;
  const cell = (bounds[2] - bounds[0]) / cols;
  const image = new ImageData(cols, rows);
  const pixels = image.data;
  const light = [-0.58, 0.58, 0.57];
  const flat = light[2];
  const z = look.exaggeration;
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const h = heights[r * cols + c];
      if (h !== h) continue;
      const at = (rr, cc) => {
        const v = heights[Math.min(rows - 1, Math.max(0, rr)) * cols + Math.min(cols - 1, Math.max(0, cc))];
        return v === v ? v : h;
      };
      const span = look.span;
      const dx = ((at(r, c + span) - at(r, c - span)) / (2 * span * cell)) * z;
      const dy = ((at(r + span, c) - at(r - span, c)) / (2 * span * cell)) * z;
      const norm = Math.hypot(dx, dy, 1);
      const shade = (-dx * light[0] - dy * light[1] + light[2]) / norm - flat;
      const [target, amount] = shade < 0 ? [look.shadow, Math.min(1, -shade * look.shadowGain)] : [look.highlight, Math.min(1, shade * look.highlightGain)];
      const index = ((rows - 1 - r) * cols + c) * 4;
      for (let k = 0; k < 3; k += 1) pixels[index + k] = look.paper[k] + (target[k] - look.paper[k]) * amount;
      pixels[index + 3] = 255;
    }
  }
  const canvas = document.createElement("canvas");
  canvas.width = cols;
  canvas.height = rows;
  canvas.getContext("2d").putImageData(image, 0, 0);
  return canvas;
}

/**
 * Peint le fond d'une emprise : relief ombré, lacs et rivières larges, parcs. Le canal alpha vaut 0 hors du pays
 * (masque de terre pour le sol). `clip` : terrain plus grossier qui dessine la silhouette (le relief fin de la ville
 * est entièrement à l'intérieur du pays).
 */
export function paintBase(data, terrain, size, look, reuse = null) {
  const [left, bottom, right, top] = terrain.bounds;
  const aspect = (right - left) / (top - bottom);
  const canvas = reuse ?? document.createElement("canvas");
  canvas.width = Math.round(aspect >= 1 ? size : size * aspect);
  canvas.height = Math.round(aspect >= 1 ? size / aspect : size);
  const ctx = canvas.getContext("2d");
  const relief = shadedRelief(terrain, look);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(relief, 0, 0, canvas.width, canvas.height);

  // Tout ce qui suit ne se peint que sur la terre déjà dessinée.
  ctx.globalCompositeOperation = "source-atop";
  const sx = canvas.width / (right - left);
  const sy = canvas.height / (top - bottom);
  const ring = (points) => {
    points.forEach(([x, y], i) => {
      const px = (x - left) * sx;
      const py = (top - y) * sy;
      if (i) ctx.lineTo(px, py);
      else ctx.moveTo(px, py);
    });
    ctx.closePath();
  };
  const overlaps = (polygon) => polygon[0].some(([x, y]) => x >= left && x <= right && y >= bottom && y <= top);
  ctx.fillStyle = look.park;
  for (const polygon of data.parks ?? []) {
    if (!overlaps(polygon)) continue;
    ctx.beginPath();
    polygon.forEach(ring);
    ctx.fill("evenodd");
  }
  ctx.fillStyle = look.water;
  ctx.strokeStyle = look.waterEdge;
  ctx.lineWidth = 1;
  for (const polygon of data.water) {
    if (!overlaps(polygon)) continue;
    ctx.beginPath();
    polygon.forEach(ring);
    ctx.fill("evenodd");
    ctx.stroke();
  }
  ctx.globalCompositeOperation = "source-over";
  return canvas;
}

export function baseTexture(canvas, renderer) {
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  texture.premultiplyAlpha = false;
  return texture;
}

// --- Sol ----------------------------------------------------------------------------------

/** Texture des temps, en demi-flottants, ligne 0 au sud. R : grille brute comblée, G : grille lissée des isochrones,
 * B : temps en voiture (comblé), A : inutilisé. */
export function timeTexture(cols, rows) {
  const texture = new THREE.DataTexture(new Uint16Array(cols * rows * 4), cols, rows, THREE.RGBAFormat, THREE.HalfFloatType);
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

export function fillTimeTexture(texture, raw, smooth, car = null) {
  const out = texture.image.data;
  const far = THREE.DataUtils.toHalfFloat(400);
  for (let i = 0; i < raw.length; i += 1) {
    const a = raw[i];
    const b = smooth[i];
    out[i * 4] = a === a ? THREE.DataUtils.toHalfFloat(a) : far;
    out[i * 4 + 1] = b === b ? THREE.DataUtils.toHalfFloat(b) : far;
    const c = car ? car[i] : NaN;
    out[i * 4 + 2] = c === c ? THREE.DataUtils.toHalfFloat(c) : far;
  }
  texture.needsUpdate = true;
}

const GROUND_VERTEX = /* glsl */ `
  uniform vec4 uTimeBounds; // gauche, bas, largeur, hauteur (monde) de la grille des temps
  uniform vec2 uOrigin;
  varying vec2 vUv;
  varying vec2 vTimeUv;
  varying vec2 vWorld;
  void main() {
    vUv = uv;
    vec4 world = modelMatrix * vec4(position, 1.0);
    vWorld = vec2(world.x + uOrigin.x, uOrigin.y - world.z);
    vTimeUv = (vWorld - uTimeBounds.xy) / uTimeBounds.zw;
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;

const GROUND_FRAGMENT = /* glsl */ `
  uniform sampler2D uBase;
  uniform sampler2D uMask; // fond peint du pays : son canal alpha est le masque de terre
  uniform sampler2D uTime;
  uniform float uBudget;
  uniform float uPixelRatio;
  uniform float uPhoto; // 1 : la texture est une photo aérienne
  uniform float uCarOn;
  uniform float uDash; // mètres : période des tirets de la courbe voiture
  uniform vec3 uOutside;
  uniform vec3 uBands[8]; // teinte de chaque quart d'heure, en rapport au papier
  uniform vec3 uWash[8]; // couleur de chaque quart d'heure, posée en voile léger sur la photo
  uniform vec3 uVeil;
  uniform vec3 uLine;
  uniform vec3 uCar;
  uniform vec4 uPhotoTone; // saturation à portée, gain à portée, saturation hors de portée, gain hors de portée
  varying vec2 vUv;
  varying vec2 vTimeUv;
  varying vec2 vWorld;
  void main() {
    vec3 base = texture2D(uBase, vUv).rgb;
    float land = smoothstep(0.35, 0.65, texture2D(uMask, vTimeUv).a);
    vec4 minutes = texture2D(uTime, vTimeUv);
    float raw = minutes.r;
    float smoothed = minutes.g;
    float grey = dot(base, vec3(0.2126, 0.7152, 0.0722));

    // À portée : le fond teinté par quart d'heure (ou la photo en couleurs). Hors de portée : un voile.
    float edge = max(fwidth(smoothed), 1e-4);
    float inside = 1.0 - smoothstep(uBudget - edge, uBudget + edge, smoothed);
    float band = floor(min(raw, uBudget - 0.01) / 15.0);
    vec3 tint = uBands[0];
    for (int i = 1; i < 8; i += 1) if (float(i) <= band) tint = uBands[i];
    vec3 lit = base * tint;
    vec3 far = mix(vec3(grey), base, 0.35) * uVeil;
    if (uPhoto > 0.5) {
      lit = mix(vec3(grey), base, uPhotoTone.x) * uPhotoTone.y;
      vec3 wash = uWash[0];
      for (int i = 1; i < 8; i += 1) if (float(i) <= band) wash = uWash[i];
      lit = mix(lit, wash * (0.35 + 0.9 * grey), 0.38);
      far = mix(vec3(grey), base, uPhotoTone.z) * uPhotoTone.w;
    }
    vec3 color = mix(far, lit, inside);

    // Courbes de niveau du temps, tous les quarts d'heure ; la courbe du budget est la plus forte.
    float px = uPixelRatio;
    float d = abs(fract(smoothed / 15.0 - 0.5) - 0.5) * 15.0 / edge;
    float line = (1.0 - smoothstep(0.15 * px, 0.75 * px, d)) * step(7.5, smoothed) * inside;
    color = mix(color, uLine, line * 0.4);
    float limit = 1.0 - smoothstep(0.45 * px, 1.05 * px, abs(smoothed - uBudget) / edge);
    color = mix(color, uLine, limit * 0.9 * step(smoothed, 300.0));

    // Jusqu'où va la voiture dans le même budget : une courbe en tirets.
    if (uCarOn > 0.5) {
      float car = minutes.b;
      float carEdge = max(fwidth(car), 1e-4);
      float carLine = 1.0 - smoothstep(0.7 * px, 1.4 * px, abs(car - uBudget) / carEdge);
      float dash = step(0.42, fract((vWorld.x + vWorld.y) / uDash));
      color = mix(color, uCar, carLine * dash * step(car, 300.0));
    }

    color = mix(uOutside, color, land);
    gl_FragColor = vec4(color, 1.0);
    #include <colorspace_fragment>
  }
`;

/** Uniformes du sol communs à tous les fonds : le thème les change en une fois. */
export function groundUniforms() {
  return {
    uOutside: { value: new THREE.Color() },
    uBands: { value: Array.from({ length: 8 }, () => new THREE.Color()) },
    uWash: { value: Array.from({ length: 8 }, () => new THREE.Color()) },
    uVeil: { value: new THREE.Color() },
    uLine: { value: new THREE.Color() },
    uCar: { value: new THREE.Color() },
    uCarOn: { value: 0 },
    uDash: { value: 600 },
    uPhotoTone: { value: new THREE.Vector4(1, 1, 0.1, 0.5) },
    uMask: { value: null },
  };
}

export function groundMaterial(texture, origin, shared, ground, photo) {
  return new THREE.ShaderMaterial({
    vertexShader: GROUND_VERTEX,
    fragmentShader: GROUND_FRAGMENT,
    uniforms: {
      ...ground,
      uBase: { value: texture },
      uTime: shared.time,
      uTimeBounds: shared.timeBounds,
      uOrigin: { value: new THREE.Vector2(origin[0], origin[1]) },
      uBudget: shared.budget,
      uPixelRatio: shared.pixelRatio,
      uPhoto: { value: photo ? 1 : 0 },
    },
    depthTest: false,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
}

/** Rectangle de sol d'une emprise du monde (les emprises fines se dessinent après les grossières). */
export function groundMesh(bounds, origin, material, order) {
  const [left, bottom, right, top] = bounds;
  const geometry = new THREE.BufferGeometry();
  const x0 = left - origin[0];
  const x1 = right - origin[0];
  const z0 = -(bottom - origin[1]);
  const z1 = -(top - origin[1]);
  geometry.setAttribute("position", new THREE.Float32BufferAttribute([x0, 0, z0, x1, 0, z0, x1, 0, z1, x0, 0, z1], 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
  geometry.setIndex([0, 1, 2, 0, 2, 3]);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = order;
  return mesh;
}
