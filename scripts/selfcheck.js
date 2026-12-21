#!/usr/bin/env node
/* Assert-based self-check for the pure logic (no test framework in this repo).
   Run after `npm run build`:  npm run check  */
const assert = require('assert');
const os = require('os');
const path = require('path');
const { sanitizePath } = require('../dist/utils/pathSanitizer');
const { pickCask, caskAppName, brewErrorLine } = require('../dist/services/updater');
const { groupProcesses } = require('../dist/services/maintenance');
const { cacheExcluded } = require('../dist/services/macClean');
const { collectCleanupSuggestions } = require('../dist/services/cleanupRules');

// Paths: trailing whitespace / CR are part of real file names — never trimmed.
const sampleBase = path.resolve(os.tmpdir(), 'x');
assert.strictEqual(sanitizePath(path.join(sampleBase, 'Icon\r')), path.join(sampleBase, 'Icon\r'));
assert.strictEqual(sanitizePath(path.join(sampleBase, 'report ')), path.join(sampleBase, 'report '));
assert.strictEqual(sanitizePath('~/a/../b'), path.join(os.homedir(), 'b'));
assert.throws(() => sanitizePath('   '));

// Cask choice: never guess between look-alikes; prefer what brew installed.
const c = (token, latest = false) => ({ token, version: '1', rawVersion: latest ? 'latest' : '1', latest, bundleIds: [] });
const chromium = [c('chromium', true), c('ungoogled-chromium')];
assert.strictEqual(pickCask(chromium, new Set(['chromium'])), null, ':latest owner → no offer');
assert.strictEqual(pickCask(chromium, new Set()), null, 'ambiguous → no offer');
assert.strictEqual(pickCask(chromium, new Set(['ungoogled-chromium'])).token, 'ungoogled-chromium');
assert.strictEqual(pickCask([c('slack')], new Set()).token, 'slack');
assert.strictEqual(pickCask(undefined, new Set()), null);
assert.strictEqual(caskAppName(['Android Studio.app', { target: 'Android Studio Preview Beta.app' }]), 'Android Studio Preview Beta');
assert.strictEqual(caskAppName('chrome-mac/Chromium.app'), 'Chromium');
assert.strictEqual(caskAppName('tool.pkg'), null);
assert.strictEqual(brewErrorLine('==> Downloading\nError: It seems the App source is not there.\n==> Purging'), 'It seems the App source is not there.');

// Process grouping: helpers fold into their app.
const top = groupProcesses('  1000  1.5 /Applications/Foo.app/Contents/MacOS/Foo\n  3000  2.0 /Applications/Foo.app/Contents/Frameworks/Foo Helper.app/Contents/MacOS/Foo Helper\n  500  0.1 /usr/sbin/bar\n');
assert.deepStrictEqual(top[0], { name: 'Foo', memBytes: 4000 * 1024, cpuPercent: 4 });
assert.strictEqual(top.length, 1, 'daemons are not listed');

// Smart Scan safelist.
assert.ok(cacheExcluded('com.apple.amsaccountsd'));
assert.ok(cacheExcluded('ms-playwright'));
assert.ok(cacheExcluded('com.spotify.client'));
assert.ok(!cacheExcluded('com.apple.dt.Xcode'));
assert.ok(!cacheExcluded('Homebrew'));

// Cleanup suggestions: ~/.gradle is never offered; only direct Downloads children.
const home = os.homedir();
const old = Date.now() - 400 * 86_400_000;
const file = (p, size) => ({ name: path.basename(p), path: p, size, type: 'file', modifiedAt: old });
const dir = (p, children) => ({ name: path.basename(p), path: p, size: children.reduce((s, n) => s + n.size, 0), type: 'dir', modifiedAt: old, children });
const dl = path.join(home, 'Downloads');
const tree = dir(home, [
  dir(path.join(home, '.gradle'), [file(path.join(home, '.gradle', 'gradle.properties'), 10)]),
  dir(dl, [
    file(path.join(dl, 'big.iso'), 5e9),
    dir(path.join(dl, 'repo'), [file(path.join(dl, 'repo', 'pack.bin'), 5e9)]),
  ]),
]);
const groups = collectCleanupSuggestions(tree, []);
const paths = groups.flatMap((g) => g.items.map((i) => i.path));
assert.ok(!paths.includes(path.join(home, '.gradle')), '~/.gradle must not be offered');
assert.ok(paths.includes(path.join(dl, 'big.iso')));
assert.ok(!paths.includes(path.join(dl, 'repo', 'pack.bin')), 'nested Downloads files are not standalone targets');

