import { exec as cpExec } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(cpExec);

export class Deployer {
  async exec(cmd: string) { return run(cmd); }

  async release(tag: string) {
    await this.exec(`git tag ${tag}`);
    await this.exec('npm run build');
    try {
      await this.exec(`create release ${tag}`);
    } catch (e) {
      await this.exec(`git tag -d ${tag}`);
      throw e;
    }
    await this.exec(`grant access ${tag}`);
  }
}
