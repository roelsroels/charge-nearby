import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

import { createChargeNearbyServer } from "../server.mjs";

const stationPayload = [{
  grouped: false,
  stationId: 123456,
  shortAddress: "Central Amsterdam example, 1012 JS Amsterdam, NL",
  operator: "Example operator",
  lat: 52.37312,
  lon: 4.89319,
  numberOfChargePoints: 2,
  availableChargePoints: 1,
  unknownStateChargePoints: 0,
  plugTypes: ["TYPE_2"],
  plugTypeNames: ["Type 2"],
  maxPowerInKw: 11,
}];

async function withServer(options, callback) {
  const server = createChargeNearbyServer(options);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await callback(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test("health endpoint reports whether the key is configured", async () => {
  await withServer({ apiKey: "" }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/health`);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      ok: false,
      source: "EnBW mobility+",
      configured: false,
      cachedSearches: 0,
      rememberedStations: 0,
    });
  });
});

test("charger endpoint caches successful EnBW searches", async () => {
  let upstreamRequests = 0;
  const fetchImpl = async () => {
    upstreamRequests += 1;
    return new Response(JSON.stringify(stationPayload), { status: 200 });
  };
  await withServer({ apiKey: "test-key", fetchImpl, cacheTtlMs: 60000 }, async (baseUrl) => {
    const query = "/api/chargers?lat=52.37312&lon=4.89319&radius=500";
    const first = await fetch(`${baseUrl}${query}`);
    const firstPayload = await first.json();
    assert.equal(first.status, 200);
    assert.equal(firstPayload.cache, "miss");
    assert.equal(firstPayload.stations[0].id, "enbw-123456");

    const second = await fetch(`${baseUrl}${query}`);
    const secondPayload = await second.json();
    assert.equal(secondPayload.cache, "hit");
    assert.equal(upstreamRequests, 1);
  });
});

test("connector details are on demand, cached, and omit tariffs", async () => {
  let listRequests = 0;
  let detailRequests = 0;
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/chargestations/123456")) {
      detailRequests += 1;
      return new Response(JSON.stringify({
        chargePoints: [{
          evseId: "NL*TEST*E1",
          status: "AVAILABLE",
          state: { value: "AVAILABLE", updatedAt: 1789390259218 },
          connectors: [{
            chargePlugTypeGroup: "TYPE_2",
            plugTypeName: "Type 2",
            maxPowerInKw: 11,
            cableAttached: false,
            tariffInfo: { tariffDescription: "Excluded" },
          }],
        }],
        tariffInformations: [{ description: "Excluded" }],
      }), { status: 200 });
    }
    listRequests += 1;
    return new Response(JSON.stringify(stationPayload), { status: 200 });
  };

  await withServer({ apiKey: "test-key", fetchImpl, detailCacheTtlMs: 60000 }, async (baseUrl) => {
    const beforeSearch = await fetch(`${baseUrl}/api/charger-details?id=enbw-123456`);
    assert.equal(beforeSearch.status, 404);
    assert.equal(detailRequests, 0);

    await fetch(`${baseUrl}/api/chargers?lat=52.37312&lon=4.89319&radius=500`);
    assert.equal(listRequests, 1);

    const first = await fetch(`${baseUrl}/api/charger-details?id=enbw-123456`);
    const firstPayload = await first.json();
    assert.equal(first.status, 200);
    assert.equal(firstPayload.cache, "miss");
    assert.equal(firstPayload.chargePoints[0].status, "AVAILABLE");
    assert.equal(JSON.stringify(firstPayload).includes("tariff"), false);

    const second = await fetch(`${baseUrl}/api/charger-details?id=enbw-123456`);
    assert.equal((await second.json()).cache, "hit");
    assert.equal(detailRequests, 1);
  });
});

test("connected overview ranks occupied connectors in the searched circle", async () => {
  const occupiedSince = Date.now() - 2 * 60 * 60 * 1000;
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/chargestations/123456")) {
      return new Response(JSON.stringify({
        chargePoints: [
          {
            evseId: "NL*TEST*OCCUPIED",
            state: { value: "OCCUPIED", updatedAt: occupiedSince },
            connectors: [{ plugTypeName: "Type 2", maxPowerInKw: 11 }],
          },
          {
            evseId: "NL*TEST*AVAILABLE",
            state: { value: "AVAILABLE", updatedAt: Date.now() },
            connectors: [{ plugTypeName: "Type 2", maxPowerInKw: 11 }],
          },
        ],
      }), { status: 200 });
    }
    return new Response(JSON.stringify(stationPayload), { status: 200 });
  };

  await withServer({ apiKey: "test-key", fetchImpl }, async (baseUrl) => {
    const overviewQuery = "/api/charger-details?mode=overview&lat=52.37312&lon=4.89319&radius=500&connector=ac&minPower=11";
    const beforeSearch = await fetch(`${baseUrl}${overviewQuery}`);
    assert.equal(beforeSearch.status, 409);

    await fetch(`${baseUrl}/api/chargers?lat=52.37312&lon=4.89319&radius=500`);
    const response = await fetch(`${baseUrl}${overviewQuery}`);
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.stationsScanned, 1);
    assert.equal(payload.failedStations, 0);
    assert.equal(payload.connected.length, 1);
    assert.equal(payload.connected[0].stationId, "enbw-123456");
    assert.equal(payload.connected[0].chargePointId, "NL*TEST*OCCUPIED");
    assert.ok(payload.connected[0].connectedForSeconds >= 7199);
  });
});

test("charger API rejects HEAD without starting upstream work", async () => {
  let upstreamRequests = 0;
  const fetchImpl = async () => {
    upstreamRequests += 1;
    return new Response(JSON.stringify(stationPayload), { status: 200 });
  };
  await withServer({ apiKey: "test-key", fetchImpl }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/chargers?lat=52.37312&lon=4.89319&radius=500`, {
      method: "HEAD",
    });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "GET");
    assert.equal(upstreamRequests, 0);
  });
});

