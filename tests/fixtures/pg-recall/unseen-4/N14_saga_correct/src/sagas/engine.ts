export interface Step { name: string; run(): Promise<void>; compensate(): Promise<void> }

export async function runSaga(steps: Step[]) {
  const done: Step[] = [];
  for (const step of steps) {
    try {
      await step.run();
      done.push(step);
    } catch (e) {
      for (const s of done.reverse()) await s.compensate();
      throw e;
    }
  }
}

export const onboardingSaga = (storage: any, orgId: string): Step[] => [
  { name: 'bucket', run: () => storage.createBucket(orgId), compensate: () => storage.deleteBucket(orgId) },
  { name: 'readme', run: () => storage.putObject(orgId, 'README', 'hi'), compensate: () => storage.deleteObject(orgId, 'README') },
];
