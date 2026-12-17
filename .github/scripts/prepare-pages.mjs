import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync} from 'node:fs';
import {dirname, join, posix, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const domain = 'teste.bobmanager.blueonblack.pt';
const testeProject = 'vgjwghzypumtxvbuhwwl';
const realProject = 'oeqnncnyonvgtqqhdeth';
const testeKeySHA = 'a792cec019c404962c33fcc5a8d0f10ed6b9eab9734a6480cc8de84ad8e52f4c';
const marker = '.last_build_id';
// Compatibilidade exclusivamente para reversão ao ponto publicado e aprovado.
const rollbackManifest = 'web-teste-20261216-227cedc5.sha256';
const rollbackHash = '6899de3c6d6549baf910b4d256455e4f5e136e9c118d41efebc278d23f22b87b';
const hash = data => createHash('sha256').update(data).digest('hex');

function canonical(file) {
  const segments = file.split('/');
  assert.ok(/^[A-Za-z0-9._/-]+$/.test(file)
    && posix.normalize(file) === file
    && (file === marker || segments.every(part => part && !part.startsWith('.') && part !== '_site')),
  'Caminho não canónico ou reservado no inventário.');
  return file;
}

function regularFile(root, relative) {
  const parts = relative.split('/');
  let path = root;
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    const stat = lstatSync(path, {throwIfNoEntry: false});
    assert.ok(stat && !stat.isSymbolicLink(), 'Ficheiro ou diretório ausente ou simbólico: ' + relative);
    assert.ok(index === parts.length - 1 ? stat.isFile() : stat.isDirectory(),
      'Tipo de ficheiro inválido: ' + relative);
  }
  assert.equal(realpathSync(path), path, 'Caminho físico inesperado: ' + relative);
  return readFileSync(path);
}