test("charger search capacity rejects only new uncached work", async () => {
  let releaseSlowSearch;
  let markSlowSearchStarted;
  let upstreamRequests = 0;
  const slowSearchStarted = new Promise((resolve) => {
    markSlowSearchStarted = resolve;
  });
  const slowSearchReleased = new Promise((resolve) => {
    releaseSlowSearch = resolve;
  });
  const fetchImpl = async () => {
    upstreamRequests += 1;
    if (upstreamRequests === 2) {
      markSlowSearchStarted();
      await slowSearchReleased;
    }
    return new Response(JSON.stringify(stationPayload), { status: 200 });
  };

  await withServer({
    apiKey: "test-key",
    fetchImpl,
    cacheTtlMs: 60000,
    maxConcurrentSearches: 1,
  }, async (baseUrl) => {
    const cachedQuery = "/api/chargers?lat=52.37312&lon=4.89319&radius=500";
    const slowQuery = "/api/chargers?lat=52.37412&lon=4.89319&radius=500";
    const otherQuery = "/api/chargers?lat=52.37512&lon=4.89319&radius=500";

    const warmResponse = await fetch(`${baseUrl}${cachedQuery}`);
    assert.equal(warmResponse.status, 200);
    assert.equal((await warmResponse.json()).cache, "miss");

    const slowResponsePromise = fetch(`${baseUrl}${slowQuery}`);
    await slowSearchStarted;
    const deduplicatedResponsePromise = fetch(`${baseUrl}${slowQuery}`);

    const cachedResponse = await fetch(`${baseUrl}${cachedQuery}`);
    assert.equal(cachedResponse.status, 200);
    assert.equal((await cachedResponse.json()).cache, "hit");

    const saturatedResponse = await fetch(`${baseUrl}${otherQuery}`);
    assert.equal(saturatedResponse.status, 503);
    assert.equal(saturatedResponse.headers.get("retry-after"), "1");
    assert.deepEqual(await saturatedResponse.json(), {
      error: "Charger search capacity is temporarily busy; try again shortly",
    });
    assert.equal(upstreamRequests, 2);

    releaseSlowSearch();
    const [slowResponse, deduplicatedResponse] = await Promise.all([
      slowResponsePromise,
      deduplicatedResponsePromise,
    ]);
    assert.equal(slowResponse.status, 200);
    assert.equal(deduplicatedResponse.status, 200);
    assert.equal(upstreamRequests, 2);

    const resumedResponse = await fetch(`${baseUrl}${otherQuery}`);
    assert.equal(resumedResponse.status, 200);
    assert.equal(upstreamRequests, 3);
  });
});

