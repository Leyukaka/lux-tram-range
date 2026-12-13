// Fond photo de la page /wow/ : tuiles de l'orthophoto de l'ACT copiées par build_ortho.py (Web Mercator, 256 px),
// servies par le site. Chaque tuile est posée sur la carte par ses propres coins ; le niveau de détail suit le zoom,
// et seules les tuiles vues sont chargées. Le niveau le plus grossier, léger, couvre tout le pays en permanence.
import * as THREE from "./vendor/three-0.186.1/three.module.js";

const SUBDIVISIONS = 4; // la latitude n'est pas linéaire dans une tuile Mercator : quelques points suffisent

function tileLat(row, zoom) {
  return (Math.atan(Math.sinh(Math.PI * (1 - (2 * row) / 2 ** zoom))) * 180) / Math.PI;
}

function tileRow(lat, zoom) {
  return ((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * 2 ** zoom;
}

export class PhotoTiles {
  /**
   * - `manifest` : fichier de build_ortho.py (niveaux et tuiles présentes) ; `url(z, x, y)` : adresse d'une tuile ;
   * - `place(lat, lon)` : point de la scène [x, y, z] ; `material(texture)` : matériau du sol pour une tuile ;
   * - `changed()` : appelé quand une tuile arrive (demande un rendu).
   */
  constructor({ manifest, url, place, material, changed, maxTiles, anisotropy }) {
    Object.assign(this, { url, place, material, changed, maxTiles, anisotropy });
    this.group = new THREE.Group();
    this.group.visible = false;
    this.levels = Object.keys(manifest.levels).map(Number).sort((a, b) => a - b);
    this.present = new Map();
    for (const zoom of this.levels) {
      const flat = manifest.levels[zoom];
      const tiles = new Set();
      for (let i = 0; i < flat.length; i += 2) tiles.add(`${flat[i]}/${flat[i + 1]}`);
      this.present.set(zoom, tiles);
    }
    this.tiles = new Map(); // "z/x/y" -> { mesh, used }
    this.loader = new THREE.TextureLoader();
    this.clock = 0;
  }

  add(zoom, x, y) {
    const key = `${zoom}/${x}/${y}`;
    const known = this.tiles.get(key);
    if (known) {
      known.used = this.clock;
      return;
    }
    const entry = { mesh: null, used: this.clock, zoom };
    this.tiles.set(key, entry);
    this.loader.load(this.url(zoom, x, y), (texture) => {
      if (!this.tiles.has(key)) return texture.dispose(); // évincée entre-temps
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.anisotropy = this.anisotropy;
      const positions = [];
      const uvs = [];
      const indices = [];
      const west = (x / 2 ** zoom) * 360 - 180;
      const span = 360 / 2 ** zoom;
      for (let j = 0; j <= SUBDIVISIONS; j += 1) {
        for (let i = 0; i <= SUBDIVISIONS; i += 1) {
          positions.push(...this.place(tileLat(y + j / SUBDIVISIONS, zoom), west + (span * i) / SUBDIVISIONS));
          uvs.push(i / SUBDIVISIONS, 1 - j / SUBDIVISIONS);
        }
      }
      const row = SUBDIVISIONS + 1;
      for (let j = 0; j < SUBDIVISIONS; j += 1) {
        for (let i = 0; i < SUBDIVISIONS; i += 1) {
          const a = j * row + i;
          indices.push(a, a + row, a + 1, a + 1, a + row, a + row + 1);
        }
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
      geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
      geometry.setIndex(indices);
      entry.mesh = new THREE.Mesh(geometry, this.material(texture));
      entry.mesh.frustumCulled = false;
      entry.mesh.renderOrder = 1 + zoom / 100; // les niveaux fins par-dessus les grossiers, sous les traits
      this.group.add(entry.mesh);
      this.changed();
    }, undefined, () => this.tiles.delete(key));
  }

  /** Charge les tuiles utiles à la vue : `south, west, north, east` en degrés, `metersPerPixel` à l'écran. */
  update(south, west, north, east, metersPerPixel) {
    if (!this.group.visible) return;
    this.clock += 1;
    const base = this.levels[0];
    for (const key of this.present.get(base)) {
      const [x, y] = key.split("/").map(Number);
      this.add(base, x, y);
    }
    const latitude = (south + north) / 2;
    const resolution = (zoom) => (156543.03 * Math.cos((latitude * Math.PI) / 180)) / 2 ** zoom;
    const wanted = this.levels.find((zoom) => resolution(zoom) <= metersPerPixel * 1.25) ?? this.levels[this.levels.length - 1];
    for (const zoom of this.levels) {
      if (zoom === base || zoom > wanted) continue;
      const scale = 2 ** zoom;
      const x0 = Math.floor(((west + 180) / 360) * scale);
      const x1 = Math.floor(((east + 180) / 360) * scale);
      const y0 = Math.floor(tileRow(north, zoom));
      const y1 = Math.floor(tileRow(south, zoom));
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > 160) continue; // vue trop large pour ce niveau
      const present = this.present.get(zoom);
      for (let x = x0; x <= x1; x += 1) {
        for (let y = y0; y <= y1; y += 1) if (present.has(`${x}/${y}`)) this.add(zoom, x, y);
      }
    }
    // Les tuiles fines les plus anciennement vues sont libérées au-delà du plafond.
    const fine = [...this.tiles].filter(([, entry]) => entry.zoom !== base);
    if (fine.length > this.maxTiles) {
      fine.sort((a, b) => a[1].used - b[1].used);
      for (const [key, entry] of fine.slice(0, fine.length - this.maxTiles)) {
        if (entry.used === this.clock) break;
        if (entry.mesh) {
          this.group.remove(entry.mesh);
          entry.mesh.geometry.dispose();
          entry.mesh.material.uniforms.uBase.value.dispose();
          entry.mesh.material.dispose();
        }
        this.tiles.delete(key);
      }
    }
  }
}
