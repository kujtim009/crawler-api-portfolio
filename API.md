# Crawler API

One request can retrieve a document over HTTP or render it with a browser, run page actions and return the resulting HTML. The service runs locally or dispatches work to a PostgreSQL-backed worker queue.

## Quick start

Start the application using the repository README. Set `CRAWLER_API_KEY` in your shell to one of the keys configured in the server's `API_KEYS`. This example requests the Example Domain page over HTTP.

```bash
curl --silent --show-error http://localhost:3000/v1/fetch/html \
  --header "X-API-Key: ${CRAWLER_API_KEY}" \
  --header 'Content-Type: application/json' \
  --data '{"url":"https://example.com/","strategy":"http_fetch"}'
```

The returned object contains `html`, the target's `status_code`, and the strategy used. Open `/dashboard` to use the **Try It** request editor. The same reference is served at `/docs`.

## Authentication

Clients authenticate to the fetch endpoint with the `X-API-Key` header. The `headers` field inside the JSON body belongs to the target request. Keep credentials out of URLs and source control. Operators sign in separately at `/login` to access dashboard data and controls.

## Request parameters

Send a JSON object to **POST `/v1/fetch/html`**. Nested fields below use dot notation.

| Field | Behavior |
| --- | --- |
| `url` | Required absolute HTTPS target. The URL validator checks DNS and rejects private or reserved destinations. |
| `method`, `body`, `headers` | Target method defaults to GET. HEAD, POST, PUT, PATCH and DELETE are available. POST, PUT and PATCH can carry a string body. Use a JSON string for a target JSON API. |
| `strategy` | Select one strategy by name. Omit it to let the server choose. |
| `render.mode` | `auto`, `always` or `never`. Use `always` when the result depends on JavaScript. |
| `render.headful` | Set to `true` to show the browser window. The worker executing the request needs a display. |
| `render.max_wait_ms` | Browser attempt timeout between 1,000 and 120,000 ms, subject to the remaining request budget. |
| `render.wait_for_selector` | CSS selector for expected content to wait for before capture. Use a selector specific to the result. |
| `render.capture_network` | Include bounded XHR and fetch response metadata in the result. |
| `actions`, `actions_strict` | Ordered browser steps, up to 20. Strict mode defaults to true and stops after a failed step. |
| `actions_replay_safe` | Opt in to repeating a fresh read-only search across eligible strategies. Requires GET, strict actions, a final result selector and no session or body. |
| `budgets.max_total_latency_ms` | Total time budget in milliseconds, from 1 to 1,800,000. Includes queueing when distributed execution is enabled. |
| `budgets.max_cost_tier` | Limits automatic strategy selection to `low`, `medium` or `high`. |
| `session_id`, `idempotency_key` | Resume saved session state, or coalesce identical in-flight requests, respectively. |
| `cache.enabled`, `cache.max_age_s` | Set `enabled` to false to request fresh content. Maximum acceptable age is 0 to 1,209,600 seconds. |
| `policy.max_redirects`, `policy.max_response_bytes` | Bounds for the HTTP client. |
| `policy.require_owner_permission_on_challenge` | Request a distinct policy-block error when security verification is detected. |

## Strategies and proxies

Set `strategy` to a name from the table to run that strategy directly. Omit the field for automatic selection. Proxy variants require a configured route on the machine executing the request. Strategies marked “visible” open a browser window and require a display. For other Puppeteer and Playwright strategies, set `render.headful` to `true` to open a visible window.

| Strategy | Transport | Route |
| --- | --- | --- |
| `http_fetch` | HTTP client | Direct |
| `http_fetch_dc_proxy` | HTTP client | Datacenter |
| `render_fetch` | Puppeteer / Chromium | Direct |
| `render_fetch_dc_proxy` | Puppeteer / Chromium | Datacenter |
| `render_fetch_res_proxy` | Puppeteer / Chromium | Residential |
| `headful_render` | Puppeteer / Chromium, visible | Direct |
| `headful_render_res_proxy` | Puppeteer / Chromium, visible | Residential |
| `scrapling_render_res_proxy` | Scrapling DynamicFetcher / Chromium | Residential |
| `scrapling_headful_res_proxy` | Scrapling DynamicFetcher / Chromium, visible | Residential |
| `playwright_chromium` | Playwright / Chromium | Direct |
| `playwright_chromium_dc_proxy` | Playwright / Chromium | Datacenter |
| `playwright_chromium_res_proxy` | Playwright / Chromium | Residential |
| `playwright_firefox` | Playwright / Firefox | Direct |
| `playwright_firefox_res_proxy` | Playwright / Firefox | Residential |

