import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createClient } from 'redis';
import pg from 'pg';
import { createBookingService } from '../src/service.js';

const { Pool } = pg;
const redis = createClient({ url: process.env.VALKEY_URL ?? 'redis://127.0.0.1:6379' });
const pool = new Pool({ connectionString: process.env.DATABASE_URL ?? 'postgres://booking:booking@127.0.0.1:15432/booking' });
const service = createBookingService({ redis, pool });

before(async () => {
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
});

after(async () => {
  await Promise.allSettled([redis.quit(), pool.end()]);
});

function testInventory() {
  return {
    trainId: `TEST-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    serviceClass: 'economy',
    travelDate: '2027-02-15',
    berths: ['A1'],
  };
}

test('release frees a hold only for its owner and restores stock once', async () => {
  const inventory = testInventory();
  await service.initializeInventory(inventory);
  const hold = { ...inventory, berth: 'A1', userId: 'alice' };

  assert.deepEqual(await service.hold(hold), { acquired: true, available: 0 });
  assert.deepEqual(await service.release({ ...hold, userId: 'bob' }), { released: false, reason: 'NOT_OWNER' });
  assert.equal((await service.getStock(inventory)).available, 0);
  assert.deepEqual(await service.release(hold), { released: true, available: 1 });
  assert.deepEqual(await service.release(hold), { released: false, reason: 'EXPIRED' });
  assert.equal((await service.getStock(inventory)).available, 1);
});

test('expired holds restore stock lazily without a cleanup worker', async () => {
  const inventory = testInventory();
  const shortHoldService = createBookingService({ redis, pool, holdTtlMs: 100 });
  await shortHoldService.initializeInventory(inventory);
  assert.equal((await shortHoldService.hold({ ...inventory, berth: 'A1', userId: 'alice' })).acquired, true);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(await shortHoldService.getStock(inventory), { available: 1, capacity: 1 });
  assert.equal((await shortHoldService.hold({ ...inventory, berth: 'A1', userId: 'bob' })).acquired, true);
});

test('confirm is idempotent and the database booking prevents another hold', async () => {
  const inventory = testInventory();
  await service.initializeInventory(inventory);
  const request = { ...inventory, berth: 'A1', userId: 'alice' };
  await service.hold(request);

  const first = await service.confirm(request, `idem-${inventory.trainId}`);
  const retry = await service.confirm(request, `idem-${inventory.trainId}`);
  assert.equal(retry.id, first.id);
  assert.deepEqual(await service.hold({ ...request, userId: 'bob' }), { acquired: false, reason: 'BOOKED' });

  const rows = await pool.query('SELECT COUNT(*)::int AS count FROM bookings WHERE train_id = $1', [inventory.trainId]);
  assert.equal(rows.rows[0].count, 1);
});

test('holds on separate berths do not block each other', async () => {
  const inventory = testInventory();
  inventory.berths = ['A1', 'A2'];
  await service.initializeInventory(inventory);

  assert.deepEqual(
    await service.hold({ ...inventory, berth: 'A1', userId: 'alice' }),
    { acquired: true, available: 1 },
  );
  assert.deepEqual(
    await service.hold({ ...inventory, berth: 'A2', userId: 'bob' }),
    { acquired: true, available: 0 },
  );
  assert.deepEqual(
    await service.hold({ ...inventory, berth: 'A1', userId: 'charlie' }),
    { acquired: false, reason: 'HELD' },
  );
});
