'use strict';
const {readFileSync} = require('node:fs');
const path = require('node:path');
const workflow = '.github/workflows/update-wallet-data.yml';

// Only invoked by a scheduled monitor after it has checked the live evidence.
async function recover(repository, token, request = fetch, now = Date.now()) {
  if (!token || !/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error('Missing recovery repository or token');
  const repoUrl = `https://api.github.com/repos/${repository}`;
  const base = repoUrl + '/actions';
  const headers = {Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token};
  const options = {headers, redirect: 'error', signal: AbortSignal.timeout(20000)};
  const response = await request(base + '/workflows/update-wallet-data.yml/runs?branch=main&per_page=1', options);
  if (!response.ok) throw new Error(`Wallet run lookup returned HTTP ${response.status}`);
  const {workflow_runs: runs} = await response.json();
  if (!Array.isArray(runs)) throw new Error('Invalid wallet run response');
  const run = runs[0];
  const age = now - Date.parse(run?.created_at);
  if (!run || run.event !== 'schedule' || run.head_branch !== 'main' || run.path !== workflow || !/^[a-f0-9]{40}$/.test(run.head_sha)
      || run.status !== 'completed' || run.conclusion !== 'failure' || run.run_attempt !== 1
      || !Number.isSafeInteger(run.id) || run.id <= 0 || !Number.isFinite(age) || age < 0 || age >= 5 * 60 * 60 * 1000) {
    console.log('No eligible failed scheduled wallet run within the last five hours.');
    return false;
  }
  // GitHub re-runs the workflow at its original SHA. Earlier collectors can
  // have different checkout and receipt behavior, even under the same filename.
  const definition = await request(`${repoUrl}/contents/${workflow}?ref=${run.head_sha}`,
    {...options, signal: AbortSignal.timeout(20000)});
  if (!definition.ok) throw new Error(`Wallet workflow revision lookup returned HTTP ${definition.status}`);
  const file = await definition.json();
  const expected = readFileSync(path.join(__dirname, '..', workflow));
  if (file.type !== 'file' || file.path !== workflow || file.encoding !== 'base64' ||
      typeof file.content !== 'string' || !Buffer.from(file.content, 'base64').equals(expected)) {
    console.log('The failed run used a different wallet workflow. Waiting for the current schedule.');
    return false;
  }
  const result = await request(`${base}/runs/${run.id}/rerun-failed-jobs`,
    {...options, method: 'POST', signal: AbortSignal.timeout(20000)});
  if (result.status !== 201) throw new Error(`Wallet retry returned HTTP ${result.status}`);
  console.log(`Requested the single retry for wallet run ${run.id}.`);
  return true;
}

module.exports = recover;
if (require.main === module) recover(process.env.GITHUB_REPOSITORY, process.env.GH_TOKEN)
  .catch(error => { console.error(error.message); process.exitCode = 1; });
