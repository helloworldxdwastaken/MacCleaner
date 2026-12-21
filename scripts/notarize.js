'use strict';
/*
 * electron-builder afterSign hook — notarize and staple the signed macOS .app
 * using Apple's built-in `xcrun notarytool` + `xcrun stapler` (zero npm deps).
 *
 * `electron-builder` invokes `afterSign` after the sign phase; we check
 * `hasRealTeamSignature(appPath)` first so unsigned / ad-hoc builds skip
 * notarization cleanly.
 *
 * Supported credentials (in priority order):
 *   1. App Store Connect API Key:
 *        APPLE_API_KEY (file path, raw PEM, or base64-encoded .p8),
 *        APPLE_API_KEY_ID, APPLE_API_ISSUER
 *   2. Apple ID + App-Specific Password:
 *        APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID
 *   3. Preconfigured notarytool keychain profile:
 *        APPLE_KEYCHAIN_PROFILE (optional APPLE_KEYCHAIN)
 *
 * If none of these are set, notarization is skipped cleanly so local signed
 * builds still succeed.
 */
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

function resolveApiKeyFile(raw, tempDir) {
  const trimmed = raw.trim();
  if (fs.existsSync(trimmed)) return trimmed;
  let content = trimmed;
  if (!trimmed.includes('BEGIN PRIVATE KEY')) {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
    if (decoded.includes('BEGIN PRIVATE KEY')) content = decoded;
  }
  const keyPath = path.join(tempDir, 'AuthKey.p8');
  fs.writeFileSync(keyPath, content, { mode: 0o600 });
  return keyPath;
}

function buildNotaryAuthArgs(tempDir) {
  const {
    APPLE_API_KEY,
    APPLE_API_KEY_ID,
    APPLE_API_ISSUER,
    APPLE_ID,
    APPLE_APP_SPECIFIC_PASSWORD,
    APPLE_TEAM_ID,
    APPLE_KEYCHAIN_PROFILE,
    APPLE_KEYCHAIN,
  } = process.env;

  if (APPLE_API_KEY || APPLE_API_KEY_ID || APPLE_API_ISSUER) {
    if (!APPLE_API_KEY || !APPLE_API_KEY_ID || !APPLE_API_ISSUER) {
      throw new Error('Notarization requires all three of APPLE_API_KEY, APPLE_API_KEY_ID, and APPLE_API_ISSUER');
    }
    const keyFile = resolveApiKeyFile(APPLE_API_KEY, tempDir);
    return ['--key', keyFile, '--key-id', APPLE_API_KEY_ID.trim(), '--issuer', APPLE_API_ISSUER.trim()];
  }

  if (APPLE_ID || APPLE_APP_SPECIFIC_PASSWORD) {
    if (!APPLE_ID || !APPLE_APP_SPECIFIC_PASSWORD || !APPLE_TEAM_ID) {
      throw new Error('Notarization requires APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, and APPLE_TEAM_ID');
    }
    return [
      '--apple-id',
      APPLE_ID.trim(),
      '--password',
      APPLE_APP_SPECIFIC_PASSWORD.trim(),
      '--team-id',
      APPLE_TEAM_ID.trim(),
    ];
  }

  if (APPLE_KEYCHAIN_PROFILE) {
    const args = ['--keychain-profile', APPLE_KEYCHAIN_PROFILE.trim()];
    if (APPLE_KEYCHAIN) args.push('--keychain', APPLE_KEYCHAIN.trim());
    return args;
  }

  return null;
}

function hasRealTeamSignature(targetPath) {
  const probe = spawnSync('codesign', ['-dv', targetPath], { encoding: 'utf8' });
  if (probe.status !== 0) return false;
  const report = `${probe.stdout || ''}${probe.stderr || ''}`;
  return (
    !/Signature=adhoc/.test(report) &&
    !/TeamIdentifier=not set\b/.test(report) &&
    /TeamIdentifier=\S+/.test(report)
  );
}

exports.default = async function afterSign(context) {
  if (context.electronPlatformName !== 'darwin') return;

  const appName = context.packager.appInfo.productFilename;
  const appPath = path.join(context.appOutDir, `${appName}.app`);

  if (!hasRealTeamSignature(appPath)) {
    console.log('[notarize] app is not Developer ID signed — skipping notarization');
    return;
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maccleaner-notarize-'));
  try {
    const authArgs = buildNotaryAuthArgs(tempDir);
    if (!authArgs) {
      console.log('[notarize] no Apple notarization credentials configured — skipping notarization');
      return;
    }

    // Sanity-check the deep signature and bundled helper before submitting to Apple.
    execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], { stdio: 'inherit' });
    const helperBin = path.join(appPath, 'Contents', 'Resources', 'fanhelper', 'maccleaner-fanhelperd');
    if (fs.existsSync(helperBin) && !hasRealTeamSignature(helperBin)) {
      throw new Error(`Bundled helper lacks a Developer ID signature: ${helperBin}`);
    }

    const zipPath = path.join(tempDir, `${appName}.zip`);
    console.log(`[notarize] archiving ${appPath} for Apple notarytool…`);
    execFileSync('ditto', ['-c', '-k', '--keepParent', appPath, zipPath], { stdio: 'inherit' });

    console.log('[notarize] submitting to Apple notary service (--wait)…');
    const rawOut = execFileSync(
      'xcrun',
      ['notarytool', 'submit', zipPath, ...authArgs, '--wait', '--output-format', 'json'],
      { encoding: 'utf8' }
    );
    let parsed = null;
    try {
      parsed = JSON.parse(rawOut);
    } catch {
      console.log('[notarize] raw notarytool output:', rawOut);
    }
    if (parsed && parsed.status !== 'Accepted') {
      console.error(`[notarize] Apple rejected submission ${parsed.id || '(unknown)'}: status=${parsed.status}`);
      if (parsed.id) {
        const logProbe = spawnSync('xcrun', ['notarytool', 'log', parsed.id, ...authArgs], { encoding: 'utf8' });
        if (logProbe.stdout) console.error(logProbe.stdout);
        if (logProbe.stderr) console.error(logProbe.stderr);
      }
      throw new Error(`Apple notarization failed with status: ${parsed.status}`);
    }

    console.log(`[notarize] stapling notarization ticket onto ${appPath}…`);
    execFileSync('xcrun', ['stapler', 'staple', appPath], { stdio: 'inherit' });
    execFileSync('xcrun', ['stapler', 'validate', appPath], { stdio: 'inherit' });
    console.log('[notarize] notarization + stapling verified');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
};
