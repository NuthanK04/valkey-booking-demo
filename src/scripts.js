export const initializeInventoryScript = `
local existingCapacity = redis.call('GET', KEYS[1])
local requestedCapacity = tonumber(ARGV[1])
if existingCapacity then
  if tonumber(existingCapacity) ~= requestedCapacity then
    return {0, 'CAPACITY_MISMATCH'}
  end
  for i = 2, #ARGV do
    if redis.call('SISMEMBER', KEYS[2], ARGV[i]) == 0 then
      return {0, 'BERTH_MISMATCH'}
    end
  end
  return {1, redis.call('GET', KEYS[3])}
end
redis.call('SET', KEYS[1], requestedCapacity)
redis.call('SET', KEYS[3], requestedCapacity)
for i = 2, #ARGV do
  redis.call('SADD', KEYS[2], ARGV[i])
end
return {1, tostring(requestedCapacity)}
`;

const reapExpired = `
local function nowMilliseconds()
  local time = redis.call('TIME')
  return tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
end

local function reapExpiredHolds()
  local now = nowMilliseconds()
  while true do
    local expired = redis.call('ZRANGEBYSCORE', KEYS[4], '-inf', now, 'LIMIT', 0, 256)
    if #expired == 0 then
      break
    end
    for _, berth in ipairs(expired) do
      redis.call('ZREM', KEYS[4], berth)
      if redis.call('HEXISTS', KEYS[5], berth) == 0 then
        local stock = tonumber(redis.call('GET', KEYS[2]) or '0')
        local capacity = tonumber(redis.call('GET', KEYS[1]) or '0')
        if stock < capacity then
          redis.call('INCR', KEYS[2])
        end
      end
    end
  end
end
`;

export const holdScript = `${reapExpired}
reapExpiredHolds()
local berth = ARGV[1]
local user = ARGV[2]
local ttl = tonumber(ARGV[3])
if redis.call('SISMEMBER', KEYS[3], berth) == 0 then
  return {0, 'UNKNOWN_BERTH'}
end
if redis.call('HEXISTS', KEYS[5], berth) == 1 then
  return {0, 'BOOKED'}
end
if redis.call('EXISTS', KEYS[6]) == 1 then
  return {0, 'HELD'}
end
local stock = tonumber(redis.call('GET', KEYS[2]) or '0')
if stock <= 0 then
  return {0, 'SOLD_OUT'}
end
local now = nowMilliseconds()
redis.call('DECR', KEYS[2])
local result = redis.call('SET', KEYS[6], user, 'NX', 'PX', ttl)
if not result then
  redis.call('INCR', KEYS[2])
  return {0, 'HELD'}
end
redis.call('ZADD', KEYS[4], now + ttl, berth)
return {1, tostring(stock - 1)}
`;

export const releaseScript = `
local current = redis.call('GET', KEYS[1])
if not current then
  return {0, 'EXPIRED'}
end
if current ~= ARGV[1] then
  return {0, 'NOT_OWNER'}
end
redis.call('DEL', KEYS[1])
redis.call('ZREM', KEYS[2], ARGV[2])
local stock = tonumber(redis.call('GET', KEYS[3]) or '0')
local capacity = tonumber(redis.call('GET', KEYS[4]) or '0')
if stock < capacity then
  stock = redis.call('INCR', KEYS[3])
end
return {1, tostring(stock)}
`;

export const stockScript = `${reapExpired}
reapExpiredHolds()
return {redis.call('GET', KEYS[2]) or '0', redis.call('GET', KEYS[1]) or '0'}
`;

export const finalizeBookingScript = `
local currentBooking = redis.call('HGET', KEYS[3], ARGV[2])
if currentBooking and currentBooking ~= ARGV[1] then
  return {0, 'BOOKED'}
end
if not currentBooking then
  local currentHold = redis.call('GET', KEYS[1])
  if currentHold == ARGV[3] then
    redis.call('DEL', KEYS[1])
    redis.call('ZREM', KEYS[2], ARGV[2])
  elseif not currentHold then
    local pendingExpiry = redis.call('ZSCORE', KEYS[2], ARGV[2])
    if pendingExpiry then
      redis.call('ZREM', KEYS[2], ARGV[2])
    end
  end
  redis.call('HSET', KEYS[3], ARGV[2], ARGV[1])
end
return {1, 'BOOKED'}
`;
