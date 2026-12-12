const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const yaml = require('js-yaml');

const root = path.join(__dirname, '..');
const env = {...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C'};
const git = (cwd, ...args) => execFileSync('git', args, {cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});
const workflow = name => yaml.load(fs.readFileSync(path.join(root, '.github/workflows', name + '.yml'), 'utf8'));
const commitStep = name => workflow(name).jobs[name].steps.find(step => step.name === 'Commit and push if changed');

function simulateRace(t, sameFile) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drb-publication-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const writer = path.join(dir, 'writer'), bare = path.join(dir, 'remote.git'), competitor = path.join(dir, 'competitor');
  git(dir, 'init', '-b', 'main', writer);
  fs.mkdirSync(path.join(writer, 'src/_data'), {recursive: true});
  fs.mkdirSync(path.join(writer, 'data'));
  fs.writeFileSync(path.join(writer, 'src/_data/movement.json'), '"old"\n');
  fs.writeFileSync(path.join(writer, 'data/movement-post-archive.json'), '[]\n');
  git(writer, 'add', '.');
  git(writer, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Base');
  git(dir, 'clone', '--bare', writer, bare);
  git(writer, 'remote', 'add', 'origin', bare);
  git(writer, 'fetch', 'origin');
  git(writer, 'branch', '--set-upstream-to', 'origin/main');
  git(dir, 'clone', bare, competitor);
  const otherFile = sameFile ? 'src/_data/movement.json' : 'src/_data/wallet.json';
  fs.writeFileSync(path.join(competitor, otherFile), '"remote update"\n');
  git(competitor, 'add', otherFile);
  git(competitor, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Other writer');
  fs.writeFileSync(path.join(writer, '.git/hooks/pre-push'), [
    '#!/bin/sh', 'set -eu', 'if test -f .git/competed; then exit 0; fi', 'touch .git/competed',
    'unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX', 'git -C "$COMPETING_CHECKOUT" push origin main',
  ].join('\n') + '\n', {mode: 0o755});
  fs.writeFileSync(path.join(writer, 'src/_data/movement.json'), '"collected update"\n');
  fs.cpSync(path.join(root, 'scripts'), path.join(writer, 'scripts'), {recursive: true});
  const save = spawnSync('bash', ['-eu', '-o', 'pipefail', '-c', commitStep('update-movement-data').run],
    {cwd: writer, env: {...env, COMPETING_CHECKOUT: competitor}, encoding: 'utf8'});
  assert.ok(fs.existsSync(path.join(writer, '.git/competed')), 'race must occur while the collector is pushing');
  return {save, remote: file => git(bare, 'show', 'main:' + file).trim()};
}

test('data publication keeps the collected commit when another writer wins the push race', t => {
  const {save, remote} = simulateRace(t, false);
  assert.equal(save.status, 0, save.stderr);
  assert.equal(remote('src/_data/movement.json'), '"collected update"');
  assert.equal(remote('src/_data/wallet.json'), '"remote update"');
});

test('data publication stops if a concurrent edit conflicts with the saved observation', t => {
  const {save, remote} = simulateRace(t, true);
  assert.notEqual(save.status, 0);
  assert.equal(remote('src/_data/movement.json'), '"remote update"');
});

test('all scheduled writers start at main and publish through the same retry path', () => {
  for (const name of ['update-wallet-data', 'update-movement-data', 'update-creators-data']) {
    const checkout = workflow(name).jobs[name].steps.find(step => step.uses?.startsWith('actions/checkout'));
    assert.equal(checkout.with.ref, 'main');
    assert.equal(checkout.with['fetch-depth'], 0);
    assert.ok(commitStep(name).run.includes('sh scripts/publish-data-commit.sh'));
  }
});

test('wallet and creator errors still allow independent checkpoints to be published', () => {
  for (const [name, id, filenames] of [
    ['update-wallet-data', 'fetch_wallet', ['walletObservation.json', 'wethReceipts.json', 'weth-receipt-review.json']],
    ['update-creators-data', 'fetch_creators', ['creator-post-cache.json']],
  ]) {
    const step = workflow(name).jobs[name].steps.find(item => item.id === id);
    const save = commitStep(name);
    assert.ok(step && !step['continue-on-error']);
    assert.match(save.if, /(?:always\(\)|!cancelled\(\))/);
    assert.ok(save.if.includes("steps." + id + ".outcome != 'skipped'"));
    for (const filename of filenames) assert.ok(save.run.includes(filename), filename);
  }
});
