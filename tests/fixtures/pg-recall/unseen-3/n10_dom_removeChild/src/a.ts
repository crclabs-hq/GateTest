export async function mount(root: HTMLElement) {
  const el = document.createElement('div');
  const tpl = document.querySelector('#tpl');
  await loadConfig();
  try {
    root.appendChild(el);
    await render(el, tpl);
  } catch (e) {
    root.removeChild(el);
    throw e;
  }
}
