'use strict';
const request = require('../lib/request');

describe('Cloud pointer parameters', () => {
  const pointer = { __type: 'Pointer', className: 'Product', objectId: 'custom-id' };

  function post(path, body, master = false) {
    return request({
      method: 'POST',
      url: `${Parse.serverURL}/${path}`,
      headers: {
        'Content-Type': 'application/json',
        'X-Parse-Application-Id': Parse.applicationId,
        ...(master ? { 'X-Parse-Master-Key': Parse.masterKey } : { 'X-Parse-REST-API-Key': 'rest' }),
      },
      body,
    });
  }

  const invalidPointer = () =>
    jasmine.objectContaining({
      status: 400,
      data: {
        code: Parse.Error.INVALID_POINTER,
        error: 'Pointer className and objectId must be non-empty strings.',
      },
    });

  it('rejects malformed pointers in nested arrays before validation or execution', async () => {
    const handler = jasmine.createSpy('handler');
    const validator = jasmine.createSpy('validator');
    Parse.Cloud.define('checkPointers', handler, validator);
    for (const field of ['className', 'objectId']) {
      for (const value of [undefined, null, '', '  ', 42, false, ['value'], { private: 'value' }]) {
        const body = { filter: { items: [pointer, { ...pointer, [field]: value }] } };
        await expectAsync(post('functions/checkPointers', body)).toBeRejectedWith(invalidPointer());
      }
    }
    expect(validator).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it('rejects malformed job pointers before scheduling the job', async () => {
    const handler = jasmine.createSpy('job');
    Parse.Cloud.job('checkJobPointer', handler);
    const body = { product: { ...pointer, objectId: null } };
    await expectAsync(post('jobs/checkJobPointer', body, true)).toBeRejectedWith(invalidPointer());
    expect(handler).not.toHaveBeenCalled();
  });

  it('still decodes valid pointers and ignores extra fields', async () => {
    Parse.Cloud.define('readPointer', ({ params }) => {
      const product = params.products[0];
      return { pointer: product.toPointer(), hasExtra: product.has('extra') };
    });
    const body = { products: [{ ...pointer, extra: true }] };
    const response = await post('functions/readPointer', body);
    expect(response.data.result).toEqual({ pointer, hasExtra: false });
  });
});
