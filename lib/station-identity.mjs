import { haversineMetres } from "./enbw.mjs";

const MAX_DUPLICATE_DISTANCE_M = 12;
const MAX_DUPLICATE_CHECKS = 8;

function connectorKeys(details, total) {
  const points = details?.chargePoints;
  if (!points?.length || points.length !== total) return null;
  const keys = new Set();
  for (const point of points) {
    // Roaming providers can change the OCPI party code while keeping the hardware ID.
    const id = String(point.id || "").toUpperCase();
    const evse = /^([A-Z]{2})\*[A-Z0-9]{3}\*E([A-Z0-9]+(?:\*[A-Z0-9]+)*)$/.exec(id);
    if (!evse) return null;
    keys.add(`${evse[1]}:${evse[2]}`);
  }
  return keys.size === total ? keys : null;
}

export async function reconcileNearbyStations(stations, loadDetails) {
  const live = stations.filter((station) => station.current && station.known
    && station.availabilitySource !== "DOT-NL");
  const candidates = [];
  for (const station of stations) {
    if (station.current && station.known && station.availabilitySource !== "DOT-NL") continue;
    const neighbours = live.filter((other) => other.total >= station.total
      && haversineMetres(other.position, station.position) <= MAX_DUPLICATE_DISTANCE_M);
    if (neighbours.length && neighbours.length + 1 <= MAX_DUPLICATE_CHECKS) {
      candidates.push({ station, neighbours });
    }
  }

  const checks = new Map();
  function getKeys(station) {
    if (!checks.has(station.id)) {
      checks.set(station.id, loadDetails(station)
        .then((details) => connectorKeys(details, station.total))
        .catch(() => null));
    }
    return checks.get(station.id);
  }

  const duplicates = new Map();
  const findings = [];
  for (const { station, neighbours } of candidates) {
    const ids = [station, ...neighbours].filter((entry) => !checks.has(entry.id));
    if (checks.size + ids.length > MAX_DUPLICATE_CHECKS) continue;
    findings.push((async () => {
      const [old, ...current] = await Promise.all([station, ...neighbours].map(getKeys));
      if (!old) return;
      const matches = neighbours.filter((_, index) =>
        current[index] && [...old].every((key) => current[index].has(key)));
      // Require exactly one verified match and complete detail from every nearby candidate.
      if (matches.length === 1 && current.every(Boolean)) duplicates.set(station.id, matches[0].id);
    })());
  }
  await Promise.all(findings);
  return duplicates;
}

export function collapseVerifiedDuplicates(stations, duplicates) {
  if (!duplicates.size) return stations;

  return stations.filter((station) => !duplicates.has(station.id)).map((station) => {
    const aliases = new Set(station.supersededIds || []);
    for (const old of stations) {
      if (duplicates.get(old.id) !== station.id) continue;
      aliases.add(old.id);
      for (const id of old.supersededIds || []) aliases.add(id);
    }
    aliases.delete(station.id);
    return aliases.size ? { ...station, supersededIds: [...aliases].sort() } : station;
  });
}
