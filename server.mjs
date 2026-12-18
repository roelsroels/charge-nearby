import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EnbwApiError, fetchStationDetails, fetchStationsAround, haversineMetres } from "./lib/enbw.mjs";
import { createDotNlConnectorLookup, recoverDotNlStations } from "./lib/dotnl.mjs";
import { collapseVerifiedDuplicates, reconcileNearbyStations } from "./lib/station-identity.mjs";

const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
const defaultHtmlRoot = path.join(currentDirectory, "html");
const NETHERLANDS_BOUNDS = Object.freeze({ minLat: 50.70, maxLat: 53.60, minLon: 3.20, maxLon: 7.30 });
const ALLOWED_RADII = new Set([250, 500, 1000, 2000, 5000, 10000]);
const ALLOWED_RADII_DESCRIPTION = "250, 500, 1000, 2000, 5000 or 10000";
const DEFAULT_HISTORY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_CONCURRENT_SEARCHES = 2;
const DEFAULT_DETAIL_CACHE_TTL_MS = 60000;
const MAX_REMEMBERED_STATIONS = 5000;
const MAX_CACHED_STATION_DETAILS = 100;
const DUPLICATE_CHECK_WAIT_MS = 2500;
const MAX_CONNECTED_OVERVIEW_STATIONS = 40;
const CONNECTED_DETAIL_CONCURRENCY = 3;
const CONNECTOR_FILTERS = new Set(["all", "ac", "dc", "type2", "ccs", "chademo"]);
const MIN_POWER_FILTERS = new Set([0, 11, 22, 50, 150]);
const CONNECTED_STATES = new Set(["OCCUPIED", "CHARGING", "SUSPENDED_EV", "SUSPENDED_EVSE"]);
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "base-uri 'none'",
  "connect-src 'self' https://api.pdok.nl",
  "font-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "frame-src 'none'",
  "img-src 'self' data: https://tile.openstreetmap.org",
  "manifest-src 'self'",
  "media-src 'none'",
  "object-src 'none'",
  "script-src 'self'",
  "script-src-attr 'none'",
  "style-src 'self'",
  "style-src-attr 'none'",
  "worker-src 'none'",
  "upgrade-insecure-requests",
].join("; ");
const MIME_TYPES = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".png", "image/png"],
  [".svg", "image/svg+xml; charset=utf-8"],
]);

function jsonResponse(response, status, payload, headers = {}) {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    ...headers,
  });
  response.end(JSON.stringify(payload));
}

function publicError(error) {
  if (error instanceof EnbwApiError) return { status: error.status, message: error.message };
  return { status: 500, message: "Unexpected server error" };
}

