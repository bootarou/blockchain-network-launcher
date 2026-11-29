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

const BNL_1011 = 'nftdrive/bnl-catapult-server:1.0.3.11-cf1-ebp';
const BNL_FPG = 'nftdrive/bnl-catapult-server:1.0.3.9-cf1-ebp-fpg';
const BNL_EBP = 'nftdrive/bnl-catapult-server:1.0.3.9-cf1-ebp';
const VRF_KEYS = ['strictVrfPublicKeyCheck', 'vrfGammaSubgroupCheck'];
const vrfHelpers = evaluate(['imageHasVrfForkHeights', 'vrfForkHeightsPatch', 'withoutRemovedKeys']
  .map(name => 'export ' + serverFunction(name)).join('\n'));

test('only BNL images on catapult 1.0.3.11+ need the VRF fork heights', () => {
  const { imageHasVrfForkHeights } = vrfHelpers;
  for (const image of [BNL_1011, 'nftdrive-bnl-catapult-server-patched:1.0.3.11-cf1-ebp', 'nftdrive/bnl-catapult-server:1.0.3.12-cf1-ebp',
    'nftdrive/bnl-catapult-server:1.0.4.0-cf1-ebp', 'nftdrive/bnl-catapult-server:1.0.3.11'])
    assert.equal(imageHasVrfForkHeights(image), true, image);
  for (const image of [BNL_FPG, BNL_EBP, 'nftdrive/bnl-catapult-server:1.0.3.9-cf1', 'nftdrive/bnl-catapult-server:1.0.3.10-cf1-ebp',
    'symbolplatform/symbol-server:gcc-1.0.3.11', 'symbolplatform/symbol-server:gcc-1.0.3.9', 'catapult-server-bnl:local',
    // PQC uses iVRF instead of ECVRF, so the ECVRF fork heights never apply.
    'nftdrive/bnl-catapult-server-pqc:1.0.3.9-bnl-ebp', 'nftdrive/bnl-catapult-server-pqc:1.0.3.9-bnl-ebp-fpg',
    'nftdrive/bnl-catapult-server-pqc:1.0.3.11-bnl-ebp', 'nftdrive-bnl-catapult-server-pqc-patched:1.0.3.12-bnl',
    'nftdrive/bnl-catapult-server:1.0.3.11-pqc'])
    assert.equal(imageHasVrfForkHeights(image), false, image);
});

test('VRF fork heights use official values on public networks and 1 on private networks', () => {
  const { vrfForkHeightsPatch } = vrfHelpers;
  assert.deepEqual({ ...vrfForkHeightsPatch('mainnet').props }, { strictVrfPublicKeyCheck: "5'952'255", vrfGammaSubgroupCheck: "5'967'570" });
  assert.deepEqual({ ...vrfForkHeightsPatch('testnet').props }, { strictVrfPublicKeyCheck: "3'888'648", vrfGammaSubgroupCheck: "3'904'683" });
  for (const preset of ['', 'bootstrap', undefined])
    assert.deepEqual({ ...vrfForkHeightsPatch(preset).props }, { strictVrfPublicKeyCheck: '1', vrfGammaSubgroupCheck: '1' });
  assert.equal(vrfForkHeightsPatch().section, '[fork_heights]');
  assert.equal(vrfForkHeightsPatch().file, 'config-network.properties');
  // Every official version strips the keys: their loaders reject unknown fork heights.
  for (const id of ["id: 'v3'", "id: 'v37'", "id: 'v2'"]) {
    const block = serverSource.slice(serverSource.indexOf(id), serverSource.indexOf('],\n  },', serverSource.indexOf(id)));
    for (const key of VRF_KEYS) assert.ok(block.includes(`'${key}'`), `${id} must remove ${key}`);
  }
});

