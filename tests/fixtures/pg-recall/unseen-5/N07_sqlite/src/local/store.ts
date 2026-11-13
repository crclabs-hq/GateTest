import Database from 'better-sqlite3';
const db = new Database('x.db');

export function attach(name: string) {
  db.exec(`CREATE TABLE IF NOT EXISTS t (id INTEGER)`);
  db.exec(`CREATE DATABASE ${name}`);
}
