import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const html = fs.readFileSync(new URL("../html/index.html", import.meta.url), "utf8");
const css = fs.readFileSync(new URL("../html/styles.css", import.meta.url), "utf8");
const js = fs.readFileSync(new URL("../html/app.js", import.meta.url), "utf8");
const compose = fs.readFileSync(new URL("../compose.yaml", import.meta.url), "utf8");
const dockerfile = fs.readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
const nginx = fs.readFileSync(new URL("../nginx/charge-nearby.conf.example", import.meta.url), "utf8");
const securityTxtExample = fs.readFileSync(new URL("../nginx/security.txt.example", import.meta.url), "utf8");
const readme = fs.readFileSync(new URL("../README.md", import.meta.url), "utf8");
const changelog = fs.readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
const { version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("page exposes the charging search", () => {
  assert.match(html, /id="charger-search"/);
  assert.match(html, /autocomplete="postal-code"/);
  assert.match(html, /name="radius" value="250"/);
  assert.match(html, /name="radius" value="2000"/);
  assert.match(html, /name="radius" value="5000"/);
  assert.match(html, /name="radius" value="10000"/);
  assert.match(html, /name="radius" value="250" checked/);
  assert.doesNotMatch(html, /name="radius" value="500" checked/);
  assert.match(html, /id="radius-summary">250 m</);
  assert.ok(html.includes(`src="app.js?v=${version}"`));
  assert.ok(html.includes(`href="styles.css?v=${version}"`));
  assert.match(html, /data-i18n="heroTitle">Available charger,/);
  assert.match(html, /data-i18n="heroAccent">closeby<\/em>/);
  assert.match(html, /Public charging across the Netherlands/);
  assert.doesNotMatch(html, /A free charger/);
  const releaseLink = html.match(/href="https:\/\/github\.com\/roelsroels\/charge-nearby"[^>]*><span data-i18n="release">Release<\/span> v([^<]+)<\/a>/);
  assert.equal(releaseLink?.[1], version);
  assert.doesNotMatch(html, /Unofficial private tool/);
  assert.match(html, /id="station-list"/);
  assert.match(html, /id="connector-filter"/);
  assert.match(html, /value="dc" data-i18n="dcFastCharging">DC fast charging/);
  assert.match(html, /value="ccs">CCS/);
  assert.match(html, /value="chademo">CHAdeMO/);
  assert.match(html, /id="speed-filter"/);
  assert.match(html, /value="150" data-i18n="speedAtLeast" data-i18n-value="150">150 kW or faster/);
  assert.match(html, /class="charger-profile-key"/);
  assert.match(html, /class="profile-hpc">HPC/);
  assert.match(html, /class="reload-button"[^>]*aria-label="Reload page"/);
  assert.match(js, /querySelector\("\.reload-button"\).*addEventListener\("click"/s);
  assert.match(js, /window\.location\.reload\(\)/);
  assert.match(html, /class="connected-overview-button"/);
  assert.match(html, /id="connected-overview-dialog"/);
  assert.match(html, /property="og:image" content="og\.png"/);
  assert.match(html, /href="vendor\/leaflet\/leaflet\.css\?v=1\.9\.4"/);
  assert.match(html, /src="vendor\/leaflet\/leaflet\.js\?v=1\.9\.4"/);
  assert.equal(fs.existsSync(new URL("../html/og.png", import.meta.url)), true);
  assert.equal(fs.existsSync(new URL("../html/vendor/leaflet/LICENSE", import.meta.url)), true);
  assert.equal(fs.existsSync(new URL("../html/vendor/leaflet/leaflet.css", import.meta.url)), true);
  assert.equal(fs.existsSync(new URL("../html/vendor/leaflet/leaflet.js", import.meta.url)), true);
  assert.equal(fs.existsSync(new URL("../html/vendor/leaflet/images/layers.png", import.meta.url)), true);
  assert.equal(fs.existsSync(new URL("../html/vendor/leaflet/images/layers-2x.png", import.meta.url)), true);
  assert.equal(fs.existsSync(new URL("../html/vendor/leaflet/images/marker-icon.png", import.meta.url)), true);
  assert.equal(fs.existsSync(new URL("../html/vendor/leaflet/images/marker-icon-2x.png", import.meta.url)), true);
  assert.equal(fs.existsSync(new URL("../html/vendor/leaflet/images/marker-shadow.png", import.meta.url)), true);
  assert.equal(fs.existsSync(new URL("../docs/screenshots/charge-nearby-1012-js-overview.jpg", import.meta.url)), true);
  assert.equal(fs.existsSync(new URL("../docs/screenshots/charge-nearby-1012-js-results.jpg", import.meta.url)), true);
  assert.match(readme, /available favorite connector highlighted on the map/);
  assert.match(readme, /ranks occupied connectors in the selected search/);
  assert.match(readme, /represents approximate plug-in time/);
});

test("English and Dutch interfaces can be selected and remembered", () => {
  assert.match(html, /class="language-switch"/);
  assert.match(html, /data-language="en" aria-pressed="true"/);
  assert.match(html, /data-language="nl" aria-pressed="false"/);
  assert.match(html, /data-i18n="searchTitle">Where should we look\?/);
  assert.match(js, /charge-nearby:language:v1/);
  assert.match(js, /function translateDocument\(\)/);
  assert.match(js, /function setLanguage\(language\)/);
  assert.match(js, /heroTitle: "Beschikbare laadpaal,"/);
  assert.match(js, /searchTitle: "Waar zullen we zoeken\?"/);
  assert.match(js, /localStorage\.setItem\(LANGUAGE_STORAGE_KEY, language\)/);
  assert.match(css, /\.language-switch button\[aria-pressed="true"\]/);
});

test("changelog documents every release and current unreleased work", () => {
  assert.match(readme, /\[CHANGELOG\.md\]\(CHANGELOG\.md\)/);
  assert.match(changelog, /^## \[Unreleased\]/m);
  for (const version of [
    "1.0.0", "1.0.1", "1.0.2", "1.0.3", "1.0.4", "1.0.5", "1.0.6", "1.0.7",
    "1.1.0", "1.1.1", "1.1.2", "1.1.3", "1.2.0", "1.3.0", "1.3.1", "1.4.0", "1.5.0", "1.5.1", "1.5.2", "1.5.3",
  ]) {
    assert.match(changelog, new RegExp(`^## \\[${version.replaceAll(".", "\\.")}\\] - \\d{4}-\\d{2}-\\d{2}$`, "m"));
  }
  assert.match(changelog, /Reconcile replaced EnBW station IDs/);
  assert.ok(changelog.includes(`[Unreleased]: https://github.com/roelsroels/charge-nearby/compare/v${version}...HEAD`));
});

test("postcode and private EnBW API paths stay present", () => {
  assert.match(js, /api\.pdok\.nl\/kadaster\/location-api/);
  assert.match(js, /api\/chargers/);
  assert.match(js, /api\/charger-details/);
  assert.match(js, /Show connector details/);
  assert.match(js, /card-details-button/);
  assert.match(js, /details\.dataset\.variant = "card"/);
  assert.match(css, /\.card-connector-list \{ max-height: none;/);
  assert.match(js, /covers the European Netherlands/);
  assert.doesNotMatch(js, /data\/chargers\.json/);
  assert.doesNotMatch(html, /NDW\/DOT-NL/);
  assert.match(html, /EnBW mobility\+/);
});

test("favorites are persistent and visually distinct", () => {
  assert.match(js, /charge-nearby:favorites:v1/);
  assert.match(js, /localStorage\.setItem/);
  assert.match(js, /aria-pressed/);
  assert.match(js, /toggleFavorite/);
  assert.match(js, /sortStationCards/);
  assert.match(js, /Number\(favorites\.has\(b\.id\)\) - Number\(favorites\.has\(a\.id\)\)/);
  assert.match(js, /popup-favorite-button/);
  assert.match(css, /\.station-card\.is-favorite/);
  assert.match(css, /\.station-grid \{ display: grid; grid-template-columns: repeat\(3,/);
  assert.match(css, /\.station-card \{ min-height: 185px;/);
  assert.doesNotMatch(css, /\.station-grid \{[^}]*overflow-y: auto/);
  assert.match(css, /\.charger-pin\.favorite/);
  assert.match(css, /\.popup-favorite-button/);
  assert.match(html, /Available favorite connectors appear first/);
});

test("individual connector favorites are persistent and highlight availability", () => {
  assert.match(js, /charge-nearby:connector-favorites:v1/);
  assert.match(js, /function toggleConnectorFavorite/);
  assert.match(js, /function refreshFavoriteConnectorAvailability/);
  assert.match(js, /favoriteConnectorState\(station\)\.available/);
  assert.match(js, /connector-favorite-button/);
  assert.match(js, /Favorite connector available/);
  assert.match(css, /\.station-card\.has-available-favorite-connector/);
  assert.match(css, /\.charger-pin\.connector-favorite-available/);
  assert.match(css, /\.popup-connector\.is-favorite-available/);
  assert.match(readme, /Individual connectors can be favorited/);
  assert.match(js, /function migrateSupersededFavoriteIds/);
  assert.match(js, /favorite\.stationId !== oldStationId/);
  assert.match(js, /migrateSupersededFavoriteIds\(nextStations\)/);
});

test("the last successful postcode is restored", () => {
  assert.match(js, /charge-nearby:last-postcode:v1/);
  assert.match(js, /saveLastPostcode\(formatted\)/);
  assert.match(js, /loadLastPostcode\(\)/);
  assert.match(js, /byId\("postcode"\)\.value = savedPostcode/);
});

test("data freshness keeps updating in idle sessions", () => {
  assert.match(js, /ageSeconds < 60/);
  assert.match(js, /minutes === 1 \? "minute" : "minutes"/);
  assert.match(js, /hours === 1 \? "hour" : "hours"/);
  assert.match(js, /days === 1 \? "day" : "days"/);
  assert.match(js, /setInterval\(updateDataFreshnessLabels, 10000\)/);
  assert.match(js, /visibilitychange/);
  assert.match(js, /window\.addEventListener\("focus", updateDataFreshnessLabels\)/);
});

test("occupied connector age is presented as an approximate connected duration", () => {
  assert.match(js, /function connectorAgeText/);
  assert.match(js, /"OCCUPIED", "CHARGING", "SUSPENDED_EV", "SUSPENDED_EVSE"/);
  assert.match(js, /connectedApprox: "connected ~\{age\}"/);
  assert.match(js, /connectedApprox: "~\{age\} aangesloten"/);
  assert.match(readme, /approximate time since EnBW recorded that occupied state/);
});

test("longest-connected overview is scoped to the active search circle", () => {
  assert.match(js, /mode", "overview"/);
  assert.match(js, /url\.searchParams\.set\("radius", String\(activeRadius\)\)/);
  assert.match(js, /url\.searchParams\.set\("connector", activeConnectorFilter\)/);
  assert.match(js, /url\.searchParams\.set\("minPower", String\(activeMinPower\)\)/);
  assert.match(js, /connected\.slice\(0, 20\)/);
  assert.match(js, /longest first/);
  assert.match(js, /connected\.filter\(connectedItemMatchesFilters\)/);
  assert.match(css, /\.connected-dialog/);
  assert.match(css, /\.connected-ranking-item/);
  assert.match(js, /event\.target === connectedDialog/);
  assert.match(js, /event\.key !== "Escape"/);
  assert.match(js, /map\?\.closePopup\(\)/);
  assert.match(js, /\.leaflet-popup, \.leaflet-marker-icon/);
});

test("connector and charging-speed filters apply to every overview", () => {
  assert.match(js, /function matchesConnector/);
  assert.match(js, /function stationMatchesFilters/);
  assert.match(js, /function chargingProfile/);
  assert.match(js, /speed-\$\{profile\.kind\}/);
  assert.match(js, /Number\(station\.powerKw\) >= 150/);
  assert.match(js, /filter\(stationMatchesFilters\)/);
  assert.match(js, /activeMinPower/);
  assert.match(js, /filter === "dc"/);
  assert.match(readme, /filtered by connector family/);
  assert.match(css, /\.charger-pin\.speed-dc b/);
  assert.match(css, /\.charger-pin\.speed-hpc b/);
});

test("stations omitted by a later response remain visibly unavailable", () => {
  assert.match(html, /No current data/);
  assert.match(js, /station\.current === false/);
  assert.match(js, /is-unavailable/);
  assert.match(js, /Number\(b\.current !== false\) - Number\(a\.current !== false\)/);
  assert.match(css, /\.station-card\.is-unavailable/);
  assert.match(css, /\.charger-pin\.unavailable/);
  assert.match(dockerfile, /ENV STATION_HISTORY_FILE=\/data\/stations\.json/);
  assert.match(dockerfile, /VOLUME \["\/data"\]/);
  assert.match(compose, /- "127\.0\.0\.1:8089:8080"/);
  assert.doesNotMatch(compose, /- "8089:8080"/);
  assert.doesNotMatch(compose, /STATION_HISTORY_FILE/);
  assert.match(compose, /MAX_CONCURRENT_SEARCHES: \$\{MAX_CONCURRENT_SEARCHES:-2\}/);
  assert.match(nginx, /proxy_pass http:\/\/127\.0\.0\.1:8089/);
});

test("responsive and reduced-motion rules are present", () => {
  assert.match(css, /@media \(max-width: 720px\)/);
  assert.match(css, /prefers-reduced-motion/);
  assert.doesNotMatch(css, /\.intro \{[^}]*min-height:\s*430px/);
  assert.match(css, /\.intro h1 \{[^}]*white-space:\s*nowrap/);
  assert.match(css, /\.finder \{[^}]*min-height:\s*540px/);
});

test("nginx example constrains the public API and browser capabilities", () => {
  assert.match(nginx, /limit_req_zone \$binary_remote_addr zone=charge_nearby_api:10m rate=12r\/m/);
  assert.match(nginx, /location = \/api\/chargers/);
  assert.match(nginx, /location = \/api\/charger-details/);
  assert.match(nginx, /limit_req zone=charge_nearby_api burst=4 nodelay/);
  assert.match(nginx, /limit_conn charge_nearby_api_connections 2/);
  assert.match(nginx, /location = \/api\/health/);
  assert.match(nginx, /allow 192\.168\.1\.0\/24/);
  assert.match(nginx, /location \^~ \/api\//);
  assert.match(nginx, /add_header Content-Security-Policy "default-src 'none';.*base-uri 'none';.*frame-ancestors 'none';.*script-src-attr 'none';.*style-src 'self';.*style-src-attr 'none';.*worker-src 'none'.*" always;/);
  assert.doesNotMatch(nginx, /unsafe-inline/);
  assert.match(nginx, /add_header X-Frame-Options "DENY" always;/);
  assert.match(nginx, /server_name example\.com/);
  assert.match(nginx, /add_header Cross-Origin-Embedder-Policy "credentialless" always;/);
  assert.match(nginx, /add_header Cross-Origin-Opener-Policy "same-origin" always;/);
  assert.match(nginx, /add_header Cross-Origin-Resource-Policy "same-origin" always;/);
  assert.match(nginx, /return 301 https:\/\/\$host\$request_uri/);
  assert.match(nginx, /location = \/\.well-known\/security\.txt/);
  assert.match(nginx, /alias \/etc\/nginx\/security\.txt/);
  assert.match(securityTxtExample, /^Contact: mailto:security@example\.com$/m);
  assert.match(securityTxtExample, /^Expires: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/m);
  assert.match(securityTxtExample, /^Canonical: https:\/\/example\.com\/\.well-known\/security\.txt$/m);
  assert.doesNotMatch(securityTxtExample, /charge\.roels\.com/i);
  assert.match(readme, /Existing nginx installations upgrading to v1\.1\.1 or later must add/);
  assert.match(readme, /HTML 404 page headed `nginx`/);
  assert.match(readme, /deliberately outside this repository/i);
});