test("charger endpoint validates radius and Netherlands coverage", async () => {
  let upstreamRequests = 0;
  const fetchImpl = async () => {
    upstreamRequests += 1;
    return new Response("[]", { status: 200 });
  };
  await withServer({ apiKey: "test-key", fetchImpl }, async (baseUrl) => {
    const invalidRadius = await fetch(`${baseUrl}/api/chargers?lat=52.36&lon=4.94&radius=750`);
    assert.equal(invalidRadius.status, 400);

    const rotterdam = await fetch(`${baseUrl}/api/chargers?lat=51.92&lon=4.48&radius=500`);
    assert.equal(rotterdam.status, 200);

    const fiveKilometres = await fetch(`${baseUrl}/api/chargers?lat=51.92&lon=4.48&radius=5000`);
    assert.equal(fiveKilometres.status, 200);

    const tenKilometres = await fetch(`${baseUrl}/api/chargers?lat=51.92&lon=4.48&radius=10000`);
    assert.equal(tenKilometres.status, 200);

    const outside = await fetch(`${baseUrl}/api/chargers?lat=48.86&lon=2.35&radius=500`);
    assert.equal(outside.status, 400);
    assert.equal(upstreamRequests, 3);
  });
});

test("previously seen stations remain visible without current EnBW data", async (t) => {
  const historyDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "charge-nearby-history-"));
  const historyFile = path.join(historyDirectory, "stations.json");
  t.after(() => fs.rmSync(historyDirectory, { recursive: true, force: true }));
  const query = "/api/chargers?lat=52.37312&lon=4.89319&radius=500";

  await withServer({
    apiKey: "test-key",
    historyFile,
    fetchImpl: async () => new Response(JSON.stringify(stationPayload), { status: 200 }),
  }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}${query}`);
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.stations[0].current, true);
    assert.match(payload.stations[0].lastSeenAt, /^\d{4}-\d{2}-\d{2}T/);
  });

  await withServer({
    apiKey: "test-key",
    historyFile,
    fetchImpl: async () => new Response("[]", { status: 200 }),
  }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}${query}`);
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.stations.length, 1);
    assert.equal(payload.stations[0].id, "enbw-123456");
    assert.equal(payload.stations[0].current, false);
    assert.equal(payload.stations[0].known, false);
    assert.equal(payload.stations[0].available, 0);
    assert.equal("lastSeenAtMs" in payload.stations[0], false);
  });
});