console.log('selfcheck: all assertions passed');

// Running-app guard by process name (apps lsappinfo doesn't list).
const { matchesRunningAppName } = require('../dist/services/macClean');
const runs = [['asta'], ['brave', 'browser']];
assert.ok(matchesRunningAppName('com.veroxstudio.asta', runs));
assert.ok(matchesRunningAppName('Asta Shared Profiles', runs));
assert.ok(matchesRunningAppName('com.brave.Browser', runs));
assert.ok(!matchesRunningAppName('Homebrew', runs));
assert.ok(!matchesRunningAppName('pasta', runs));
console.log('selfcheck: running-app guard ok');

const { versionIsPrefix } = require('../dist/services/updater');
assert.ok(versionIsPrefix('2026.2', '2026.2.3.4'));
assert.ok(versionIsPrefix('134.0', '134.0.1'));
assert.ok(!versionIsPrefix('133.0', '134.0.1'));
assert.ok(!versionIsPrefix('', '1.0'));
console.log('selfcheck: version prefix ok');

// Treemap layout: every rectangle keeps its area and stays inside the box.
const { squarify } = require('../dist/utils/treemap');
const areas = [600, 300, 200, 150, 100, 50];
const rects = squarify(areas, { x: 0, y: 0, w: 40, h: 35 });
rects.forEach((r, i) => {
  assert.ok(Math.abs(r.w * r.h - areas[i]) < 1e-6, 'area preserved');
  assert.ok(r.x >= -1e-9 && r.y >= -1e-9 && r.x + r.w <= 40 + 1e-6 && r.y + r.h <= 35 + 1e-6, 'inside the box');
});
console.log('selfcheck: treemap ok');

// Path containment & ancestor-of-blocked-system-path guard (DELETE-only).
const { isInside, isBlocked, isBlockedOrAncestor } = require('../dist/utils/pathSanitizer');
const scanRoot = path.resolve(os.tmpdir(), 'scan');
assert.ok(isInside(scanRoot, path.join(scanRoot, '..cache')), 'dotdot-prefixed filename is inside root');
assert.ok(isInside(scanRoot, path.join(scanRoot, '..cache', 'file.txt')));
assert.ok(!isInside(scanRoot, path.join(scanRoot + '-other', 'file.txt')));
assert.ok(!isInside(scanRoot, path.resolve(scanRoot, '..', 'outside')));
if (process.platform === 'win32') {
  assert.ok(isBlocked('C:\\Windows\\System32'));
  assert.ok(isBlockedOrAncestor('C:\\Windows'));
  assert.ok(!isBlocked('C:\\Windows'));
  assert.ok(!isBlockedOrAncestor(path.join(home, 'Documents', 'example')));
} else {
  assert.ok(isBlocked('/etc'));
  assert.ok(isBlockedOrAncestor('/'));
  assert.ok(isBlockedOrAncestor(path.join(home, 'Library')));
  assert.ok(!isBlocked(path.join(home, 'Library')), '~/Library stays scannable');
  assert.ok(!isBlockedOrAncestor(path.join(home, 'Library', 'Caches', 'com.example.app')));
}
console.log('selfcheck: path sanitizer ok');

// Linear-time glob matcher: multi-globstar zero-dir + ReDoS immunity.
const { compileIgnoreList } = require('../dist/utils/glob');
const redos = compileIgnoreList(['*a*a*a*a*a*a*a*a*a*a*a*a*b']);
const t0 = Date.now();
assert.strictEqual(redos[0].test('/tmp/' + 'a'.repeat(40) + 'c', 'a'.repeat(40) + 'c'), false);
assert.ok(Date.now() - t0 < 100, 'glob matcher must be polynomial / non-ReDoS');
const multiGlob = compileIgnoreList(['/a/**/b/**/c']);
assert.ok(multiGlob[0].test('/a/b/c', 'c'), 'multi-globstar matches zero intermediate dirs');
assert.ok(multiGlob[0].test('/a/x/b/y/z/c/sub', 'sub'), 'multi-globstar matches nested dirs and descendants');
assert.ok(!multiGlob[0].test('/a/x/c', 'c'));
console.log('selfcheck: glob ok');