test('1.0.3.11 is the default while existing EBP and FPG presets retain their image without VRF keys', () => {
  assert.ok(serverSource.includes(`const DEFAULT_BNL_SERVER_IMAGE = '${BNL_1011}'`));
  const frontend = fs.readFileSync(path.join(__dirname, '../frontend/src/constants.ts'), 'utf8');
  assert.ok(frontend.includes(`const DEFAULT_BNL_SERVER_IMAGE = '${BNL_1011}'`));
  let current;
  const { resolveVersionInner } = evaluate('export ' + serverFunction('resolveVersionInner'), {
    fs: { existsSync: () => true, readFileSync: () => '' }, yaml: { load: () => ({ symbolServerImage: current }) },
    PRESET_PATH: 'unused', DEFAULT_BNL_SERVER_IMAGE: BNL_1011, LEGACY_BNL_SERVER_IMAGES: [BNL_EBP, BNL_FPG],
    structuredClone, broadcastLog() {}, withoutRemovedKeys: vrfHelpers.withoutRemovedKeys,
    CATAPULT_VERSIONS: [
      { id: 'v3', serverImage: 'symbolplatform/symbol-server:gcc-1.0.3.9', configPatches: [],
        removeProps: [{ file: 'config-network.properties', keys: ['emptyBlockPolicy', ...VRF_KEYS] }] },
      { id: 'custom', serverImage: BNL_1011, removeProps: [] },
    ],
    builtinPatchesForImage: () => [{ props: { emptyBlockPolicy: 'normal' } }],
  });
  for (const legacy of [BNL_EBP, BNL_FPG, 'nftdrive-bnl-catapult-server-patched:1.0.3.9-cf1-ebp-fpg']) {
    current = legacy;
    const version = resolveVersionInner();
    assert.equal(version.serverImage, legacy.includes('patched') ? BNL_FPG : legacy);
    assert.equal(version.id, 'custom-legacy-ebp');
    assert.equal(version.postGenPatches[0].props.emptyBlockPolicy, 'normal');
    assert.deepEqual(Array.from(version.removeProps[0].keys), VRF_KEYS);
  }
  current = BNL_1011;
  assert.equal(resolveVersionInner().id, 'custom');
});

test('official networks run official 1.0.3.11 (1.0.3.9 is moved to it), BNL 1.0.3.11 or existing FPG', () => {
  let image = BNL_1011;
  const logs = [], upgrades = [];
  const v311 = { id: 'v311', serverImage: 'symbolplatform/symbol-server:gcc-1.0.3.11',
    configPatches: [{ file: 'config-network.properties', section: '[fork_heights]', props: { strictVrfPublicKeyCheck: '1', vrfGammaSubgroupCheck: '1' } }],
    removeProps: [{ file: 'config-network.properties', keys: ['emptyBlockPolicy', 'other'] }] };
  const v3 = { id: 'v3', configPatches: [], removeProps: [{ file: 'config-network.properties', keys: ['emptyBlockPolicy', 'other', ...VRF_KEYS] }] };
  const { officialNetworkVersion } = evaluate('export ' + serverFunction('officialNetworkVersion'), {
    fs: { readFileSync: () => '' }, yaml: { load: () => (image === undefined ? {} : { symbolServerImage: image }) },
    PRESET_PATH: 'unused', CATAPULT_VERSIONS: [v3, v311], structuredClone, DEFAULT_BNL_SERVER_IMAGE: BNL_1011,
    VRF_FORK_HEIGHT_KEYS: VRF_KEYS, ...vrfHelpers, broadcastLog: m => logs.push(m), recordVersionUpgrade: v => upgrades.push(v.id),
  });
  const heights = { mainnet: ["5'952'255", "5'967'570"], testnet: ["3'888'648", "3'904'683"] };
  for (const preset of ['mainnet', 'testnet']) {
    const v = officialNetworkVersion(preset);
    assert.equal(v.id, 'custom-public-bnl');
    assert.equal(v.serverImage, image);
    assert.equal(v.needsOpenSslPatch, false);
    assert.equal(v.postGenPatches[0].props.chainFinalizationHeight, '0');
    assert.equal(v.postGenPatches[0].props.emptyBlockPolicy, 'normal');
    assert.equal(v.postGenPatches[1].section, '[fork_heights]');
    assert.deepEqual([v.postGenPatches[1].props.strictVrfPublicKeyCheck, v.postGenPatches[1].props.vrfGammaSubgroupCheck], heights[preset]);
    assert.deepEqual(Array.from(v.removeProps[0].keys), ['other']);
  }
  assert.equal(logs.length, 0);
  image = BNL_FPG;
  const fpg = officialNetworkVersion('mainnet');
  assert.equal(fpg.serverImage, BNL_FPG);
  assert.equal(fpg.postGenPatches.length, 1);
  assert.deepEqual(Array.from(fpg.removeProps[0].keys), ['other', ...VRF_KEYS]);
  assert.match(logs.at(-1), /VRF/);
  for (image of ['arbitrary/image:latest', BNL_EBP, 'symbolplatform/symbol-server:gcc-1.0.3.7'])
    assert.throws(() => officialNetworkVersion('mainnet'), /Unsupported/);
  assert.equal(officialNetworkVersion('bootstrap'), undefined);
  for (image of ['symbolplatform/symbol-server:gcc-1.0.3.11', 'symbol-server-patched:gcc-1.0.3.11', undefined]) {
    assert.equal(officialNetworkVersion('mainnet').id, 'v311');
  }
  assert.equal(upgrades.length, 0);
  for (image of ['symbolplatform/symbol-server:gcc-1.0.3.9', 'symbol-server-patched:gcc-1.0.3.9']) {
    assert.equal(officialNetworkVersion('testnet').id, 'v311');
  }
  assert.deepEqual(upgrades, ['v311', 'v311']);
  assert.match(logs.at(-1), /1\.0\.3\.9 lacks the VRF fixes/);
});

