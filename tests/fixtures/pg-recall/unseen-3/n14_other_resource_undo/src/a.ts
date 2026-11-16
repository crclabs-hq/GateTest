export async function setup(api: any, name: string, q: string) {
  const b = await api.createBucket(name);
  await api.tag(b);
  try {
    await api.publish(q);
  } catch (e) {
    await api.deleteQueue(q);
    throw e;
  }
}
