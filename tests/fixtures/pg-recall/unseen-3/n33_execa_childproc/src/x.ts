import { execFile } from 'node:child_process';
import { execa } from 'execa';
export async function run(name: string) {
  await execa('echo', [`CREATE DATABASE ${name} is printed for the docs`]);
  execFile('grep', ['-r', 'CREATE USER ' + name, 'docs/']);
}
