import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Storage } from '@google-cloud/storage';
import { decryptSnapshot, encryptSnapshot } from '../auth/session.js';
import type { Snapshot } from '../domain/types.js';

export interface SnapshotStore {
  load(key: string): Promise<Snapshot | null>;
  save(key: string, s: Snapshot): Promise<void>;
  delete(key: string): Promise<void>;
}

const assertSafeKey = (key: string): string => {
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(key)) throw new Error('Invalid snapshot key');
  return key;
};

const encode = (s: Snapshot, secrets?: string | string[]): string =>
  secrets ? encryptSnapshot(s, secrets) : JSON.stringify(s);

const decode = (raw: string, secrets?: string | string[]): Snapshot | null => {
  if (secrets) return decryptSnapshot<Snapshot>(raw, secrets);
  try {
    return JSON.parse(raw) as Snapshot;
  } catch {
    return null;
  }
};

export class FileStore implements SnapshotStore {
  constructor(private dir: string, private secrets?: string | string[]) {}

  private filePath(key: string) {
    return join(this.dir, `${assertSafeKey(key)}.${this.secrets ? 'enc' : 'json'}`);
  }

  async load(key: string) {
    try {
      return decode(await readFile(this.filePath(key), 'utf8'), this.secrets);
    } catch {
      return null;
    }
  }

  async save(key: string, s: Snapshot) {
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.filePath(key), encode(s, this.secrets), 'utf8');
  }

  async delete(key: string) {
    await rm(this.filePath(key), { force: true }).catch(() => {});
  }
}

export class GcsStore implements SnapshotStore {
  private bucket;
  constructor(bucket: string, private secrets?: string | string[], private prefix = 'snapshots/') {
    this.bucket = new Storage().bucket(bucket);
  }

  private file(key: string) {
    return this.bucket.file(`${this.prefix}${assertSafeKey(key)}.${this.secrets ? 'enc' : 'json'}`);
  }

  async load(key: string) {
    try {
      const [buf] = await this.file(key).download();
      return decode(buf.toString('utf8'), this.secrets);
    } catch (e: unknown) {
      if ((e as { code?: number })?.code !== 404) console.warn('snapshot load failed', e);
      return null; // missing object (first run) or transient error: treat as no snapshot
    }
  }

  async save(key: string, s: Snapshot) {
    const contentType = this.secrets ? 'text/plain' : 'application/json';
    await this.file(key).save(encode(s, this.secrets), { contentType });
  }

  async delete(key: string) {
    await this.file(key).delete({ ignoreNotFound: true }).catch((e) => console.warn('snapshot delete failed', e));
  }
}

export class MemoryStore implements SnapshotStore {
  public snapshots = new Map<string, Snapshot>();
  constructor(initial?: Record<string, Snapshot>) {
    if (initial) for (const [k, v] of Object.entries(initial)) this.snapshots.set(k, v);
  }
  async load(key: string) { return this.snapshots.get(key) ?? null; }
  async save(key: string, s: Snapshot) { this.snapshots.set(key, s); }
  async delete(key: string) { this.snapshots.delete(key); }
}
