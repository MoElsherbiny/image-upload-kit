import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyRelease } from './check-release.mjs';

const sha = 'a'.repeat(40);
const success = { head_sha: sha, status: 'completed', conclusion: 'success' };
const run = {
  ...success, head_branch: 'main', event: 'push',
  head_repository: { full_name: 'MoElsherbiny/image-upload-kit' },
};
function fixture(electron = {}, jobs = [success]) {
  return async url => {
    if (url.includes('/jobs?')) return { total_count: jobs.length, jobs };
    assert.ok(url.includes(`branch=main&head_sha=${sha}&`));
    const workflow = url.includes('/ci.yml/') ? 'ci.yml' : 'electron.yml';
    return { workflow_runs: [{
      ...run, path: `.github/workflows/${workflow}`, id: 42,
      ...(workflow === 'electron.yml' ? electron : {}),
    }] };
  };
}

test('requires both workflows and accepts a manual Electron run on main', async () => {
  for (const event of ['push', 'workflow_dispatch']) {
    const calls = [];
    await verifyRelease(sha, url => {
      calls.push(url);
      return fixture({ event })(url);
    });
    assert.equal(calls.length, 4);
    assert.match(calls[0], /ci\.yml/);
    assert.match(calls[2], /electron\.yml/);
  }
});

test('rejects mismatched runs and untrusted sources', async () => {
  for (const change of [
    { event: 'pull_request' }, { head_sha: 'b'.repeat(40) }, { head_branch: 'other' },
    { path: 'other' }, { head_repository: { full_name: 'another/fork' } },
  ]) await assert.rejects(verifyRelease(sha, fixture(change)), /Missing electron/);
});

test('fails closed on missing data, API errors, pending work or a failed rerun', async () => {
  await assert.rejects(verifyRelease('short', fixture()), /full release/);
  await assert.rejects(verifyRelease(sha, async () => ({ workflow_runs: [] })), /Missing ci/);
  await assert.rejects(verifyRelease(sha, async () => { throw new Error('offline'); }), /offline/);
  await assert.rejects(verifyRelease(sha, fixture({ status: 'in_progress', conclusion: null })), /in_progress/);
  await assert.rejects(verifyRelease(sha, async url => {
    const result = await fixture()(url);
    if (result.workflow_runs) result.workflow_runs.unshift({ ...result.workflow_runs[0], conclusion: 'failure' });
    return result;
  }), /ci.yml did not pass/);
});

test('rejects empty, skipped or incomplete job results', async () => {
  await assert.rejects(verifyRelease(sha, fixture({}, [])), /Incomplete/);
  await assert.rejects(verifyRelease(sha, fixture({}, [{ ...success, conclusion: 'skipped' }])), /Incomplete/);
  await assert.rejects(verifyRelease(sha, async url => ({
    ...await fixture()(url), total_count: 2,
  })), /Incomplete/);
});
