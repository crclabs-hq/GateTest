async function f(a: string) {
  const r = await createRole(a);
  await between(a);
  try {
    try {
      await work(r);
    } catch (inner) {
      log(inner);
    }
    await more(r);
  } catch (e) {
    await dropRole(r);
    throw e;
  }
}
