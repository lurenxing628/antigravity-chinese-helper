/** A verified native localization site is unavailable in this build. */
export class NativeLocalizationError extends Error {}

export function stringLengthImmediate(word, register = 1) {
  if (((word & 0xffe0001f) >>> 0) === ((0xd2800000 | register) >>> 0)) return (word >>> 5) & 0xffff;
  // Go also spells MOV Xr,#length as ORR Xr,XZR,#logical-immediate.
  // Any 64-bit logical immediate <= 0xffff requires N=1 (width=64) so bits
  // 16..63 remain zero, with at most 16 contiguous ones positioned in bits 0..15.
  if (((word & 0xffc003ff) >>> 0) !== ((0xb24003e0 | register) >>> 0)) return null;
  const imms = (word >>> 10) & 63;
  if (imms >= 16) return null;
  const immr = (word >>> 16) & 63;
  if (immr === 0) return (1 << (imms + 1)) - 1;
  const shift = 64 - immr;
  return shift + imms + 1 <= 16 ? ((1 << (imms + 1)) - 1) << shift : null;
}

export function fileOffsetFor(metadata, address, size) {
  const segments = metadata.segments;
  for (let i = 0; i < segments.length; i++) {
    const value = segments[i];
    if (address >= value.address && address + size <= value.address + value.fileSize) {
      return value.fileOffset + address - value.address;
    }
  }
  throw new NativeLocalizationError('Native string has no file mapping');
}

export function pageAddress(word, pc) {
  let delta = ((word >>> 5) & 0x7ffff) * 4 + ((word >>> 29) & 3);
  if (delta >= 0x100000) delta -= 0x200000;
  return Math.floor(pc / 4096) * 4096 + delta * 4096;
}

export function addressInstructions(register, address, pc) {
  const pages = Math.floor(address / 4096) - Math.floor(pc / 4096);
  if (!Number.isSafeInteger(address) || address < 0 || pages < -0x100000 || pages > 0xfffff) {
    throw new Error('Native string is outside ADRP range');
  }
  const immediate = pages & 0x1fffff;
  return [(0x90000000 | ((immediate & 3) << 29) | ((immediate >>> 2) << 5) | register) >>> 0,
    (0x91000000 | ((address % 4096) << 10) | (register << 5) | register) >>> 0];
}
