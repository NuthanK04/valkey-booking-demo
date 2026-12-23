import assert from 'node:assert/strict';
import { createClient } from 'redis';
import pg from 'pg';
import { createBookingService } from '../src/service.js';

const { Pool } = pg;
const redis = createClient({ url: process.env.VALKEY_URL ?? 'redis://127.0.0.1:6379' });
const pool = new Pool({ connectionString: process.env.DATABASE_URL ?? 'postgres://booking:booking@127.0.0.1:15432/booking' });
const service = createBookingService({ redis, pool });

async function main() {
  await redis.connect();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bookings (
      id BIGSERIAL PRIMARY KEY,
      train_id TEXT NOT NULL,
      travel_date DATE NOT NULL,
      service_class TEXT NOT NULL,
      berth TEXT NOT NULL,
      user_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT bookings_train_date_berth_unique UNIQUE (train_id, travel_date, berth)
    )
  `);

  const runId = Date.now().toString(36);
  const input = {
    trainId: `LOAD-${runId}`,
    travelDate: '2027-01-15',
    serviceClass: 'economy',
  };
  const berths = Array.from({ length: 100 }, (_, index) => `B${String(index + 1).padStart(3, '0')}`);
  await service.initializeInventory({ ...input, berths });

  const results = await Promise.all(Array.from({ length: 10_000 }, (_, index) => {
    const berth = berths[index % berths.length];
    return service.hold({ ...input, berth, userId: `user-${index}` });
  }));
  const winners = results.flatMap((result, index) => result.acquired
    ? [{ berth: berths[index % berths.length], userId: `user-${index}` }]
    : []);

  assert.equal(winners.length, berths.length, 'exactly one attempt should hold each berth');
  const bookings = await Promise.all(winners.map((winner) => service.confirm(
    { ...input, ...winner },
    `booking-${runId}-${winner.berth}`,
  )));
  assert.equal(bookings.length, 100);

  const retried = await service.confirm(
    { ...input, ...winners[0] },
    `booking-${runId}-${winners[0].berth}`,
  );
  assert.equal(retried.id, bookings[0].id, 'confirm retry must return the existing booking');

  const stored = await pool.query(
    'SELECT COUNT(*)::int AS count, COUNT(DISTINCT berth)::int AS berths FROM bookings WHERE train_id = $1',
    [input.trainId],
  );
  assert.equal(stored.rows[0].count, 100);
  assert.equal(stored.rows[0].berths, 100);
  const stock = await service.getStock(input);
  assert.equal(stock.available, 0);
  assert.equal(stock.capacity, 100);

  console.log('PASS: 10,000 concurrent attempts; 100/100 berths booked once; 0 oversold.');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  await Promise.allSettled([redis.quit(), pool.end()]);
});