// XML1 plist fallback parser (<data>, <date>, nested <dict>, flat string <array>).
const { parsePlistXmlTopLevel } = require('../dist/utils/plist');
const parsedPlist = parsePlistXmlTopLevel(`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.example.App</string>
  <key>EmptyStr</key><string/>
  <key>EmptyData</key><data/>
  <key>BinaryBlob</key><data>AAAA</data>
  <key>BuiltAt</key><date>2026-01-01T00:00:00Z</date>
  <key>Nested</key><dict><key>CFBundleIdentifier</key><string>wrong</string></dict>
  <key>ProgramArguments</key><array><string>/usr/bin/true</string><string/>
  <string>--flag</string></array>
  <key>RunAtLoad</key><true/>
  <key>Disabled</key><false/>
</dict></plist>`);
assert.strictEqual(parsedPlist.CFBundleIdentifier, 'com.example.App');
assert.strictEqual(parsedPlist.EmptyStr, '');
assert.strictEqual(parsedPlist.EmptyData, undefined);
assert.deepStrictEqual(parsedPlist.ProgramArguments, ['/usr/bin/true', '', '--flag']);
assert.strictEqual(parsedPlist.RunAtLoad, true);
assert.strictEqual(parsedPlist.Disabled, false);
console.log('selfcheck: plist xml1 ok');

// Sparkle version comparison & appcast filtering.
const { cmpVersion, parseAppcastLatest } = require('../dist/services/updater');
assert.strictEqual(cmpVersion('1.2.3+build45', '1.2.3'), 0, '+build metadata ignored');
assert.ok(cmpVersion('2.0', '2.0-beta.1') > 0, 'release beats prerelease');
assert.strictEqual(cmpVersion('1.0-dev', '1.0-beta'), 0, 'both prerelease tokens equal');
assert.strictEqual(cmpVersion('1.0.rc1', '1.0') < 0, true);
assert.strictEqual(cmpVersion('2.0-stable', '2.0'), 0, 'non-prerelease suffix not falsely flagged');
const appcast = `<?xml version="1.0"?><rss><channel>
  <!-- <item><sparkle:version>99.0</sparkle:version></item> -->
  <item><sparkle:channel>beta</sparkle:channel><sparkle:version>5.0</sparkle:version></item>
  <item><enclosure sparkle:os="windows" sparkle:version="6.0"/></item>
  <item><sparkle:minimumSystemVersion>16.0</sparkle:minimumSystemVersion><sparkle:version>4.0</sparkle:version></item>
  <item><sparkle:maximumSystemVersion>13.0</sparkle:maximumSystemVersion><sparkle:version>3.5</sparkle:version></item>
  <item><enclosure sparkle:version='3.1' sparkle:shortVersionString='3.1.0'/></item>
</channel></rss>`;
assert.deepStrictEqual(parseAppcastLatest(appcast, '14.5'), { build: '3.1', short: '3.1.0' });
console.log('selfcheck: sparkle appcast ok');

// Teams2 & non-com.apple.* Apple system cache exclusions + .eslintcache file rule.
assert.ok(cacheExcluded('com.microsoft.teams2'));
assert.ok(cacheExcluded('GeoServices'));
assert.ok(cacheExcluded('GameKit'));
assert.ok(cacheExcluded('PassKit'));
assert.ok(cacheExcluded('SiriTTS'));
const eslintTree = dir(home, [
  dir(path.join(home, 'proj'), [file(path.join(home, 'proj', '.eslintcache'), 5000)]),
]);
const eslintPaths = collectCleanupSuggestions(eslintTree, []).flatMap((g) => g.items.map((i) => i.path));
assert.ok(eslintPaths.includes(path.join(home, 'proj', '.eslintcache')), '.eslintcache matched as file');
console.log('selfcheck: macClean & cleanupRules ok');

