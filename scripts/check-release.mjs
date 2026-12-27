import { pathToFileURL } from 'node:url';

const repository = 'MoElsherbiny/image-upload-kit';
const api = `https://api.github.com/repos/${repository}/actions`;

async function getJson(url) {
  const token = process.env.GITHUB_TOKEN;
  const response = await globalThis.fetch(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'img-upload-kit-release',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    signal: globalThis.AbortSignal.timeout(15000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status} for ${url}`);
  return response.json();
}

// A green PR, fork, older attempt or different commit cannot qualify a tag for publication.
export async function verifyRelease(sha, request = getJson) {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('Expected a full release commit SHA');

  for (const workflow of ['ci.yml', 'electron.yml']) {
    const url = `${api}/workflows/${workflow}/runs?branch=main&head_sha=${sha}&per_page=100`;
    const { workflow_runs: runs } = await request(url);
    const run = runs.find(item =>
      item.head_sha === sha && item.head_branch === 'main' &&
      item.path === `.github/workflows/${workflow}` &&
      item.head_repository?.full_name === repository &&
      (item.event === 'push' || (workflow === 'electron.yml' && item.event === 'workflow_dispatch'))
    );
    if (!run) throw new Error(`Missing ${workflow} on main at ${sha}`);
    if (run.status !== 'completed' || run.conclusion !== 'success') {
      throw new Error(`${workflow} did not pass (${run.conclusion ?? run.status}). See ${run.html_url}`);
    }

    const { jobs, total_count: count } = await request(`${api}/runs/${run.id}/jobs?per_page=100`);
    if (!count || jobs.length !== count || jobs.some(job =>
      job.head_sha !== sha || job.status !== 'completed' || job.conclusion !== 'success'
    )) {
      throw new Error(`Incomplete or unsuccessful jobs for ${workflow}. See ${run.html_url}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const sha = process.argv[2] ?? '';
  await verifyRelease(sha);
  console.log(`GitHub CI and Electron passed on main at ${sha}`);
}
