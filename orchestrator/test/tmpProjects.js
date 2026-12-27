// Points Claude Code's projects directory at a throwaway one, removed when the test process exits. Import it
// before anything from src/, which reads the variable once at load: a transcript a test writes under the
// real directory is picked up by the live session registry.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PROJECTS = fs.mkdtempSync(path.join(os.tmpdir(), 'projects-'));
process.env.CLAUDE_PROJECTS_DIR = PROJECTS;
process.on('exit', () => fs.rmSync(PROJECTS, { recursive: true, force: true }));