// Inline <script> syntax check for single-file HTML frontends.
const fs = require('fs');
for (const rel of ['public/index.html', 'public/panel.html']) {
  const html = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  assert.ok(scripts.length > 0, `${rel} must contain at least one inline script`);
  for (const code of scripts) new Function(code);
}
console.log('selfcheck: html inline scripts ok');

// macOS update plist bool helper + entitlements plist sanity.
const { parsePlistBool } = require('../dist/services/maintenance');
assert.strictEqual(parsePlistBool(true, false), true);
assert.strictEqual(parsePlistBool(false, true), false);
assert.strictEqual(parsePlistBool(1, false), true);
assert.strictEqual(parsePlistBool(0, true), false);
assert.strictEqual(parsePlistBool(undefined, true), true);
const entXml = fs.readFileSync(path.join(__dirname, '..', 'build/entitlements.mac.plist'), 'utf8');
const ent = parsePlistXmlTopLevel(entXml);
assert.strictEqual(ent['com.apple.security.cs.allow-jit'], true);
assert.strictEqual(ent['com.apple.security.cs.allow-unsigned-executable-memory'], true);
assert.strictEqual(ent['com.apple.security.automation.apple-events'], true);
console.log('selfcheck: macOS updates & entitlements ok');

// System junk parser, process-name matcher, staged-update filter, escaping & strict ID allowlist.
const {
  parseLocalSnapshots,
  parseSystemJunkIds,
  parseRunningProcessNames,
  isStagedUpdateEntry,
  appleScriptString,
  parseAdminExitMarker,
} = require('../dist/services/systemJunk');
assert.deepStrictEqual(
  parseLocalSnapshots(
    'Snapshots for disk /:\ncom.apple.TimeMachine.2026-12-20-101500.local\n\n  com.apple.TimeMachine.2026-12-21-040012.local  \nnot-a-snapshot\ncom.apple.TimeMachine.bad.local\n'
  ),
  [
    'com.apple.TimeMachine.2026-12-20-101500.local',
    'com.apple.TimeMachine.2026-12-21-040012.local',
  ]
);
assert.deepStrictEqual(parseLocalSnapshots('Snapshots for disk /:\n'), []);
assert.deepStrictEqual(
  parseSystemJunkIds(['user-logs', 'macos-installers', 'user-logs']),
  ['user-logs', 'macos-installers'],
  'deduplicates valid IDs in order'
);
assert.throws(() => parseSystemJunkIds([]), 'rejects empty ID list');
assert.throws(() => parseSystemJunkIds('user-logs'), 'rejects non-array');
assert.throws(() => parseSystemJunkIds(['user-logs', '../etc/passwd']), 'rejects unknown/path ID');
assert.throws(() => parseSystemJunkIds([123]), 'rejects non-string ID');

// ps -axo comm= basename parsing handles >16-char names like osinstallersetupd (17 chars).
const running = parseRunningProcessNames(
  '/System/Library/PrivateFrameworks/OSInstaller.framework/Resources/osinstallersetupd\n/Applications/Xcode.app/Contents/MacOS/Xcode\n'
);
assert.ok(running.has('osinstallersetupd'), '17-char osinstallersetupd preserved');
assert.ok(running.has('Xcode'));
assert.ok(!running.has('softwareupdate'));

// /Library/Updates filter preserves Apple root catalog plists and dotfiles.
assert.ok(!isStagedUpdateEntry('index.plist', false));
assert.ok(!isStagedUpdateEntry('ProductMetadata.plist', false));
assert.ok(!isStagedUpdateEntry('.DS_Store', false));
assert.ok(isStagedUpdateEntry('052-12345', true));
assert.ok(isStagedUpdateEntry('macOSUpdate.pkg', false));

