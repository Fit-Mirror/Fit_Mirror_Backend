import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { TypeBoxValidatorCompiler } from '@fastify/type-provider-typebox';
import errorHandler from '../dist/plugins/error-handler.js';
import routes from '../dist/modules/fitness/fitness.routes.js';

test('fitness routes require auth and use the verified account for saves, plans and training', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const request = new Request(url, options);
    const path = new URL(request.url);
    calls.push({ path, method: request.method, body: await request.json().catch(() => null), auth: request.headers.get('Authorization') });
    if (request.method !== 'GET') return new Response(null, { status: 204 });
    if (path.pathname.endsWith('/workouts')) return Response.json([{ id: 'first' }, { id: 'second' }]);
    return Response.json([]);
  });
  const app = Fastify();
  app.setValidatorCompiler(TypeBoxValidatorCompiler);
  app.decorate('config', { SUPABASE_URL: 'https://example.supabase.co', SUPABASE_ANON_KEY: 'test', NODE_ENV: 'test' });
  app.decorate('authenticate', async (request, reply) => {
    if (request.headers.authorization !== 'Bearer signed-session') return reply.code(401).send();
    request.user = { id: 'verified-owner' };
    request.accessToken = 'signed-session';
  });
  await app.register(errorHandler, { prettyRequestLogging: false });
  await app.register(routes);
  t.after(() => app.close());

  const auth = { authorization: 'Bearer signed-session' };
  assert.equal((await app.inject('/workouts')).statusCode, 401);
  assert.equal(calls.length, 0);
  const feed = await app.inject({ url: '/workouts?limit=1', headers: auth });
  assert.deepEqual(feed.json(), { workouts: [{ id: 'first' }], nextOffset: 1 });
  assert.equal(feed.headers['cache-control'], 'no-store');

  const id = 'fit-mirror-pushup';
  const save = await app.inject({ method: 'PUT', url: '/me/saved-workouts/' + id, headers: auth });
  assert.equal(save.statusCode, 204, save.body);
  assert.equal(calls.at(-1).body.user_id, 'verified-owner');
  assert.equal(calls.at(-1).path.searchParams.get('on_conflict'), 'user_id,workout_id');

  const plan = await app.inject({ method: 'PUT', url: '/me/plan/monday/' + id, headers: auth });
  assert.equal(plan.statusCode, 204, plan.body);
  assert.equal(calls.at(-1).body.user_id, 'verified-owner');
  assert.equal(calls.at(-1).body.day_key, 'monday');
  const invalid = await app.inject({ method: 'PUT', url: '/me/plan/2026-02-30/' + id, headers: auth });
  assert.equal(invalid.statusCode, 422);

  const session = await app.inject({
    method: 'PUT', url: '/me/training-sessions/push-up-today', headers: auth,
    payload: { workoutId: id, day: '2026-12-21', at: '2026-12-21T14:00:00.000Z', mode: 'camera', sets: 3 },
  });
  assert.equal(session.statusCode, 204, session.body);
  assert.equal(calls.at(-1).body.user_id, 'verified-owner');
  assert.equal(calls.at(-1).path.searchParams.get('on_conflict'), 'user_id,id');
  assert.ok(calls.every(call => call.auth === 'Bearer signed-session'));
});
