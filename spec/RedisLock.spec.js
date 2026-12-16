const { RedisLock } = require('../lib/RedisLock');
const DatabaseController = require('../lib/Controllers/DatabaseController');

describe('Index initialization', () => {
  const options = { appId: 'test', databaseURI: 'mongodb://localhost/test' };
  let lock;
  let init;

  beforeEach(() => {
    lock = new RedisLock(options);
    lock.client = jasmine.createSpyObj('redis', ['connect', 'set', 'get', 'eval', 'destroy']);
    lock.client.isOpen = true;
    lock.client.set.and.resolveTo('OK');
    lock.client.eval.and.resolveTo(1);
    init = jasmine.createSpy('initialize').and.resolveTo();
  });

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
    init.and.callFake(() => expect(lock.client.eval).not.toHaveBeenCalled());
    await lock.runOnce(init);
    expect(init).toHaveBeenCalledTimes(1);
    const [, owner] = lock.client.set.calls.first().args;
    expect(lock.client.eval.calls.first().args[1].arguments).toEqual([owner, 'ready', '300000']);
    expect(lock.client.destroy).toHaveBeenCalledTimes(1);
  });

  it('waits for the other initializer to succeed before skipping work', async () => {
    lock.client.set.and.resolveTo(null);
    lock.client.get.and.returnValues('other-owner', 'ready');
    await lock.runOnce(init);
    expect(lock.client.get).toHaveBeenCalledTimes(2);
    expect(init).not.toHaveBeenCalled();
    expect(lock.client.eval).not.toHaveBeenCalled();
  });

  it('releases the lease on failure and propagates the initialization error', async () => {
    init.and.rejectWith(new Error('index creation failed'));
    await expectAsync(lock.runOnce(init)).toBeRejectedWithError('index creation failed');
    const [, owner] = lock.client.set.calls.first().args;
    expect(lock.client.eval.calls.first().args[1].arguments).toEqual([owner, '', '300000']);
    expect(lock.client.destroy).toHaveBeenCalledTimes(1);
  });

  it('cannot report readiness after losing the lease', async () => {
    lock.client.eval.and.resolveTo(0);
    await expectAsync(lock.runOnce(init)).toBeRejectedWithError(
      'Lost Parse index initialization lease'
    );
  });
});
