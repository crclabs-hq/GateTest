async function f(name: string) {
  const user = await createUser(name);
  try {
    await work(user);
  } catch (e) {
    log(`would delete user here`, deleteUserHint(user));
    throw e;
  }
}
