# ViteWrapNTrack

Wrap N' Track (Pensée Gifting Studio) moved from Create React App to Vite, in a structure that is easier to manage.
Every page, component and module from the original `Wrap-N-Track` repo is here.

## Folder structure

```
website-version/
  client/     React + Vite website (customer storefront + staff back-office)
    src/
      app/          App.jsx with all routes
      features/     one folder per module: auth, storefront, dashboard, inventory, orders,
                    invoices, deliveries, reports, customers, suppliers, accounts,
                    showcase, chatbot, system
      components/   shared components (Sidebar, TopBar, Modal, Charts, ...)
      context/      Auth, Cart, Theme, Notification, Confirm, MobileNav, AuthModal
      lib/          axios client and config
      hooks/, constants/, styles/
  server/     Node + Express API (routes/, services/, middleware/, migrations/)
  docs/       notes, including web-file-map.md (where each old file moved)
mobile-version/  Expo app (own npm install, not part of the pnpm workspace)
render.yaml   Render Blueprint: API + static website, free plan
vercel.json   Backup static website on Vercel
docker-compose.yml  Optional local Postgres for testing
```

## Run locally

Needs Node 22 and pnpm (`corepack enable`).

```
pnpm install
cp website-version/client/.env.example website-version/client/.env.local
# website-version/server/.env.local: DB_HOST, DB_USER, DB_PASSWORD, DB_NAME, DB_PORT, DB_SSL, JWT_SECRET, ...
pnpm dev          # website on http://localhost:5173, API on http://localhost:3001
pnpm build        # website build in website-version/client/dist
```

## What changed from CRA

| CRA | Vite |
| --- | --- |
| `react-scripts start / build` | `vite` / `vite build` |
| `public/index.html` | `website-version/client/index.html` |
| `REACT_APP_API_URL`, `REACT_APP_WS_URL` | `VITE_API_URL`, `VITE_WS_URL` |
| `process.env.NODE_ENV`, `PUBLIC_URL` | `import.meta.env.MODE`, `import.meta.env.BASE_URL` |
| build folder `build/` | `website-version/client/dist/` |

## Deploy ($0)

- **Render:** New > Blueprint > this repo. Creates `wrapntrack-api` (Node) and `wrapntrack-web` (static). Fill the empty env vars (Supabase, Resend, Gemini, `VITE_API_URL`).
- **Vercel (backup):** import this repo; settings come from `vercel.json`. Add `VITE_API_URL`, and add the Vercel address to the API's `CORS_ORIGIN`.
- **Database:** Supabase free plan (pauses after 1 week without activity; restore in the dashboard).
