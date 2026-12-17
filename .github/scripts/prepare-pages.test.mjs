import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {preparePages} from './prepare-pages.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const older = {location: process.env.BOB_PACKAGE_ROLLBACK, count: 111,
  sha: '6899de3c6d6549baf910b4d256455e4f5e136e9c118d41efebc278d23f22b87b',
  name: 'web-teste-20261216-227cedc5.sha256'};
const current = {location: process.env.BOB_PACKAGE_EXCLUSIVE, count: 110,
  sha: '146e97c9c86ba011408b76f1eed40fd9877b0744f436156c24796017dcf71802',
  name: 'web-teste-20261217-e643ee1.sha256'};
const manifestName = current.name;
const inventory = '.github/rc1-files.json';
const manifest = '.github/release-manifests/' + manifestName;

function fixture(t, {location, sha, name = manifestName}) {
  assert.ok(location, 'Definir BOB_PACKAGE_ROLLBACK e BOB_PACKAGE_EXCLUSIVE para os pacotes verificados.');
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, 'bob-web-teste-'));
  t.after(() => {
    const path = realpathSync(root);
    assert.ok(dirname(path) === parent && basename(path).startsWith('bob-web-teste-'));
    rmSync(path, {recursive: true});
  });
  cpSync(join(location, 'pacote/web/TESTE'), root, {recursive: true});
  const source = readFileSync(join(location, 'web-teste.sha256'));
  assert.equal(hash(source), sha);
  mkdirSync(join(root, '.github/release-manifests'), {recursive: true});
  writeFileSync(join(root, '.github/release-manifests', name), source);
  const records = source.toString().trimEnd().split('\n')
    .map(line => ({path: line.slice(66), sha256: line.slice(0, 64)}))
    .filter(({path}) => path !== 'CNAME')
    .map(record => ({...record, bytes: readFileSync(join(root, record.path)).length}));
  writeFileSync(join(root, inventory), JSON.stringify(records));
  const git = (...args) => execFileSync('git', args, {cwd: root, encoding: 'utf8'});
  git('init', '-q');
  git('-c', 'user.name=BOB TESTE', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'Fixture local');
  const commit = git('rev-parse', 'HEAD').trim();
  return {root, approvedCommit: commit, workflowCommit: commit, manifestName: name,
    manifestHash: sha, pagesUrl: 'https://teste.bobmanager.blueonblack.pt'};
}

for (const pack of [older, current]) {
  test(`pacote aprovado com ${pack.count} entradas`, t => {
    const env = fixture(t, pack);
    writeFileSync(join(env.root, 'nao-aprovado.txt'), 'fora da lista');
    const result = preparePages(env);
    assert.deepEqual(result, {approved: pack.count + 1, inventory: pack.count, staged: pack.count + 1});
    const site = join(env.root, '_site');
    const staged = readdirSync(site, {recursive: true, withFileTypes: true})
      .filter(file => file.isFile())
      .map(file => join(file.parentPath, file.name).slice(site.length + 1).replaceAll('\\', '/')).sort();
    const allowed = readFileSync(join(env.root, '.github/release-manifests', env.manifestName), 'utf8').trimEnd().split('\n')
      .map(line => line.slice(66)).filter(path => path !== '.last_build_id').concat('.nojekyll').sort();
    assert.deepEqual(staged, allowed);
    assert.equal(readFileSync(join(site, '.nojekyll')).length, 0);
    assert.equal(hash(readFileSync(join(env.root, '.github/release-manifests', env.manifestName))), pack.sha);
    const tar = join(env.root, 'artifact.tar');
    const report = JSON.parse(execFileSync(process.env.BOB_PAGES_PYTHON || 'python3', [
      fileURLToPath(new URL('./package-pages.py', import.meta.url)), '--site', site,
      '--archive', tar, '--manifest', join(env.root, '.github/release-manifests', env.manifestName), '--sha256', pack.sha,
    ], {encoding: 'utf8'}));
    assert.deepEqual(report.files.map(file => file.path), allowed);
    assert.equal(report.format, 'gnu');
    assert.deepEqual(report.files.map(({path, archivePath, mode}) => [archivePath, mode]),
      allowed.map(path => ['./' + path, '0644']));
    const dirs = [...new Set(allowed.flatMap(path =>
      path.split('/').slice(0, -1).map((_, index, parents) =>
        './' + parents.slice(0, index + 1).join('/') + '/'))), './'].sort();
    assert.deepEqual(report.directories.map(({path, mode}) => [path, mode]),
      dirs.map(path => [path, '0755']));
    assert.equal(report.sha256, hash(readFileSync(tar)));
    if (process.env.BOB_TAR_EVIDENCE) {
      const evidence = process.env.BOB_TAR_EVIDENCE;
      const label = `pages-${pack.count}`;
      copyFileSync(tar, join(evidence, label + '.tar'));
      writeFileSync(join(evidence, label + '.json'), JSON.stringify(report, null, 2) + '\n');
    }
  });
}

function rewriteManifest(env, transform) {
  const path = join(env.root, '.github/release-manifests', env.manifestName);
  const updated = transform(readFileSync(path, 'utf8'));
  writeFileSync(path, updated);
  env.manifestHash = hash(updated);
}