// AppleScript string escaping preserves CR/LF/quotes/backslashes.
assert.strictEqual(appleScriptString('a\\b"c\rd\ne'), 'a\\\\b\\"c\\rd\\ne');
assert.strictEqual(parseAdminExitMarker('noise\n__MACCLEANER_RM_RC=0\n__MACCLEANER_TM_RC=2\n', '__MACCLEANER_RM_RC'), 0);
assert.strictEqual(parseAdminExitMarker('noise\r__MACCLEANER_RM_RC=0\r__MACCLEANER_TM_RC=2\r', '__MACCLEANER_TM_RC'), 2);
assert.strictEqual(
  parseAdminExitMarker('__MACCLEANER_RM_RC=0\nlater output\n__MACCLEANER_RM_RC=1\n', '__MACCLEANER_RM_RC'),
  1,
  'returns the last marker match'
);
assert.strictEqual(parseAdminExitMarker('a.b=7\n', 'a.b'), 7, 'escapes regex metacharacters in key');
assert.strictEqual(parseAdminExitMarker('axb=7\n', 'a.b'), null, 'dot in key is literal');
assert.strictEqual(parseAdminExitMarker('no marker', '__MACCLEANER_RM_RC'), null);
console.log('selfcheck: systemJunk ok');

// Self-update utilities: semver, asset URL allowlisting, SHA-512 parsing, highlights & macOS bundle guard.
const {
  semverNewer,
  isAllowedReleaseUrl,
  isAllowedApiUrl,
  isAllowedAssetUrl,
  pickMacZipAsset,
  pickLatestMacYmlAsset,
  parseLatestMacYmlSha512,
  extractReleaseHighlights,
  detectMacAppBundle,
  buildMacReplaceScript,
} = require('../dist/utils/updateUtils');
assert.ok(semverNewer('v2.4.7', '2.4.6'));
assert.ok(semverNewer('2.5.0', '2.4.9'));
assert.ok(!semverNewer('2.4.6', '2.4.6'));
assert.ok(!semverNewer('2.4.5', '2.4.6'));
assert.ok(semverNewer('2.4.7', '2.4.7-beta.1'), 'stable beats prerelease');
assert.ok(isAllowedReleaseUrl('https://github.com/helloworldxdwastaken/MacCleaner/releases/tag/v2.4.7'));
assert.ok(!isAllowedReleaseUrl('http://github.com/helloworldxdwastaken/MacCleaner/releases/tag/v2.4.7'));
assert.ok(!isAllowedReleaseUrl('https://github.com:8443/helloworldxdwastaken/MacCleaner/releases/tag/v2.4.7'));
assert.ok(!isAllowedReleaseUrl('https://user@github.com/helloworldxdwastaken/MacCleaner/releases/tag/v2.4.7'));
assert.ok(!isAllowedReleaseUrl('https://evil.com/helloworldxdwastaken/MacCleaner/releases/tag/v2.4.7'));
assert.ok(isAllowedApiUrl('https://api.github.com/repos/helloworldxdwastaken/MacCleaner/releases/latest'));
assert.ok(!isAllowedApiUrl('https://api.github.com/repos/other/repo/releases/latest'));
assert.ok(isAllowedAssetUrl('https://github.com/helloworldxdwastaken/MacCleaner/releases/download/v2.4.7/MacCleaner-2.4.7-arm64-mac.zip'));
assert.ok(isAllowedAssetUrl('https://objects.githubusercontent.com/github-production-release-asset-123/file.zip'));
assert.ok(!isAllowedAssetUrl('https://objects.githubusercontent.com:444/file.zip'));
assert.ok(!isAllowedAssetUrl('https://evil.example/MacCleaner-2.4.7-arm64-mac.zip'));
const fakeAssets = [
  { name: '../evil-arm64-mac.zip', browser_download_url: 'https://github.com/helloworldxdwastaken/MacCleaner/releases/download/v2.4.7/evil.zip', size: 100 },
  { name: 'MacCleaner-2.4.7-arm64.dmg', browser_download_url: 'https://github.com/helloworldxdwastaken/MacCleaner/releases/download/v2.4.7/MacCleaner-2.4.7-arm64.dmg', size: 100 },
  { name: 'MacCleaner-2.4.7-arm64-mac.zip.blockmap', browser_download_url: 'https://github.com/helloworldxdwastaken/MacCleaner/releases/download/v2.4.7/MacCleaner-2.4.7-arm64-mac.zip.blockmap', size: 50 },
  { name: 'MacCleaner-2.4.7-arm64-mac.zip', browser_download_url: 'https://github.com/helloworldxdwastaken/MacCleaner/releases/download/v2.4.7/MacCleaner-2.4.7-arm64-mac.zip', size: 95000000 },
  { name: 'latest-mac.yml', browser_download_url: 'https://github.com/helloworldxdwastaken/MacCleaner/releases/download/v2.4.7/latest-mac.yml', size: 400 },
];
assert.strictEqual(pickMacZipAsset(fakeAssets, 'arm64').name, 'MacCleaner-2.4.7-arm64-mac.zip');
assert.strictEqual(pickMacZipAsset(fakeAssets, 'x64'), null);
assert.strictEqual(pickLatestMacYmlAsset(fakeAssets).name, 'latest-mac.yml');
const sampleSha = 'A'.repeat(86) + '==';
const sampleYml = `version: 2.4.7\nfiles:\n  - url: MacCleaner-2.4.7-arm64-mac.zip\n    sha512: ${sampleSha}\n    size: 95000000\npath: MacCleaner-2.4.7-arm64-mac.zip\nsha512: ${sampleSha}\n`;
assert.strictEqual(parseLatestMacYmlSha512(sampleYml, 'MacCleaner-2.4.7-arm64-mac.zip'), sampleSha);
assert.strictEqual(parseLatestMacYmlSha512(sampleYml, 'other.zip'), null);
const notes = extractReleaseHighlights('### macOS install note\n```bash\nxattr -dr com.apple.quarantine /Applications/MacCleaner.app\n```\n---\n### What\'s new\n- **In-app update popup** with <script>alert(1)</script> desktop preview\n- Faster Smart Scan');
assert.deepStrictEqual(notes, ['In-app update popup with alert(1) desktop preview', 'Faster Smart Scan']);
assert.strictEqual(detectMacAppBundle('/Applications/MacCleaner.app/Contents/MacOS/MacCleaner').appPath, '/Applications/MacCleaner.app');
assert.strictEqual(detectMacAppBundle('/Volumes/MacCleaner 2.4.6/MacCleaner.app/Contents/MacOS/MacCleaner').appPath, null);
assert.strictEqual(detectMacAppBundle('/private/var/folders/xx/AppTranslocation/123/d/MacCleaner.app/Contents/MacOS/MacCleaner').appPath, null);
const swapScript = buildMacReplaceScript({
  pid: 4242,
  stagedApp: '/tmp/upd/extracted/MacCleaner.app',
  targetApp: '/Applications/MacCleaner.app',
  stagingDir: '/tmp/upd',
  needsAdmin: false,
  logFile: '/Users/demo/Library/Logs/MacCleaner/update.log',
});
assert.ok(swapScript.includes('xattr -dr com.apple.quarantine') && swapScript.includes('/usr/bin/open -n'));
assert.ok(swapScript.includes('with administrator privileges'), 'includes elevated fallback for macOS App Management TCC');
assert.ok(swapScript.includes('|| true'), 'post-swap cleanup is best-effort so relaunch always runs');
assert.ok(swapScript.includes('lsregister'), 're-registers updated bundle with LaunchServices');
assert.ok(swapScript.includes('update.log'), 'supports optional update log redirection');
assert.ok(swapScript.includes("TARGET='/Applications/MacCleaner.app'"), 'single-quotes TARGET before logging');
assert.throws(() => buildMacReplaceScript({ pid: -1, stagedApp: '/tmp/a.app', targetApp: '/Applications/a.app', stagingDir: '/tmp/u', needsAdmin: false }));
assert.throws(() => buildMacReplaceScript({ pid: 10, stagedApp: '/tmp/other/a.app', targetApp: '/Applications/a.app', stagingDir: '/tmp/u', needsAdmin: false }));
assert.throws(() => buildMacReplaceScript({ pid: 10, stagedApp: '/a.app', targetApp: '/Applications/a.app', stagingDir: '/', needsAdmin: false }));
assert.throws(() => buildMacReplaceScript({ pid: 10, stagedApp: '/tmp/u/a.app', targetApp: '/Applications/a.app', stagingDir: '/tmp/u', needsAdmin: false, logFile: '/tmp/logs/' }), 'rejects trailing slash logFile');
console.log('selfcheck: updateUtils ok');




