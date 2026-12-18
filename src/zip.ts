import { inflateRawSync } from 'node:zlib';
import { MAX_FILE_BYTES, MAX_ZIP_ENTRIES } from './constants.js';

export interface ZipEntry {
  name: string;
  data: Buffer;
}

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

function isSafeArchivePath(entryName: string): boolean {
  if (!entryName || entryName.includes('\0')) return false;
  if (entryName.startsWith('/') || entryName.startsWith('\\') || /^[A-Za-z]:/.test(entryName)) {
    return false;
  }
  const normalized = entryName.replace(/\\/g, '/');
  const parts = normalized.split('/');
  return !parts.some((seg) => seg === '..');
}

export function readZipEntries(zipBuffer: Buffer): { entries: ZipEntry[]; skipped: number } {
  if (zipBuffer.length < 22) {
    throw new Error('Archive is too small to be a valid ZIP file.');
  }

  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuffer.length - 65557);
  for (let i = zipBuffer.length - 22; i >= minOffset; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('ZIP End-of-Central-Directory signature not found.');
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP exceeds maximum entry limit (${MAX_ZIP_ENTRIES}).`);
  }
  if (cdOffset >= zipBuffer.length) {
    throw new Error('ZIP Central Directory offset is out of bounds.');
  }

  const entries: ZipEntry[] = [];
  let skipped = 0;
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries && cursor + 46 <= zipBuffer.length; i += 1) {
    if (zipBuffer.readUInt32LE(cursor) !== CEN_SIG) {
      throw new Error('Invalid ZIP Central Directory header.');
    }

    const method = zipBuffer.readUInt16LE(cursor + 10);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);

    const nameEnd = cursor + 46 + nameLen;
    if (nameEnd > zipBuffer.length) break;
    const name = zipBuffer.subarray(cursor + 46, nameEnd).toString('utf8');
    cursor = nameEnd + extraLen + commentLen;

    if (name.endsWith('/')) continue;
    if (!isSafeArchivePath(name)) {
      throw new Error(`Unsafe ZIP entry path rejected: ${name}`);
    }
    if (uncompressedSize > MAX_FILE_BYTES || compressedSize > MAX_FILE_BYTES) {
      skipped += 1;
      continue;
    }
    if (localHeaderOffset + 30 > zipBuffer.length || zipBuffer.readUInt32LE(localHeaderOffset) !== LOC_SIG) {
      skipped += 1;
      continue;
    }

    const locNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const locExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + locNameLen + locExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBuffer.length) {
      skipped += 1;
      continue;
    }

    const rawSlice = zipBuffer.subarray(dataStart, dataEnd);
    let data: Buffer;
    try {
      if (method === 0) {
        data = Buffer.from(rawSlice);
      } else if (method === 8) {
        data = inflateRawSync(rawSlice, { maxOutputLength: MAX_FILE_BYTES });
      } else {
        skipped += 1;
        continue;
      }
    } catch {
      skipped += 1;
      continue;
    }

    entries.push({ name: name.replace(/\\/g, '/'), data });
  }

  return { entries, skipped };
}
