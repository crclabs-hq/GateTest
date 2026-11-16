export class SearchState {
  private params: URLSearchParams;
  constructor(search: string) { this.params = new URLSearchParams(search); }

  query(key: string): string | null { return this.params.get(key); }

  describe() {
    const sort = this.query('select');
    const view = this.query('drop table view');
    return `${sort}:${view}`;
  }
}
