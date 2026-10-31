import { storage } from '../storage';
import { audit } from '../audit';

export async function onboard(orgId: string) {
  const undo: Array<() => Promise<void>> = [];
  await storage.createBucket(orgId); // @expect compensation-between
  await audit.record('bucket.created', orgId);
  undo.push(() => storage.deleteBucket(orgId));
  try {
    await storage.putObject(orgId, 'README', 'hello');
  } catch (e) {
    for (const step of undo.reverse()) await step();
    throw e;
  }
}
