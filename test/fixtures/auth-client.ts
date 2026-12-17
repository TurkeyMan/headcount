import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { ServeAuth, type CompanyGrant } from '../../src/serve-auth.ts';

export async function seedFixtureLogin(path: string, grants: CompanyGrant[], serverAdmin = true) {
  const auth = new ServeAuth(path);
  const login = 'fixture', password = randomBytes(20).toString('hex');
  try {
    const user = await auth.createUser({ username: login, display_name: 'Fixture', password }, serverAdmin ? grants : undefined);
    if (!serverAdmin) for (const grant of grants) auth.setGrant(user, grant.company_id, grant.staff_id);
  }
  finally { auth.close(); }
  return { login, password };
}

export async function fixtureSession(url: string, credentials: { login: string; password: string }) {
  const body = JSON.stringify(credentials);
  return new Promise<string>((ok, fail) => {
    const req = request(url + '/api/auth/login', { method: 'POST', agent: false,
      headers: { origin: url, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, res => {
      const cookie = res.headers['set-cookie']?.[0]?.split(';')[0];
      res.on('error', fail);
      res.on('end', () => {
        try {
          assert.equal(res.statusCode, 200, 'fixture login should succeed');
          assert.match(cookie ?? '', /^headcount_session=/);
          ok(cookie!);
        } catch (error) { fail(error); }
      });
      res.resume();
    });
    req.on('error', fail);
    req.setTimeout(5000, () => req.destroy(new Error('Fixture login timed out')));
    req.end(body);
  });
}
