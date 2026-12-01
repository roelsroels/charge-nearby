# EnBW data flow

Charge Nearby now uses an on-demand local service because the EnBW endpoint rejects browser requests from origins other than EnBW’s own website.

1. The browser converts the entered six-character postcode to an approximate centre through PDOK’s Location API.
2. The browser requests `/api/chargers` from the same Charge Nearby server with the centre and selected radius.
3. The server validates the radius and limits coordinates to the European Netherlands.
4. The server queries the EnBW mobility+ station endpoint with the configured `ENBW_API_KEY` and the headers expected by that endpoint.
5. EnBW can return grouped map markers without station IDs. The server follows each group viewport until it has individual stations, deduplicates them by EnBW station ID, and applies an exact great-circle radius filter.
6. Only fields needed by the interface are returned: station ID, coordinates, address, operator, connector types, power, total/available/unknown counts, opening, payment and accessibility indicators.
7. When a visitor selects `Show connector details` from a map popup or charger card, the browser requests `/api/charger-details` for a station returned by a preceding search. The server fetches the individual EnBW station record and returns only EVSE ID, status, status update time, accessibility, plug type, power and cable information. For occupied/connected states, the browser uses the status timestamp to show an approximate connected duration. This does not claim that energy is actively flowing. Pricing and tariff objects are discarded. An individual EVSE can be saved as a connector favorite in browser-local storage. On later searches, the browser automatically refreshes details only for visible stations containing such favorites so an available favorite connector can be promoted and highlighted without scanning every station.
8. Successful searches and connector-detail requests are cached in memory for 60 seconds. A larger-radius cached search can satisfy a smaller-radius request around the same centre. Cached search data up to 15 minutes old is used as a fallback during temporary EnBW failures.
9. Successfully returned stations are remembered for 30 days. Replacements can inherit old station IDs for favorites when the match is unique, including when an operator changes its name. For remembered stations omitted by a successful EnBW search, the server checks the [DOT-NL GeoJSON feed](https://docs.ndw.nu/en/data-uitwisseling/interface-beschrijvingen/dafne-api/dafne_api_consumer_pull/) once per uncached search. It uses a recent, unambiguous match based on coordinates, street address and connector profile. DOT-NL map results show an available count and source timestamp. Opening connector details or checking a saved connector on one of these stations loads individual status from NDW's official OCPI snapshot. The server shares the download across requests and revalidates it at most once every two minutes after a successful check. The connector timestamp is shown as a status update time. The longest-connected view continues to use EnBW. Unmatched stations remain visible as `No current data`. The Docker image stores the station catalogue in its `/data` volume.
10. The public reverse proxy rate-limits searches and connector-detail requests per client, while the application allows at most two distinct uncached searches to run concurrently. Exact duplicate and cached searches do not consume another application slot.
11. The `Longest connected` overview reuses `/api/charger-details` in overview mode. It first applies the selected connector and minimum-speed filters to cached station summaries, then scans matching current stations with at most three detail requests in flight, reuses the 60-second detail cache, and ranks occupied connectors by their status timestamp. A maximum of 40 matching stations per circle prevents a single overview from creating excessive upstream work; the interface displays at most the first 20 ranked connectors.
12. Connector and minimum-speed filters are applied in the browser to the map, station cards, availability total and longest-connected results. The station overview uses EnBW's station-level connector families and maximum advertised power; the longest-connected results can apply the filter to individual plug details. Map-pin fill continues to represent availability, while a separate badge identifies AC, DC fast, or HPC (DC at 150 kW and above).

## Reverse-proxy requirement

The browser-facing `/api/charger-details` route was added in v1.1.1. Existing
nginx installations must add its exact location block from
`nginx/charge-nearby.conf.example` to the active HTTPS vhost. Otherwise the
fail-closed `/api/` location returns nginx's HTML 404 page before the request can
reach the Node service. Adding and reloading this nginx configuration is sufficient;
the container does not need to be recreated for this routing-only change.

## Security and privacy

- The real EnBW key is read only from the server environment and is never included in frontend files or API responses.
- `.env` is ignored by Git.
- Docker publishes the service only on host loopback. The Node process listens on all interfaces inside the isolated container so nginx can reach the published loopback port.
- The application has no login screen or built-in access control.
- `/api/chargers` and `/api/charger-details` remain public because the browser needs them; nginx applies per-IP request and connection limits. Connector details can only be requested for a station previously returned by this process. `/api/health` is restricted to trusted addresses and other `/api/` paths fail closed.
- New uncached searches are rejected with a short-lived `503` response when the application-wide work limit is full, preventing an unbounded queue of EnBW requests.
- Static content uses a restrictive Content Security Policy and cannot be framed. Leaflet is self-hosted rather than executed from a public CDN.
- The persisted station catalogue contains public station metadata only and no searched postcodes or user identifiers.
- A postcode is sent to PDOK from the browser. The resulting coordinates and radius are sent to the private Charge Nearby server, which forwards only bounding-box coordinates to EnBW.

## Upstream behavior

The EnBW endpoint is an undocumented web-map backend, not a stable developer API. The hostname, key, required headers, response structure and grouping behavior can change. A rejected key produces a service error until `ENBW_API_KEY` is replaced and the process is restarted.

The previous NDW/DOT-NL snapshot was retired after an Amsterdam comparison found multiple stations in a commercial roaming app that were absent from the raw NDW response. That comparison established that the missing locations were absent upstream, rather than removed by this application's radius filtering. NDW should therefore not be used again as the only location source without a new coverage audit.

Important product wording: an available connector is operator/roaming-network status, not a guaranteed empty or accessible parking bay. Tariffs can differ by roaming provider, and operator names may differ between apps.
