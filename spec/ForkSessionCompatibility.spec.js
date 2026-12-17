const Parse = require('parse/node');
const { AppCache } = require('../lib/cache');
const { handleParseHeaders, handleParseErrors } = require('../lib/middlewares');
const { getAuthForSessionToken, touchSessionLastUsedAt } = require('../lib/Auth');
const Config = require('../lib/Config');

describe('Fork authentication compatibility', () => {
  const appId = 'rotation-test-app';
  let previousKey;
  let req;
  let res;
  let config;

  beforeEach(() => {
    previousKey = process.env.OLD_MASTER_KEY;
    process.env.OLD_MASTER_KEY = 'test-previous-key';
    config = {
      masterKey: 'test-current-key',
      masterKeyIps: ['127.0.0.1'],
      masterKeyIpsStore: new Map(),
      readOnlyMasterKeyIps: ['127.0.0.1'],
      readOnlyMasterKeyIpsStore: new Map(),
      loggerController: jasmine.createSpyObj('loggerController', ['error']),
    };
    AppCache.put(appId, config);
    req = {
      ip: '127.0.0.1',
      method: 'POST',
      originalUrl: '/parse/functions/test',
      url: '/functions/test',
      body: { _ApplicationId: appId, _MasterKey: process.env.OLD_MASTER_KEY },
      headers: {},
      get: key => req.headers[key.toLowerCase()],
    };
    res = jasmine.createSpyObj('res', ['status', 'end', 'json']);
  });

  afterEach(() => {
    AppCache.del(appId);
    if (previousKey === undefined) {
      delete process.env.OLD_MASTER_KEY;
    } else {
      process.env.OLD_MASTER_KEY = previousKey;
    }
  });

  it('accepts the configured previous key for body credentials without disclosing the current key', async () => {
    await handleParseHeaders(req, res, () => {});
    expect(req.auth.isMaster).toBeTrue();
    expect(req.body._MasterKey).toBeUndefined();
    expect(req.info.masterKey).not.toBe(config.masterKey);
  });

  it('stops recognizing the previous key when rotation is disabled', async () => {
    delete process.env.OLD_MASTER_KEY;
    await handleParseHeaders(req, res, () => {});
    expect(req.auth.isMaster).toBeFalse();
  });

  it('enforces the master IP policy during rotation', async () => {
    req.ip = '192.0.2.1';
    await expectAsync(handleParseHeaders(req, res, () => {})).toBeRejectedWithError('unauthorized');
  });

  it('does not upgrade a configured read-only key', async () => {
    config.readOnlyMasterKey = process.env.OLD_MASTER_KEY;
    await handleParseHeaders(req, res, () => {});
    expect(req.auth.isReadOnly).toBeTrue();
  });

  it('does not change Parse header authentication', async () => {
    req.headers['x-parse-application-id'] = appId;
    req.headers['x-parse-master-key'] = process.env.OLD_MASTER_KEY;
    req.body = {};
    await handleParseHeaders(req, res, () => {});
    expect(req.auth.isMaster).toBeFalse();
  });

  it('keeps session diagnostics free of credentials and query strings', () => {
    req.config = config;
    req.info = { sessionToken: 'test-token', installationId: 'test-installation' };
    req.originalUrl += '?q=test-query';
    const error = new Parse.Error(Parse.Error.INVALID_SESSION_TOKEN, 'Invalid session token');
    handleParseErrors(error, req, res, () => {});
    expect(config.loggerController.error).toHaveBeenCalledOnceWith(
      'Parse error: Invalid session token (POST)'
    );
  });

  it('keeps lastUsedAt writes disabled', async () => {
    const database = jasmine.createSpyObj('database', ['update']);
    await touchSessionLastUsedAt({ config: { database }, sessionToken: 'test-token' });
    expect(database.update).not.toHaveBeenCalled();
  });
});

