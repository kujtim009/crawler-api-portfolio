# Crawler API

Retrieve HTML through one authenticated endpoint. A caller can start with HTTP, render JavaScript with Chromium or Firefox, or run a sequence of page actions. Plain Puppeteer and Playwright are included with the Node application. Optional Scrapling routes use its standard DynamicFetcher. The dashboard lets you build the same request interactively, import a cURL command, and inspect the result.

This standalone portfolio edition includes the API, worker process, PostgreSQL schema, dashboard, and test suite. It runs locally with credentials you generate. The production deployment history, target-specific integrations, and customized browser engines are outside this edition.

## Run locally

Use Node.js 24 or later and PostgreSQL. The included Docker Compose file starts an isolated local database on port 15432.

```sh
npm ci
node scripts/init-local.cjs
docker compose up -d --wait db
npx playwright install chromium firefox
npm run build
npm start
```

The setup script creates a private `.env` from [the configuration template](.env.example). It generates the API key, dashboard password, signing secret, and matching database credentials. The template also lists proxy, worker, and timeout settings. For a manual setup, supply your own values in a copy of that file.

Open [the local dashboard](http://localhost:3000/dashboard) and sign in with the dashboard credentials in the generated `.env`. In **Try It**, enter `https://example.com/`, click **Fetch**, and check that the returned HTML contains the “Example Domain” heading. The [API reference](API.md) documents the request body and available strategies. The running service also serves it at [the local docs page](http://localhost:3000/docs).

For the optional Scrapling routes, create a virtual environment with `python -m venv .venv`. Install the pinned dependencies with that environment’s Python executable:

- On Linux or macOS, run `.venv/bin/python -m pip install -r scripts/scrapling-requirements.txt`.
- On Windows, run `.venv\\Scripts\\python.exe -m pip install -r scripts/scrapling-requirements.txt`.

In your private `.env`, set `SCRAPLING_PYTHON` to the environment’s Python executable, enable `SCRAPLING_ENABLED=true`, and configure a residential proxy. Restart the process that runs requests. Direct HTTP, Puppeteer and Playwright use the Node installation above.

If you already run PostgreSQL, create a database for this project and set `DATABASE_URL` in `.env` before starting. The application initializes its tables on startup. On Linux, `npx playwright install --with-deps chromium firefox` installs missing browser libraries.

## Follow a request through the code

1. [The fetch route](src/routes/fetch.ts) accepts the request, assigns a trace ID, and establishes the response deadline.
2. [The orchestrator](src/services/orchestrator.ts) selects an eligible strategy using the render mode, available proxies, action requirements, and request budget. Direct HTTP is useful for static pages. The browser path handles forms and client-rendered content.
3. [The action runner](src/services/playwright-actions.ts) executes form input, clicks, and selector waits in order. Strict action mode reports where a step failed. For a paginated search, wait for a marker that distinguishes the next page before returning its HTML.
4. [The worker queue](src/services/distributed.ts) coordinates workers through PostgreSQL when distributed mode is enabled. Queued requests have a separate wait limit so an overloaded caller can receive a retryable response before spending its entire fetch budget waiting for a slot.

## Verify the project

```sh
npm run build
npm test
npm run docs:test
```

The browser suite includes headed Chromium cases. On a Linux host without a desktop session, install Xvfb and run `xvfb-run -a npm test`. Proxy tests use a loopback fixture and require no provider account. With the optional Python environment installed, set `SCRAPLING_ENABLED=true` and `SCRAPLING_PYTHON` to include both Scrapling browser cases in `npm run test:browser`.

The [browser action tests](tests/playwright-actions.test.ts) use a local fixture. They check that a browser posts the expected form values and that advancing to the second page returns a different record. The dashboard, direct API, and worker use the same request format.

## Run a worker

Set `FGX_DISTRIBUTED=true` and the same `FGX_CLUSTER` and `DATABASE_URL` for the API and its workers. Start the API first. Give each worker a distinct `FGX_WORKER_ID`, then run `npm run worker` in its own process. Use the dashboard’s Workers view to resume registered workers and inspect their state.
