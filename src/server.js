import { createServer } from 'node:http';
import { createClient } from 'redis';
import pg from 'pg';
import { createBookingService } from './service.js';

const { Pool } = pg;
const redis = createClient({ url: process.env.VALKEY_URL ?? 'redis://127.0.0.1:6379' });
redis.on('error', (error) => console.error('Valkey client error:', error.message));
const pool = new Pool({ connectionString: process.env.DATABASE_URL ?? 'postgres://booking:booking@127.0.0.1:15432/booking' });
const service = createBookingService({ redis, pool, holdTtlMs: Number(process.env.HOLD_TTL_MS ?? 300_000) });
const port = Number(process.env.PORT ?? 8080);

const schema = `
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
);
`;

function send(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  let data = '';
  for await (const chunk of request) {
    data += chunk;
    if (data.length > 64 * 1024) {
      throw Object.assign(new Error('request body exceeds 64 KiB'), { statusCode: 413 });
    }
  }
  try {
    return JSON.parse(data || '{}');
  } catch {
    throw Object.assign(new Error('request body must be valid JSON'), { statusCode: 400 });
  }
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    if (request.method === 'GET' && url.pathname === '/health') {
      return send(response, 200, { status: 'ok' });
    }
    if (request.method === 'POST' && url.pathname === '/inventory') {
      const body = await readJson(request);
      const result = await service.initializeInventory(body);
      return send(response, 201, result);
    }
    if (request.method === 'GET' && url.pathname === '/inventory') {
      const input = {
        trainId: url.searchParams.get('trainId'),
        travelDate: url.searchParams.get('travelDate'),
        serviceClass: url.searchParams.get('serviceClass'),
      };
      return send(response, 200, await service.getStock(input));
    }
    if (request.method === 'POST' && url.pathname === '/holds') {
      const body = await readJson(request);
      const result = await service.hold(body);
      return send(response, result.acquired ? 201 : 409, result);
    }
    if (request.method === 'DELETE' && url.pathname === '/holds') {
      const body = await readJson(request);
      const result = await service.release(body);
      return send(response, result.released ? 200 : 409, result);
    }
    if (request.method === 'POST' && url.pathname === '/confirm') {
      const body = await readJson(request);
      const booking = await service.confirm(body, request.headers['idempotency-key']);
      return send(response, 201, booking);
    }
    return send(response, 404, { error: 'not found' });
  } catch (error) {
    const status = error.statusCode ?? 500;
    if (status >= 500) console.error(error);
    return send(response, status, { error: error.message });
  }
});

async function start() {
  await redis.connect();
  await pool.query(schema);
  server.listen(port, () => console.log(`Booking demo listening on http://localhost:${port}`));
}

async function shutdown() {
  server.close();
  await Promise.allSettled([redis.quit(), pool.end()]);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
start().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
