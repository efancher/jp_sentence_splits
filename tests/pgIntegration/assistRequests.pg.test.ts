import { describe, expect, it } from 'vitest';

import { PG_TESTS_ENABLED, pgClientFor, resetDatabase, scalar, sql, USER_A, USER_B } from './harness';

type Fluent = { from: (t: string) => any };

describe.skipIf(!PG_TESTS_ENABLED)('assist_requests queue', () => {
  const row = (id: string, dedupeKey = id) => ({
    id,
    kind: 'production_prep',
    payload: { sentences: [] },
    dedupe_key: dedupeKey,
  });

  it('lets an owner queue, read and delete their own rows and hides them from everyone else', async () => {
    resetDatabase();
    const a = pgClientFor(USER_A).client as Fluent;
    const b = pgClientFor(USER_B).client as Fluent;

    expect((await a.from('assist_requests').insert(row('r1'))).error).toBeNull();
    expect((await a.from('assist_requests').select('id, status, owner_id')).data).toEqual([
      { id: 'r1', status: 'pending', owner_id: USER_A },
    ]);
    expect((await b.from('assist_requests').select('id')).data).toEqual([]);
    expect((await b.from('assist_requests').insert({ ...row('forged'), owner_id: USER_A })).error).not.toBeNull();
    await b.from('assist_requests').delete().eq('id', 'r1');
    expect(scalar(`select count(*) from public.assist_requests where id = 'r1'`)).toBe('1');
    expect((await a.from('assist_requests').delete().eq('id', 'r1')).error).toBeNull();
    expect(scalar(`select count(*) from public.assist_requests`)).toBe('0');
  });

  it('never lets the client write a status, reply or attempts (only the box does)', async () => {
    resetDatabase();
    const a = pgClientFor(USER_A).client as Fluent;
    expect((await a.from('assist_requests').insert({ ...row('done'), status: 'done', reply: { x: 1 } })).error).not.toBeNull();
    expect((await a.from('assist_requests').insert(row('ok'))).error).toBeNull();
    await a.from('assist_requests').update({ status: 'done', reply: { forged: true } }).eq('id', 'ok');
    expect(scalar(`select status from public.assist_requests where id = 'ok'`)).toBe('pending');
  });

  it('collapses a duplicate open request but allows asking again after a failure', async () => {
    resetDatabase();
    const a = pgClientFor(USER_A).client as Fluent;
    expect((await a.from('assist_requests').insert(row('r1', 'prep:b:s:2'))).error).toBeNull();
    expect((await a.from('assist_requests').insert(row('r2', 'prep:b:s:2'))).error).not.toBeNull();
    sql(`update public.assist_requests set status = 'failed' where id = 'r1'`);
    expect((await a.from('assist_requests').insert(row('r3', 'prep:b:s:2'))).error).toBeNull();
  });

  it('claims each pending row once, reclaims stale claims, and stops after 3 attempts', () => {
    resetDatabase();
    for (const id of ['r1', 'r2', 'r3']) {
      sql(`insert into public.assist_requests (id, owner_id, kind, payload, dedupe_key)
           values ('${id}', '${USER_A}', 'production_prep', '{}', '${id}')`);
    }
    const first = sql(`select id from public.claim_assist_requests(2, interval '10 minutes') order by id`);
    expect(first).toHaveLength(2);
    const second = sql(`select id from public.claim_assist_requests(5, interval '10 minutes')`);
    expect(second).toHaveLength(1);
    expect([...first, ...second].sort()).toEqual(['r1', 'r2', 'r3']);
    expect(sql(`select id from public.claim_assist_requests(5, interval '10 minutes')`)).toEqual([]);

    sql(`update public.assist_requests set claimed_at = now() - interval '1 hour' where id = 'r1'`);
    expect(sql(`select id from public.claim_assist_requests(5, interval '10 minutes')`)).toEqual(['r1']);
    sql(`update public.assist_requests set claimed_at = now() - interval '1 hour', attempts = 3 where id = 'r1'`);
    expect(sql(`select id from public.claim_assist_requests(5, interval '10 minutes')`)).toEqual([]);
  });

  it('does not let a signed-in user call the claim function', () => {
    const fn = `public.claim_assist_requests(integer, interval)`;
    expect(scalar(`select has_function_privilege('authenticated', '${fn}', 'execute')`)).toBe('f');
    expect(scalar(`select has_function_privilege('anon', '${fn}', 'execute')`)).toBe('f');
  });
});
