const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

function evaluate(source, globals = {}) {
  const exports = {};
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  vm.runInNewContext(compiled.outputText, { exports, Buffer, ...globals });
  return exports;
}

const { buildNemesisSeedState } = evaluate(fs.readFileSync(path.join(__dirname, 'nemesis-seed.ts'), 'utf8'));
const serverSource = fs.readFileSync(path.join(__dirname, 'server.ts'), 'utf8');
const tree = ts.createSourceFile('server.ts', serverSource, ts.ScriptTarget.Latest, true);
function serverFunction(name) {
  const node = tree.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name);
  assert.ok(node, `Missing ${name}`);
  return node.getText(tree);
}

function fixture() {
  const block = Buffer.alloc(424);
  block.writeUInt32LE(block.length);
  return Buffer.concat([block, Buffer.alloc(32, 0x42), Buffer.alloc(32, 0x99)]);
}

test('Mosaic properties accept REST hex and reject invalid or oversized IDs', () => {
  const { mosaicIdProperty } = evaluate('export ' + serverFunction('mosaicIdProperty'));
  assert.equal(mosaicIdProperty('577e68efebec22a4'), "0x577E'68EF'EBEC'22A4");
  assert.equal(mosaicIdProperty("0x347B'319C'695D'D93C"), "0x347B'319C'695D'D93C");
  for (const value of ['', 'not-hex', '10000000000000000'])
    assert.throws(() => mosaicIdProperty(value), /Invalid mosaic ID/);
});

