// Contract test of `Storage.jobTargets` (src/server/jobTargetStore.ts), run against both
// implementations: LocalStorage by e2e-jobs.mjs and PostgresStorage by e2e-postgres.mjs. Both build this
// file with Vite and call `jobTargetsContract` on a storage of their own, with two users that exist (in
// Postgres, rows of `users`) and have no job yet. Synthetic data only.

import assert from 'node:assert/strict';
import { MAX_JOB_TARGETS, validateJobTarget, type JobTarget } from '../../shared/jobTargets';
import { JOB_ID_RE } from '../jobTargetStore';
import type { Storage } from '../storage';

export { LocalStorage } from '../storage';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function sampleJob(title = 'Backend Developer', over: Record<string, unknown> = {}) {
  return validateJobTarget({
    title,
    company: 'Example Corp',
    companyMode: 'fictional',
    markdown: `# ${title}\n\n## Requirements\n- Node.js\n- PostgreSQL\n\n## Benefits\n- Remote work`,
    requirements: [
      { id: 'req-1', text: 'Node.js', kind: 'must' },
      { id: 'req-2', text: 'PostgreSQL', kind: 'must' },
    ],
    matchNotes: [],
    ...over,
  });
}

export interface JobTargetsContractOpts {
  userA: string;
  userB: string;
  /** Writes a record the validation does not accept for `userId` (raw, bypassing the store). */
  writeUnreadable?: (userId: string) => Promise<void>;
}

export async function jobTargetsContract(storage: Storage, o: JobTargetsContractOpts): Promise<void> {
  const jobs = storage.jobTargets;
  const { userA: A, userB: B } = o;
  assert.deepEqual(await jobs.list(A), [], 'user A starts with no job');
  assert.deepEqual(await jobs.list(B), [], 'user B starts with no job');

  // create → get → list
  const created = await jobs.create(A, sampleJob());
  assert.match(created.id, JOB_ID_RE);
  assert.equal(created.userId, A);
  assert.equal(created.title, 'Backend Developer');
  assert.equal(created.companyMode, 'fictional');
  assert.equal(created.archived, false);
  assert.deepEqual(created.matchNotes, []);
  assert.equal(created.createdAt, created.updatedAt);
  assert.ok(!Number.isNaN(Date.parse(created.createdAt)));
  assert.deepEqual(await jobs.get(A, created.id), created);
  assert.deepEqual(await jobs.list(A), [created]);

  // Owner-scoped: B sees nothing and changes nothing.
  assert.equal(await jobs.get(B, created.id), null);
  assert.deepEqual(await jobs.list(B), []);
  assert.equal(await jobs.save(B, created.id, sampleJob('Hijacked')), null);
  assert.equal(await jobs.saveMatch(B, created.id, [], []), null);
  assert.equal(await jobs.remove(B, created.id), false);
  assert.deepEqual(await jobs.get(A, created.id), created);

  // Invalid ids are "not found"; an invalid user id is refused.
  for (const id of ['', 'nope', '../x', created.id.toUpperCase(), `${created.id}x`]) {
    assert.equal(await jobs.get(A, id), null, id);
    assert.equal(await jobs.save(A, id, sampleJob()), null, id);
    assert.equal(await jobs.saveMatch(A, id, [], []), null, id);
    assert.equal(await jobs.remove(A, id), false, id);
  }
  await assert.rejects(jobs.list('../etc'), /Usuário inválido/);

  // save replaces the editable fields.
  await sleep(5);
  const edited = sampleJob('Senior Backend Developer', {
    company: 'Other Example',
    companyMode: 'real',
    archived: true,
    requirements: [{ id: 'req-1', text: 'Node.js 5+ years', kind: 'must' }],
    matchNotes: [{ requirementId: 'req-1', evidence: 'Built invented APIs.', storyIds: ['story-1'] }],
  });
  const saved = await jobs.save(A, created.id, edited);
  assert.ok(saved);
  assert.equal(saved.id, created.id);
  assert.equal(saved.createdAt, created.createdAt);
  assert.ok(saved.updatedAt > created.updatedAt, 'updatedAt moves forward');
  assert.deepEqual({ ...saved, id: '', userId: '', createdAt: '', updatedAt: '' }, { ...edited, id: '', userId: '', createdAt: '', updatedAt: '' });
  assert.deepEqual(await jobs.get(A, created.id), saved);

  // saveMatch writes only requirements and notes.
  await sleep(5);
  const reqs = [
    { id: 'req-1', text: 'Node.js', kind: 'must' as const },
    { id: 'req-2', text: 'Kafka', kind: 'nice' as const },
  ];
  const notes = [{ requirementId: 'req-2', evidence: '', gap: 'Never used Kafka.', storyIds: [] }];
  const matched = await jobs.saveMatch(A, created.id, reqs, notes);
  assert.ok(matched);
  assert.deepEqual(matched.requirements, reqs);
  assert.deepEqual(matched.matchNotes, notes);
  assert.equal(matched.title, 'Senior Backend Developer');
  assert.equal(matched.markdown, edited.markdown);
  assert.equal(matched.archived, true);
  assert.ok(matched.updatedAt > saved.updatedAt);

  // Newest first; B's own job does not show for A.
  await sleep(5);
  const second = await jobs.create(A, sampleJob('Frontend Developer'));
  const ofB = await jobs.create(B, sampleJob('Data Engineer'));
  assert.deepEqual((await jobs.list(A)).map((j) => j.id), [second.id, created.id]);
  assert.deepEqual((await jobs.list(B)).map((j) => j.id), [ofB.id]);

  // The limit per user (B is not affected).
  const all: JobTarget[] = [];
  const have = (await jobs.list(A)).length;
  for (let i = have; i < MAX_JOB_TARGETS; i++) all.push(await jobs.create(A, sampleJob(`Job ${i + 1}`)));
  assert.equal((await jobs.list(A)).length, MAX_JOB_TARGETS);
  await assert.rejects(jobs.create(A, sampleJob('One too many')), (e: Error) => e.name === 'JobLimitError' && /Você já tem 20 vagas/.test(e.message));
  assert.ok(await jobs.create(B, sampleJob('Still fine')));

  // remove
  assert.equal(await jobs.remove(A, created.id), true);
  assert.equal(await jobs.remove(A, created.id), false);
  assert.equal(await jobs.get(A, created.id), null);
  assert.equal((await jobs.list(A)).length, MAX_JOB_TARGETS - 1);
  // A free slot again.
  assert.ok(await jobs.create(A, sampleJob('Fits again')));
  for (const j of await jobs.list(A)) assert.equal(await jobs.remove(A, j.id), true);
  for (const j of await jobs.list(B)) assert.equal(await jobs.remove(B, j.id), true);
  assert.deepEqual(await jobs.list(A), []);
  assert.deepEqual(await jobs.list(B), []);

  // A record that does not pass the validation reads as absent and does not break the list (it still
  // counts toward the limit in Postgres, which cannot validate it). Cleaned by the caller.
  if (o.writeUnreadable) {
    const kept = await jobs.create(A, sampleJob('Kept'));
    await o.writeUnreadable(A);
    assert.deepEqual((await jobs.list(A)).map((j) => j.id), [kept.id]);
    assert.ok(await jobs.saveMatch(A, kept.id, [], []), 'the readable one still changes');
    assert.deepEqual((await jobs.list(A)).map((j) => j.id), [kept.id]);
    assert.equal(await jobs.remove(A, kept.id), true);
  }
}
