export interface ZipEntry {
  readonly name: string;
  readonly content: Buffer | string;
}

export function createDeterministicZip(entries: readonly ZipEntry[]): Buffer;
