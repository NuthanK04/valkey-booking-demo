import {
  finalizeBookingScript,
  holdScript,
  initializeInventoryScript,
  releaseScript,
  stockScript,
} from './scripts.js';

const identifier = /^[A-Za-z0-9_-]{1,64}$/;
const berthPattern = /^[A-Za-z0-9_-]{1,32}$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;

export function validateInventoryInput({ trainId, serviceClass, travelDate, berth }) {
  if (!identifier.test(trainId ?? '') || !identifier.test(serviceClass ?? '')) {
    throw Object.assign(new Error('trainId and serviceClass must be 1-64 letters, digits, underscores, or hyphens'), { statusCode: 400 });
  }
  const parsedDate = datePattern.test(travelDate ?? '')
    ? new Date(`${travelDate}T00:00:00Z`)
    : null;
  const normalizedDate = parsedDate && !Number.isNaN(parsedDate.getTime())
    ? parsedDate.toISOString().slice(0, 10)
    : '';
  if (normalizedDate !== travelDate) {
    throw Object.assign(new Error('travelDate must be a real date in YYYY-MM-DD format'), { statusCode: 400 });
  }
  if (berth !== undefined && !berthPattern.test(berth)) {
    throw Object.assign(new Error('berth must be 1-32 letters, digits, underscores, or hyphens'), { statusCode: 400 });
  }
}

export function inventoryKeys({ trainId, serviceClass, travelDate }) {
  validateInventoryInput({ trainId, serviceClass, travelDate });
  const prefix = `booking:{${trainId}|${travelDate}|${serviceClass}}:`;
  return {
    prefix,
    capacity: `${prefix}capacity`,
    stock: `${prefix}stock`,
    berths: `${prefix}berths`,
    holds: `${prefix}holds`,
    booked: `${prefix}booked`,
  };
}

function berthKeys(inventory, berth) {
  if (!berthPattern.test(berth ?? '')) {
    throw new Error('berth must be 1-32 letters, digits, underscores, or hyphens');
  }
  return {
    hold: `${inventory.prefix}hold:${berth}`,
  };
}

