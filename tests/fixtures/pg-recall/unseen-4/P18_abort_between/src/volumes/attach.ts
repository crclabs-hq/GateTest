import { api } from '../cloud';

export async function attachVolume(serverId: string, sizeGb: number) {
  const volume = await api.provisionVolume({ sizeGb }); // @expect compensation-between
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 30_000);
  await api.waitUntilAvailable(volume.id, { signal: ac.signal });
  clearTimeout(timer);
  try {
    await api.attach(serverId, volume.id);
  } catch (e) {
    await api.deprovisionVolume(volume.id);
    throw e;
  }
}
