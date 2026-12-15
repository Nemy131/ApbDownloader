'use strict';
// Blender MMD Tools (mmd_tools) check and install for the 3ds Max importer (PMX -> FBX runs in Blender).
// - Finds blender.exe the way ImportMMD.ms does (ImportMMD.ini path, Program Files, Steam, .blend association, PATH, ExtraDirs).
// - Checks it with the bundled pmx_to_fbx.py --probe (same check ImportMMD.ms runs), so "usable" means the same thing on both sides.
// - Installs from the official Blender Extensions platform (extensions.blender.org, Blender 4.2+): the API gives the
//   archive matching the Blender version with its SHA-256; the file is verified, then installed and enabled with
//   `blender --command extension install-file -r user_default -e <zip>`.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const PROBE_SCRIPT = path.join(__dirname, 'max', 'pmx_to_fbx.py');
const API = 'https://extensions.blender.org/api/v1/extensions/';
const EXTENSION_ID = 'mmd_tools';
const PAGE = 'https://extensions.blender.org/add-ons/mmd-tools/';
const MIN_VERSION = [4, 2, 0];
const PROBE_MS = 180000, INSTALL_MS = 180000, MAX_ARCHIVE = 50 * 1024 * 1024;

// "4.2.3 LTS" / "Blender 4.5" / a path with "Blender 4.2" -> [4,2,3] (missing parts are 0); null when there is no version.
function parseVersion(text) {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(text || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] || 0)] : null;
}
const versionKey = v => v ? v[0] * 10000 + v[1] * 100 + v[2] : 0;
const supported = v => !!v && versionKey(v) >= versionKey(MIN_VERSION);

// blender.exe candidates, newest-looking first (version from the folder name, e.g. "Blender 4.2"; unknown last).
function candidates({ ini = {}, env = process.env, exists = fs.existsSync, list = dir => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch { return []; } }, extra = [] } = {}) {
  const out = [];
  const add = f => { if (f && exists(f) && !out.some(x => x.toLowerCase() === f.toLowerCase())) out.push(f); };
  if (Number(ini.BlenderMode) === 2) { add(ini.BlenderPath); return out; }
  const roots = [];
  for (const v of ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) if (env[v]) roots.push(path.join(env[v], 'Blender Foundation'), path.join(env[v], 'Steam', 'steamapps', 'common'));
  for (const d of String(ini.ExtraDirs || '').split(';').map(s => s.trim().replace(/[\\/]+$/, '')).filter(Boolean)) roots.push(d);
  roots.push(...extra);
  const found = [];
  for (const r of roots) { found.push(path.join(r, 'blender.exe')); for (const d of list(r)) found.push(path.join(r, d, 'blender.exe')); }
  for (const d of String(env.PATH || env.Path || '').split(';').filter(Boolean)) found.push(path.join(d.replace(/[\\/]+$/, ''), 'blender.exe'));
  const keyed = found.map((f, i) => ({ f, i, k: versionKey(parseVersion(path.basename(path.dirname(f)))) }));
  keyed.sort((a, b) => b.k - a.k || a.i - b.i);
  for (const c of keyed) add(c.f);
  return out;
}

// Steam library and .blend association from the registry (Windows only; missing keys are ignored).
function regValue(key, name) {
  return new Promise(resolve => {
    if (process.platform !== 'win32') return resolve('');
    execFile('reg.exe', ['query', key, ...(name ? ['/v', name] : ['/ve'])], { windowsHide: true, timeout: 5000 }, (err, out) => {
      if (err) return resolve('');
      const m = /REG_(?:EXPAND_)?SZ\s+(.*)$/m.exec(String(out));
      resolve(m ? m[1].trim() : '');
    });
  });
}
async function registryDirs() {
  const dirs = [];
  const steam = await regValue('HKCU\\Software\\Valve\\Steam', 'SteamPath');
  if (steam) dirs.push(path.join(steam.replace(/\//g, '\\'), 'steamapps', 'common'));
  const open = await regValue('HKCR\\blendfile\\shell\\open\\command');
  const exe = /^"([^"]+)"/.exec(open)?.[1] || open.split(' ')[0];
  if (exe) dirs.push(path.dirname(exe));
  return dirs;
}

function run(exe, args, ms) {
  return new Promise(resolve => {
    execFile(exe, args, { windowsHide: true, timeout: ms, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, killed: !!err?.killed, out: String(stdout || '') + String(stderr || '') }));
  });
}

// pmx_to_fbx.py --probe writes "OK|FAIL<TAB>version<TAB>info".
function parseProbe(text) {
  const t = String(text || '').split(/\r?\n/)[0].split('\t');
  if (t.length < 3) return null;
  return { ok: t[0] === 'OK', version: t[1], info: t.slice(2).join('\t') };
}
// pmx_to_fbx.py --probe reports two different MMD Tools failures: not installed at all, or installed but could not be enabled.
const missingTools = r => !!r && !r.ok && /설치되어 있지 않음/.test(String(r.info || ''));
const brokenTools = r => !!r && !r.ok && /활성화 시도/.test(String(r.info || ''));

