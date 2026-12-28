# Patient Dispatch Planner

**English** | [Français](docs/README.fr.md)

Patient Dispatch Planner is a local-first web app for preparing draft patient assignments to midwife teams. Coordinators enter new unassigned patients with their expected delivery dates, review the proposed team assignments, and validate them locally. A coordinator must review every proposal; the app does not make a final assignment on its own.

The app uses React and TypeScript. It runs entirely in the browser. The calculation module validates inputs, requests route times on demand, and runs the assignment optimizer in the page. The only network request during planning goes to Google Routes API, after an explicit calculation.

## How it works

- **Configuration**: set up midwife teams, their members and locations, and default monthly minimum/maximum capacities (`minPatients` / `maxPatients`). You can also set the birth-centre (maison de naissance) address: each patient's result details then show the fastest bicycle/transit time from the centre to their home, once per patient. This time is informational only and does not affect assignments; an unavailable centre route does not block them. These routes add two route legs per patient to the calculation limit and API usage.
- **Répartir (primary view)**: enter new unassigned patients with individual or grouped expected delivery dates (`YYYY-MM-DD`), parity, PEC 100% eligibility, and address. Optional per-month overrides let you enable/disable teams, exclude midwives, or adjust monthly `minPatients`/`maxPatients` for the current dispatch session without changing Configuration. Prepare a proposal, review or adjust assignments manually, and validate to save `assignedTeamId` locally.
- **Calendrier (secondary view)**: inspect annual and monthly team loads, and manually add, assign, reassign, unassign, or delete patients. Unassigning a patient sends them back to **Répartir**.
- **Route lookup**: when a coordinator starts a calculation, the app sends only the new unassigned patients being dispatched, active team members, and the birth centre (if configured) to Google Routes API. It uses each member's preferred mode (bicycle, transit, or car): bicycle legs use Compute Routes, while car and transit legs use Compute Route Matrix. It does not send names, IDs, delivery dates, existing loads, parity, capacities, or assignment data to Google.
- **Optimizer**: enforces each team's monthly `maxPatients` as a hard cap (`existing + new <= maxPatients`) and prioritizes teams below `minPatients` for that month. It balances cumulative target-year load, parity, and PEC 100% eligibility across teams (keeping PEC 100% spread within 1, or routing new PEC 100% patients to the least-loaded teams when manual assignments already exceed a spread of 1), alongside travel times for each member's preferred mode. Manual adjustments preserve capacity and PEC 100% rules.
- **Storage and backups**: the app stores teams, patients (including delivery dates and validated assignments), and settings in the browser's IndexedDB. JSON exports use schema v2, and legacy v1 cohort backups are migrated automatically on import. The Google API key stays in browser `localStorage` and is not included in exports; Google route results stay in page memory only.

The deployed app has no application server, cloud database, analytics, or telemetry. Route calculation is an exception to local processing. Google receives the locations and request metadata under the terms for the API key's project. The app keeps Google route results in memory, not in the local database; they are lost when the page reloads. The app does not encrypt browser storage. Anyone with access to the browser profile can read the API key, so restrict it to the Routes API and to the app's origin in Google Cloud.

**Use synthetic records until your organization's privacy/legal review and Google Maps Platform terms review approve real-data use.** See the [French data-processing and privacy notes](docs/traitement-des-donnees.md).

## Using the app

The app is a static site. Open the deployed URL, or build `web/dist` and serve it from any static host. If GitHub Pages is enabled for this repository with **GitHub Actions** as the source, the deploy workflow publishes the app on pushes to `main`.

## Development

Requirements: Node.js 22 and optionally Task. Install dependencies with `cd web && npm ci`.

- `task dev`: run Vite with frontend hot reload.
- `task test`: run the frontend and calculation tests.
- `task build`: type-check and build the static site in `web/dist`.
- `task check`: run tests and the production build.

Without Task, run `cd web && npm run dev`, `npm test`, or `npm run build`. The frontend and calculation source are in `web/`; the optimizer is in `web/src/dispatch/`.

## Google Routes API key

Each user supplies their own Google Maps Platform API key in **Configuration**. Enable Routes API and restrict the key to that API and to the deployed origin (HTTP referrer). Set project quotas and billing alerts. The browser stores the key in local storage; it is not stored in IndexedDB or included in exports. Do not put a personal API key in source code or a public repository.

## Deployment

`web/dist` is a static bundle. The included GitHub Actions workflow builds the frontend and deploys the bundle to GitHub Pages. Any static host works.
