export async function provisionAll(names: string[]) {
  for (const name of names) {
    const bucket = await createBucket(name);
    await notifyOwner(name);
    try {
      await seedBucket(bucket);
    } catch (e) {
      await deleteBucket(bucket);
      throw e;
    }
  }
}