function mutateApprovedFile(env, path, transform) {
  const file = join(env.root, path);
  const bytes = transform(readFileSync(file, 'utf8'));
  writeFileSync(file, bytes);
  const digest = hash(bytes);
  rewriteManifest(env, content => content.split('\n').map(line =>
    line.slice(66) === path ? digest + '  ' + path : line).join('\n'));
  const list = JSON.parse(readFileSync(join(env.root, inventory)));
  const entry = list.find(item => item.path === path);
  if (entry) {
    entry.bytes = Buffer.byteLength(bytes);
    entry.sha256 = digest;
    writeFileSync(join(env.root, inventory), JSON.stringify(list));
  }
}

for (const [label, expected, tamper] of [
  ['manifesto adulterado', /SHA-256 do manifesto/, ({root}) => {
    const p = join(root, manifest);
    writeFileSync(p, readFileSync(p, 'utf8') + '\n');
  }],
  ['hash aprovado incorreto', /SHA-256 do manifesto/, env => {env.manifestHash = '0'.repeat(64);}],
  ['commit de workflow divergente', /checkout e a execução/, env => {env.workflowCommit = '1'.repeat(40);}],
  ['commit autorizado e execução divergem do checkout', /checkout e a execução/, env => {
    env.workflowCommit = env.approvedCommit = '1'.repeat(40);
  }],
  ['caminho duplicado', /Caminho duplicado/, env => {
    rewriteManifest(env, content => content + content.split('\n')[0] + '\n');
  }],
  ['caminho não canónico', /não canónico/, env => {
    rewriteManifest(env, content => content.replace('  index.html', '  assets/../index.html'));
  }],
  ['ficheiro ausente', /ausente ou simbólico/, ({root}) => {rmSync(join(root, 'index.html'));}],
  ['ficheiro alterado com mesma dimensão', /Conteúdo difere/, ({root}) => {
    const file = join(root, 'index.html');
    const bytes = readFileSync(file);
    bytes[0] ^= 1;
    writeFileSync(file, bytes);
  }],
  ['dimensão incorreta', /Dimensão incorreta/, ({root}) => {
    const path = join(root, inventory);
    const list = JSON.parse(readFileSync(path));
    list[0].bytes++;
    writeFileSync(path, JSON.stringify(list));
  }],
  ['diretório ligado simbolicamente', /ausente ou simbólico/, ({root}) => {
    const assets = join(root, 'assets');
    const target = join(root, 'assets-original');
    renameSync(assets, target);
    symlinkSync(target, assets, 'junction');
  }],
  ['domínio Pages incorreto', /Domínio Pages incorreto/, env => {
    env.pagesUrl = 'https://bobmanager.blueonblack.pt';
  }],
  ['CNAME incorreto com manifesto coerente', /CNAME incorreto/, env => {
    mutateApprovedFile(env, 'CNAME', () => 'bobmanager.blueonblack.pt\n');
  }],
  ['backend REAL com manifesto coerente', /Backend incorreto/, env => {
    mutateApprovedFile(env, 'main.dart.js', bundle => bundle.replaceAll(
      'vgjwghzypumtxvbuhwwl', 'oeqnncnyonvgtqqhdeth'));
  }],
  ['ficheiro essencial ausente do manifesto', /essencial ausente/, env => {
    rewriteManifest(env, content => content.split('\n')
      .filter(line => !line.endsWith('  flutter_bootstrap.js')).join('\n'));
  }],
]) {
  test(label, t => {
    const env = fixture(t, current);
    tamper(env);
    assert.throws(() => preparePages(env), expected);
    assert.equal(existsSync(join(env.root, '_site')), false);
  });
}


test('manifesto legado recusado fora da reversão aprovada', t => {
  const env = fixture(t, older);
  const oldPath = join(env.root, '.github/release-manifests', env.manifestName);
  env.manifestName = current.name;
  renameSync(oldPath, join(env.root, '.github/release-manifests', env.manifestName));
  assert.throws(() => preparePages(env), /Manifesto alternativo permitido/);
  assert.equal(existsSync(join(env.root, '_site')), false);
});

for (const [label, expected, path, transform] of [
  ['manifesto com nome REAL', /Nome PWA TESTE incorreto/, 'manifest.json',
    data => JSON.stringify({...JSON.parse(data), name: 'BOB Manager'})],
  ['título Apple REAL', /Título Apple TESTE incorreto/, 'index.html',
    data => data.replace('content="BOB TESTE"', 'content="BOB Manager"')],
  ['ligação de manifesto alternativo', /Ligação PWA TESTE incorreta/, 'index.html',
    data => data.replace('href="manifest.json"', 'href="manifest-teste.json"')],
  ['cache com manifesto alternativo', /Manifesto alternativo no cache/, 'flutter_service_worker.js',
    data => data + '\n// manifest-teste.json'],
]) {
  test(label, t => {
    const env = fixture(t, current);
    mutateApprovedFile(env, path, transform);
    assert.throws(() => preparePages(env), expected);
    assert.equal(existsSync(join(env.root, '_site')), false);
  });
}
