import { execFile } from 'child_process';

/**
 * Best-effort macOS plist reader (`plutil -convert json` with XML1 fallback).
 *
 * `plutil -convert json` rejects valid plists containing `<data>` or `<date>`
 * entries. When JSON conversion fails, we fall back to `plutil -convert xml1`
 * and extract top-level scalar/string-array keys so Info.plist and LaunchAgent
 * metadata still load cleanly without external dependencies.
 */

function execPlutil(args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('plutil', args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout));
    });
  });
}

function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Parse top-level entries from an Apple XML1 plist `<dict>` into a plain
 * object (supporting `<string>`, `<integer>`, `<real>`, `<true/>`, `<false/>`,
 * and flat `<array>` of `<string>`). Nested `<dict>`/`<data>`/`<date>` are
 * safely skipped so they never corrupt sibling keys.
 */
export function parsePlistXmlTopLevel(xml: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const tokenRe =
    /<(dict|array)\s*\/>|<(\/?)(dict|array)\b[^>]*>|<key>([\s\S]*?)<\/key>|<string>([\s\S]*?)<\/string>|<(string)\s*\/>|<integer>([\s\S]*?)<\/integer>|<real>([\s\S]*?)<\/real>|<(true|false)\s*\/>|<data>[\s\S]*?<\/data>|<date>[\s\S]*?<\/date>|<(?:data|date)\s*\/>/gi;

  let depth = 0; // 1 = inside root <dict>
  let pendingKey: string | null = null;
  let arrayKey: string | null = null;
  let arrayItems: string[] | null = null;
  let m: RegExpExecArray | null;

  while ((m = tokenRe.exec(xml)) !== null) {
    const selfClose = m[1]?.toLowerCase();
    const slash = m[2];
    const container = m[3]?.toLowerCase();
    const keyText = m[4];
    const strText = m[5] !== undefined ? m[5] : m[6] !== undefined ? '' : undefined;
    const intText = m[7];
    const realText = m[8];
    const boolTag = m[9]?.toLowerCase();

    if (selfClose) {
      if (depth === 1 && pendingKey) {
        if (selfClose === 'array') out[pendingKey] = [];
        pendingKey = null;
      }
      continue;
    }

    if (container) {
      if (!slash) {
        if (depth === 1 && container === 'array' && pendingKey) {
          arrayKey = pendingKey;
          arrayItems = [];
          pendingKey = null;
        } else if (depth === 1 && container === 'dict' && pendingKey) {
          pendingKey = null;
        }
        depth++;
      } else {
        if (depth === 2 && container === 'array' && arrayKey && arrayItems) {
          out[arrayKey] = arrayItems;
          arrayKey = null;
          arrayItems = null;
        }
        depth = Math.max(0, depth - 1);
      }
      continue;
    }

    if (depth === 2 && arrayItems && strText !== undefined) {
      arrayItems.push(unescapeXml(strText));
      continue;
    }

    if (depth !== 1) continue;

    if (keyText !== undefined) {
      pendingKey = unescapeXml(keyText);
    } else if (pendingKey !== null) {
      if (strText !== undefined) out[pendingKey] = unescapeXml(strText);
      else if (intText !== undefined) out[pendingKey] = Number.parseInt(intText.trim(), 10);
      else if (realText !== undefined) out[pendingKey] = Number.parseFloat(realText.trim());
      else if (boolTag !== undefined) out[pendingKey] = boolTag === 'true';
      pendingKey = null;
    }
  }
  return out;
}

/** Read a macOS plist into a top-level key-value object, tolerating <data>/<date>. */
export async function readPlistObject(plistPath: string, timeoutMs = 8000): Promise<Record<string, unknown>> {
  try {
    const stdout = await execPlutil(['-convert', 'json', '-o', '-', plistPath], timeoutMs);
    const parsed = JSON.parse(stdout) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    const xml = await execPlutil(['-convert', 'xml1', '-o', '-', plistPath], timeoutMs);
    return parsePlistXmlTopLevel(xml);
  }
}