export function preparePages({root, approvedCommit, workflowCommit, manifestName, manifestHash, pagesUrl}) {
  root = realpathSync(root);
  const checkout = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim();
  assert.ok(/^[a-f0-9]{40}$/.test(approvedCommit)
    && checkout === approvedCommit && workflowCommit === approvedCommit,
  'O checkout e a execução devem corresponder ao commit Web aprovado.');
  assert.ok(new Set(['https://' + domain, 'https://' + domain + '/']).has(pagesUrl),
    'Domínio Pages incorreto para BOB TESTE.');
  assert.ok(/^web-teste-[A-Za-z0-9_-]+\.sha256$/.test(manifestName)
    && /^[a-f0-9]{64}$/.test(manifestHash), 'Manifesto Web TESTE ou SHA-256 inválido.');

  const manifest = regularFile(root, '.github/release-manifests/' + manifestName);
  assert.equal(hash(manifest), manifestHash, 'SHA-256 do manifesto difere do aprovado.');
  const approved = new Map();
  const canonicalNames = new Set();
  for (const line of manifest.toString('utf8').replace(/\n$/, '').split('\n')) {
    const entry = /^([a-f0-9]{64})  ([A-Za-z0-9._/-]+)$/.exec(line);
    assert.ok(entry, 'Linha inválida no manifesto aprovado.');
    const [, digest, raw] = entry;
    const path = canonical(raw);
    assert.ok(!canonicalNames.has(path.toLowerCase()), 'Caminho duplicado: ' + path);
    canonicalNames.add(path.toLowerCase());
    approved.set(path, digest);
  }
  const rollback = manifestName === rollbackManifest && manifestHash === rollbackHash;
  for (const path of ['CNAME', 'index.html', 'flutter_bootstrap.js', 'main.dart.js', 'manifest.json']) {
    assert.ok(approved.has(path), 'Ficheiro essencial ausente do manifesto: ' + path);
  }

  assert.equal(approved.has('manifest-teste.json'), rollback,
    'Manifesto alternativo permitido apenas para o ponto de reversão aprovado.');

  const inventory = JSON.parse(regularFile(root, '.github/rc1-files.json').toString('utf8'));
  assert.ok(Array.isArray(inventory) && inventory.length === approved.size - 1,
    'Quantidade de entradas difere da do manifesto aprovado, descontado o CNAME.');
  const files = new Map();
  for (const record of inventory) {
    assert.ok(record && typeof record.path === 'string' && Number.isSafeInteger(record.bytes)
      && record.bytes >= 0, 'Entrada inválida no inventário.');
    const path = canonical(record.path);
    assert.ok(path !== 'CNAME' && approved.has(path) && !files.has(path),
      'Caminho não aprovado ou duplicado no inventário: ' + path);
    assert.equal(record.sha256?.toLowerCase(), approved.get(path),
      'Hash do inventário difere do manifesto: ' + path);
    const bytes = regularFile(root, path);
    assert.equal(bytes.length, record.bytes, 'Dimensão incorreta: ' + path);
    assert.equal(hash(bytes), approved.get(path), 'Conteúdo difere do manifesto: ' + path);
    files.set(path, bytes);
  }

  const cname = regularFile(root, 'CNAME');
  assert.equal(hash(cname), approved.get('CNAME'), 'SHA-256 do CNAME difere do manifesto.');
  assert.equal(cname.toString('utf8').trim(), domain, 'CNAME incorreto para BOB TESTE.');
  const index = files.get('index.html').toString('utf8');
  assert.ok(index.includes('<base href="/">'), 'A raiz deve estar configurada no index.');
  if (rollback) {
    assert.ok(index.includes(domain) && index.includes('manifest-teste.json'),
      'Identidade do ponto de reversão divergente.');
    const legacy = JSON.parse(files.get('manifest-teste.json').toString('utf8'));
    assert.equal(legacy.name, 'BOB TESTE');
    assert.equal(legacy.short_name, 'BOB TESTE');
  } else {
    const pwa = JSON.parse(files.get('manifest.json').toString('utf8'));
    assert.equal(pwa.name, 'BOB TESTE', 'Nome PWA TESTE incorreto.');
    assert.equal(pwa.short_name, 'BOB TESTE', 'Nome curto PWA TESTE incorreto.');
    assert.deepEqual(index.match(/<title>[^<]*<\/title>/g), ['<title>BOB TESTE</title>'],
      'Título HTML TESTE incorreto.');
    assert.deepEqual(index.match(/<meta name="apple-mobile-web-app-title" content="[^"]*">/g),
      ['<meta name="apple-mobile-web-app-title" content="BOB TESTE">'],
      'Título Apple TESTE incorreto.');
    assert.deepEqual(index.match(/<link\b[^>]*\brel=["']manifest["'][^>]*>/gi),
      ['<link rel="manifest" href="manifest.json">'], 'Ligação PWA TESTE incorreta.');
    assert.ok(!index.includes('BOB Manager') && !index.includes('location.hostname')
      && !index.includes('manifest-teste.json'), 'Referência PWA cruzada no HTML.');
    assert.ok(!files.get('flutter_service_worker.js')?.toString('utf8').includes('manifest-teste.json'),
      'Manifesto alternativo no cache PWA.');
    assert.ok(Array.isArray(pwa.icons) && pwa.icons.length > 0, 'Ícones PWA ausentes.');
    for (const icon of pwa.icons) {
      assert.ok(/^icons\/[A-Za-z0-9._-]+\.png$/.test(icon.src) && files.has(icon.src),
        'Ícone PWA inválido ou ausente.');
    }
  }
  const bundle = files.get('main.dart.js').toString('utf8');
  assert.ok(bundle.includes('https://' + testeProject + '.supabase.co') && !bundle.includes(realProject),
    'Backend incorreto ou referência cruzada de REAL.');
  const keyHashes = [...new Set(bundle.match(/sb_publishable_[A-Za-z0-9_-]+/g) ?? [])].map(hash);
  assert.deepEqual(keyHashes, [testeKeySHA], 'Chave pública TESTE incorreta ou referência cruzada.');
  assert.ok(!/sb_secret_[A-Za-z0-9_-]+/.test(bundle), 'Credencial privada no build.');

  // Verificar o marcador como parte do pacote, mantendo-o fora do artefacto.
  files.delete(marker);
  files.set('CNAME', cname);
  files.set('.nojekyll', Buffer.alloc(0));
  const site = join(root, '_site');
  mkdirSync(site);
  for (const [path, data] of files) {
    const target = join(site, ...path.split('/'));
    mkdirSync(dirname(target), {recursive: true});
    writeFileSync(target, data, {flag: 'wx'});
  }
  return {approved: approved.size, inventory: inventory.length, staged: files.size};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const env = process.env;
  const result = preparePages({
    root: process.cwd(), approvedCommit: env.APPROVED_COMMIT, workflowCommit: env.GITHUB_SHA,
    manifestName: env.MANIFEST_NAME, manifestHash: env.MANIFEST_SHA256, pagesUrl: env.PAGES_URL,
  });
  console.log(`BOB TESTE: ${result.approved} caminhos aprovados, ${result.staged} ficheiros preparados.`);
}