test("replacement station IDs supersede matching history without hiding distinct missing stations", async (t) => {
  const historyDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "charge-nearby-replacement-history-"));
  const historyFile = path.join(historyDirectory, "stations.json");
  t.after(() => fs.rmSync(historyDirectory, { recursive: true, force: true }));
  const query = "/api/chargers?lat=52.37312&lon=4.89319&radius=500";
  const distinctStation = {
    ...stationPayload[0],
    stationId: 222222,
    shortAddress: "Distinct missing station, 1012 JS Amsterdam, NL",
    lat: 52.3735,
  };

  await withServer({
    apiKey: "test-key",
    historyFile,
    fetchImpl: async () => new Response(JSON.stringify([...stationPayload, distinctStation]), { status: 200 }),
  }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}${query}`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).stations.length, 2);
  });

  const replacement = { ...stationPayload[0], stationId: 654321, operator: "New operator" };
  await withServer({
    apiKey: "test-key",
    historyFile,
    fetchImpl: async () => new Response(JSON.stringify([replacement]), { status: 200 }),
  }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}${query}`);
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.stations.length, 2);
    const current = payload.stations.find((station) => station.id === "enbw-654321");
    assert.equal(current.current, true);
    assert.deepEqual(current.supersededIds, ["enbw-123456"]);
    assert.equal(payload.stations.some((station) => station.id === "enbw-123456"), false);
    const missing = payload.stations.find((station) => station.id === "enbw-222222");
    assert.equal(missing.current, false);
  });

  const stored = JSON.parse(fs.readFileSync(historyFile, "utf8"));
  assert.equal(stored.some((station) => station.id === "enbw-123456"), false);
  assert.deepEqual(stored.find((station) => station.id === "enbw-654321").supersededIds, ["enbw-123456"]);
});

test("DOT-NL restores a missing station's availability while preserving its favorite ID", async (t) => {
  const historyDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "charge-nearby-dotnl-"));
  const historyFile = path.join(historyDirectory, "stations.json");
  t.after(() => fs.rmSync(historyDirectory, { recursive: true, force: true }));
  const query = "/api/chargers?lat=52.37312&lon=4.89319&radius=250";
  const station = { ...stationPayload[0], shortAddress: "Example Street 81, 1012 JS Amsterdam, NL" };
  fs.writeFileSync(historyFile, JSON.stringify([{
    id: "enbw-123456", address: station.shortAddress, position: [station.lat, station.lon],
    connectors: ["TYPE_2"], total: 2, powerKw: 11, lastSeenAtMs: Date.now() - 600000,
  }]));
  const updatedAt = new Date().toISOString();
  const feature = {
    id: "NL-VLN-5965",
    geometry: { type: "Point", coordinates: [station.lon, station.lat] },
    properties: {
      address: "Example Street 22", cpo_id: "VLN", operator_name: "New operator", last_updated: updatedAt,
      availabilities: [{ connector_type: "IEC_62196_T2", power_max: 11000, total: 2, available: 0 }],
    },
  };
  const snapshot = gzipSync(JSON.stringify([{
    id: "5965", party_id: "VLN", country_code: "NL", address: "Example Street 22",
    coordinates: { latitude: String(station.lat), longitude: String(station.lon) },
    evses: ["CHARGING", "OUTOFORDER"].map((status, index) => ({
      evse_id: `NL*VLN*EXAMPLE*${index + 1}`, status, last_updated: updatedAt,
      connectors: [{ standard: "IEC_62196_T2", format: "SOCKET", max_electric_power: 11000 }],
    })),
  }]));
  let snapshotRequests = 0;
  for (const [features, recovered] of [[[feature], true], [[feature, feature], false]]) {
    await withServer({
      apiKey: "test-key",
      historyFile,
      fetchImpl: async (url, options) => {
        if (String(url).startsWith("https://opendata.ndw.nu/")) {
          snapshotRequests += 1;
          return new Response(snapshot);
        }
        if (String(url).startsWith("https://dotnl.ndw.nu/")) {
          assert.ok(!options.headers["Ocp-Apim-Subscription-Key"]);
          return Response.json({ features });
        }
        return Response.json([]);
      },
    }, async (baseUrl) => {
      const payload = await (await fetch(`${baseUrl}${query}`)).json();
      assert.equal(payload.stations.length, 1);
      const result = payload.stations[0];
      assert.equal(result.id, "enbw-123456");
      assert.equal(result.current, recovered);
      assert.equal(result.known, recovered);
      assert.equal(result.available, 0);
      assert.equal(result.availabilitySource, recovered ? "DOT-NL" : undefined);
      assert.equal(result.availabilityUpdatedAt, recovered ? updatedAt : undefined);
      assert.equal("lastDotNlSeenAtMs" in result, false);
      if (recovered) {
        assert.equal(result.address, "Example Street 22, 1012 JS Amsterdam, NL");
        assert.equal(result.dotNlKey, "VLN:5965");
        const detailUrl = `${baseUrl}/api/charger-details?id=${result.id}`;
        const responses = await Promise.all([fetch(detailUrl), fetch(detailUrl)]);
        for (const response of responses) {
          assert.equal(response.status, 200);
          const details = await response.json();
          assert.equal(details.source, "DOT-NL");
          assert.deepEqual(details.chargePoints.map((point) => point.status), ["CHARGING", "OUTOFORDER"]);
          assert.equal(details.chargePoints[1].id, "NL*VLN*EXAMPLE*2");
          assert.equal(details.chargePoints[1].plugs[0].powerKw, 11);
        }
      }
    });
  }
  const [stored] = JSON.parse(fs.readFileSync(historyFile, "utf8"));
  assert.equal(stored.lastDotNlSeenAtMs, Date.parse(updatedAt));
  assert.equal(stored.lastSeenAtMs < stored.lastDotNlSeenAtMs, true);
  assert.equal(snapshotRequests, 1);
});

