# PulseGrid backend

Express API, BullMQ worker and reconciler. One entrypoint (`src/runtime/main.ts`);
`PROCESS_ROLES` picks which parts run. Architecture, design decisions, configuration and
failure modes are documented in the [root README](../README.md) and [docs/adr](../docs/adr).

```bash
npm ci
cp .env.example .env              # set API_INTERNAL_SECRET
docker compose up --build         # Postgres, Redis, Mailpit, migrate, api, worker
npm run lint && npm run typecheck
npm test && npm run test:integration
npm run build && npm start        # roles from PROCESS_ROLES
```

Load test (wipes the target database and Redis): see [docs/PERFORMANCE.md](../docs/PERFORMANCE.md).