async function probe(exe, { runner = run } = {}) {
  const tmp = path.join(os.tmpdir(), 'ApbDownloader-mmd-probe-' + process.pid + '-' + Date.now() + '.txt');
  try {
    const r = await runner(exe, ['--background', '--python', PROBE_SCRIPT, '--', '--probe', tmp], PROBE_MS);
    let text = ''; try { text = await fsp.readFile(tmp, 'utf8'); } catch {}
    const p = parseProbe(text);
    if (p) return p;
    return { ok: false, version: '', info: r.killed ? 'Blender 실행 시간 초과' : 'Blender 검사 결과 없음 (종료 코드 ' + r.code + ')' };
  } finally { fsp.rm(tmp, { force: true }).catch(() => {}); }
}

// The extension entry for this Blender version from the platform's listing.
function pickRelease(listing) {
  const e = (Array.isArray(listing?.data) ? listing.data : []).find(x => x && x.id === EXTENSION_ID);
  if (!e) return null;
  const sha = /^sha256:([0-9a-f]{64})$/i.exec(String(e.archive_hash || ''))?.[1];
  let url; try { url = new URL(e.archive_url); } catch {}
  if (!sha || !url || url.protocol !== 'https:' || url.hostname !== 'extensions.blender.org') return null;
  return { version: String(e.version || ''), url: url.href, sha256: sha.toLowerCase(), size: Number(e.archive_size) || 0 };
}

async function findRelease(blenderVersion, { fetcher = fetch } = {}) {
  const v = parseVersion(blenderVersion);
  if (!supported(v)) throw new Error('Blender ' + (blenderVersion || '(버전 확인 불가)') + '은(는) 자동 설치를 지원하지 않습니다. Blender 4.2 이상을 쓰거나 MMD Tools를 직접 설치해 주세요.');
  const res = await fetcher(API + '?blender_version=' + v.join('.') + '&platform=windows-x64', { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error('Blender 확장 사이트에 연결하지 못했습니다 (HTTP ' + res.status + ').');
  const r = pickRelease(await res.json());
  if (!r) throw new Error('Blender ' + v.join('.') + '에 맞는 MMD Tools를 확장 사이트에서 찾지 못했습니다.');
  return r;
}

async function download(release, dir, { fetcher = fetch } = {}) {
  const res = await fetcher(release.url);
  if (!res.ok) throw new Error('MMD Tools를 받지 못했습니다 (HTTP ' + res.status + ').');
  if (Number(res.headers?.get?.('content-length')) > MAX_ARCHIVE) { try { await res.body?.cancel?.(); } catch {} throw new Error('받은 MMD Tools 파일 크기가 맞지 않습니다.'); }
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length || buf.length > MAX_ARCHIVE || (release.size && buf.length !== release.size)) throw new Error('받은 MMD Tools 파일 크기가 맞지 않습니다.');
  if (crypto.createHash('sha256').update(buf).digest('hex') !== release.sha256) throw new Error('받은 MMD Tools 파일의 SHA-256이 맞지 않습니다.');
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'mmd_tools-' + release.version.replace(/[^0-9A-Za-z.-]/g, '') + '.zip');
  await fsp.writeFile(file, buf);
  return file;
}

const installArgs = file => ['--command', 'extension', 'install-file', '-r', 'user_default', '-e', file];

// Full flow for one blender.exe: probe -> (download, install, enable) -> probe again.
async function install(exe, { runner = run, fetcher = fetch, log = () => {}, version = '' } = {}) {
  let ver = version;
  if (!ver) { const p = await probe(exe, { runner }); if (p.ok) return { ok: true, already: true, ...p }; ver = p.version; }
  const release = await findRelease(ver, { fetcher });
  log('MMD Tools ' + release.version + ' 내려받는 중');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ApbDownloader-mmd-'));
  try {
    const file = await download(release, dir, { fetcher });
    log('Blender에 MMD Tools ' + release.version + ' 설치 중');
    const r = await runner(exe, installArgs(file), INSTALL_MS);
    if (r.code !== 0) {
      const line = r.out.split(/\r?\n/).map(s => s.trim()).filter(s => /error|fail|오류/i.test(s)).pop();
      throw new Error('MMD Tools 설치에 실패했습니다' + (r.killed ? ' (시간 초과)' : ' (종료 코드 ' + r.code + ')') + (line ? ': ' + line.slice(0, 300) : '.'));
    }
  } finally { fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); }
  const after = await probe(exe, { runner });
  if (!after.ok) throw new Error('MMD Tools를 설치했지만 Blender에서 확인되지 않습니다: ' + after.info);
  return { ok: true, already: false, installed: release.version, ...after };
}

module.exports = { PROBE_SCRIPT, PAGE, parseVersion, supported, candidates, registryDirs, parseProbe, missingTools, brokenTools, probe, pickRelease, findRelease, download, installArgs, install };
