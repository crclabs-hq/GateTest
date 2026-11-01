import { createHash } from 'node:crypto';
import { createLogger } from './log';
import { storage } from '../storage';

export async function publishReport(tenant: string, body: string) {
  const digest = createHash('sha256').update(body).digest('hex');
  const logger = createLogger({ tenant });
  const blobUrl = URL.createObjectURL(new Blob([body]));
  await storage.ensureTenant(tenant);
  try {
    await storage.putObject(tenant, digest, body);
  } catch (e) {
    await storage.removeObject(tenant, digest);
    logger.error('publish failed', e);
    throw e;
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
}
