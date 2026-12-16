const Parse = require('parse/node');
const { AppCache } = require('../lib/cache');
const { handleParseHeaders, handleParseErrors } = require('../lib/middlewares');
const { touchSessionLastUsedAt } = require('../lib/Auth');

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
