// Trajets en voiture de la page /wow/, sur le graphe routier de build_roads.py (OpenStreetMap, de l'autoroute aux
// routes non classées). Les durées sont des temps de conduite un jour ordinaire, sans bouchons : 85 % de la vitesse
// limite, plus un forfait pour rejoindre sa voiture et un autre pour se garer. Ce n'est pas un calcul d'itinéraire
// routier complet (pas de feux, pas d'interdictions de tourner, pas de rues résidentielles).

export const CAR = {
  startMinutes: 2, // rejoindre la voiture et démarrer
  parkMinutes: 4, // trouver une place et finir à pied
  accessMetersPerMinute: 500, // rues locales absentes du graphe : 30 km/h
  accessDetour: 1.25,
};
const BUCKET = 600;

class MinHeap {
  constructor() {
    this.keys = [];
    this.values = [];
  }

  get size() {
    return this.keys.length;
  }

  push(key, value) {
    const { keys, values } = this;
    let i = keys.length;
    keys.push(key);
    values.push(value);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (keys[parent] <= key) break;
      keys[i] = keys[parent];
      values[i] = values[parent];
      i = parent;
    }
    keys[i] = key;
    values[i] = value;
  }

  pop() {
    const { keys, values } = this;
    const top = values[0];
    const lastKey = keys.pop();
    const lastValue = values.pop();
    if (keys.length) {
      let i = 0;
      for (;;) {
        let child = 2 * i + 1;
        if (child >= keys.length) break;
        if (child + 1 < keys.length && keys[child + 1] < keys[child]) child += 1;
        if (keys[child] >= lastKey) break;
        keys[i] = keys[child];
        values[i] = values[child];
        i = child;
      }
      keys[i] = lastKey;
      values[i] = lastValue;
    }
    return top;
  }
}

