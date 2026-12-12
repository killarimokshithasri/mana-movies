# MANA TELUGU CINEMA

A Telugu movie website with a separate admin dashboard for uploading, publishing and streaming
authorised movie content. Premium dark theme (black / red / white), fully responsive.

## Stack

- **Server** — Node + Express 5, `sql.js` (SQLite compiled to WebAssembly, persisted to a file),
  `multer` disk uploads, scrypt-hashed admin password, HttpOnly session cookies.
- **Client** — React 19 + Vite 8, single-page app served by the same Express server.
- **Storage** — `DATA_DIR` (default `./data`) holds the SQLite database and `uploads/`
  (posters + videos). Media is streamed with HTTP byte-range support so the player can seek.

## Run locally

```bash
npm install
npm run build      # build the React client into dist/
npm start          # http://localhost:3000
```

`npm run dev` (Vite dev server) + `npm run dev:api` (API on :3000) for development.

## Admin access

- Login page: `/admin` (also reachable at `/admin/login`); never linked from the public site.
  The dashboard lives at `/admin/dashboard`.
- Username: `admin` (override with `ADMIN_USERNAME`).
- Password: set `ADMIN_PASSWORD` in the environment. When it is not set, a strong random
  password is generated on first boot, printed to the server log and written to
  `DATA_DIR/admin-password.txt`; change it in the dashboard's **Account** tab.

Changing `ADMIN_PASSWORD` later re-applies the new value once on restart. A password changed in
the dashboard persists until the environment value itself changes.

## Environment variables

| Name             | Required | Purpose                                             |
| ---------------- | -------- | --------------------------------------------------- |
| `PORT`           | no       | HTTP port (default 3000, provided by hosting)       |
| `DATA_DIR`       | no       | Database + upload directory (default `./data`)      |
| `ADMIN_PASSWORD` | no       | Admin password (recommended in production)          |
| `ADMIN_USERNAME` | no       | Admin username (default `admin`)                    |

## API

Public: `GET /api/movies?search=&page=&limit=`, `GET /api/movies/:id`,
`GET /api/media/poster/:id`, `GET /api/media/video/:id`, `GET /api/health`.

Admin (session cookie required): `POST /api/admin/login`, `POST /api/admin/logout`,
`GET /api/admin/session`, `POST /api/admin/password`, `GET /api/admin/stats`,
`GET/POST /api/admin/movies`, `PUT/DELETE /api/admin/movies/:id`,
`PATCH /api/admin/movies/:id/status`.

Only `published` movies are exposed publicly; drafts and unpublished titles stay in the dashboard.

## Tests

```bash
npm test
```

Covers authentication, upload validation, draft/published visibility, search, byte-range video
streaming, editing and permanent deletion.

## Content notice

Upload only movies you own or are licensed/authorised to distribute.