export function createBookingService({ redis, pool, holdTtlMs = 300_000 }) {
  if (!Number.isInteger(holdTtlMs) || holdTtlMs < 1) {
    throw Object.assign(new Error('holdTtlMs must be a positive integer'), { statusCode: 400 });
  }

  async function initializeInventory({ trainId, serviceClass, travelDate, berths }) {
    const inventory = inventoryKeys({ trainId, serviceClass, travelDate });
    if (!Array.isArray(berths) || berths.length === 0 || berths.length > 10_000) {
      throw Object.assign(new Error('berths must contain between 1 and 10,000 berth labels'), { statusCode: 400 });
    }
    if (new Set(berths).size !== berths.length || berths.some((berth) => !berthPattern.test(berth))) {
      throw Object.assign(new Error('berths must be unique valid berth labels'), { statusCode: 400 });
    }
    const result = await redis.eval(initializeInventoryScript, {
      keys: [inventory.capacity, inventory.berths, inventory.stock],
      arguments: [String(berths.length), ...berths],
    });
    if (Number(result[0]) !== 1) {
      throw new Error(result[1]);
    }
    return { capacity: berths.length, available: Number(result[1]) };
  }

  async function hold(input) {
    validateInventoryInput(input);
    if (typeof input.userId !== 'string' || input.userId.length < 1 || input.userId.length > 128) {
      throw Object.assign(new Error('userId must contain 1-128 characters'), { statusCode: 400 });
    }
    const inventory = inventoryKeys(input);
    const keys = berthKeys(inventory, input.berth);
    const result = await redis.eval(holdScript, {
      keys: [inventory.capacity, inventory.stock, inventory.berths, inventory.holds, inventory.booked, keys.hold],
      arguments: [input.berth, input.userId, String(holdTtlMs)],
    });
    const acquired = Number(result[0]) === 1;
    return acquired
      ? { acquired: true, available: Number(result[1]) }
      : { acquired: false, reason: result[1] };
  }

  async function release(input) {
    validateInventoryInput(input);
    const inventory = inventoryKeys(input);
    const keys = berthKeys(inventory, input.berth);
    const result = await redis.eval(releaseScript, {
      keys: [keys.hold, inventory.holds, inventory.stock, inventory.capacity],
      arguments: [input.userId, input.berth],
    });
    const released = Number(result[0]) === 1;
    return released
      ? { released: true, available: Number(result[1]) }
      : { released: false, reason: result[1] };
  }

  async function getStock(input) {
    const inventory = inventoryKeys(input);
    const result = await redis.eval(stockScript, {
      keys: [inventory.capacity, inventory.stock, inventory.berths, inventory.holds, inventory.booked],
      arguments: [],
    });
    return { available: Number(result[0]), capacity: Number(result[1]) };
  }

  async function confirm(input, idempotencyKey) {
    validateInventoryInput(input);
    if (typeof input.userId !== 'string' || input.userId.length < 1 || input.userId.length > 128) {
      throw Object.assign(new Error('userId must contain 1-128 characters'), { statusCode: 400 });
    }
    if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 1 || idempotencyKey.length > 200) {
      throw Object.assign(new Error('Idempotency-Key must contain 1-200 characters'), { statusCode: 400 });
    }

    const inventory = inventoryKeys(input);
    const keys = berthKeys(inventory, input.berth);
    const prior = await pool.query('SELECT * FROM bookings WHERE idempotency_key = $1', [idempotencyKey]);
    if (prior.rowCount) {
      assertSameRequest(prior.rows[0], input);
      await finalize(inventory, keys, input, idempotencyKey);
      return prior.rows[0];
    }

    const currentOwner = await redis.get(keys.hold);
    if (currentOwner !== input.userId) {
      throw Object.assign(new Error('hold is missing, expired, or belongs to another user'), { statusCode: 409 });
    }

    const client = await pool.connect();
    let booking;
    try {
      await client.query('BEGIN');
      const inserted = await client.query(
        `INSERT INTO bookings (train_id, travel_date, service_class, berth, user_id, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT DO NOTHING
         RETURNING *`,
        [input.trainId, input.travelDate, input.serviceClass, input.berth, input.userId, idempotencyKey],
      );
      if (inserted.rowCount) {
        booking = inserted.rows[0];
      } else {
        const byKey = await client.query('SELECT * FROM bookings WHERE idempotency_key = $1', [idempotencyKey]);
        if (byKey.rowCount) {
          assertSameRequest(byKey.rows[0], input);
          booking = byKey.rows[0];
        } else {
          const byBerth = await client.query(
            'SELECT id FROM bookings WHERE train_id = $1 AND travel_date = $2 AND berth = $3',
            [input.trainId, input.travelDate, input.berth],
          );
          throw Object.assign(new Error(byBerth.rowCount ? 'berth is already booked' : 'booking could not be committed'), {
            statusCode: 409,
          });
        }
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }

    await finalize(inventory, keys, input, idempotencyKey);
    return booking;
  }

  async function finalize(inventory, keys, input, idempotencyKey) {
    const result = await redis.eval(finalizeBookingScript, {
      keys: [keys.hold, inventory.holds, inventory.booked, inventory.stock],
      arguments: [idempotencyKey, input.berth, input.userId],
    });
    if (Number(result[0]) !== 1) {
      throw Object.assign(new Error(result[1]), { statusCode: 409 });
    }
  }

  return { initializeInventory, hold, release, getStock, confirm };
}

function assertSameRequest(booking, input) {
  const bookingDate = booking.travel_date instanceof Date
    ? `${booking.travel_date.getFullYear()}-${String(booking.travel_date.getMonth() + 1).padStart(2, '0')}-${String(booking.travel_date.getDate()).padStart(2, '0')}`
    : String(booking.travel_date).slice(0, 10);
  const same = booking.train_id === input.trainId
    && bookingDate === input.travelDate
    && booking.service_class === input.serviceClass
    && booking.berth === input.berth
    && booking.user_id === input.userId;
  if (!same) {
    throw Object.assign(new Error('Idempotency-Key was already used for a different booking'), { statusCode: 409 });
  }
}
