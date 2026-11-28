// Builds Token Meter.app and installs it into ~/Applications.
//   npm run build            build and install
//   npm run build -- --no-install
import { packager } from '@electron/packager';
import { flipFuses, FuseVersion, FuseV1Options } from '@electron/fuses';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, 'dist');
const install = !process.argv.includes('--no-install');
const NAME = 'Token Meter';

// ---- app icon: three bars on a dark tile, drawn here so there is no image file to keep
function drawIcon(size) {
  const px = Buffer.alloc(size * (size * 4 + 1));
  const box = (x, y, cx, cy, hw, hh, r) => {
    const qx = Math.abs(x - cx) - hw + r;
    const qy = Math.abs(y - cy) - hh + r;
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
  };
  const u = size / 1024;
  const cover = (d) => Math.max(0, Math.min(1, 0.5 - d / u));
  const bars = [
    { cx: 332, h: 150, color: [57, 135, 229] },
    { cx: 512, h: 250, color: [235, 104, 52] },
    { cx: 692, h: 95, color: [27, 175, 122] },
  ];
  for (let y = 0; y < size; y++) {
    const row = y * (size * 4 + 1);
    for (let x = 0; x < size; x++) {
      const X = (x + 0.5) / u;
      const Y = (y + 0.5) / u;
      const tile = cover(box(X, Y, 512, 512, 412, 412, 185) * u);
      const rgb = [26, 26, 25];
      for (const b of bars) {
        const a = cover(box(X, Y, b.cx, 730 - b.h, 62, b.h, 34) * u);
        for (let c = 0; c < 3; c++) rgb[c] = rgb[c] + (b.color[c] - rgb[c]) * a;
      }
      const i = row + 1 + x * 4;
      for (let c = 0; c < 3; c++) px[i + c] = Math.round(rgb[c]);
      px[i + 3] = Math.round(tile * 255);
    }
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(px)), chunk('IEND', Buffer.alloc(0))]);
}

function makeIcns() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'token-meter-icon-'));
  const set = path.join(work, 'icon.iconset');
  fs.mkdirSync(set);
  for (const [name, size] of [['16x16', 16], ['16x16@2x', 32], ['32x32', 32], ['32x32@2x', 64], ['128x128', 128], ['128x128@2x', 256], ['256x256', 256], ['256x256@2x', 512], ['512x512', 512], ['512x512@2x', 1024]]) {
    fs.writeFileSync(path.join(set, `icon_${name}.png`), drawIcon(size));
  }
  const icns = path.join(work, 'icon.icns');
  const res = spawnSync('/usr/bin/iconutil', ['-c', 'icns', set, '-o', icns]);
  return res.status === 0 && fs.existsSync(icns) ? icns : null;
}

const icon = makeIcns();
if (!icon) console.warn('Could not make the app icon; using the default one.');

// Use the already-cached Electron zip when present so local builds work offline.
function findCachedElectronZipDir() {
  try {
    const version = fs.readFileSync(path.join(root, 'node_modules', 'electron', 'dist', 'version'), 'utf8').trim();
    const target = `electron-v${version}-darwin-${process.arch}.zip`;
    const cacheRoot = path.join(os.homedir(), 'Library', 'Caches', 'electron');
    for (const entry of fs.readdirSync(cacheRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(cacheRoot, entry.name);
      if (fs.existsSync(path.join(dir, target))) return dir;
    }
  } catch {
    /* fall back to downloading */
  }
  return undefined;
}

const [appDir] = await packager({
  dir: root,
  out,
  name: NAME,
  platform: 'darwin',
  arch: process.arch,
  electronZipDir: findCachedElectronZipDir(),
  appBundleId: 'local.tokenmeter.app',
  appCategoryType: 'public.app-category.developer-tools',
  icon: icon || undefined,
  overwrite: true,
  asar: true,
  ignore: [/^\/(test|scripts|dist|node_modules)($|\/)/, /^\/\.git/, /^\/README\.md$/, /^\/src\/debug\.js$/, /^\/package-lock\.json$/],
});
const built = path.join(appDir, `${NAME}.app`);

// Switch off the ways a built Electron app can be made to run other code: as a
// plain Node program, through NODE_OPTIONS or --inspect, or from files outside
// its own sealed archive.
await flipFuses(path.join(built, 'Contents', 'MacOS', NAME), {
  version: FuseVersion.V1,
  [FuseV1Options.RunAsNode]: false,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
});

// Sign ad hoc so macOS will run it (no developer account needed).
execFileSync('/usr/bin/codesign', ['--force', '--deep', '--timestamp=none', '--sign', '-', built], { stdio: ['ignore', 'ignore', 'inherit'] });
console.log(`Built ${built}`);

if (install) {
  const dest = path.join(os.homedir(), 'Applications', `${NAME}.app`);
  spawnSync('/usr/bin/pkill', ['-f', `${dest}/Contents/MacOS/${NAME}`]);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  execFileSync('/usr/bin/ditto', [built, dest]);
  console.log(`Installed ${dest}`);
}