test("overlapping providers count the same connectors once across restarts and feed gaps", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "charge-nearby-duplicate-"));
  const historyFile = path.join(directory, "stations.json");
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const live = { ...stationPayload[0], shortAddress: "Example Street 10, 1012 JS Amsterdam, NL",
    numberOfChargePoints: 4, availableChargePoints: 3 };
  const unknown = { ...stationPayload[0], stationId: 111111, availableChargePoints: 0, unknownStateChargePoints: 2 };
  const distinct = { ...unknown, stationId: 222222, shortAddress: "Example Street 8, 1012 JS Amsterdam, NL" };
  const rememberedPosition = [live.lat + 0.000035, live.lon];
  const updatedAt = new Date().toISOString();
  fs.writeFileSync(historyFile, JSON.stringify([{
    id: "enbw-333333", address: "Example Street 12, 1012 JS Amsterdam, NL", position: rememberedPosition,
    connectors: ["TYPE_2"], total: 4, powerKw: 11, lastSeenAtMs: Date.now() - 600000,
  }]));
  const snapshot = gzipSync(JSON.stringify([{
    id: "5965", party_id: "VLN", country_code: "NL", address: "Example Street 12",
    coordinates: { latitude: rememberedPosition[0], longitude: rememberedPosition[1] },
    evses: ["A*1", "A*2", "B*1", "B*2"].map((id, index) => ({
      evse_id: `NL*VLN*E${id}`, status: index === 3 ? "CHARGING" : "AVAILABLE", last_updated: updatedAt,
    })),
  }]));
  const byId = {
    123456: ["NL*VLN*EA*1", "NL*VLN*EA*2", "NL*VLN*EB*1", "NL*VLN*EB*2"],
    111111: ["NL*GFX*EA*1", "NL*GFX*EA*2"],
    222222: ["NL*VLN*EA*1", "NL*VLN*EC*2"],
  };
  await withServer({
    apiKey: "test-key", historyFile,
    fetchImpl: async (url) => {
      const target = new URL(url);
      if (target.hostname === "opendata.ndw.nu") return new Response(snapshot);
      if (target.hostname === "dotnl.ndw.nu") return Response.json({ features: [{
        id: "NL-VLN-5965",
        geometry: { type: "Point", coordinates: [rememberedPosition[1], rememberedPosition[0]] },
        properties: { address: "Example Street 12", cpo_id: "VLN", last_updated: updatedAt,
          availabilities: [{ connector_type: "IEC_62196_T2", power_max: 11000, total: 4, available: 3 }] },
      }] });
      const id = target.pathname.split("/").at(-1);
      if (id === "chargestations") return Response.json([live, unknown, distinct]);
      return Response.json({ chargePoints: byId[id].map((evseId) => ({ evseId })) });
    },
  }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/chargers?lat=52.37312&lon=4.89319&radius=250`);
    const { stations } = await response.json();
    assert.deepEqual(stations.map((station) => station.id), ["enbw-123456", "enbw-222222"]);
    assert.deepEqual(stations[0].supersededIds, ["enbw-111111", "enbw-333333"]);
    assert.equal(stations.reduce((sum, station) => sum + station.available, 0), 3);
  });

  const queriedPaths = [];
  await withServer({
    apiKey: "test-key", historyFile,
    fetchImpl: async (url) => {
      const target = new URL(url);
      queriedPaths.push(target.pathname);
      if (target.pathname.endsWith("/chargestations")) return Response.json([live, unknown]);
      return Response.json({ features: [] }, { status: 404 });
    },
  }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/chargers?lat=52.37312&lon=4.89319&radius=250`);
    const { stations } = await response.json();
    assert.deepEqual(stations.map((station) => station.id), ["enbw-123456", "enbw-222222"]);
    assert.deepEqual(stations[0].supersededIds, ["enbw-111111", "enbw-333333"]);
    assert.equal(stations[1].known, false);
    assert.equal(stations[1].current, false);
    assert.equal(stations[1].available, 0);
    assert.equal(queriedPaths.some((path) => /\/(111111|333333)$/.test(path)), false);
    assert.equal(JSON.stringify(stations).includes("verifiedDuplicateOf"), false);
  });
});

