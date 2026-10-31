import { mkdtemp, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
export async function build(src: string) {
  const dir = await mkdtemp('/tmp/b-');
  try {
    await new Promise((r) => execFile('tar', ['-xf', src, '-C', dir], r));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
