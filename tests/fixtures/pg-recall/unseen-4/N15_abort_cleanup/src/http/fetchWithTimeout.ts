export async function fetchWithTimeout(url: string, ms = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function createAbortScope() {
  const controllers = new Set<AbortController>();
  return {
    create() { const c = new AbortController(); controllers.add(c); return c; },
    dispose() { for (const c of controllers) c.abort(); controllers.clear(); },
  };
}