class SearchCapacityError extends Error {
  constructor() {
    super("Charger search capacity is temporarily busy; try again shortly");
    this.name = "SearchCapacityError";
  }
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function normaliseStationIdentityText(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function stationPhysicalFingerprint(station, includeOperator = true) {
  const position = Array.isArray(station.position) ? station.position : [];
  const latitude = Number(position[0]);
  const longitude = Number(position[1]);
  if (![latitude, longitude].every(Number.isFinite)) return null;
  const connectors = [...new Set((Array.isArray(station.connectors) ? station.connectors : [])
    .map(normaliseStationIdentityText)
    .filter(Boolean))]
    .sort()
    .join(",");
  return [
    latitude.toFixed(6),
    longitude.toFixed(6),
    normaliseStationIdentityText(station.address),
    includeOperator ? normaliseStationIdentityText(station.operator) : "",
    Math.max(0, Number(station.total) || 0),
    connectors,
    Math.max(0, Number(station.powerKw) || 0).toFixed(2),
  ].join("|");
}

function isWithinNetherlands(lat, lon) {
  return lat >= NETHERLANDS_BOUNDS.minLat && lat <= NETHERLANDS_BOUNDS.maxLat
    && lon >= NETHERLANDS_BOUNDS.minLon && lon <= NETHERLANDS_BOUNDS.maxLon;
}

function cacheKey(lat, lon, radius) {
  return `${lat.toFixed(5)}:${lon.toFixed(5)}:${radius}`;
}

function filterStations(stations, lat, lon, radius) {
  return stations.filter((station) => haversineMetres([lat, lon], station.position) <= radius);
}

function stationHistoryTimestamp(station) {
  return Math.max(station.lastSeenAtMs, Number(station.lastDotNlSeenAtMs) || 0);
}

async function mapWithConcurrency(values, concurrency, mapper) {
  const results = new Array(values.length);
  let cursor = 0;
  async function worker() {
    while (cursor < values.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await mapper(values[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, worker));
  return results;
}

function loadStationHistory(historyFile, historyTtlMs) {
  if (!historyFile) return new Map();
  try {
    const cutoff = Date.now() - historyTtlMs;
    const stored = JSON.parse(fs.readFileSync(historyFile, "utf8"));
    if (!Array.isArray(stored)) return new Map();
    return new Map(stored
      .filter((station) => typeof station?.id === "string"
        && Array.isArray(station.position)
        && station.position.length === 2
        && station.position.every(Number.isFinite)
        && Number.isFinite(station.lastSeenAtMs)
        && stationHistoryTimestamp(station) >= cutoff)
      .map((station) => [station.id, station]));
  } catch (error) {
    if (error.code !== "ENOENT") console.warn(`[charge-nearby] Could not load station history: ${error.message}`);
    return new Map();
  }
}

function persistStationHistory(historyFile, stationHistory) {
  if (!historyFile) return;
  try {
    fs.mkdirSync(path.dirname(historyFile), { recursive: true });
    const newest = [...stationHistory.values()]
      .sort((a, b) => stationHistoryTimestamp(b) - stationHistoryTimestamp(a))
      .slice(0, MAX_REMEMBERED_STATIONS);
    const temporaryFile = `${historyFile}.tmp-${process.pid}`;
    fs.writeFileSync(temporaryFile, JSON.stringify(newest), { mode: 0o600 });
    fs.renameSync(temporaryFile, historyFile);
  } catch (error) {
    console.warn(`[charge-nearby] Could not save station history: ${error.message}`);
  }
}

export function createChargeNearbyServer({
  apiKey = process.env.ENBW_API_KEY,
  fetchImpl = fetch,
  htmlRoot = defaultHtmlRoot,
  cacheTtlMs = Number(process.env.CACHE_TTL_MS) || 60000,
  staleTtlMs = Number(process.env.STALE_TTL_MS) || 900000,
  historyTtlMs = Number(process.env.STATION_HISTORY_TTL_MS) || DEFAULT_HISTORY_TTL_MS,
  historyFile = process.env.STATION_HISTORY_FILE || null,
  maxConcurrentSearches = process.env.MAX_CONCURRENT_SEARCHES,
  detailCacheTtlMs = Number(process.env.DETAIL_CACHE_TTL_MS) || DEFAULT_DETAIL_CACHE_TTL_MS,
} = {}) {
  const cache = new Map();
  const inFlight = new Map();
  const concurrentSearchLimit = positiveInteger(maxConcurrentSearches, DEFAULT_MAX_CONCURRENT_SEARCHES);
  const stationHistory = loadStationHistory(historyFile, historyTtlMs);
  const stationDetailCache = new Map();
  const stationDetailRequests = new Map();
  const loadDotNlDetails = createDotNlConnectorLookup(fetchImpl);

  function latestSearchedStation(stationId) {
    const recent = [...cache.values()]
      .filter((entry) => Date.now() - entry.generatedAtMs <= staleTtlMs)
      .sort((a, b) => b.generatedAtMs - a.generatedAtMs);
    for (const entry of recent) {
      const station = entry.stations.find((item) => item.id === stationId);
      if (station) return station;
    }
    return null;
  }

  function mergeWithStationHistory(liveStations, lat, lon, radius, generatedAtMs) {
    const cutoff = generatedAtMs - historyTtlMs;
    for (const [id, station] of stationHistory) {
      if (stationHistoryTimestamp(station) < cutoff) stationHistory.delete(id);
    }

    const lastSeenAt = new Date(generatedAtMs).toISOString();
    const liveIds = new Set(liveStations.map((station) => station.id));
    const liveByFingerprint = new Map();
    for (const station of liveStations) {
      const fingerprint = stationPhysicalFingerprint(station);
      if (!fingerprint) continue;
      const matches = liveByFingerprint.get(fingerprint) || [];
      matches.push(station);
      liveByFingerprint.set(fingerprint, matches);
    }

    const supersededByCurrentId = new Map();
    const missingStations = filterStations([...stationHistory.values()], lat, lon, radius)
      .filter((station) => !liveIds.has(station.id));
    for (const [historicalId, historicalStation] of [...stationHistory]) {
      if (liveIds.has(historicalId)) continue;
      const fingerprint = stationPhysicalFingerprint(historicalStation);
      let matches = fingerprint ? liveByFingerprint.get(fingerprint) : null;
      if (!matches && missingStations.includes(historicalStation)) {
        const physical = stationPhysicalFingerprint(historicalStation, false);
        const sameLocation = (station) => stationPhysicalFingerprint(station, false) === physical;
        if (physical && missingStations.filter(sameLocation).length === 1) {
          matches = liveStations.filter(sameLocation);
        }
      }
      if (matches?.length !== 1) continue;
      const replacement = matches[0];
      const supersededIds = supersededByCurrentId.get(replacement.id) || new Set();
      supersededIds.add(historicalId);
      if (Array.isArray(historicalStation.supersededIds)) {
        historicalStation.supersededIds.forEach((id) => supersededIds.add(id));
      }
      supersededByCurrentId.set(replacement.id, supersededIds);
      stationHistory.delete(historicalId);
    }

    const currentStations = liveStations.map((station) => {
      const previous = stationHistory.get(station.id);
      const supersededIds = new Set(Array.isArray(previous?.supersededIds) ? previous.supersededIds : []);
      (supersededByCurrentId.get(station.id) || []).forEach((id) => supersededIds.add(id));
      supersededIds.delete(station.id);
      const current = {
        ...station,
        current: true,
        lastSeenAt,
        supersededIds: [...supersededIds].sort(),
      };
      const remembered = { ...current, lastSeenAtMs: generatedAtMs };
      if (previous?.verifiedDuplicateOf && stationPhysicalFingerprint(previous, false)
          === stationPhysicalFingerprint(station, false)) {
        remembered.verifiedDuplicateOf = previous.verifiedDuplicateOf;
      }
      stationHistory.set(station.id, remembered);
      return current;
    });
    const currentIds = new Set(currentStations.map((station) => station.id));
    const oldest = [...stationHistory.values()]
      .sort((a, b) => stationHistoryTimestamp(b) - stationHistoryTimestamp(a))
      .slice(MAX_REMEMBERED_STATIONS);
    oldest.forEach((station) => stationHistory.delete(station.id));
    const unavailableStations = filterStations([...stationHistory.values()], lat, lon, radius)
      .filter((station) => !currentIds.has(station.id))
      .map(({ lastSeenAtMs, lastDotNlSeenAtMs, verifiedDuplicateOf, ...station }) => ({
        ...station,
        current: false,
        known: false,
        available: 0,
        unknown: station.total,
      }));

    return [...currentStations, ...unavailableStations];
  }

  function applyRememberedDuplicates(stations) {
    const live = new Map(stations.filter((station) => station.current && station.known)
      .map((station) => [station.id, station]));
    const duplicates = new Map();
    for (const station of stations) {
      if (station.known) continue;
      const match = stationHistory.get(station.id)?.verifiedDuplicateOf;
      const winner = live.get(match?.id);
      if (winner && stationPhysicalFingerprint(winner, false) === match.fingerprint) {
        duplicates.set(station.id, winner.id);
      }
    }
    return collapseVerifiedDuplicates(stations, duplicates);
  }

  function rememberVerifiedDuplicates(duplicates, generatedAtMs) {
    if (!duplicates.size) return;
    for (const [id, winnerId] of duplicates) {
      const duplicate = stationHistory.get(id);
      const winner = stationHistory.get(winnerId);
      // Older background checks must not overwrite records refreshed by another search.
      if (!duplicate || !winner || duplicate.lastSeenAtMs > generatedAtMs
          || winner.lastSeenAtMs > generatedAtMs) continue;
      duplicate.verifiedDuplicateOf = { id: winnerId, fingerprint: stationPhysicalFingerprint(winner, false) };
      const aliases = new Set([...(winner.supersededIds || []), id, ...(duplicate.supersededIds || [])]);
      aliases.delete(winnerId);
      winner.supersededIds = [...aliases].sort();
    }
    persistStationHistory(historyFile, stationHistory);
  }

  function findCached(lat, lon, radius, maxAge) {
    const centrePrefix = `${lat.toFixed(5)}:${lon.toFixed(5)}:`;
    return [...cache.entries()]
      .filter(([key, entry]) => key.startsWith(centrePrefix)
        && entry.radius >= radius
        && Date.now() - entry.generatedAtMs <= maxAge)
      .sort(([, a], [, b]) => a.radius - b.radius)[0]?.[1] || null;
  }

  async function loadStations(lat, lon, radius) {
    const fresh = findCached(lat, lon, radius, cacheTtlMs);
    if (fresh) {
      return { ...fresh, stations: filterStations(fresh.stations, lat, lon, radius), cache: "hit" };
    }

    const key = cacheKey(lat, lon, radius);
    if (inFlight.has(key)) return inFlight.get(key);
    if (inFlight.size >= concurrentSearchLimit) throw new SearchCapacityError();
    const request = (async () => {
      try {
        const result = await fetchStationsAround({ lat, lon, radiusM: radius, apiKey, fetchImpl });
        const generatedAtMs = Date.now();
        const stations = applyRememberedDuplicates(
          mergeWithStationHistory(result.stations, lat, lon, radius, generatedAtMs),
        );
        const recovered = await recoverDotNlStations({ lat, lon, radius, stations, fetchImpl }).catch(() => stations);
        for (const station of recovered) {
          if (station.availabilitySource !== "DOT-NL") continue;
          const remembered = stationHistory.get(station.id);
          if (remembered && remembered.lastSeenAtMs <= generatedAtMs) {
            remembered.lastDotNlSeenAtMs = Math.max(
              remembered.lastDotNlSeenAtMs || 0, Date.parse(station.availabilityUpdatedAt),
            );
          }
        }
        persistStationHistory(historyFile, stationHistory);
        const entry = {
          source: "EnBW mobility+",
          generatedAt: new Date(generatedAtMs).toISOString(),
          generatedAtMs,
          radius,
          requestCount: result.requestCount,
          stations: recovered,
        };
        let timer;
        const duplicatesChecked = reconcileNearbyStations(recovered, (station) =>
          station.dotNlKey ? loadDotNlDetails(station, { identityOnly: true }) : loadStationDetails(station.id))
          .then((duplicates) => {
            entry.stations = collapseVerifiedDuplicates(recovered, duplicates);
            rememberVerifiedDuplicates(duplicates, generatedAtMs);
          })
          .catch(() => {});
        await Promise.race([
          duplicatesChecked,
          new Promise((resolve) => { timer = setTimeout(resolve, DUPLICATE_CHECK_WAIT_MS); }),
        ]);
        clearTimeout(timer);
        cache.set(key, entry);
        if (cache.size > 50) cache.delete(cache.keys().next().value);
        return { ...entry, cache: "miss" };
      } catch (error) {
        const stale = findCached(lat, lon, radius, staleTtlMs);
        if (stale) {
          return { ...stale, stations: filterStations(stale.stations, lat, lon, radius), cache: "stale" };
        }
        throw error;
      } finally {
        inFlight.delete(key);
      }
    })();
    inFlight.set(key, request);
    return request;
  }

  async function loadStationDetails(stationId) {
    const cached = stationDetailCache.get(stationId);
    if (cached && Date.now() - cached.generatedAtMs <= detailCacheTtlMs) {
      return { ...cached, cache: "hit" };
    }
    if (stationDetailRequests.has(stationId)) return stationDetailRequests.get(stationId);

    const request = (async () => {
      try {
        const numericStationId = stationId.replace(/^enbw-/, "");
        const result = await fetchStationDetails({ stationId: numericStationId, apiKey, fetchImpl });
        const generatedAtMs = Date.now();
        const entry = {
          ...result,
          generatedAt: new Date(generatedAtMs).toISOString(),
          generatedAtMs,
        };
        stationDetailCache.set(stationId, entry);
        if (stationDetailCache.size > MAX_CACHED_STATION_DETAILS) {
          stationDetailCache.delete(stationDetailCache.keys().next().value);
        }
        return { ...entry, cache: "miss" };
      } finally {
        stationDetailRequests.delete(stationId);
      }
    })();
    stationDetailRequests.set(stationId, request);
    return request;
  }

  function stationMatchesOverviewFilter(station, connector, minPower) {
    const text = [...(station.connectors || []), ...(station.connectorNames || [])]
      .filter(Boolean).map((value) => String(value).toUpperCase()).join(" ");
    const typeMatches = connector === "all"
      || (connector === "type2" && /TYPE[_ -]?2|MENNEKES/.test(text))
      || (connector === "ccs" && /CCS|COMBO/.test(text))
      || (connector === "chademo" && /CHADEMO/.test(text))
      || (connector === "dc" && /CCS|COMBO|CHADEMO|GB.?T.?DC|(^|[^A-Z])DC([^A-Z]|$)/.test(text))
      || (connector === "ac" && /TYPE[_ -]?[12]|MENNEKES|SCHUKO|CEE|(^|[^A-Z])AC([^A-Z]|$)/.test(text));
    return typeMatches && (!minPower || Number(station.powerKw) >= minPower);
  }

  async function loadConnectedOverview(lat, lon, radius, connector = "all", minPower = 0) {
    const searchedArea = findCached(lat, lon, radius, staleTtlMs);
    if (!searchedArea) {
      throw new EnbwApiError("Run the charger search again before loading this overview", { status: 409 });
    }
    const areaStations = filterStations(searchedArea.stations, lat, lon, radius)
      .filter((station) => station.current !== false && station.availabilitySource !== "DOT-NL")
      .filter((station) => stationMatchesOverviewFilter(station, connector, minPower));
    if (areaStations.length > MAX_CONNECTED_OVERVIEW_STATIONS) {
      throw new EnbwApiError(
        `This circle contains ${areaStations.length} stations; choose a smaller radius to scan at most ${MAX_CONNECTED_OVERVIEW_STATIONS}`,
        { status: 422 },
      );
    }

    let failedStations = 0;
    const detailResults = await mapWithConcurrency(
      areaStations,
      CONNECTED_DETAIL_CONCURRENCY,
      async (station) => {
        try {
          return { station, details: await loadStationDetails(station.id) };
        } catch (error) {
          failedStations += 1;
          console.warn(`[charge-nearby] Skipping connected overview details for ${station.id}: ${error.message}`);
          return null;
        }
      },
    );
    const now = Date.now();
    const connected = detailResults
      .filter(Boolean)
      .flatMap(({ station, details }) => details.chargePoints
        .filter((chargePoint) => CONNECTED_STATES.has(String(chargePoint.status).toUpperCase()))
        .map((chargePoint) => {
          const updatedAtMs = Date.parse(chargePoint.updatedAt);
          if (!Number.isFinite(updatedAtMs)) return null;
          return {
            stationId: station.id,
            address: station.address,
            operator: station.operator,
            position: station.position,
            distance: Math.round(haversineMetres([lat, lon], station.position)),
            chargePointId: chargePoint.id,
            status: chargePoint.status,
            updatedAt: chargePoint.updatedAt,
            connectedForSeconds: Math.max(0, Math.floor((now - updatedAtMs) / 1000)),
            plugs: chargePoint.plugs,
          };
        }))
      .filter(Boolean)
      .sort((a, b) => b.connectedForSeconds - a.connectedForSeconds || a.distance - b.distance);

    return {
      generatedAt: new Date(now).toISOString(),
      stationsScanned: areaStations.length,
      failedStations,
      connected,
    };
  }

  async function handleApi(request, response, url) {
    if (url.pathname === "/api/health") {
      jsonResponse(response, apiKey ? 200 : 503, {
        ok: Boolean(apiKey),
        source: "EnBW mobility+",
        configured: Boolean(apiKey),
        cachedSearches: cache.size,
        rememberedStations: stationHistory.size,
      });
      return;
    }
    if (url.pathname === "/api/charger-details") {
      if (!apiKey) {
        jsonResponse(response, 503, { error: "ENBW_API_KEY is not configured" });
        return;
      }
      if (url.searchParams.get("mode") === "overview") {
        const lat = Number(url.searchParams.get("lat"));
        const lon = Number(url.searchParams.get("lon"));
        const radius = Number(url.searchParams.get("radius"));
        const connector = String(url.searchParams.get("connector") || "all").toLowerCase();
        const minPower = Number(url.searchParams.get("minPower") || 0);
        if (![lat, lon, radius].every(Number.isFinite) || !ALLOWED_RADII.has(radius)) {
          jsonResponse(response, 400, { error: `Provide valid lat, lon and radius (${ALLOWED_RADII_DESCRIPTION})` });
          return;
        }
        if (!CONNECTOR_FILTERS.has(connector) || !MIN_POWER_FILTERS.has(minPower)) {
          jsonResponse(response, 400, { error: "Provide a valid connector and minimum power filter" });
          return;
        }
        if (!isWithinNetherlands(lat, lon)) {
          jsonResponse(response, 400, { error: "This deployment is limited to the European Netherlands" });
          return;
        }
        try {
          jsonResponse(response, 200, await loadConnectedOverview(lat, lon, radius, connector, minPower));
        } catch (error) {
          const { status, message } = publicError(error);
          console.error(`[charge-nearby] Connected overview failed: ${error.message}`);
          jsonResponse(response, status, { error: message });
        }
        return;
      }

      const stationId = String(url.searchParams.get("id") || "");
      if (!/^enbw-\d{1,20}$/.test(stationId)) {
        jsonResponse(response, 400, { error: "Provide a valid station ID" });
        return;
      }
      if (!stationHistory.has(stationId)) {
        jsonResponse(response, 404, { error: "Search for this station before requesting details" });
        return;
      }
      try {
        const station = latestSearchedStation(stationId);
        const result = station?.dotNlKey ? await loadDotNlDetails(station) : await loadStationDetails(stationId);
        jsonResponse(response, 200, {
          stationId: result.stationId,
          source: result.source || "EnBW mobility+",
          generatedAt: result.generatedAt,
          cache: result.cache,
          chargePoints: result.chargePoints,
        });
      } catch (error) {
        const { status, message } = publicError(error);
        console.error(`[charge-nearby] Station detail failed for ${stationId}: ${error.message}`);
        jsonResponse(response, status, { error: message });
      }
      return;
    }
    if (url.pathname !== "/api/chargers") {
      jsonResponse(response, 404, { error: "Not found" });
      return;
    }
    if (!apiKey) {
      jsonResponse(response, 503, { error: "ENBW_API_KEY is not configured" });
      return;
    }

    const lat = Number(url.searchParams.get("lat"));
    const lon = Number(url.searchParams.get("lon"));
    const radius = Number(url.searchParams.get("radius"));
    if (![lat, lon, radius].every(Number.isFinite) || !ALLOWED_RADII.has(radius)) {
      jsonResponse(response, 400, { error: `Provide valid lat, lon and radius (${ALLOWED_RADII_DESCRIPTION})` });
      return;
    }
    if (!isWithinNetherlands(lat, lon)) {
      jsonResponse(response, 400, { error: "This deployment is limited to the European Netherlands" });
      return;
    }

    try {
      const result = await loadStations(lat, lon, radius);
      jsonResponse(response, 200, {
        generatedAt: result.generatedAt,
        source: result.source,
        cache: result.cache,
        radius,
        stations: result.stations,
      });
    } catch (error) {
      if (error instanceof SearchCapacityError) {
        jsonResponse(response, 503, { error: error.message }, { "Retry-After": "1" });
        return;
      }
      const { status, message } = publicError(error);
      console.error(`[charge-nearby] EnBW search failed: ${error.message}`);
      jsonResponse(response, status, { error: message });
    }
  }

  function serveStatic(request, response, url) {
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      response.writeHead(400).end("Bad request");
      return;
    }
    const relativePath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const filePath = path.resolve(htmlRoot, relativePath);
    const rootPrefix = `${path.resolve(htmlRoot)}${path.sep}`;
    if (!filePath.startsWith(rootPrefix)) {
      response.writeHead(403).end("Forbidden");
      return;
    }
    let stats;
    try {
      stats = fs.statSync(filePath);
    } catch {
      response.writeHead(404).end("Not found");
      return;
    }
    if (!stats.isFile()) {
      response.writeHead(404).end("Not found");
      return;
    }
    const extension = path.extname(filePath).toLowerCase();
    response.writeHead(200, {
      "Cache-Control": extension === ".html" ? "no-cache" : "public, max-age=3600",
      "Content-Security-Policy": CONTENT_SECURITY_POLICY,
      "Content-Length": stats.size,
      "Content-Type": MIME_TYPES.get(extension) || "application/octet-stream",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
    });
    if (request.method === "HEAD") response.end();
    else fs.createReadStream(filePath).pipe(response);
  }

  return http.createServer(async (request, response) => {
    if (!request.url) {
      response.writeHead(400).end("Bad request");
      return;
    }
    const url = new URL(request.url, "http://localhost");
    const isApiRequest = url.pathname.startsWith("/api/");
    const allowedMethods = isApiRequest ? ["GET"] : ["GET", "HEAD"];
    if (!allowedMethods.includes(request.method || "")) {
      response.writeHead(405, { Allow: allowedMethods.join(", ") }).end("Method not allowed");
      return;
    }
    if (isApiRequest) await handleApi(request, response, url);
    else serveStatic(request, response, url);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 8080;
  const host = process.env.HOST || "127.0.0.1";
  const server = createChargeNearbyServer();
  server.listen(port, host, () => {
    console.log(`Charge Nearby is running at http://${host}:${port}`);
    if (!process.env.ENBW_API_KEY) console.warn("ENBW_API_KEY is missing; charger searches will be unavailable.");
  });
}
