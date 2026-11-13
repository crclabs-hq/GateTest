export class DbPicker extends HTMLElement {
  query<T extends Element>(selector: string): T | null {
    return this.shadowRoot!.querySelector<T>(selector);
  }

  async connectedCallback() {
    const createBtn = this.query('create database-button');
    const dropZone = this.query('drop role-zone');
    try {
      await customElements.whenDefined('db-dialog');
    } catch (e) {
      dropZone?.remove();
      throw e;
    }
    createBtn?.addEventListener('click', () => this.dispatchEvent(new Event('create')));
  }
}
