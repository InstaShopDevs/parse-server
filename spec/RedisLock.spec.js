const { RedisLock } = require('../lib/RedisLock');
const DatabaseController = require('../lib/Controllers/DatabaseController');

describe('Index initialization', () => {
  const options = { appId: 'test', databaseURI: 'mongodb://localhost/test' };
  let lock;
  let init;
  let client;

  beforeEach(() => {
    lock = new RedisLock(options);
    client = jasmine.createSpyObj('redis', ['connect', 'eval', 'destroy']);
    lock.client = client;
    client.connect.and.callFake(async () => {
      client.isReady = client.isOpen = true;
    });
    client.destroy.and.callFake(() => {
      client.isReady = client.isOpen = false;
    });
    client.eval.and.resolveTo('owner');
    init = jasmine.createSpy('initialize').and.resolveTo();
  });

  function operations() {
    return client.eval.calls.allArgs().map(([, options]) => options.arguments[1]);
  }

  it('initializes without Redis unless the option is enabled', async () => {
    const db = new DatabaseController({}, options);
    spyOn(db, 'initializeSchemaAndIndexes').and.callFake(init);
    const run = spyOn(RedisLock.prototype, 'runOnce').and.resolveTo();
    await db.performInitialization();
    expect(init).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
    db.options = { ...options, ensureIndexOnce: true };
    await db.performInitialization();
    expect(run).toHaveBeenCalledTimes(1);
    expect(init).toHaveBeenCalledTimes(1);
  });

  it('scopes the key to one app and database without disclosing the URI', () => {
    expect(lock.key).toBe(new RedisLock(options).key);
    expect(lock.key).not.toBe(new RedisLock({ ...options, appId: 'other' }).key);
    expect(lock.key).not.toBe(new RedisLock({ ...options, databaseURI: 'other' }).key);
    expect(lock.key).not.toContain(options.databaseURI);
  });

  it('publishes readiness only after initialization and closes the client', async () => {
    init.and.callFake(() => expect(operations()).toEqual(['acquire']));
    client.eval.and.returnValues('owner', 'ready');
    await lock.runOnce(init);
    expect(init).toHaveBeenCalledTimes(1);
    expect(operations()).toEqual(['acquire', 'finish']);
    const owner = client.eval.calls.first().args[1].arguments[0];
    expect(client.eval.calls.mostRecent().args[1].arguments).toEqual([
      owner,
      'finish',
      '300000',
      'first',
    ]);
    expect(client.destroy).toHaveBeenCalledTimes(1);
  });

  it('waits for the other initializer to succeed before skipping work', async () => {
    client.eval.and.returnValues('wait', 'ready');
    await lock.runOnce(init);
    expect(operations()).toEqual(['acquire', 'acquire']);
    expect(init).not.toHaveBeenCalled();
  });

  it('fails before database work when Redis refuses Lua execution', async () => {
    client.eval.and.rejectWith(new Error('NOPERM'));
    await expectAsync(lock.runOnce(init)).toBeRejectedWithError('NOPERM');
    expect(init).not.toHaveBeenCalled();
    expect(operations()).toEqual(['acquire']);
    expect(client.destroy).toHaveBeenCalledTimes(1);
  });

  it('releases the lease on failure and propagates the initialization error', async () => {
    init.and.rejectWith(new Error('index creation failed'));
    await expectAsync(lock.runOnce(init)).toBeRejectedWithError('index creation failed');
    expect(operations()).toEqual(['acquire', 'release']);
    expect(client.destroy).toHaveBeenCalledTimes(1);
  });

  it('cannot report readiness after losing the lease', async () => {
    client.eval.and.returnValues('owner', 'lost', 'lost');
    await expectAsync(lock.runOnce(init)).toBeRejectedWithError(
      'Lost Parse index initialization lease'
    );
    expect(operations()).toEqual(['acquire', 'finish', 'release']);
  });

  it('reconnects after initialization without repeating database work', async () => {
    init.and.callFake(() => client.destroy());
    client.eval.and.returnValues('owner', 'ready');
    await lock.runOnce(init);
    expect(client.connect).toHaveBeenCalledTimes(2);
    expect(init).toHaveBeenCalledTimes(1);
    expect(operations()).toEqual(['acquire', 'finish']);
  });

  it('uses the same owner after lost replies during acquisition and completion', async () => {
    let calls = 0;
    client.eval.and.callFake(async () => {
      calls++;
      if (calls === 1 || calls === 3) {
        client.destroy();
        throw new Error('Socket closed');
      }
      return calls === 2 ? 'owner' : 'ready';
    });
    await lock.runOnce(init);
    expect(operations()).toEqual(['acquire', 'acquire', 'finish', 'finish']);
    const owners = client.eval.calls.allArgs().map(([, options]) => options.arguments[0]);
    expect(new Set(owners).size).toBe(1);
    expect(init).toHaveBeenCalledTimes(1);
  });

  it('bounds connection retries and never initializes without a lease', async () => {
    client.connect.and.rejectWith(new Error('Unreachable'));
    await expectAsync(lock.runOnce(init)).toBeRejectedWithError('Unreachable');
    expect(client.connect).toHaveBeenCalledTimes(3);
    expect(init).not.toHaveBeenCalled();
  });

  it('can recover when Redis accepts a connection but never completes the handshake', async () => {
    let attempts = 0;
    client.connect.and.callFake(() => {
      client.isOpen = true;
      if (++attempts === 1) {
        return new Promise(() => {});
      }
      client.isReady = true;
      return Promise.resolve();
    });
    client.eval.and.returnValues('owner', 'ready');
    jasmine.clock().install();
    try {
      const done = lock.runOnce(init);
      jasmine.clock().tick(5001);
      await Promise.resolve();
      await Promise.resolve();
      expect(client.destroy).toHaveBeenCalledTimes(1);
      expect(init).not.toHaveBeenCalled();
      await done;
      expect(attempts).toBe(2);
      expect(init).toHaveBeenCalledTimes(1);
    } finally {
      jasmine.clock().uninstall();
    }
  });
});
