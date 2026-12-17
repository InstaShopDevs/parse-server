import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createClient } from 'redis';
import { logger } from './logger';

const ttl = 5 * 60 * 1000;

// Acquire through the same Lua permission required to finish. A denied EVAL must
// never leave a lease behind. Repeating an operation after a lost reply is safe.
const lease = `
  local value = redis.call('GET', KEYS[1])
  local owner, action = ARGV[1], ARGV[2]
  if action == 'acquire' then
    if value == 'ready' then return 'ready' end
    if value and value ~= owner then return 'wait' end
  elseif action == 'finish' and value == 'ready' and ARGV[4] == 'retry' then
    return 'ready'
  elseif value ~= owner then
    return 'lost'
  end
  if action == 'release' then
    redis.call('DEL', KEYS[1])
    return 'released'
  end
  local nextValue = action == 'finish' and 'ready' or owner
  redis.call('SET', KEYS[1], nextValue, 'PX', ARGV[3])
  return nextValue == 'ready' and 'ready' or 'owner'
`;

export class RedisLock {
  constructor({ appId, databaseURI, collectionPrefix }) {
    const scope = createHash('sha256')
      .update(JSON.stringify([appId, databaseURI, collectionPrefix]))
      .digest('hex');
    this.key = `parse-server:${process.env.NODE_ENV || 'local'}:init-v9:${scope}`;
    this.client = createClient({
      url: process.env.REDIS_PARAMSTORE_URL,
      socket: { connectTimeout: 4000, reconnectStrategy: false },
      disableOfflineQueue: true,
    });
    this.client.on('error', () => logger.error('Redis index initialization connection failed'));
  }

  close() {
    if (this.client.isOpen) {
      this.client.destroy();
    }
  }

  // Retry only Redis coordination, never the schema work. A TCP connection
  // timeout alone does not cover the Redis handshake or a stalled reply.
  async transition(owner, action) {
    for (let attempt = 0; ; attempt++) {
      let timer;
      try {
        const deadline = new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error('Redis index initialization command timed out'));
            this.close();
          }, 5000);
        });
        if (!this.client.isOpen) {
          await Promise.race([this.client.connect(), deadline]);
        }
        const command = this.client.eval(lease, {
          keys: [this.key],
          arguments: [owner, action, String(ttl), attempt ? 'retry' : 'first'],
        });
        return await Promise.race([command, deadline]);
      } catch (error) {
        const transient =
          !this.client.isReady || /^(READONLY|LOADING|TRYAGAIN|MASTERDOWN)\b/.test(error.message);
        if (!transient || attempt >= 2) {
          throw error;
        }
        this.close();
      } finally {
        clearTimeout(timer);
      }
      await delay(250 * (attempt + 1));
    }
  }

  async runOnce(initialize) {
    const owner = randomUUID();
    try {
      const deadline = Date.now() + ttl;
      for (;;) {
        const state = await this.transition(owner, 'acquire');
        if (state === 'ready') {
          return;
        }
        if (state === 'owner') {
          break;
        }
        if (Date.now() >= deadline) {
          throw new Error('Timed out waiting for Parse index initialization');
        }
        await delay(250);
      }

      let renewal;
      const timer = setInterval(() => {
        renewal = this.transition(owner, 'renew')
          .then(state => {
            if (state !== 'owner') {
              clearInterval(timer);
              logger.error('Lost Parse index initialization lease');
            }
          })
          .catch(() => logger.error('Could not renew Parse index initialization lease'));
      }, ttl / 3);
      try {
        try {
          await initialize();
        } finally {
          clearInterval(timer);
          await renewal;
        }
        if ((await this.transition(owner, 'finish')) !== 'ready') {
          throw new Error('Lost Parse index initialization lease');
        }
      } catch (error) {
        await this.transition(owner, 'release').catch(() =>
          logger.error('Could not release Parse index initialization lease')
        );
        throw error;
      }
    } finally {
      this.close();
    }
  }
}
