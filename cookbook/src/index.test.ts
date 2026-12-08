import {spawnSync} from 'child_process';
import path from 'path';
import {describe, expect, it} from 'vitest';

const COOKBOOK_DIR = path.resolve(__dirname, '..');

function runCli(args: string[]) {
  return spawnSync('pnpm', ['exec', 'ts-node', 'src/index.ts', ...args], {
    cwd: COOKBOOK_DIR,
    encoding: 'utf-8',
  });
}

describe('cookbook CLI', () => {
  it('runs the command after a leading `--`, as `pnpm run cookbook -- <command>` passes it', () => {
    const result = runCli(['--', 'affected-recipes', '--json']);

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([]);
  });

  it('exits with an error for an unknown command', () => {
    const result = runCli(['--', 'not-a-command']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Unknown command: not-a-command');
  });
});
