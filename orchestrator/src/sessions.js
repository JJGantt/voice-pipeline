// Session-file helpers. Claude Code stores transcripts at
//   <PROJECTS_DIR>/<project-dir>/<session-id>.jsonl
// Each line is a JSON object; the title and cwd we care about are the latest ones in the file, which can
// be anywhere in it, so each file is read through once and after that only what was appended.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { linesFrom } from './transcripts.js';

// ---- pure helpers (unit-testable) ----------------------------------------

// The latest titles and cwd in `buf`, whole jsonl lines; null for each one it does not hold. Scanned from
// the end so the most recent wins. Nearly every line carries a cwd, so only a line that could hold
// something still missing is parsed.
export function extractMeta(buf) {
  let aiTitle = null;
  let customTitle = null; // a user `/rename` — overrides the auto aiTitle
  let cwd = null;
  for (let hi = buf.length; hi > 0 && (customTitle == null || cwd == null);) {
    const lo = hi < 2 ? 0 : buf.lastIndexOf(0x0a, hi - 2) + 1;
    const line = buf.subarray(lo, hi);
    hi = lo;
    if (!(cwd == null && line.includes('"cwd"')) && !(customTitle == null && line.includes('Title"'))) continue;
    let obj;
    try {
      obj = JSON.parse(line.toString('utf8'));
    } catch {
      continue;
    }
    if (customTitle == null && obj.type === 'custom-title' && typeof obj.customTitle === 'string') customTitle = obj.customTitle;
    if (aiTitle == null && typeof obj.aiTitle === 'string') aiTitle = obj.aiTitle;
    if (cwd == null && typeof obj.cwd === 'string') cwd = obj.cwd;
  }
  return { aiTitle, customTitle, cwd };
}

// ---- filesystem-backed helpers -------------------------------------------

// What each file has said so far: path -> { ino, offset, aiTitle, customTitle, cwd }.
const known = new Map();
const KNOWN_MAX = 200;

/** A session file's latest title and cwd. Reads only what was appended since the last look; a file that was
 *  replaced (a session moved back here) or cut short is read again from the start. */
export async function metaOf(file, opts) {
  const st = await fsp.stat(file);
  let m = known.get(file);
  if (!m || m.ino !== st.ino || st.size < m.offset) m = { ino: st.ino, offset: 0, aiTitle: null, customTitle: null, cwd: null };
  known.delete(file);   // re-added last, so the one dropped below is the longest unread
  known.set(file, m);
  if (known.size > KNOWN_MAX) known.delete(known.keys().next().value);
  if (st.size > m.offset) {
    for await (const { buf, end } of linesFrom(file, m.offset, opts)) {
      const got = extractMeta(buf);
      for (const k of ['aiTitle', 'customTitle', 'cwd']) if (got[k] != null) m[k] = got[k];
      m.offset = end;
    }
  }
  return { title: m.customTitle || m.aiTitle, cwd: m.cwd };
}

// Find the absolute path to <id>.jsonl anywhere under PROJECTS_DIR.
// Excludes subagents/ sidechain files. Returns null if not found.
export function findSessionFile(id) {
  const root = config.PROJECTS_DIR;
  let projects;
  try {
    projects = fs.readdirSync(root, { withFileTypes: true });
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn('[sessions] reading %s:', root, e.message);
    return null;
  }
  for (const ent of projects) {
    if (!ent.isDirectory()) continue;
    const candidate = path.join(root, ent.name, `${id}.jsonl`);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

// Read the cwd recorded inside a session file (fallback when voice_focus has
// no session_cwd). Returns null if unreadable.
export async function cwdFromSessionFile(id) {
  const file = findSessionFile(id);
  if (!file) return null;
  try {
    return (await metaOf(file)).cwd;
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn('[sessions] reading %s:', file, e.message);
    return null;
  }
}

// Scan PROJECTS_DIR for top-level session files, return the N most recent by
// mtime as registry rows, one per id: {id, title, cwd, project, last_active}.
export async function scanRegistry(limit) {
  const root = config.PROJECTS_DIR;
  let projects;
  try {
    projects = await fsp.readdir(root, { withFileTypes: true });
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn('[sessions] reading %s:', root, e.message);
    return [];
  }

  const files = [];
  for (const ent of projects) {
    if (!ent.isDirectory()) continue;
    const projDir = path.join(root, ent.name);
    let entries;
    try {
      entries = await fsp.readdir(projDir, { withFileTypes: true });
    } catch (e) {
      if (e.code !== 'ENOENT') console.warn('[sessions] reading %s:', projDir, e.message);
      continue;
    }
    for (const f of entries) {
      if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
      const full = path.join(projDir, f.name);
      let st;
      try {
        st = await fsp.stat(full);
      } catch (e) {
        if (e.code !== 'ENOENT') console.warn('[sessions] stat of %s:', full, e.message);
        continue;
      }
      files.push({
        id: f.name.slice(0, -'.jsonl'.length),
        full,
        project: ent.name,
        mtime: st.mtimeMs,
      });
    }
  }

  files.sort((a, b) => b.mtime - a.mtime);
  // One id can sit under two project directories (a conversation resumed in another working directory),
  // and the upsert refuses a batch holding an id twice. The newest file is the conversation.
  const seen = new Set();
  const top = files.filter((f) => !seen.has(f.id) && seen.add(f.id)).slice(0, limit);

  const rows = [];
  for (const f of top) {
    let meta = { title: null, cwd: null };
    try {
      meta = await metaOf(f.full);
    } catch (e) {
      // Still register it with what we have.
      if (e.code !== 'ENOENT') console.warn('[sessions] reading %s:', f.full, e.message);
    }
    rows.push({
      id: f.id,
      title: meta.title,
      cwd: meta.cwd,
      project: f.project,
      last_active: new Date(f.mtime).toISOString(),
    });
  }
  return rows;
}
