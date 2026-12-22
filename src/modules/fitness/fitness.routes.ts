import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { createClient } from '@supabase/supabase-js';
import Type from 'typebox';
import { AppError } from '../../common/errors/app-error.js';
import { ErrorCode } from '../../common/errors/error-codes.js';

const workoutFields = 'id,title,description,category,difficulty,target_muscle,duration_seconds,pass_threshold,video_url,thumbnail_url,creator_name,created_by,user_id,likes,saves,attempts_count,is_pro,is_verified_coach,created_date,exercise_label,allow_video_export';
const builtIn = {
  id: 'fit-mirror-pushup', title: 'Push-up practice', category: 'strength',
  creator_name: 'Fit Mirror', difficulty: 'beginner', tracker: 'push-up', demo: true,
  duration_seconds: 90, exercise_label: 'Push-ups', thumbnail_url: null,
  description: 'Complete three sets of ten floor push-ups. Set your phone low and side-on for form feedback.',
};
const workoutId = Type.String({ pattern: '^(fit-mirror-pushup|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$' });
const dayKey = Type.String({ pattern: '^(sunday|monday|tuesday|wednesday|thursday|friday|saturday|[0-9]{4}-[0-9]{2}-[0-9]{2})$' });
const identifier = Type.String({ pattern: '^[a-zA-Z0-9_-]{1,120}$' });
const pagination = Type.Object({
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 100000 })),
});

function unwrap<T>(result: { data: T; error: unknown }): T {
  if (result.error) throw new AppError({ code: ErrorCode.DATABASE_ERROR, statusCode: 502, message: 'Workout data is unavailable.', cause: result.error });
  return result.data;
}

function missingWorkout(): never {
  throw new AppError({ code: ErrorCode.NOT_FOUND, statusCode: 404, message: 'Workout not found.' });
}

