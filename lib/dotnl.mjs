import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { EnbwApiError, boundsForRadius, haversineMetres } from "./enbw.mjs";

const ENDPOINT = "https://dotnl.ndw.nu/api/rest/geojson/dynamic-road-status/charge-point-data/v1/features";
const MAX_RECORD_AGE_MS = 24 * 60 * 60 * 1000;
const SNAPSHOT_URL = "https://opendata.ndw.nu/charging_point_locations_ocpi.json.gz";
const SNAPSHOT_TTL_MS = 120000;
const CONNECTOR_TYPES = new Map([
  ["IEC_62196_T2", "TYPE_2"],
  ["IEC_62196_T2_COMBO", "CCS"],
  ["CHADEMO", "CHADEMO"],
]);

function streetKey(address) {
  const street = String(address || "").split(",")[0].trim();
  const numberFirst = street.match(/^(\d+\w?)\s+(.+)$/);
  return (numberFirst ? `${numberFirst[2]} ${numberFirst[1]}` : street)
    .normalize("NFKD").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function streetWithoutNumber(address) {
  const street = String(address || "").split(",")[0].trim();
  return streetKey(street.replace(/^(\d+\w?)\s+|\s+\d+\w?$/gi, ""));
}

export async function recoverDotNlStations({ lat, lon, radius, stations, fetchImpl }) {
  const missing = stations.filter((station) => !station.current);
  if (!missing.length) return stations;

  const { fromLat, toLat, fromLon, toLon } = boundsForRadius(lat, lon, radius + 5);
  const url = new URL(ENDPOINT);
  url.searchParams.set("bbox", [fromLon, fromLat, toLon, toLat].map((value) => value.toFixed(7)).join(","));
  const response = await fetchImpl(url, {
    headers: { Accept: "application/geo+json, application/json" },
    signal: AbortSignal.timeout(2500),
  });
  if (!response.ok) return stations;
  const { features } = await response.json();
  // The endpoint caps results at 1,000. A truncated search cannot prove uniqueness.
  if (!Array.isArray(features) || features.length >= 1000) return stations;

  const locations = features.flatMap((feature) => {
    const coordinates = feature?.geometry?.coordinates;
    const properties = feature?.properties;
    const address = streetKey(properties?.address);
    if (feature?.geometry?.type !== "Point" || coordinates?.length !== 2
        || !coordinates.every(Number.isFinite) || !address) return [];
    return [{ position: [coordinates[1], coordinates[0]], address,
      street: streetWithoutNumber(properties.address), properties, id: feature.id }];
  });
  const remembered = stations.map((station) => ({ station, address: streetKey(station.address) }));
  const near = (a, b) => haversineMetres(a, b) <= 5;

  return remembered.map(({ station, address }) => {
    if (station.current || !address) return station;
    const exact = locations.filter((location) => location.address === address && near(location.position, station.position));
    const street = streetWithoutNumber(station.address);
    const matches = exact.length || !street ? exact : locations.filter((location) =>
      location.street === street && haversineMetres(location.position, station.position) <= 1);
    if (matches.length !== 1) return station;
    const { properties, position, id } = matches[0];
    if (remembered.some((other) => other.station !== station && (!exact.length || other.address === address)
        && near(other.station.position, position))) return station;

    // A single connector group avoids double-counting EVSEs with multiple plug types.
    const groups = properties.availabilities;
    const group = Array.isArray(groups) && groups.length === 1 ? groups[0] : null;
    const type = CONNECTOR_TYPES.get(group?.connector_type);
    const age = Date.now() - Date.parse(properties.last_updated);
    if (!type || station.connectors?.length !== 1 || station.connectors[0] !== type
        || !Number.isFinite(group.power_max) || Math.abs(group.power_max / 1000 - station.powerKw) > 0.1
        || group.total !== station.total || !Number.isInteger(group.available)
        || group.available < 0 || group.available > group.total
        || !Number.isFinite(age) || age < -60000 || age > MAX_RECORD_AGE_MS) return station;

    const prefix = `NL-${properties.cpo_id}-`;
    const dotNlLocationId = typeof id === "string" && id.startsWith(prefix) && id.length > prefix.length
      ? id.slice(prefix.length) : null;
    return {
      ...station,
      address: exact.length ? station.address : [properties.address, ...station.address.split(",").slice(1)].join(","),
      operator: properties.operator_name || station.operator,
      current: true,
      known: true,
      available: group.available,
      unknown: 0,
      availabilitySource: "DOT-NL",
      availabilityUpdatedAt: properties.last_updated,
      dotNlKey: dotNlLocationId ? `${properties.cpo_id}:${dotNlLocationId}` : null,
    };
  });
}

function normalizeOcpiPoint(evse) {
  const updatedAt = Date.parse(evse.last_updated);
  return {
    id: evse.evse_id,
    label: evse.physical_reference || null,
    status: String(evse.status || "UNKNOWN").toUpperCase(),
    updatedAt: Number.isFinite(updatedAt) ? new Date(updatedAt).toISOString() : null,
    accessible: null,
    plugs: (evse.connectors || []).map((plug) => ({
      type: CONNECTOR_TYPES.get(plug.standard) || plug.standard,
      name: plug.standard === "IEC_62196_T2" ? "Type 2" : null,
      powerKw: Math.max(0, Number(plug.max_electric_power) || 0) / 1000,
      cableAttached: plug.format === "CABLE",
    })),
  };
}

async function* limitSnapshotDownload(body) {
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.length;
    if (bytes > 32 * 1024 * 1024) throw new Error("DOT-NL compressed snapshot is too large");
    yield chunk;
  }
}