test("ambiguous matching stations do not supersede history", async (t) => {
  const historyDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "charge-nearby-ambiguous-history-"));
  const historyFile = path.join(historyDirectory, "stations.json");
  t.after(() => fs.rmSync(historyDirectory, { recursive: true, force: true }));
  const query = "/api/chargers?lat=52.37312&lon=4.89319&radius=500";

  await withServer({
    apiKey: "test-key",
    historyFile,
    fetchImpl: async () => new Response(JSON.stringify(stationPayload), { status: 200 }),
  }, async (baseUrl) => {
    assert.equal((await fetch(`${baseUrl}${query}`)).status, 200);
  });

  const matchingStations = [654321, 654322].map((stationId) => ({ ...stationPayload[0], stationId }));
  await withServer({
    apiKey: "test-key",
    historyFile,
    fetchImpl: async () => new Response(JSON.stringify(matchingStations), { status: 200 }),
  }, async (baseUrl) => {
    const payload = await (await fetch(`${baseUrl}${query}`)).json();
    assert.equal(payload.stations.length, 3);
    assert.equal(payload.stations.find((station) => station.id === "enbw-123456").current, false);
    assert.deepEqual(payload.stations.find((station) => station.id === "enbw-654321").supersededIds, []);
    assert.deepEqual(payload.stations.find((station) => station.id === "enbw-654322").supersededIds, []);
  });
});

test("server continues to serve the frontend", async () => {
  await withServer({ apiKey: "test-key" }, async (baseUrl) => {
    const response = await fetch(baseUrl);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/html/);
    assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert.match(response.headers.get("content-security-policy"), /connect-src 'self' https:\/\/api\.pdok\.nl/);
    assert.match(response.headers.get("content-security-policy"), /default-src 'none'/);
    assert.match(response.headers.get("content-security-policy"), /base-uri 'none'/);
    assert.match(response.headers.get("content-security-policy"), /script-src-attr 'none'/);
    assert.match(response.headers.get("content-security-policy"), /style-src 'self'/);
    assert.match(response.headers.get("content-security-policy"), /style-src-attr 'none'/);
    assert.doesNotMatch(response.headers.get("content-security-policy"), /unsafe-inline/);
    assert.equal(response.headers.get("x-frame-options"), "DENY");
    assert.match(await response.text(), /Charge Nearby/);
  });
});
