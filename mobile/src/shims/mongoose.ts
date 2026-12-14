/**
 * The one thing the server's pure helpers (src/utils/materialLine.ts, staples.ts,
 * serialization.ts) take from mongoose: ObjectId, to mint and check ids. On the phone ids are
 * plain 24-hex strings, so callers turn these into strings before storing them.
 */

import { generateObjectId, isObjectIdLike } from '@qtask/server/data/kdb/ids';

class ObjectId {
  private readonly hex: string;

  constructor(id?: string | ObjectId) {
    if (id !== undefined && !ObjectId.isValid(id)) throw new Error('Invalid ObjectId');
    this.hex = id === undefined ? generateObjectId() : String(id).toLowerCase();
  }

  static isValid(id: unknown): boolean {
    return id instanceof ObjectId || isObjectIdLike(id);
  }

  toString(): string {
    return this.hex;
  }
  toHexString(): string {
    return this.hex;
  }
  toJSON(): string {
    return this.hex;
  }
  equals(other: unknown): boolean {
    return String(other) === this.hex;
  }
}

export const Types = { ObjectId };
export const isValidObjectId = (id: unknown): boolean => ObjectId.isValid(id);
