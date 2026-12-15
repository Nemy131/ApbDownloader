'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const MT = require('../src/mmdtools');

test('parseVersion and supported', () => {
  assert.deepEqual(MT.parseVersion('4.2.3 LTS'), [4, 2, 3]);
  assert.deepEqual(MT.parseVersion('Blender 4.5'), [4, 5, 0]);
  assert.equal(MT.parseVersion('blender'), null);
  assert.equal(MT.supported([4, 2, 0]), true);
  assert.equal(MT.supported([5, 0, 1]), true);
  assert.equal(MT.supported([4, 1, 9]), false);
  assert.equal(MT.supported(null), false);
});

test('candidates: custom path only in mode 2, otherwise newest folder first', () => {
  const exists = () => true;
  assert.deepEqual(MT.candidates({ ini: { BlenderMode: '2', BlenderPath: 'D:\\B\\blender.exe' }, env: {}, exists }), ['D:\\B\\blender.exe']);
  const env = { ProgramFiles: 'PF' };
  const list = dir => dir === path.join('PF', 'Blender Foundation') ? ['Blender 3.6', 'Blender 4.5', 'Blender 4.2'] : [];
  const only = f => /Blender \d/.test(f);
  const r = MT.candidates({ ini: {}, env, exists: only, list });
  assert.deepEqual(r.map(f => path.basename(path.dirname(f))), ['Blender 4.5', 'Blender 4.2', 'Blender 3.6']);
});

test('parseProbe / missingTools / brokenTools', () => {
  const ok = MT.parseProbe('OK\t4.2.3 LTS\tbpy.ops.mmd_tools.import_model\n');
  assert.deepEqual(ok, { ok: true, version: '4.2.3 LTS', info: 'bpy.ops.mmd_tools.import_model' });
  assert.equal(MT.missingTools(ok), false);
  assert.equal(MT.brokenTools(ok), false);
  const miss = MT.parseProbe('FAIL\t4.2.3\tmmd_tools 또는 Cats 애드온이 설치되어 있지 않음');
  assert.equal(MT.missingTools(miss), true);
  assert.equal(MT.brokenTools(miss), false);
  const broken = MT.parseProbe('FAIL\t4.2.3\tmmd_tools 임포트 오퍼레이터 없음 (활성화 시도: bl_ext.user_default.mmd_tools: error)');
  assert.equal(MT.missingTools(broken), false);
  assert.equal(MT.brokenTools(broken), true);
  const fbx = MT.parseProbe('FAIL\t4.2\tFBX 익스포터(io_scene_fbx)를 사용할 수 없음');
  assert.equal(MT.missingTools(fbx), false);
  assert.equal(MT.brokenTools(fbx), false);
  assert.equal(MT.missingTools(null), false);
  assert.equal(MT.brokenTools(null), false);
  assert.equal(MT.parseProbe('garbage'), null);
});

const SHA = 'a'.repeat(64);
const listing = extra => ({ data: [{ id: 'other' }, { id: 'mmd_tools', version: '4.5.14', archive_hash: 'sha256:' + SHA, archive_size: 10, archive_url: 'https://extensions.blender.org/download/sha256:' + SHA + '/add-on-mmd-tools-v4.5.14.zip', ...extra }] });

test('pickRelease accepts only the official host with a SHA-256', () => {
  assert.deepEqual(MT.pickRelease(listing()), { version: '4.5.14', url: 'https://extensions.blender.org/download/sha256:' + SHA + '/add-on-mmd-tools-v4.5.14.zip', sha256: SHA, size: 10 });
  assert.equal(MT.pickRelease(listing({ archive_url: 'https://evil.example/x.zip' })), null);
  assert.equal(MT.pickRelease(listing({ archive_url: 'http://extensions.blender.org/x.zip' })), null);
  assert.equal(MT.pickRelease(listing({ archive_hash: 'md5:1' })), null);
  assert.equal(MT.pickRelease({ data: [] }), null);
});

test('findRelease refuses Blender older than 4.2 and queries by version', async () => {
  await assert.rejects(MT.findRelease('3.6.5', { fetcher: async () => { throw new Error('no call'); } }), /4\.2 이상/);
  let asked = '';
  const r = await MT.findRelease('4.2.3 LTS', { fetcher: async url => { asked = url; return { ok: true, json: async () => listing() }; } });
  assert.match(asked, /blender_version=4\.2\.3&platform=windows-x64$/);
  assert.equal(r.version, '4.5.14');
});

test('download verifies size and SHA-256', async () => {
  const body = Buffer.from('mmd-tools!');
  const sha256 = crypto.createHash('sha256').update(body).digest('hex');
  const fetcher = async () => ({ ok: true, arrayBuffer: async () => body });
  const dir = path.join(require('node:os').tmpdir(), 'apb-mmd-test-' + process.pid);
  const file = await MT.download({ version: '4.5.14', url: 'u', sha256, size: body.length }, dir, { fetcher });
  assert.equal(require('node:fs').readFileSync(file, 'utf8'), 'mmd-tools!');
  await assert.rejects(MT.download({ version: '1', url: 'u', sha256: SHA, size: body.length }, dir, { fetcher }), /SHA-256/);
  await assert.rejects(MT.download({ version: '1', url: 'u', sha256, size: 3 }, dir, { fetcher }), /크기/);
  let read = false;
  const huge = async () => ({ ok: true, headers: { get: n => n === 'content-length' ? String(60 * 1024 * 1024) : null }, arrayBuffer: async () => { read = true; return body; } });
  await assert.rejects(MT.download({ version: '1', url: 'u', sha256, size: 0 }, dir, { fetcher: huge }), /크기/);
  assert.equal(read, false);
  const sized = async () => ({ ok: true, headers: { get: () => String(body.length) }, arrayBuffer: async () => body });
  assert.ok(await MT.download({ version: '4.5.14', url: 'u', sha256, size: body.length }, dir, { fetcher: sized }));
  require('node:fs').rmSync(dir, { recursive: true, force: true });
});

test('install: downloads, runs install-file, probes again', async () => {
  const body = Buffer.from('zip');
  const sha = crypto.createHash('sha256').update(body).digest('hex');
  const fetcher = async url => url.includes('/api/') ? { ok: true, json: async () => listing({ archive_hash: 'sha256:' + sha, archive_size: 3, archive_url: 'https://extensions.blender.org/download/x.zip' }) } : { ok: true, arrayBuffer: async () => body };
  const calls = [];let installed = false;
  const runner = async (exe, args) => {
    calls.push(args);
    if (args[0] === '--command') { installed = true; return { code: 0, out: '' }; }
    const out = args[args.indexOf('--probe') + 1];
    require('node:fs').writeFileSync(out, (installed ? 'OK' : 'FAIL') + '\t4.2.3\t' + (installed ? 'bpy.ops.mmd_tools.import_model' : 'mmd_tools 없음'));
    return { code: installed ? 0 : 1, out: '' };
  };
  const r = await MT.install('blender.exe', { runner, fetcher });
  assert.equal(r.ok, true);assert.equal(r.installed, '4.5.14');
  const inst = calls.find(a => a[0] === '--command');
  assert.deepEqual(inst.slice(0, 6), ['--command', 'extension', 'install-file', '-r', 'user_default', '-e']);
  assert.match(inst[6], /mmd_tools-4\.5\.14\.zip$/);
  installed = false;
  const fail = async (exe, args) => args[0] === '--command' ? { code: 1, out: 'Error: repo not found' } : runner(exe, args);
  await assert.rejects(MT.install('blender.exe', { runner: fail, fetcher }), /설치에 실패.*repo not found/);
});
