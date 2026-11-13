export async function makeBucket(s3: any, name: string) {
  const b = await s3.createBucket(name);
  try {
    await s3.putPolicy(b);
  } catch (e) {
    await s3.deleteBucket(b);
    throw e;
  }
}
