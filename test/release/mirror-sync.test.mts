import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Mirror, type MirrorApi, syncMirrors } from '../../tools/release/mirror-sync.mts';

const START = Date.parse('2026-12-14T19:00:00Z');
const at = (seconds: number) => new Date(START + seconds * 1000).toISOString();
const GITHUB = 'https://*****:*****@github.com/blackducksoftware/blackduck-signal-plugins';

/**
 * GitLab's push mirrors as the API shows them, on a fake clock. A sync request starts a run unless one finished less
 * than `minGap` seconds ago (GitLab then ignores it); a run takes `runFor` seconds and ends with `error` or succeeds.
 */
function fakeGitlab(opts: { mirrors?: Partial<Mirror>[]; minGap?: number; runFor?: number; error?: string } = {}) {
  let now = START;
  const minGap = (opts.minGap ?? 300) * 1000;
  const runFor = (opts.runFor ?? 5) * 1000;
  const mirrors: Mirror[] = (opts.mirrors ?? [{}]).map((m, i) => ({
    id: 100 + i,
    url: GITHUB,
    enabled: true,
    mirror_branch_regex: '^stable$',
    update_status: 'finished',
    last_update_started_at: at(-30),
    last_successful_update_at: at(-28),
    last_error: null,
    ...m,
  }));
  const runs = new Map<number, number>(); // mirror id -> when the current run ends
  const requests: number[] = [];
  const settle = () => {
    for (const mirror of mirrors) {
      const end = runs.get(mirror.id);
      if (end !== undefined && now >= end) {
        runs.delete(mirror.id);
        mirror.update_status = opts.error ? 'failed' : 'finished';
        mirror.last_error = opts.error ?? null;
        if (!opts.error) mirror.last_successful_update_at = new Date(end).toISOString();
      }
    }
  };
  const api: MirrorApi = {
    async list() {
      settle();
      return mirrors.map((m) => ({ ...m }));
    },
    async sync(id) {
      settle();
      requests.push(id);
      const mirror = mirrors.find((m) => m.id === id)!;
      const last = Date.parse(mirror.last_update_started_at ?? '1970-01-01T00:00:00Z');
      if (runs.has(id) || now - last < minGap) return; // GitLab ignores it
      mirror.update_status = 'started';
      mirror.last_update_started_at = new Date(now).toISOString();
      runs.set(id, now + runFor);
    },
  };
  const clock = {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
  return { api, clock, mirrors, requests, elapsed: () => (now - START) / 1000 };
}

test('syncMirrors starts a run and waits until the mirror has updated since it began', async () => {
  const gitlab = fakeGitlab({ minGap: 0 });
  const lines: string[] = [];
  await syncMirrors({ api: gitlab.api, ...gitlab.clock, log: (l) => lines.push(l) });
  assert.deepEqual(gitlab.requests, [100]);
  assert.ok(Date.parse(gitlab.mirrors[0]!.last_successful_update_at!) >= START);
  assert.ok(
    lines.some((l) => /updated/.test(l)),
    lines.join('\n'),
  );
});

test('syncMirrors keeps asking until GitLab accepts, when the last run was too recent', async () => {
  // The tag's push ran the mirror 30 s before; GitLab ignores requests for 5 minutes after a run.
  const gitlab = fakeGitlab({ minGap: 300 });
  await syncMirrors({ api: gitlab.api, ...gitlab.clock, log: () => {} });
  assert.ok(gitlab.requests.length > 1, `asked ${gitlab.requests.length} times`);
  assert.ok(gitlab.elapsed() >= 270 && gitlab.elapsed() < 400, `took ${gitlab.elapsed()} s`);
  assert.ok(Date.parse(gitlab.mirrors[0]!.last_successful_update_at!) >= START);
});

test('syncMirrors only syncs enabled mirrors that send stable', async () => {
  const gitlab = fakeGitlab({
    minGap: 0,
    mirrors: [{}, { enabled: false }, { mirror_branch_regex: '^main$' }, { mirror_branch_regex: null }],
  });
  await syncMirrors({ api: gitlab.api, ...gitlab.clock, log: () => {} });
  assert.deepEqual([...new Set(gitlab.requests)].sort(), [100, 103]);
});

test('syncMirrors fails with the mirror error, and when there is no mirror to sync', async () => {
  const failing = fakeGitlab({ minGap: 0, error: '13:pushing to remote: permission denied' });
  await assert.rejects(
    syncMirrors({ api: failing.api, ...failing.clock, log: () => {} }),
    /blackduck-signal-plugins.*permission denied/s,
  );
  const none = fakeGitlab({ mirrors: [{ enabled: false }] });
  await assert.rejects(
    syncMirrors({ api: none.api, ...none.clock, log: () => {} }),
    /No enabled push mirror sends stable/,
  );
});

test('syncMirrors gives up after the deadline, saying how to update the mirror by hand', async () => {
  const gitlab = fakeGitlab({ minGap: 100_000 });
  await assert.rejects(
    syncMirrors({ api: gitlab.api, ...gitlab.clock, log: () => {}, timeoutMs: 600_000 }),
    /not updated within 10 minutes.*Mirroring repositories.*Update now/s,
  );
  assert.ok(gitlab.elapsed() <= 640, `took ${gitlab.elapsed()} s`);
});