describe('Fork session cache during a rolling upgrade', () => {
  let config;
  let cache;

  beforeEach(() => {
    config = Config.get('test');
    cache = config.cacheController.user;
  });

  // 8.2.3 wrote the user JSON under the same token without a session expiry.
  const legacyEntry = user => ({
    className: '_User',
    objectId: user.id,
    sessionToken: user.getSessionToken(),
    username: 'stale',
  });

  it('revalidates an 8.2.3 entry once and keeps expiry metadata out of the user', async () => {
    const user = await Parse.User.signUp('current', 'password');
    const sessionToken = user.getSessionToken();
    await cache.put(sessionToken, legacyEntry(user));

    const refreshed = await getAuthForSessionToken({ config, sessionToken });
    expect(refreshed.user.get('username')).toBe('current');
    const cached = await cache.get(sessionToken);
    expect(Date.parse(cached.expiresAt)).toBeGreaterThan(Date.now());

    const find = spyOn(config.database, 'find').and.callThrough();
    const hit = await getAuthForSessionToken({ config, sessionToken });
    expect(find).not.toHaveBeenCalled();
    expect(hit.user.id).toBe(user.id);
    expect(hit.user.getSessionToken()).toBe(sessionToken);
    expect(hit.user.has('expiresAt')).toBeFalse();
    expect((await cache.get(sessionToken)).expiresAt).toBe(cached.expiresAt);
  });

  it('checks the stored session expiry before accepting a legacy entry', async () => {
    const user = await Parse.User.signUp('expired', 'password');
    const sessionToken = user.getSessionToken();
    const session = await new Parse.Query(Parse.Session).first({ useMasterKey: true });
    await config.database.update(
      '_Session',
      { objectId: session.id },
      { expiresAt: { __type: 'Date', iso: new Date(0).toISOString() } }
    );
    await cache.put(sessionToken, legacyEntry(user));

    await expectAsync(getAuthForSessionToken({ config, sessionToken })).toBeRejectedWith(
      jasmine.objectContaining({ code: Parse.Error.INVALID_SESSION_TOKEN })
    );
  });

  it('rejects and evicts an expired v9 entry without a database read', async () => {
    const sessionToken = 'r:expired-cache-entry';
    await cache.put(sessionToken, {
      className: '_User',
      objectId: 'cachedUser',
      sessionToken,
      expiresAt: new Date(0).toISOString(),
    });
    const find = spyOn(config.database, 'find').and.callThrough();
    await expectAsync(getAuthForSessionToken({ config, sessionToken })).toBeRejectedWith(
      jasmine.objectContaining({ code: Parse.Error.INVALID_SESSION_TOKEN })
    );
    expect(find).not.toHaveBeenCalled();
    expect(await cache.get(sessionToken)).toBeNull();
  });

  it('evicts on logout and rejects stale legacy or malformed cache entries after revocation', async () => {
    const user = await Parse.User.signUp('revoked', 'password');
    const sessionToken = user.getSessionToken();
    const legacy = legacyEntry(user);
    await getAuthForSessionToken({ config, sessionToken });
    expect(await cache.get(sessionToken)).toBeTruthy();
    await Parse.User.logOut();
    expect(await cache.get(sessionToken)).toBeNull();

    for (const entry of [legacy, { ...legacy, expiresAt: 'invalid' }]) {
      await cache.put(sessionToken, entry);
      await expectAsync(getAuthForSessionToken({ config, sessionToken })).toBeRejectedWith(
        jasmine.objectContaining({ code: Parse.Error.INVALID_SESSION_TOKEN })
      );
    }
  });

  it('preserves cache hits without expiry when session expiration is disabled', async () => {
    config.expireInactiveSessions = false;
    const sessionToken = 'r:non-expiring-cache-entry';
    await cache.put(sessionToken, { className: '_User', objectId: 'cachedUser', sessionToken });
    const find = spyOn(config.database, 'find').and.callThrough();
    const auth = await getAuthForSessionToken({ config, sessionToken });
    expect(find).not.toHaveBeenCalled();
    expect(auth.user.id).toBe('cachedUser');
  });
});