export function createRoads(raw) {
  if (raw.format !== 1) throw new Error(`Format de routes inconnu : ${raw.format}`);
  const count = raw.x.length;
  const xs = new Float64Array(count);
  const ys = new Float64Array(count);
  let x = 0;
  let y = 0;
  for (let i = 0; i < count; i += 1) {
    x += raw.x[i];
    y += raw.y[i];
    xs[i] = x;
    ys[i] = y;
  }
  // Arcs sortants de chaque nœud (les routes à double sens donnent deux arcs).
  const edgeCount = raw.edges.length / 4;
  const degree = new Int32Array(count + 1);
  for (let e = 0; e < edgeCount; e += 1) {
    const a = raw.edges[e * 4];
    const b = a + raw.edges[e * 4 + 1];
    degree[a + 1] += 1;
    if (!(raw.edges[e * 4 + 3] & 1)) degree[b + 1] += 1;
  }
  const offsets = new Int32Array(count + 1);
  for (let i = 0; i < count; i += 1) offsets[i + 1] = offsets[i] + degree[i + 1];
  const targets = new Int32Array(offsets[count]);
  const minutes = new Float32Array(offsets[count]);
  const cursor = Int32Array.from(offsets.subarray(0, count));
  for (let e = 0; e < edgeCount; e += 1) {
    const a = raw.edges[e * 4];
    const b = a + raw.edges[e * 4 + 1];
    const time = raw.edges[e * 4 + 2] / 60;
    targets[cursor[a]] = b;
    minutes[cursor[a]++] = time;
    if (!(raw.edges[e * 4 + 3] & 1)) {
      targets[cursor[b]] = a;
      minutes[cursor[b]++] = time;
    }
  }
  const buckets = new Map();
  for (let i = 0; i < count; i += 1) {
    const key = `${Math.floor(xs[i] / BUCKET)},${Math.floor(ys[i] / BUCKET)}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(i);
  }

  /** Les nœuds routiers les plus proches d'un point, avec le temps pour les rejoindre par les rues locales. */
  function near(point, wanted = 3) {
    const cx = Math.floor(point[0] / BUCKET);
    const cy = Math.floor(point[1] / BUCKET);
    const found = [];
    for (let ring = 0; ring <= 12 && (found.length < wanted || ring < 2); ring += 1) {
      for (let gx = cx - ring; gx <= cx + ring; gx += 1) {
        for (let gy = cy - ring; gy <= cy + ring; gy += 1) {
          if (Math.max(Math.abs(gx - cx), Math.abs(gy - cy)) !== ring) continue;
          for (const node of buckets.get(`${gx},${gy}`) ?? []) {
            found.push({ node, minutes: (Math.hypot(xs[node] - point[0], ys[node] - point[1]) * CAR.accessDetour) / CAR.accessMetersPerMinute });
          }
        }
      }
    }
    return found.sort((a, b) => a.minutes - b.minutes).slice(0, wanted);
  }

  /** Plus courts temps de conduite depuis un point vers tous les nœuds. */
  function solveFrom(point) {
    const time = new Float64Array(count).fill(Infinity);
    const prev = new Int32Array(count).fill(-1);
    const heap = new MinHeap();
    for (const seed of near(point)) {
      const start = CAR.startMinutes + seed.minutes;
      if (start < time[seed.node]) {
        time[seed.node] = start;
        heap.push(start, seed.node);
      }
    }
    while (heap.size) {
      const base = heap.keys[0];
      const node = heap.pop();
      if (base > time[node]) continue;
      for (let e = offsets[node]; e < offsets[node + 1]; e += 1) {
        const next = targets[e];
        const reached = base + minutes[e];
        if (reached < time[next]) {
          time[next] = reached;
          prev[next] = node;
          heap.push(reached, next);
        }
      }
    }
    return { point, time, prev };
  }

  /** Temps porte à porte vers un point : conduite, rues locales, stationnement. `node` : dernier nœud routier. */
  function travelTo(solution, point) {
    let best = { minutes: Infinity, node: -1, drive: Infinity };
    for (const end of near(point)) {
      const drive = solution.time[end.node] + end.minutes;
      if (drive + CAR.parkMinutes < best.minutes) best = { minutes: drive + CAR.parkMinutes, node: end.node, drive };
    }
    return best;
  }

  /** Le trajet tronçon par tronçon, dans la forme des fils de wow.js : extrémités, instants, nature, mètres. */
  function legsTo(solution, point) {
    const result = travelTo(solution, point);
    if (result.node === -1) return { minutes: Infinity, legs: [] };
    const nodes = [];
    for (let node = result.node; node !== -1; node = solution.prev[node]) nodes.push(node);
    nodes.reverse();
    const at = (node) => [xs[node], ys[node]];
    const first = nodes[0];
    const legs = [
      { kind: "wait", a: solution.point, ta: 0, b: solution.point, tb: CAR.startMinutes, meters: 0 },
      { kind: "drive", a: solution.point, ta: CAR.startMinutes, b: at(first), tb: solution.time[first], meters: Math.hypot(xs[first] - solution.point[0], ys[first] - solution.point[1]) * CAR.accessDetour },
    ];
    for (let i = 1; i < nodes.length; i += 1) {
      const a = nodes[i - 1];
      const b = nodes[i];
      legs.push({ kind: "drive", a: at(a), ta: solution.time[a], b: at(b), tb: solution.time[b], meters: Math.hypot(xs[b] - xs[a], ys[b] - ys[a]) });
    }
    const last = nodes[nodes.length - 1];
    legs.push({ kind: "drive", a: at(last), ta: solution.time[last], b: point, tb: result.drive, meters: Math.hypot(xs[last] - point[0], ys[last] - point[1]) * CAR.accessDetour });
    legs.push({ kind: "wait", a: point, ta: result.drive, b: point, tb: result.minutes, meters: 0 });
    return { minutes: result.minutes, legs };
  }

  /** Nœud routier le plus proche de chaque case de la grille (calculé une fois), pour la carte des temps en voiture. */
  let cellNodes = null;
  function gridTimes(solution, data) {
    const { gridCols: cols, gridRows: rows } = data.meta;
    if (!cellNodes) {
      cellNodes = data.cells.map((cell) => {
        const [end] = near(cell.point, 1);
        return end ? { index: cell.row * cols + cell.col, node: end.node, minutes: end.minutes } : null;
      });
    }
    const times = new Float32Array(cols * rows).fill(NaN);
    for (const cell of cellNodes) {
      if (cell) times[cell.index] = Math.min(240, solution.time[cell.node] + cell.minutes + CAR.parkMinutes);
    }
    return times;
  }

  return { count, solveFrom, travelTo, legsTo, gridTimes };
}
