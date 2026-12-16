'use strict';

describe('Cloud request roles', () => {
  it('exposes stored role names to function and beforeFind validators before their handlers', async () => {
    const user = await Parse.User.signUp('reader', 'password');
    const role = new Parse.Role('Reader', new Parse.ACL());
    role.getUsers().add(user);
    await role.save(null, { useMasterKey: true });
    const calls = [];
    Parse.Cloud.define(
      'readRoles',
      request => {
        calls.push(['function', request.roles]);
        return request.roles;
      },
      request => {
        calls.push(['function validator', request.roles]);
      }
    );
    Parse.Cloud.beforeFind(
      'TestObject',
      request => {
        calls.push(['beforeFind', request.roles]);
      },
      request => {
        calls.push(['beforeFind validator', request.roles]);
      }
    );

    const roles = ['role:Reader'];
    expect(await Parse.Cloud.run('readRoles', { roles: ['role:Other'] })).toEqual(roles);
    await new Parse.Query('TestObject').find();
    expect(calls).toEqual([
      ['function validator', roles],
      ['function', roles],
      ['beforeFind validator', roles],
      ['beforeFind', roles],
    ]);
  });

  it('does not trust role names passed as params by an anonymous caller', async () => {
    Parse.Cloud.define('publicRoles', request => request.roles);
    Parse.Cloud.define('restricted', () => 'ok', {
      requireAnyUserRoles: ['Reader'],
      logLevel: 'silent',
    });
    const params = { roles: ['role:Reader'] };
    expect(await Parse.Cloud.run('publicRoles', params)).toEqual([]);
    await expectAsync(Parse.Cloud.run('restricted', params)).toBeRejectedWith(
      jasmine.objectContaining({ code: Parse.Error.VALIDATION_ERROR })
    );
  });
});
