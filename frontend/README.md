# PulseGrid frontend

Next.js App Router: landing page, Google and demo sign-in (Auth.js), the dashboard, a
server-side proxy to the scheduler API (`src/app/api/backend`), and the optional SMTP
delivery route (`src/app/api/internal/email-delivery`) for hosts that block SMTP ports.

```bash
npm ci
cp .env.example .env.local
npm run dev            # http://localhost:3000
npm run lint && npm run typecheck && npm test && npm run build
```

See the [root README](../README.md) for the architecture and configuration.