test('join backfill preserves snapshot-compatible Mosaic properties in node and REST configs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bnl-mosaic-test-'));
  try {
    const meta = path.join(root, 'meta.json');
    const preset = path.join(root, 'preset.yml');
    fs.writeFileSync(meta, '{}');
    fs.writeFileSync(preset, '');
    const configs = ['nodes/api-node-0/server-config/resources', 'nodes/api-node-0/broker-config/resources', 'gateways/rest-gateway/api-node-config']
      .map(dir => path.join(root, dir, 'config-network.properties'));
    const source = "[chain]\ncurrencyMosaicId = 0x577E'68EF'EBEC'22A4\nharvestingMosaicId = 0x347B'319C'695D'D93C\n";
    for (const file of configs) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, source);
    }
    const { backfillMosaicIds } = evaluate(serverFunction('mosaicIdProperty') + '\nexport ' + serverFunction('backfillMosaicIds'), {
      fs, path, UI_META_PATH: meta, PRESET_PATH: preset,
      parseJsonFile: () => ({ sourceNodeUrl: 'http://source:3000' }),
      yaml: { load: () => ({ networkProperties: { chain: {
        currencyMosaicId: '577E68EFEBEC22A4', harvestingMosaicId: '347B319C695DD93C',
      } } }) }, broadcastLog() {},
    });
    backfillMosaicIds(root);
    for (const file of configs) assert.equal(fs.readFileSync(file, 'utf8'), source);
    // Repair the bare-hex properties left by an earlier failed startup, too.
    for (const file of configs) fs.writeFileSync(file, source.replace(/0x|'/g, ''));
    backfillMosaicIds(root);
    for (const file of configs) assert.equal(fs.readFileSync(file, 'utf8'), source);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('genesis statistics match the local height-one hash, avoiding the epoch-zero fallback', () => {
  const state = buildNemesisSeedState(fixture());
  assert.equal(state.index.readBigUInt64LE(), 1n);
  assert.equal(state.proofIndex.length, 48);
  assert.equal(state.proofIndex.readUInt32LE(0), 1);
  assert.equal(state.proofIndex.readUInt32LE(4), 1);
  assert.equal(state.proofIndex.readBigUInt64LE(8), 1n);
  assert.deepEqual(state.hashes.subarray(0, 32), Buffer.alloc(32));
  assert.deepEqual(state.hashes.subarray(32), state.proofIndex.subarray(16));
  assert.deepEqual(state.hashes.subarray(32), Buffer.alloc(32, 0x42));
});

test('proof uses the Catapult size/version/round/height/hash layout', () => {
  const { proof, proofIndex } = buildNemesisSeedState(fixture());
  assert.equal(proof.length, 56);
  assert.equal(proof.readUInt32LE(0), 56);
  assert.equal(proof.readUInt32LE(4), 1);
  assert.deepEqual(proof.subarray(8), proofIndex);
});

test('invalid block metadata is rejected before generating seed files', () => {
  assert.throws(() => buildNemesisSeedState(Buffer.alloc(3)), /Truncated/);
  assert.throws(() => buildNemesisSeedState(fixture().subarray(0, 430)), /missing/);
  const element = fixture();
  element.fill(0, 424, 456);
  assert.throws(() => buildNemesisSeedState(element), /must not be zero/);
});

test('Share install ignores remote epoch 205 and stale package indexes; disk files agree', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bnl-seed-test-'));
  try {
    const seed = path.join(root, 'shared-seed');
    const target = path.join(root, 'target');
    fs.mkdirSync(path.join(seed, '00000'), { recursive: true });
    fs.mkdirSync(path.join(target, 'nodes', 'api-node-0'), { recursive: true });
    fs.writeFileSync(path.join(seed, '00000', '00001.dat'), fixture());
    fs.writeFileSync(path.join(seed, '00000', '00001.stmt'), Buffer.alloc(12));
    fs.writeFileSync(path.join(seed, '00000', 'hashes.dat'), Buffer.alloc(64, 0xff));
    const stale = Buffer.alloc(48);
    stale.writeUInt32LE(205);
    stale.writeUInt32LE(42, 4);
    stale.writeBigUInt64LE(146800n, 8);
    fs.writeFileSync(path.join(seed, 'proof.index.dat'), stale);
    fs.writeFileSync(path.join(seed, 'index.dat'), stale.subarray(8, 16));
    const globals = {
      fs, path, SEED_DIR: seed, buildNemesisSeedState,
      broadcastLog() {},
      fetch() { throw new Error('Seed initialization must not request current finalization'); },
    };
    const { installImportedSeed } = evaluate(
      serverFunction('writeUint64LE') + '\nexport ' + serverFunction('installImportedSeed'), globals);
    await installImportedSeed(target);
    const expected = buildNemesisSeedState(fixture());
    for (const base of [path.join(target, 'nemesis', 'seed'), path.join(target, 'nodes', 'api-node-0', 'data')]) {
      assert.deepEqual(fs.readFileSync(path.join(base, 'index.dat')), expected.index);
      assert.deepEqual(fs.readFileSync(path.join(base, 'proof.index.dat')), expected.proofIndex);
      assert.deepEqual(fs.readFileSync(path.join(base, '00000', 'hashes.dat')), expected.hashes);
      assert.deepEqual(fs.readFileSync(path.join(base, '00000', '00001.proof')), expected.proof);
      assert.equal(fs.existsSync(path.join(base, '00000', '00204.proof')), false);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('REST reconstruction writes identical valid seed and runtime files without querying chain/info', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bnl-rest-seed-test-'));
  try {
    fs.mkdirSync(path.join(root, 'nodes', 'api-node-0'), { recursive: true });
    const statement = Buffer.alloc(12);
    const urls = [];
    const globals = {
      fs, path, buildNemesisSeedState, broadcastLog() {},
      serializeBlockHeader: () => fixture().subarray(0, 424),
      serializeNemesisStatements: () => statement,
      fetch: async url => {
        urls.push(url);
        assert.ok(!url.endsWith('/chain/info'));
        return { ok: true, json: async () => url.endsWith('/blocks/1')
          ? { block: { size: 424 }, meta: { hash: '42'.repeat(32), generationHash: '99'.repeat(32) } }
          : { data: [] } };
      },
    };
    const { fetchAndBuildNemesisSeed } = evaluate(
      ['hexToBuffer', 'writeUint32LE', 'writeUint64LE'].map(serverFunction).join('\n')
      + '\nexport ' + serverFunction('fetchAndBuildNemesisSeed'), globals);
    await fetchAndBuildNemesisSeed(root, 'http://source.invalid');
    assert.equal(urls.length, 4);
    const expected = buildNemesisSeedState(fixture());
    for (const base of [path.join(root, 'nemesis', 'seed'), path.join(root, 'nodes', 'api-node-0', 'data')]) {
      assert.deepEqual(fs.readFileSync(path.join(base, 'proof.index.dat')), expected.proofIndex);
      assert.deepEqual(fs.readFileSync(path.join(base, '00000', 'hashes.dat')), expected.hashes);
      assert.deepEqual(fs.readFileSync(path.join(base, '00000', '00001.proof')), expected.proof);
      assert.deepEqual(fs.readFileSync(path.join(base, '00000', '00001.stmt')), statement);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rest.json gains the REST 2.5 keys while keeping the 2.4 throttling settings', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bnl-rest-json-'));
  try {
    const files = ['gateways/rest-gateway/rest.json', 'gateways/rest-gateway/userconfig/resources/rest.json'].map(f => path.join(root, f));
    const original = { port: 3000, extensions: ['aggregate'], websocket: { mq: { host: 'broker', monitorInterval: 500 } }, throttling: { burst: 80, rate: 60 } };
    for (const f of files) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(original)); }
    const logs = [];
    const { patchRestJsonCompat } = evaluate('export ' + serverFunction('patchRestJsonCompat'), { fs, path, broadcastLog: m => logs.push(m) });
    patchRestJsonCompat(root);
    for (const f of files) {
      const c = JSON.parse(fs.readFileSync(f, 'utf8'));
      assert.deepEqual(c.routeExtensions, []);
      assert.deepEqual(c.throttling, { burst: 80, rate: 60, max: 60, timeWindow: 1000 });
      assert.equal(c.trustProxy, false);
      assert.deepEqual(c.extensions, ['aggregate']);
      assert.equal(c.websocket.mq.monitorInterval, 500);
    }
    assert.equal(logs.length, 2);
    // Idempotent, and existing 2.5 values (e.g. from a newer bootstrap) win.
    patchRestJsonCompat(root);
    assert.equal(logs.length, 2);
    fs.writeFileSync(files[0], JSON.stringify({ routeExtensions: ['symbolRosetta'], throttling: { max: 20, timeWindow: 500 }, trustProxy: true }));
    patchRestJsonCompat(root);
    assert.deepEqual(JSON.parse(fs.readFileSync(files[0], 'utf8')),
      { routeExtensions: ['symbolRosetta'], throttling: { burst: 80, rate: 60, max: 20, timeWindow: 500 }, trustProxy: true });
    fs.writeFileSync(files[1], '{broken');
    patchRestJsonCompat(root);
    assert.match(logs.at(-1), /compatibility patch failed/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('REST runs 2.5.2 by default and official networks keep the selected REST image', () => {
  const frontend = fs.readFileSync(path.join(__dirname, '../frontend/src/constants.ts'), 'utf8');
  assert.equal((frontend.match(/symbol-rest:2\.4\.4/g) ?? []).length, 0);
  assert.ok((frontend.match(/symbolRestImage: 'symbolplatform\/symbol-rest:2\.5\.2'/g) ?? []).length >= 5);
  assert.ok(serverSource.includes("const IMAGE_KEYS = ['symbolServerImage', 'symbolServerToolsImage'] as const;"));
  for (const call of ['patchRestJsonApiNodeHost(TARGET_DIR);\n      patchRestJsonCompat(TARGET_DIR);', 'patchRestJsonCompat(TARGET_DIR);\n'])
    assert.ok(serverSource.includes(call));
});

const VRF_KEYS = ['strictVrfPublicKeyCheck', 'vrfGammaSubgroupCheck'];
function vrfFunctions(globals = {}) {
  const names = ['versionHasVrfForkHeights', 'vrfForkHeights', 'applyVrfForkHeights', 'upsertIniSectionProperty'];
  return evaluate(names.map(n => 'export ' + serverFunction(n)).join('\n'),
    { fs, path, VRF_FORK_HEIGHT_KEYS: VRF_KEYS, broadcastLog() {}, ...globals });
}
const v311 = { id: 'v311', configPatches: [{ file: 'config-network.properties', section: '[fork_heights]', props: { uniqueAggregateTransactionHash: '0', strictVrfPublicKeyCheck: '1', vrfGammaSubgroupCheck: '1' } }] };
const v3 = { id: 'v3', configPatches: [{ file: 'config-network.properties', section: '[fork_heights]', props: { uniqueAggregateTransactionHash: '0' } }] };

test('only 1.0.3.11 carries the VRF fork heights, with official values on public networks', () => {
  const { versionHasVrfForkHeights, vrfForkHeights } = vrfFunctions();
  assert.equal(versionHasVrfForkHeights(v311), true);
  assert.equal(versionHasVrfForkHeights(v3), false);
  assert.deepEqual({ ...vrfForkHeights('mainnet') }, { strictVrfPublicKeyCheck: "5'952'255", vrfGammaSubgroupCheck: "5'967'570" });
  assert.deepEqual({ ...vrfForkHeights('testnet') }, { strictVrfPublicKeyCheck: "3'888'648", vrfGammaSubgroupCheck: "3'904'683" });
  assert.deepEqual({ ...vrfForkHeights('bootstrap') }, { strictVrfPublicKeyCheck: '1', vrfGammaSubgroupCheck: '1' });
  for (const id of ["id: 'v3'", "id: 'v37'", "id: 'v2'"]) {
    const block = serverSource.slice(serverSource.indexOf(id), serverSource.indexOf('],\n  },', serverSource.indexOf(id)));
    for (const key of VRF_KEYS) assert.ok(block.includes(`'${key}'`), `${id} must remove ${key}`);
  }
  const fallback = evaluate('export ' + serverFunction('getOfficialForkHeightsFallback'), { vrfForkHeights }).getOfficialForkHeightsFallback;
  assert.equal(fallback('mainnet').strictVrfPublicKeyCheck, "5'952'255");
  assert.equal(fallback('testnet').vrfGammaSubgroupCheck, "3'904'683");
});

test('VRF fork heights are forced per network in node and REST configs, and removed for older versions', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bnl-vrf-'));
  try {
    const files = ['nodes/api-node-0/server-config/resources', 'nodes/api-node-0/broker-config/resources', 'gateways/rest-gateway/api-node-config']
      .map(d => path.join(root, d, 'config-network.properties'));
    // A template default (1) left in a mainnet config must become the official height.
    const original = "[chain]\na = 1\n\n[fork_heights]\nuniqueAggregateTransactionHash = 4'759'100\nstrictVrfPublicKeyCheck = 1\n\n[plugin:x]\nb = 2\n";
    for (const f of files) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, original); }
    const { applyVrfForkHeights } = vrfFunctions();
    applyVrfForkHeights(root, v311, 'mainnet');
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      const forks = text.slice(text.indexOf('[fork_heights]'), text.indexOf('[plugin:x]'));
      assert.match(forks, /^strictVrfPublicKeyCheck = 5'952'255$/m);
      assert.match(forks, /^vrfGammaSubgroupCheck = 5'967'570$/m);
      assert.match(forks, /^uniqueAggregateTransactionHash = 4'759'100$/m);
    }
    applyVrfForkHeights(root, v311, 'bootstrap');
    for (const f of files) assert.match(fs.readFileSync(f, 'utf8'), /^strictVrfPublicKeyCheck = 1$/m);
    applyVrfForkHeights(root, v3, 'mainnet');
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      assert.doesNotMatch(text, /vrf/i);
      assert.match(text, /^b = 2$/m);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('mainnet/testnet nodes on 1.0.3.9 move to 1.0.3.11 and record it; custom networks keep their version', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bnl-upgrade-'));
  const yaml = require('js-yaml');
  try {
    const presetPath = path.join(root, 'custom-preset.yml');
    const metaPath = path.join(root, 'ui-meta.json');
    const versions = [{ id: 'v3', serverImage: 'symbolplatform/symbol-server:gcc-1.0.3.9' }, { id: 'v311', serverImage: 'symbolplatform/symbol-server:gcc-1.0.3.11' }];
    const funcs = evaluate('export ' + serverFunction('resolveVersion') + '\nexport ' + serverFunction('resolveVersionInner'), {
      fs, yaml, PRESET_PATH: presetPath, UI_META_PATH: metaPath, CATAPULT_VERSIONS: versions, broadcastLog() {},
      applyCustomConfigValueOverrides() {},
      parseJsonFile: f => JSON.parse(fs.readFileSync(f, 'utf8')),
    });
    const reset = () => {
      fs.writeFileSync(presetPath, yaml.dump({ symbolServerImage: 'symbol-server-patched:gcc-1.0.3.9', symbolServerToolsImage: 'symbolplatform/symbol-server:gcc-1.0.3.9' }));
      fs.writeFileSync(metaPath, JSON.stringify({ catapultVersion: 'v3', symbolServerImage: 'symbolplatform/symbol-server:gcc-1.0.3.9' }));
    };
    reset();
    assert.equal(funcs.resolveVersion('bootstrap').id, 'v3');
    assert.equal(funcs.resolveVersion().id, 'v3');
    for (const preset of ['mainnet', 'testnet']) {
      reset();
      assert.equal(funcs.resolveVersion(preset).id, 'v311');
      assert.deepEqual(yaml.load(fs.readFileSync(presetPath, 'utf8')),
        { symbolServerImage: versions[1].serverImage, symbolServerToolsImage: versions[1].serverImage });
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      assert.equal(meta.catapultVersion, 'v311');
      assert.equal(meta.symbolServerImage, versions[1].serverImage);
      // Later starts resolve 1.0.3.11 straight from the preset.
      assert.equal(funcs.resolveVersionInner().id, 'v311');
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('both start paths force the VRF heights after hardening and older versions strip them from templates', () => {
  assert.ok(serverSource.includes('hardenGeneratedConfigs(TARGET_DIR, restartVersion);\n        applyVrfForkHeights(TARGET_DIR, restartVersion, basePreset);'));
  assert.ok(serverSource.includes('hardenGeneratedConfigs(TARGET_DIR, version);\n      applyVrfForkHeights(TARGET_DIR, version, basePreset);'));
  assert.ok(serverSource.includes('const restartVersion = resolveVersion(basePreset);'));
  assert.ok(serverSource.includes('const version = resolveVersion(basePreset);'));
  assert.ok(serverFunction('patchMustacheTemplates').includes('if (!versionHasVrfForkHeights(version))'));
  const frontend = fs.readFileSync(path.join(__dirname, '../frontend/src/constants.ts'), 'utf8');
  assert.equal((frontend.match(/catapultVersion: 'v311'/g) ?? []).length, 3);
});

test('custom images opt in to the 1.0.3.11 patches only when CUSTOM_CONFIG_PATCHES names both VRF keys', () => {
  const block = serverSource.slice(serverSource.indexOf('if (process.env.CUSTOM_SERVER_IMAGE) {'));
  assert.ok(block.includes('const base = wantsVrf ? v311 : v3;'));
  assert.ok(block.includes('configPatches: base.configPatches,'));
  assert.ok(block.includes('removeProps: base.removeProps,'));
  // The helpers run at module load inside that block, so they must be declared before it.
  assert.ok(serverSource.indexOf('const VRF_FORK_HEIGHT_KEYS') < serverSource.indexOf('if (process.env.CUSTOM_SERVER_IMAGE) {'));
});

test('the REST image is applied on mainnet/testnet, where the preset has no server image', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bnl-rest-image-'));
  const yaml = require('js-yaml');
  try {
    const presetPath = path.join(root, 'custom-preset.yml');
    fs.mkdirSync(path.join(root, 'docker'));
    const compose = path.join(root, 'docker/docker-compose.yml');
    const original = 'services:\n  node:\n    image: symbol-server-patched:gcc-1.0.3.11\n  rest-gateway:\n    image: symbolplatform/symbol-rest:2.4.3\n';
    fs.writeFileSync(compose, original);
    fs.writeFileSync(presetPath, yaml.dump({ symbolRestImage: 'symbolplatform/symbol-rest:2.5.2' }));
    const { forceCorrectDockerComposeImages } = evaluate('export ' + serverFunction('forceCorrectDockerComposeImages'),
      { fs, path, yaml, PRESET_PATH: presetPath, broadcastLog() {} });
    forceCorrectDockerComposeImages(root);
    assert.equal(fs.readFileSync(compose, 'utf8'), original.replace('symbol-rest:2.4.3', 'symbol-rest:2.5.2'));
    fs.writeFileSync(presetPath, yaml.dump({}));
    forceCorrectDockerComposeImages(root);
    assert.match(fs.readFileSync(compose, 'utf8'), /symbol-rest:2\.5\.2/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