// NDW publishes a JSON array, potentially all on one line. Decode one location at a time.
async function* readSnapshotLocations(body) {
  const stream = Readable.from(limitSnapshotDownload(body)).compose(createGunzip()).setEncoding("utf8");
  let expect = "[";
  let depth = 0;
  let quoted = false;
  let escaped = false;
  let record = "";
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > 256 * 1024 * 1024) throw new Error("DOT-NL snapshot is too large");
    let start = 0;
    for (let index = 0; index < chunk.length; index += 1) {
      const character = chunk[index];
      if (depth === 0) {
        if (" \r\n\t".includes(character)) continue;
        if (expect === "[" && character === "[") expect = "{]";
        else if (expect === ",]" && character === ",") expect = "{";
        else if ((expect === ",]" || expect === "{]") && character === "]") expect = "";
        else if ((expect === "{" || expect === "{]") && character === "{") {
          start = index;
          depth = 1;
        } else throw new Error("Invalid DOT-NL snapshot");
        continue;
      }
      if (quoted) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') quoted = false;
      } else if (character === '"') quoted = true;
      else if (character === "{") depth += 1;
      else if (character === "}" && --depth === 0) {
        yield JSON.parse(record + chunk.slice(start, index + 1));
        record = "";
        expect = ",]";
      }
    }
    if (depth > 0) {
      record += chunk.slice(start);
      if (record.length > 4 * 1024 * 1024) throw new Error("DOT-NL location is too large");
    }
  }
  if (expect !== "") throw new Error("Incomplete DOT-NL snapshot");
}

export function createDotNlConnectorLookup(fetchImpl) {
  let snapshot = new Map();
  let retryAt = 0;
  let inFlight;
  let generatedAt;
  let lastModified;

  async function refresh() {
    const headers = lastModified ? { "If-Modified-Since": lastModified } : {};
    const response = await fetchImpl(SNAPSHOT_URL, { headers, signal: AbortSignal.timeout(20000) });
    if (response.status === 304 && generatedAt) return;
    if (!response.ok) throw new Error("DOT-NL download failed");

    const next = new Map();
    for await (const location of readSnapshotLocations(response.body)) {
      if (location.country_code !== "NL" || !Array.isArray(location.evses)) continue;
      next.set(`${location.party_id}:${location.id}`, {
        address: streetKey(location.address),
        position: [Number(location.coordinates?.latitude), Number(location.coordinates?.longitude)],
        chargePoints: location.evses.filter((evse) => evse.evse_id && evse.status !== "REMOVED").map(normalizeOcpiPoint),
      });
    }
    lastModified = response.headers.get("last-modified");
    generatedAt = lastModified ? Date.parse(lastModified) : Date.now();
    snapshot = next;
  }

  return async (station, { identityOnly = false } = {}) => {
    if (!inFlight && Date.now() >= retryAt) {
      inFlight = refresh()
        .then(() => { retryAt = Date.now() + SNAPSHOT_TTL_MS; })
        .catch((error) => {
          retryAt = Date.now() + 30000;
          console.warn(`[charge-nearby] DOT-NL snapshot refresh failed: ${error.message}`);
        })
        .finally(() => { inFlight = null; });
    }
    await inFlight;
    const location = snapshot.get(station.dotNlKey);
    if (!Number.isFinite(generatedAt) || Date.now() - generatedAt > MAX_RECORD_AGE_MS
        || !location || location.address !== streetKey(station.address)
        || !location.position.every(Number.isFinite) || haversineMetres(location.position, station.position) > 5
        || location.chargePoints.length !== station.total) {
      throw new EnbwApiError("Station details are unavailable", { status: 404 });
    }
    if (!identityOnly) {
      const availableCount = location.chargePoints.filter((point) => point.status === "AVAILABLE").length;
      const latestUpdate = Math.max(...location.chargePoints.map((point) => Date.parse(point.updatedAt) || 0));
      if (availableCount !== station.available && latestUpdate < Date.parse(station.availabilityUpdatedAt)) {
        throw new EnbwApiError("Station details are unavailable", { status: 404 });
      }
    }
    return {
      stationId: station.id,
      source: "DOT-NL",
      generatedAt: new Date(generatedAt).toISOString(),
      cache: "snapshot",
      chargePoints: location.chargePoints,
    };
  };
}
