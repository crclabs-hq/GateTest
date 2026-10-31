import { html } from './html';

const SETUP = String.raw`CREATE DATABASE app;
REVOKE ALL ON DATABASE app FROM PUBLIC;`;

export function renderSetup(dbName: string) {
  const body = html.raw(`CREATE DATABASE ${dbName};`);
  return html`<pre>${body}</pre><pre>${SETUP}</pre>`;
}
