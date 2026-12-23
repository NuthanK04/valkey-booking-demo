# Valkey booking holds demo

A small standalone prototype of temporary berth holds backed by Valkey and confirmed bookings backed by PostgreSQL. It is intentionally separate from the Valkey server source tree: this is application logic, not a Valkey core feature.

## What it demonstrates

- A Lua script atomically checks per-train/class/date stock, verifies the berth, decrements stock only when it is above zero, and runs `SET hold:{berth} {user} NX PX 300000` as one Valkey operation.
- The five-minute hold key expires without a worker or scheduled cleanup job. The next stock read or hold request reclaims expired entries from an expiry sorted set and restores the counter in the same script.
- A successful confirm is stored in PostgreSQL with `UNIQUE (train_id, travel_date, berth)` and a unique idempotency key. Retrying a confirm with the same key returns the original booking.
- A release endpoint models a known payment failure. A payment timeout is modeled by letting the hold TTL elapse.
- Every key used by an inventory's scripts shares a Valkey Cluster hash tag.

The `/confirm` endpoint assumes payment has already succeeded; it does not call a payment provider. A real deployment must use the provider's idempotency mechanism and refund/compensate if PostgreSQL rejects a paid booking. Valkey and PostgreSQL do not share a transaction, so the database uniqueness constraint is the final no-oversell guard. If the process fails after the database commit but before Valkey finalization, retry the same idempotency key to complete the Valkey update.

## Run

Requires Node.js 20+ and Docker Compose.

1. Start Valkey and PostgreSQL: `docker compose up -d --wait`.
2. Install dependencies: `npm install`.
3. Start the API: `npm start`.
4. Initialize inventory with `POST /inventory`, for example:

   ```json
   {
     "trainId": "T42",
     "serviceClass": "economy",
     "travelDate": "2027-01-15",
     "berths": ["E1", "E2", "E3"]
   }
   ```

5. Acquire a hold with `POST /holds` and body `{"trainId":"T42","serviceClass":"economy","travelDate":"2027-01-15","berth":"E1","userId":"user-7"}`.
6. After payment succeeds, call `POST /confirm` with the same body and an `Idempotency-Key` header. On a known payment failure, call `DELETE /holds` with that body.
7. Check available stock with `GET /inventory?trainId=T42&serviceClass=economy&travelDate=2027-01-15`.

## Concurrency proof

With the services running, `npm run load-test` makes 10,000 concurrent hold attempts against an inventory of 100 berths, confirms each winning hold, retries one confirm idempotently, and asserts that PostgreSQL contains exactly 100 distinct bookings and Valkey stock never goes below zero. The test uses a unique train/date for each run.

For a quick expiry exercise, start the API with `HOLD_TTL_MS=1000`, acquire a hold, wait a little over one second, then query stock or attempt another hold. The read/hold script reclaims expired stock; no background cleanup worker is involved.