const fitnessRoutes: FastifyPluginAsyncTypebox = async app => {
  const preHandler = app.authenticate;
  const client = (accessToken: string) => createClient(app.config.SUPABASE_URL, app.config.SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
  });
  async function findWorkout(db: ReturnType<typeof client>, id: string) {
    if (id === builtIn.id) return builtIn;
    return unwrap(await db.from('workouts').select(workoutFields).eq('id', id).maybeSingle()) ?? missingWorkout();
  }

  app.addHook('onRequest', async (_request, reply) => { reply.header('Cache-Control', 'no-store'); });

  app.get('/workouts', { preHandler, schema: { tags: ['Workouts'], querystring: pagination } }, async request => {
    const { limit = 50, offset = 0 } = request.query;
    const workouts = unwrap(await client(request.accessToken!).from('workouts').select(workoutFields)
      .order('created_date', { ascending: false }).order('id').range(offset, offset + limit));
    const items = workouts ?? [];
    return { workouts: items.slice(0, limit), nextOffset: items.length > limit ? offset + limit : null };
  });

  app.get('/workouts/:workoutId', { preHandler, schema: { tags: ['Workouts'], params: Type.Object({ workoutId }) } }, async request => {
    return { workout: await findWorkout(client(request.accessToken!), request.params.workoutId) };
  });

  app.get('/me/saved-workouts', { preHandler, schema: { tags: ['Workouts'], querystring: pagination } }, async request => {
    const { limit = 100, offset = 0 } = request.query;
    const rows = unwrap(await client(request.accessToken!).from('saved_workouts')
      .select('id,workout_id,workout_title,workout_category,thumbnail_url,suggested_sets,suggested_reps,created_date')
      .eq('user_id', request.user!.id).order('created_date', { ascending: false }).order('id').range(offset, offset + limit));
    const items = rows ?? [];
    return { saves: items.slice(0, limit), nextOffset: items.length > limit ? offset + limit : null };
  });

  const savedParams = { tags: ['Workouts'], params: Type.Object({ workoutId }) };
  app.put('/me/saved-workouts/:workoutId', { preHandler, schema: savedParams }, async (request, reply) => {
    const db = client(request.accessToken!);
    const workout = await findWorkout(db, request.params.workoutId);
    unwrap(await db.from('saved_workouts').upsert({
      user_id: request.user!.id, workout_id: workout.id, workout_title: workout.title,
      workout_category: workout.category, thumbnail_url: workout.thumbnail_url,
    }, { onConflict: 'user_id,workout_id', ignoreDuplicates: true }));
    return reply.code(204).send();
  });
  app.delete('/me/saved-workouts/:workoutId', { preHandler, schema: savedParams }, async (request, reply) => {
    unwrap(await client(request.accessToken!).from('saved_workouts').delete()
      .eq('user_id', request.user!.id).eq('workout_id', request.params.workoutId));
    return reply.code(204).send();
  });

  app.get('/me/plan', { preHandler, schema: { tags: ['Training'] } }, async request => {
    const db = client(request.accessToken!);
    const rows = [];
    for (let offset = 0; ; offset += 500) {
      const page = unwrap(await db.from('workout_plan_entries').select('day_key,workout').eq('user_id', request.user!.id)
        .order('day_key').order('workout_id').range(offset, offset + 499)) ?? [];
      rows.push(...page);
      if (page.length < 500) break;
    }
    return { entries: rows };
  });

  const planParams = { tags: ['Training'], params: Type.Object({ day: dayKey, workoutId }) };
  app.put('/me/plan/:day/:workoutId', { preHandler, schema: planParams }, async (request, reply) => {
    const { day, workoutId: id } = request.params;
    if (day[4] === '-') {
      const utc = new Date(day + 'T00:00:00Z');
      if (!Number.isFinite(utc.getTime()) || utc.toISOString().slice(0, 10) !== day) {
        throw new AppError({ code: ErrorCode.VALIDATION_ERROR, statusCode: 422, message: 'Choose a valid calendar date.' });
      }
    }
    const db = client(request.accessToken!);
    const workout = await findWorkout(db, id);
    unwrap(await db.from('workout_plan_entries').upsert({
      user_id: request.user!.id, day_key: day, workout_id: id, workout,
    }, { onConflict: 'user_id,day_key,workout_id', ignoreDuplicates: true }));
    return reply.code(204).send();
  });
  app.delete('/me/plan/:day/:workoutId', { preHandler, schema: planParams }, async (request, reply) => {
    unwrap(await client(request.accessToken!).from('workout_plan_entries').delete()
      .eq('user_id', request.user!.id).eq('day_key', request.params.day).eq('workout_id', request.params.workoutId));
    return reply.code(204).send();
  });

  app.get('/me/training-sessions', { preHandler, schema: { tags: ['Training'] } }, async request => {
    const db = client(request.accessToken!);
    const owner = request.user!.id;
    const sessions = [];
    for (let offset = 0; ; offset += 500) {
      const page = unwrap(await db.from('training_sessions')
        .select('id,workout_id,title,day,recorded_at,mode,sets').eq('user_id', owner)
        .order('recorded_at', { ascending: false }).order('id').range(offset, offset + 499)) ?? [];
      sessions.push(...page.map(s => ({ id: s.id, workoutId: s.workout_id, title: s.title, day: s.day, at: s.recorded_at, mode: s.mode, sets: s.sets, passed: true })));
      if (page.length < 500) break;
    }
    const records = unwrap(await db.from('attempts').select('id,workout_id,workout_title,created_date,passed,similarity_score')
      .eq('user_id', owner).order('created_date', { ascending: false }).order('id').limit(100)) ?? [];
    return { sessions, attempts: records.map(a => ({
      id: a.id, workoutId: a.workout_id, title: a.workout_title, at: a.created_date,
      passed: a.passed, score: a.similarity_score, source: 'scored',
    })) };
  });

  app.put('/me/training-sessions/:id', {
    preHandler, schema: { tags: ['Training'], params: Type.Object({ id: identifier }), body: Type.Object({
      workoutId, day: Type.String({ pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' }),
      at: Type.String({ maxLength: 40 }), mode: Type.Union([Type.Literal('camera'), Type.Literal('manual')]),
      sets: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
    }, { additionalProperties: false }) },
  }, async (request, reply) => {
    const { at, day, mode, sets, workoutId: id } = request.body;
    const recorded = new Date(at);
    const utcDay = new Date(day + 'T00:00:00Z');
    if (!Number.isFinite(recorded.getTime()) || !Number.isFinite(utcDay.getTime())
      || utcDay.toISOString().slice(0, 10) !== day || recorded.getTime() > Date.now() + 300_000
      || Math.abs(recorded.getTime() - utcDay.getTime()) > 172_800_000) {
      throw new AppError({ code: ErrorCode.VALIDATION_ERROR, statusCode: 422, message: 'Training date is invalid.' });
    }
    const db = client(request.accessToken!);
    const workout = await findWorkout(db, id);
    unwrap(await db.from('training_sessions').upsert({
      user_id: request.user!.id, id: request.params.id, workout_id: id, title: workout.title,
      day, recorded_at: recorded.toISOString(), mode, sets: sets ?? null,
    }, { onConflict: 'user_id,id', ignoreDuplicates: true }));
    return reply.code(204).send();
  });
};

export default fitnessRoutes;
