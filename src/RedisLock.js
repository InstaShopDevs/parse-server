import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createClient } from 'redis';
import { logger } from './logger';

const ttl = 5 * 60 * 1000;

// Only the owner may extend or finish a lease. An expired owner must never overwrite
// another instance's lease or report that the new instance's work is complete.
const updateLease = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  if ARGV[2] == '' then return redis.call('DEL', KEYS[1]) end
  redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
  return 1
`;

export class RedisLock {
  constructor({ appId, databaseURI, collectionPrefix }) {
    const scope = createHash('sha256')
      .update(JSON.stringify([appId, databaseURI, collectionPrefix]))
      .digest('hex');
    this.key = `parse-server:${process.env.NODE_ENV || 'local'}:init-v9:${scope}`;
    this.client = createClient({
      url: process.env.REDIS_PARAMSTORE_URL,
      socket: { reconnectStrategy: false },
    });
    this.client.on('error', () => logger.error('Redis index initialization connection failed'));
  }

  async runOnce(initialize) {
    const owner = randomUUID();
    const update = value =>
      this.client.eval(updateLease, { keys: [this.key], arguments: [owner, value, String(ttl)] });
    try {
      await this.client.connect();
      // A held lease means initialization is in progress, not that it succeeded.
      const deadline = Date.now() + ttl;
      while (!(await this.client.set(this.key, owner, { NX: true, PX: ttl }))) {
        if ((await this.client.get(this.key)) === 'ready') {
          return;
        }
        if (Date.now() >= deadline) {
          throw new Error('Timed out waiting for Parse index initialization');
        }
        await delay(250);
      }

      const renew = setInterval(() => {
        update(owner).catch(() => logger.error('Could not renew Parse index initialization lease'));
      }, ttl / 3);
      try {
        await initialize();
        if (!(await update('ready'))) {
          throw new Error('Lost Parse index initialization lease');
        }
      } catch (error) {
        await update('').catch(() =>
          logger.error('Could not release Parse index initialization lease')
        );
        throw error;
      } finally {
        clearInterval(renew);
      }
    } finally {
      if (this.client.isOpen) {
        this.client.destroy();
      }
    }
  }
}