test('official fallback fork heights include the VRF forks', () => {
  const { getOfficialForkHeightsFallback } = evaluate('export ' + serverFunction('getOfficialForkHeightsFallback'), vrfHelpers);
  assert.equal(getOfficialForkHeightsFallback('mainnet').vrfGammaSubgroupCheck, "5'967'570");
  assert.equal(getOfficialForkHeightsFallback('testnet').strictVrfPublicKeyCheck, "3'888'648");
  assert.deepEqual({ ...getOfficialForkHeightsFallback('bootstrap') }, {});
});

test('generated configs gain the VRF keys for 1.0.3.11 and lose them when switching back', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bnl-vrf-'));
  try {
    const files = ['server-config', 'broker-config'].map(d => path.join(root, 'nodes/api-node-0', d, 'resources/config-network.properties'));
    const original = "[chain]\nchainFinalizationHeight = 0\n\n[fork_heights]\nuniqueAggregateTransactionHash = 0\n\n[plugin:x]\na = 1\n";
    for (const f of files) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, original); }
    const { patchGeneratedConfigs } = evaluate('export ' + serverFunction('patchGeneratedConfigs'), {
      fs, path, yaml: require('js-yaml'), broadcastLog() {},
    });
    const removeProps = [{ file: 'config-network.properties', keys: VRF_KEYS }];
    patchGeneratedConfigs(root, { configPatches: [], postGenPatches: [vrfHelpers.vrfForkHeightsPatch()],
      removeProps: vrfHelpers.withoutRemovedKeys(removeProps, VRF_KEYS) });
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      const forkHeights = text.slice(text.indexOf('[fork_heights]'), text.indexOf('[plugin:x]'));
      assert.match(forkHeights, /^strictVrfPublicKeyCheck = 1$/m);
      assert.match(forkHeights, /^vrfGammaSubgroupCheck = 1$/m);
    }
    patchGeneratedConfigs(root, { configPatches: [], postGenPatches: [], removeProps });
    for (const f of files) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /Vrf|vrf/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('switching between official, 1.0.3.11 and FPG updates generated preset and both Catapult containers', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bnl-public-image-'));
  const yaml = require('js-yaml');
  try {
    const official = 'symbolplatform/symbol-server:gcc-1.0.3.9';
    fs.mkdirSync(path.join(root, 'docker'));
    fs.writeFileSync(path.join(root, 'custom-preset.yml'), '{}');
    fs.writeFileSync(path.join(root, 'preset.yml'), yaml.dump({ symbolServerImage: official, nodes: [{ serverImage: official, brokerImage: official }] }));
    const compose = path.join(root, 'docker/docker-compose.yml');
    fs.writeFileSync(compose, yaml.dump({ services: { node: { image: official }, broker: { image: official }, db: { image: 'mongo:5.0.15' } } }));
    const funcs = evaluate('export ' + serverFunction('rewriteGeneratedPresetImages') + '\nexport ' + serverFunction('patchDockerComposeImages'), {
      fs, path, yaml, SHARED_DIR: root, broadcastLog() {}, KNOWN_BNL_SERVER_IMAGES: [BNL_1011, BNL_EBP, BNL_FPG],
    });
    for (const image of [BNL_1011, official, BNL_FPG, BNL_1011, official]) {
      funcs.rewriteGeneratedPresetImages(root, { serverImage: image }, image);
      funcs.patchDockerComposeImages(root, { serverImage: image }, image);
      const preset = yaml.load(fs.readFileSync(path.join(root, 'preset.yml'), 'utf8'));
      const services = yaml.load(fs.readFileSync(compose, 'utf8')).services;
      assert.equal(preset.symbolServerImage, image);
      assert.equal(preset.nodes[0].brokerImage, image);
      assert.equal(services.node.image, image);
      assert.equal(services.broker.image, image);
      assert.equal(services.db.image, 'mongo:5.0.15');
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Share metadata exposes custom fields for UI and subsequent Start save without overriding preset fields', () => {
  const { mergeCustomConfigMetadata } = evaluate('export ' + serverFunction('mergeCustomConfigMetadata'));
  // ZIP ui-meta.json round trip. Start saves top-level form fields only.
  const meta = JSON.parse(JSON.stringify({ catapultVersion: 'custom', customConfigValues: {
    chainFinalizationHeight: '5000', emptyBlockPolicy: 'normal', emptyBlockHeartbeatInterval: '86400s',
  } }));
  const imported = mergeCustomConfigMetadata({ symbolServerImage: 'nftdrive/bnl-catapult-server:1.0.3.9-cf1-ebp' }, meta);
  const saved = {};
  for (const key of Object.keys(meta.customConfigValues)) saved[key] = String(imported[key]);
  assert.deepEqual(saved, meta.customConfigValues);
  assert.equal(imported.symbolServerImage, 'nftdrive/bnl-catapult-server:1.0.3.9-cf1-ebp');
  assert.equal(mergeCustomConfigMetadata({ chainFinalizationHeight: '6000' }, meta).chainFinalizationHeight, '6000');
  assert.equal(mergeCustomConfigMetadata({ host: 'local' }, {}).host, 'local');
  for (const policy of ['heartbeat', 'suppress']) {
    meta.customConfigValues.emptyBlockPolicy = policy;
    assert.equal(mergeCustomConfigMetadata({}, meta).emptyBlockPolicy, policy);
  }
});

test('saved custom policy replaces heartbeat in both node roles and REST without changing fork defaults', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bnl-policy-apply-'));
  try {
    const meta = path.join(root, 'meta.json');
    fs.writeFileSync(meta, JSON.stringify({ customConfigValues: { emptyBlockPolicy: 'normal', uniqueAggregateTransactionHash: '0' } }));
    const files = ['nodes/api-node-0/server-config/resources', 'nodes/api-node-0/broker-config/resources', 'gateways/rest-gateway/api-node-config']
      .map(dir => path.join(root, dir, 'config-network.properties'));
    const original = "[chain]\nemptyBlockPolicy = heartbeat\nemptyBlockHeartbeatInterval = 86400s\n[fork_heights]\nuniqueAggregateTransactionHash = 2'742'000\n";
    for (const file of files) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, original); }
    const { applySavedCustomConfigValues } = evaluate(serverFunction('upsertIniSectionProperty') + '\nexport ' + serverFunction('applySavedCustomConfigValues'), {
      fs, path, UI_META_PATH: meta, parseJsonFile: f => JSON.parse(fs.readFileSync(f, 'utf8')), broadcastLog() {},
    });
    const version = { postGenPatches: [{ file: 'config-network.properties', section: '[chain]', props: { emptyBlockPolicy: 'normal', emptyBlockHeartbeatInterval: '86400s' } }] };
    applySavedCustomConfigValues(root, version);
    for (const file of files) assert.equal(fs.readFileSync(file, 'utf8'), original.replace('= heartbeat', '= normal'));
    fs.writeFileSync(meta, JSON.stringify({ customConfigValues: { emptyBlockPolicy: 'suppress', chainFinalizationHeight: '5000' } }));
    applySavedCustomConfigValues(root, { ...version, id: 'custom-public-bnl' });
    for (const file of files) assert.equal(fs.readFileSync(file, 'utf8'), original.replace('= heartbeat', '= normal'));
    fs.writeFileSync(meta, JSON.stringify({ customConfigValues: {} }));
    applySavedCustomConfigValues(root, version);
    for (const file of files) assert.equal(fs.readFileSync(file, 'utf8'), original.replace('= heartbeat', '= normal'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('empty block policy defaults to normal and preserves an existing chain policy', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bnl-policy-'));
  try {
    const meta = path.join(root, '.ui-meta.json');
    const defaults = [{ file: 'config-network.properties', section: '[chain]', props: { emptyBlockPolicy: 'normal' } }];
    const { applyCustomConfigValueOverrides } = evaluate(
      serverFunction('preserveExistingEmptyBlockPolicy') + '\nexport ' + serverFunction('applyCustomConfigValueOverrides'),
      { fs, path, TARGET_DIR: root, UI_META_PATH: meta, CUSTOM_EXTRA_PATCH_DEFAULTS: defaults,
        parseJsonFile: f => JSON.parse(fs.readFileSync(f, 'utf8')), broadcastLog() {} });
    const version = () => ({ postGenPatches: JSON.parse(JSON.stringify(defaults)) });
    let v = version(); applyCustomConfigValueOverrides(v);
    assert.equal(v.postGenPatches[0].props.emptyBlockPolicy, 'normal');
    const node = path.join(root, 'nodes/api-node-0');
    fs.mkdirSync(path.join(node, 'data'), { recursive: true });
    const height = Buffer.alloc(8); height.writeBigUInt64LE(2n);
    fs.writeFileSync(path.join(node, 'data/index.dat'), height);
    for (const role of ['server', 'broker']) {
      const dir = path.join(node, role + '-config/resources');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'config-network.properties'), '[chain]\nemptyBlockPolicy = heartbeat\n');
    }
    v = version(); applyCustomConfigValueOverrides(v);
    assert.equal(v.postGenPatches[0].props.emptyBlockPolicy, 'heartbeat');
    assert.equal(JSON.parse(fs.readFileSync(meta)).customConfigValues.emptyBlockPolicy, 'heartbeat');
    for (const policy of ['normal', 'suppress', 'heartbeat']) {
      fs.writeFileSync(meta, JSON.stringify({ customConfigValues: { emptyBlockPolicy: policy } }));
      v = version(); applyCustomConfigValueOverrides(v);
      assert.equal(v.postGenPatches[0].props.emptyBlockPolicy, policy);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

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


const vrfApply = evaluate(['versionHasVrfForkHeights', 'applyVrfForkHeights', 'upsertIniSectionProperty', 'vrfForkHeightsPatch']
  .map(n => 'export ' + serverFunction(n)).join('\n'), { fs, path, VRF_FORK_HEIGHT_KEYS: VRF_KEYS, broadcastLog() {} });
const ver311 = { id: 'v311', configPatches: [{ file: 'config-network.properties', section: '[fork_heights]', props: { strictVrfPublicKeyCheck: '1', vrfGammaSubgroupCheck: '1' } }] };
const ver3 = { id: 'v3', configPatches: [{ file: 'config-network.properties', section: '[fork_heights]', props: { uniqueAggregateTransactionHash: '0' } }] };
const verBnl = { id: 'custom', configPatches: ver3.configPatches, postGenPatches: [vrfHelpers.vrfForkHeightsPatch()] };

test('a version needs the VRF keys when either its template or its post-generation patches carry them', () => {
  const { versionHasVrfForkHeights } = vrfApply;
  assert.equal(versionHasVrfForkHeights(ver311), true);
  assert.equal(versionHasVrfForkHeights(verBnl), true);
  assert.equal(versionHasVrfForkHeights(ver3), false);
  assert.equal(versionHasVrfForkHeights({ ...ver3, postGenPatches: [{ file: 'config-network.properties', section: '[chain]', props: { emptyBlockPolicy: 'normal' } }] }), false);
});

test('VRF fork heights are forced per network in node and REST configs, and removed for older versions', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bnl-vrf-apply-'));
  try {
    const files = ['nodes/api-node-0/server-config/resources', 'nodes/api-node-0/broker-config/resources', 'gateways/rest-gateway/api-node-config']
      .map(d => path.join(root, d, 'config-network.properties'));
    const original = "[chain]\na = 1\n\n[fork_heights]\nuniqueAggregateTransactionHash = 4'759'100\nstrictVrfPublicKeyCheck = 1\n\n[plugin:x]\nb = 2\n";
    for (const f of files) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, original); }
    vrfApply.applyVrfForkHeights(root, ver311, 'mainnet');
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      const forks = text.slice(text.indexOf('[fork_heights]'), text.indexOf('[plugin:x]'));
      assert.match(forks, /^strictVrfPublicKeyCheck = 5'952'255$/m);
      assert.match(forks, /^vrfGammaSubgroupCheck = 5'967'570$/m);
    }
    vrfApply.applyVrfForkHeights(root, verBnl, 'bootstrap');
    for (const f of files) assert.match(fs.readFileSync(f, 'utf8'), /^vrfGammaSubgroupCheck = 1$/m);
    vrfApply.applyVrfForkHeights(root, ver3, 'mainnet');
    for (const f of files) { const t = fs.readFileSync(f, 'utf8'); assert.doesNotMatch(t, /vrf/i); assert.match(t, /^b = 2$/m); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('BNL 1.0.3.11 takes the 1.0.3.11 template patches so nemgen can create a network', () => {
  const block = serverSource.slice(serverSource.indexOf("const v311 = CATAPULT_VERSIONS.find((v) => v.id === 'v311')!;"));
  assert.ok(block.includes('configPatches: vrf ? v311.configPatches : v3.configPatches,'));
  assert.ok(serverSource.indexOf('const VRF_FORK_HEIGHT_KEYS') < serverSource.indexOf("const v311 = CATAPULT_VERSIONS.find((v) => v.id === 'v311')!;"));
  assert.ok(serverFunction('patchMustacheTemplates').includes('if (!versionHasVrfForkHeights(version))'));
  assert.ok(serverSource.includes('hardenGeneratedConfigs(TARGET_DIR, restartVersion);\n        applyVrfForkHeights(TARGET_DIR, restartVersion, basePreset);'));
  assert.ok(serverSource.includes('hardenGeneratedConfigs(TARGET_DIR, version);\n      applyVrfForkHeights(TARGET_DIR, version, basePreset);'));
  const frontend = fs.readFileSync(path.join(__dirname, '../frontend/src/constants.ts'), 'utf8');
  assert.equal((frontend.match(/catapultVersion: 'v311'/g) ?? []).length, 3);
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

test('joining a BNL network by URL picks the BNL image whatever version the node reports', () => {
  const versions = [
    { id: 'v311', symbolServerImage: 'symbolplatform/symbol-server:gcc-1.0.3.11' },
    { id: 'v3', symbolServerImage: 'symbolplatform/symbol-server:gcc-1.0.3.9' },
    { id: 'custom', symbolServerImage: BNL_1011 },
  ];
  const constants = { DEFAULT_PRESET: {}, CATAPULT_VERSIONS: versions, DEFAULT_BNL_SERVER_IMAGE: BNL_1011,
    OFFICIAL_MAINNET_GENERATION_HASH: 'MAIN', OFFICIAL_TESTNET_GENERATION_HASH: 'TEST' };
  const source = fs.readFileSync(path.join(__dirname, '../frontend/src/lib/utils.ts'), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
  const mod = {};
  vm.runInNewContext(compiled, { exports: mod, Buffer, console,
    require: id => id === '../constants' ? constants : id === 'clsx' ? { clsx: () => '' } : { twMerge: () => '' } });
  const { networkPropertiesToConfig, bnlVersionForChain } = mod;
  const join = (chain, version, genHash = 'ABC') => networkPropertiesToConfig(
    { network: { identifier: 'testnet', generationHashSeed: genHash }, chain, plugins: {} },
    { version, networkIdentifier: 152, networkGenerationHashSeed: genHash }, []);
  const bnlChain = { chainFinalizationHeight: '0', emptyBlockPolicy: 'heartbeat', emptyBlockHeartbeatInterval: '120s' };
  // BNL 1.0.3.11-cf1-ebp reports 1.0.3.9 today and 1.0.3.11 after the version bump.
  for (const version of [16777993, 16777995, 0]) {
    const cfg = join(bnlChain, version);
    assert.equal(cfg.catapultVersion, 'custom');
    assert.equal(cfg.symbolServerImage, BNL_1011);
    assert.equal(cfg.emptyBlockPolicy, 'heartbeat');
    assert.equal(cfg.emptyBlockHeartbeatInterval, '120s');
    assert.equal(cfg.chainFinalizationHeight, '0');
  }
  // Official builds keep version-based detection, and official networks never pick BNL.
  assert.equal(join({}, 16777995).catapultVersion, 'v311');
  assert.equal(join({}, 16777993).catapultVersion, 'v3');
  assert.equal(join({}, 16777993).emptyBlockPolicy, undefined);
  assert.equal(join(bnlChain, 16777993, 'MAIN').catapultVersion, 'v311');
  // emptyBlockPolicy requires an -ebp image; without a BNL choice, fall back to version detection.
  versions[2] = { id: 'custom', symbolServerImage: 'nftdrive/bnl-catapult-server:1.0.3.9-cf1' };
  assert.equal(bnlVersionForChain(bnlChain), undefined);
  assert.equal(bnlVersionForChain({ chainFinalizationHeight: '0' }).id, 'custom');
  assert.equal(join(bnlChain, 16777993).catapultVersion, 'v3');
});
