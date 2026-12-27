import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';

export function subscriptionId(name, args, url) {
  // A single authenticated principal; channel and filter keys are normalized
  // before this call, so semantically identical arguments share a subscription.
  return 'sub_' + createHash('sha256').update(JSON.stringify([name, args, url])).digest('hex');
}
export class Store {
  constructor(path) {
    if (path !== ':memory:') mkdirSync(dirname(path), {recursive: true, mode: 0o700});
    this.db = new DatabaseSync(path);
    if (path !== ':memory:') chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS subscriptions (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, args TEXT NOT NULL,
        url TEXT NOT NULL, secret TEXT NOT NULL, expiration INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS deliveries (
        sub_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
        event_id TEXT NOT NULL, payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        next INTEGER NOT NULL, PRIMARY KEY (sub_id,event_id)
      );
      CREATE TABLE IF NOT EXISTS seen (
        sub_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
        event_id TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(sub_id,event_id)
      );
    `);
  }
  get(id) { const row = this.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(id); return row && {...row,args: JSON.parse(row.args)}; }
  active(now=Date.now()) { return this.db.prepare('SELECT * FROM subscriptions WHERE expiration>?').all(now).map(s=>({...s,args:JSON.parse(s.args)})); }
  put(s) {
    this.db.prepare(`INSERT INTO subscriptions VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET secret=excluded.secret, expiration=excluded.expiration`)
      .run(s.id,s.name,JSON.stringify(s.args),s.url,s.secret,s.expiration);
  }
  remove(id) { this.db.prepare('DELETE FROM subscriptions WHERE id=?').run(id); }
  prune(now=Date.now()) {
    this.db.prepare('DELETE FROM subscriptions WHERE expiration<=?').run(now);
    this.db.prepare('DELETE FROM seen WHERE expires<=?').run(now);
  }
  enqueue(id, event, now=Date.now()) {
    this.db.exec('BEGIN');
    try {
      const result = this.db.prepare('INSERT OR IGNORE INTO seen VALUES(?,?,?)').run(id,event.eventId,now+7*86400000);
      if (result.changes) this.db.prepare('INSERT INTO deliveries(sub_id,event_id,payload,next) VALUES(?,?,?,?)').run(id,event.eventId,JSON.stringify(event),now);
      this.db.exec('COMMIT');
    } catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }
  due(now=Date.now()) { return this.db.prepare('SELECT * FROM deliveries WHERE next<=? ORDER BY next LIMIT 20').all(now); }
  finish(row) { this.db.prepare('DELETE FROM deliveries WHERE sub_id=? AND event_id=?').run(row.sub_id,row.event_id); }
  retry(row, now=Date.now()) {
    if (row.attempts >= 4) return this.finish(row);
    const delay = [5000,30000,120000,600000][row.attempts];
    this.db.prepare('UPDATE deliveries SET attempts=attempts+1,next=? WHERE sub_id=? AND event_id=?').run(now+delay,row.sub_id,row.event_id);
  }
  close() { this.db.close(); }
}
