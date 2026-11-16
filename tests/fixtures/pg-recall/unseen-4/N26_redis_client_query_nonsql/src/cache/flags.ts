import { createClient } from 'redis';
const redisClient = createClient();

export async function flag(name: string) {
  await redisClient.connect();
  try {
    await redisClient.set(`flag:${name}`, '1');
  } catch (e) {
    await redisClient.del(`flag:${name}`);
    throw e;
  } finally {
    await redisClient.quit();
  }
}