Puppeteer launches standard Chromium and the action runner connects over the Chrome DevTools Protocol. This gives the Puppeteer strategies the same actions, cookie handling, and network capture as the Playwright strategies.

Scrapling is optional. Install the dependencies in `scripts/scrapling-requirements.txt` into a Python virtual environment. On each executing worker, set `SCRAPLING_PYTHON` to that environment’s Python executable and `SCRAPLING_ENABLED=true`. Install Chromium with `npx playwright install chromium`, or set `SCRAPLING_EXECUTABLE_PATH` to the desired Chromium executable. Configure a residential proxy for the two Scrapling routes. The initial navigation supports GET with no custom headers or request body. A page action can submit a form using POST. Automatic selection skips these adapters for incompatible initial requests.

If verification blocks a request, the waterfall stops and returns a typed challenge error. See [Errors and retry decisions](#errors-and-retry-decisions).

## Examples

**Render a page and wait for its heading.**

```json
{
  "url": "https://example.com/",
  "strategy": "playwright_chromium",
  "render": { "mode": "always", "wait_for_selector": "h1" },
  "cache": { "enabled": false }
}
```

**Read just the target headers.**

```json
{
  "url": "https://example.com/",
  "strategy": "http_fetch",
  "method": "HEAD"
}
```

**Run ordered actions.** Replace this illustrative catalog URL and its selectors with those of a site you control or have permission to access. Wait for a record-specific selector so that the old page or an empty table cannot satisfy the check.

```json
{
  "url": "https://catalog.example/search",
  "strategy": "playwright_firefox",
  "render": { "mode": "always", "wait_for_selector": "[data-result-id]", "max_wait_ms": 15000 },
  "actions": [
    { "type": "fill", "selector": "[name=q]", "value": "paper" },
    { "type": "click", "selector": "button[type=submit]" }
  ],
  "actions_strict": true
}
```

**Send JSON to a target API.** The catalog URL is illustrative. Set the target's content type inside `headers`.

```json
{
  "url": "https://catalog.example/api/search",
  "method": "POST",
  "strategy": "http_fetch",
  "headers": { "Content-Type": "application/json" },
  "body": "{\"query\":\"paper\",\"page\":2}",
  "cache": { "enabled": false }
}
```

## Responses

The HTTP status of the crawler response describes the retrieval operation. Inspect the target's `status_code`, `final_url`, `response_headers` and `html` for the fetched document. The `retrieval` object shows the strategy, engine when rendered, proxy type, attempts and timings. When present, `actions_result.steps` records the outcome of each action. Verify expected record identifiers and page numbers in the returned content.

Save the JSON `trace_id` or the `X-FGX-Trace-Id` response header to look up a request. Early validation errors can contain just an `error` object. If a gateway returns HTML or the connection closes before a body arrives, retain the caller's status, elapsed time, and any trace header for comparison with server logs.

## Page actions

| Action | Inputs |
| --- | --- |
| `click` | `selector` and optional `timeout_ms`, `ignore_if_not_visible` |
| `fill` | `selector`, `value` and optional `clear`, `delay_ms`, `timeout_ms` |
| `select` | `selector`, option `value` and optional `timeout_ms` |
| `wait_for_selector` | `selector`, optional `state` of `visible` or `hidden`, and optional `timeout_ms` |
| `wait` | `duration_ms` |
| `press_key` | `key` and optional `selector` |
| `scroll` | Optional `direction`, `amount_px`, `selector` |
| `evaluate` | `script` to execute in the page context |
| `wait_for_navigation` | Optional `timeout_ms` |

Actions other than `wait` accept `delay_after_ms`. Prefer an observable result selector over a fixed sleep. Before retrying a form submission, check whether the target already accepted it.

## Network capture

With `render.capture_network` enabled, `network_captures` can include the URL, method, status, MIME type, and body of page-initiated fetch or XHR responses. The capture limits are 50 entries, 512 KiB per eligible body and 5 MiB of bodies in total. Treat resulting cookies, request URLs and response bodies as application data when exporting a response.

## Sessions and idempotency

Reuse a `session_id` under the same API key to carry saved cookies between requests. Each new browser request navigates to the supplied URL. Client-side JavaScript state from the previous document has to be recreated by the page or by actions.

Clients can attach an `idempotency_key` to identical requests to share in-flight work. A completed request does not provide a durable guarantee against replaying a write.

## Caching

Eligible requests can reuse cached responses. The response's `cache` object reports a hit or miss when available. For live actions, pagination debugging or an external freshness check, set `cache.enabled` to false.

## Errors and retry decisions

| Error code | Next step |
| --- | --- |
| `INVALID_REQUEST`, `INVALID_URL`, `METHOD_NOT_ALLOWED`, `UNSUPPORTED_MEDIA_TYPE`, `PAYLOAD_TOO_LARGE` | Correct the request body, URL, method, media type or request size. |
| `AUTH_REQUIRED` | Check the outer API key. |
| `SSRF_BLOCKED` | The URL or resolved destination violates the network safety policy. |
| `DNS_RESOLUTION_FAILED` | The server could not resolve a usable address. Check the hostname and resolver. |
| `CHALLENGE_DETECTED`, `CHALLENGE_DETECTED_POLICY_BLOCK` | The site requires verification. The crawler reports the block. Consult the site operator about an approved access method. |
| `RATE_LIMITED_RETRY_SCHEDULED`, `QUOTA_EXCEEDED`, `SERVER_BUSY` | Respect the cooldown or queue retry delay. Inspect `Retry-After` when supplied. |
| `TIMEOUT`, `FAILED_WITHIN_BUDGET`, `CIRCUIT_OPEN` | Inspect elapsed time, attempts and action results. Apply bounded retries to safe reads. |
| `ACCESS_DENIED` | Inspect the reported target or proxy rejection. |
| `NOT_FOUND`, `INTERNAL_ERROR` | Check the route or use the trace identifier to investigate server logs. |

## Budgets and rate limits

The request budget covers the whole operation. Browser startup, action waits, queue admission and network reads compete for that time. Keep caller and gateway timeouts in mind when choosing a budget. In distributed mode a busy queue can return HTTP 429 with `SERVER_BUSY` and `Retry-After`, allowing a caller to retry an eligible request later.

## Health and workers

`GET /health` reports the database connection, local or distributed execution, in-flight work, queue size and worker readiness. HTTP 503 indicates degraded readiness. The **Workers** view groups worker processes by host and displays heartbeat, active job and desired state.

## Dashboard API

Sign in at `/login` and open `/dashboard`. **Try It** accepts form fields, editable JSON and browser cURL imports. Drag action rows or use their keyboard controls to change the sequence, then inspect the generated JSON before fetching. A cURL import is parsed locally in the browser. Review its headers, cookies and body before sending the request.

| Operator route | Function |
| --- | --- |
| `GET /api/dashboard/stats`, `GET /api/dashboard/logs` | System summary and recent request outcomes |
| `GET /api/dashboard/domains`, `GET /api/dashboard/domains/:domain`, `GET /api/dashboard/domain-stats` | Domain reports and strategy history |
| `DELETE /api/dashboard/domains/:domain/intel` | Clear a domain's learned strategy history |
| `GET /api/dashboard/workers`, `PUT /api/dashboard/workers/:id` | Inspect workers or set their desired state to `running`, `paused` or `draining` |
| `GET /api/dashboard/config`, `PUT /api/dashboard/config` | Read or update dashboard-configurable settings |
