async function f(a: string) {
  const r = await createRole(a); // { unbalanced in comment
  await between(a);
  const s = "}";
  try {
    await work(r);
  } catch (e) {
    await dropRole(r);
    throw e;
  }
}
