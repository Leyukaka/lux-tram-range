// Recherche de lieux à deux champs (départ, arrivée), partagée par la carte 2D et la vue 3D : arrêts ferrés du
// réseau et adresses du géocodeur du geoportail, « Ma position » en tête, durée depuis le départ à côté de chaque
// arrivée proposée. Les réponses périmées (saisie ou validation plus récente) sont ignorées.
import { featureCentre, normalize } from "./map-core.mjs";

const GEOCODER_URL = "https://map.geoportail.lu/fulltextsearch";
const LAYER_ALIASES = { Adresse: "address", nom_de_rue: "street", Rue: "street", Commune: "locality", commune: "locality", localite: "locality", "Localité": "locality" };

/**
 * Relie un champ à sa liste de résultats.
 * - `places(query)` : arrêts proposés avant les adresses ;
 * - `geocode(lat, lon)` : point du monde ; `onLand(point)` : point utilisable ;
 * - `extras()` : entrées proposées quand le champ est vide (« Ma position ») ;
 * - `detail(result)` : texte à droite d'un résultat (durée), ou null ;
 * - `choose(result)` : le lieu choisi.
 */
export function placeField({ input, list, status, t, places, geocode, onLand, extras = () => [], detail = () => null, choose, cleared = () => {} }) {
  let timer = null;
  let controller = null;
  let seq = 0;

  async function search(query) {
    const stops = places(query);
    controller?.abort();
    controller = new AbortController();
    const params = new URLSearchParams({ query, limit: "6" });
    let payload = { features: [] };
    try {
      const response = await fetch(`${GEOCODER_URL}?${params}`, { signal: controller.signal, referrerPolicy: "no-referrer", credentials: "omit" });
      payload = await response.json();
    } catch (error) {
      if (error.name === "AbortError" || !stops.length) throw error;
    }
    const addresses = (Array.isArray(payload?.features) ? payload.features : [])
      .map((feature) => {
        const coordinates = featureCentre(feature);
        if (!coordinates) return null;
        const [lon, lat] = coordinates;
        const name = feature.properties?.layer_name || "";
        const layer = Object.hasOwn(LAYER_ALIASES, name) ? LAYER_ALIASES[name] : name;
        const known = ["address", "street", "locality", "lieu_dit"].includes(layer);
        return { label: feature.properties?.label || "", context: known ? t(`layer_${layer}`) : layer, point: geocode(lat, lon) };
      })
      .filter((result) => result && onLand(result.point));
    return [...stops, ...addresses].slice(0, 7);
  }

  function show(results) {
    status.textContent = results.length ? "" : t("no_results");
    list.replaceChildren(...results.map((result) => {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      const text = document.createElement("span");
      text.className = "result-text";
      text.textContent = result.label;
      if (result.context) {
        const context = document.createElement("small");
        context.textContent = result.context;
        text.append(context);
      }
      button.append(text);
      const extra = result.point ? detail(result) : null;
      if (extra) {
        const minutes = document.createElement("span");
        minutes.className = "result-minutes";
        minutes.textContent = extra;
        button.append(minutes);
      }
      // mousedown : le choix passe avant la perte du focus, qui ferme la liste.
      button.addEventListener("mousedown", (event) => event.preventDefault());
      button.addEventListener("click", () => pick(result));
      item.append(button);
      return item;
    }));
    list.hidden = !results.length;
  }

  function pick(result) {
    seq += 1;
    clearTimeout(timer);
    list.hidden = true;
    if (result.label) input.value = result.label;
    choose(result);
  }

  function showExtras() {
    const items = extras();
    if (items.length) show(items);
  }

  input.addEventListener("focus", () => {
    // Champ déjà rempli par un clic sur la carte : tout sélectionner pour retaper par-dessus.
    input.select();
    if (input.value.trim().length < 3) showExtras();
  });
  input.addEventListener("blur", () => setTimeout(() => (list.hidden = true), 150));
  input.addEventListener("input", () => {
    clearTimeout(timer);
    const current = ++seq;
    const query = input.value.trim();
    if (query.length < 3) {
      controller?.abort();
      status.textContent = "";
      if (!query) cleared();
      list.hidden = true;
      if (!query) showExtras();
      return;
    }
    timer = setTimeout(async () => {
      status.textContent = t("searching");
      try {
        const results = await search(query);
        if (current === seq) show(results);
      } catch (error) {
        if (error.name !== "AbortError" && current === seq) {
          list.hidden = true;
          status.textContent = t("search_error");
        }
      }
    }, 250);
  });
  input.addEventListener("keydown", async (event) => {
    if (event.key === "Escape") {
      list.hidden = true;
      return;
    }
    if (event.key !== "Enter") return;
    event.preventDefault();
    clearTimeout(timer);
    const current = ++seq;
    const query = input.value.trim();
    if (query.length < 3) return;
    try {
      const results = await search(query);
      if (current !== seq) return;
      if (results.length) pick(results[0]);
      else status.textContent = t("no_results");
    } catch (error) {
      if (error.name !== "AbortError" && current === seq) status.textContent = t("search_error");
    }
  });

  return {
    /** Affiche le lieu courant (posé sur la carte) sans toucher au champ pendant que l'utilisateur tape. */
    set(label) {
      if (document.activeElement !== input) input.value = label ?? "";
    },
  };
}

/** Arrêts ferrés dont le nom contient tous les mots tapés. */
export function railStops(data, query, context) {
  const words = normalize(query).split(" ");
  return data.stations
    .filter((station) => station.rail && words.every((word) => normalize(station.name).includes(word)))
    .slice(0, 3)
    .map((station) => ({ label: station.name, context: context(station), point: station.point }));
}

/** Position de l'appareil (géolocalisation), avec un délai maximal : certains navigateurs intégrés ne répondent jamais. */
export function locate(t, onPoint, toast) {
  if (!navigator.geolocation) {
    toast(t("geolocation_unavailable"));
    return;
  }
  navigator.geolocation.getCurrentPosition(
    ({ coords }) => onPoint(coords.latitude, coords.longitude),
    (error) => toast(error.code === error.PERMISSION_DENIED ? t("position_denied") : t("position_error")),
    { timeout: 10000, maximumAge: 60000 },
  );
}
