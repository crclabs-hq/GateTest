export async function provision(api: any, id: string) {
  const vm = await api.createInstance(id);
  const onDone = async () => {
    await api.notify(id);
  };
  try {
    await api.boot(vm);
    await onDone();
  } catch (e) {
    await api.deleteInstance(vm);
    throw e;
  }
}
