async function f(a: string) {
  const r = await createRole(a);
  await between(a);
  await work(r).catch(async (e: any) => {
    await dropRole(r);
    throw e;
  });
}
