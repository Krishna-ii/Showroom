# Showroom

A tile showroom application for stock, customer orders, billing, payments and dispatch. The desktop and mobile interfaces share a Node.js backend and SQLite database.

## Run locally

Install Node.js 24. No npm dependencies are required.

On Windows, double-click **Start.cmd** and choose an administrator password when prompted. On other systems, set the ADMIN_PW environment variable for the first launch and run **npm start**.

Open http://127.0.0.1:3000 and sign in as **admin** with your chosen password. The first launch creates a fresh data.db with an administrator account and empty business tables.

## Development

- Run **npm test** for the API suite and **npm run test:multi** for concurrent user scenarios. Tests use temporary, in-memory records.
- Run **node cloud/build.mjs** to generate the Cloudflare Worker and a local deployment configuration. Keep the generated configuration for subsequent deployments.
- For Docker Compose, set DOMAIN and ADMIN_PW privately in .env and run **docker compose up -d**.

## Data handling

Run **npm run backup** to take a local snapshot. Keep databases, exports, credentials and backups outside version control. Review staged files before pushing.
