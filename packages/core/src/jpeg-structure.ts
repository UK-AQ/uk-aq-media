function word(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! * 256 + bytes[offset + 1]!;
}

function readTables(segment: Uint8Array, huffman: boolean, tables: Set<number>): boolean {
  let offset = 0;
  while (offset < segment.length) {
    const table = segment[offset++]!;
    const kind = table >> 4;
    if (kind > 1 || (table & 15) > 3) return false;
    if (huffman) {
      if (offset + 16 > segment.length) return false;
      let symbols = 0;
      let available = 1;
      for (const count of segment.subarray(offset, offset + 16)) {
        available = available * 2 - count;
        if (available < 1) return false;
        symbols += count;
      }
      if (symbols === 0 || symbols > 256) return false;
      offset += 16 + symbols;
      tables.add(table);
    } else {
      const valueSize = kind + 1;
      const end = offset + 64 * valueSize;
      if (end > segment.length) return false;
      for (; offset < end; offset += valueSize) {
        if (!(kind === 0 ? segment[offset] : word(segment, offset))) return false;
      }
      tables.add(table & 15);
    }
  }
  return segment.length > 0 && offset === segment.length;
}

function endOfScan(bytes: Uint8Array, offset: number, allowsRestart: boolean): number {
  let hasData = false;
  let nextRestart = 0xd0;
  while (offset < bytes.length) {
    if (bytes[offset++] !== 0xff) {
      hasData = true;
      continue;
    }
    const markerStart = offset - 1;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0x00 && offset === markerStart + 2) {
      hasData = true;
      continue;
    }
    if (marker !== undefined && marker >= 0xd0 && marker <= 0xd7) {
      if (!allowsRestart || !hasData || marker !== nextRestart) return -1;
      nextRestart = marker === 0xd7 ? 0xd0 : marker + 1;
      hasData = false;
      continue;
    }
    return hasData ? markerStart : -1;
  }
  return -1;
}

// Check marker, frame, table and scan structure, including progressive scans.
// This does not decode entropy-coded pixels.
export function validJpegStructure(bytes: Uint8Array): boolean {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  const components = new Map<number, number>();
  const scanned = new Set<number>();
  const quantization = new Set<number>();
  const huffman = new Set<number>();
  let progressive = false;
  let restart = false;
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset++] !== 0xff) return false;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++]!;
    if (marker === 0xd9) {
      return offset === bytes.length && scanned.size > 0 && scanned.size === components.size;
    }
    if (offset + 2 > bytes.length) return false;
    const length = word(bytes, offset);
    if (length < 2 || offset + length > bytes.length) return false;
    const segment = bytes.subarray(offset + 2, offset + length);
    offset += length;
    if (marker >= 0xe0 && marker <= 0xef || marker === 0xfe) continue; // APPn, COM
    if (marker === 0xdb || marker === 0xc4) { // DQT, DHT
      if (!readTables(segment, marker === 0xc4, marker === 0xc4 ? huffman : quantization)) return false;
      continue;
    }
    if (marker === 0xdd) { // DRI
      if (segment.length !== 2) return false;
      restart = word(segment, 0) > 0;
      continue;
    }
    if (marker === 0xc0 || marker === 0xc2) { // Baseline or progressive frame
      const count = segment[5]!;
      if (components.size || segment.length !== 6 + 3 * count || count < 1 || count > 4 ||
          segment[0] !== 8 || !word(segment, 1) || !word(segment, 3)) return false;
      for (let component = 6; component < segment.length; component += 3) {
        const id = segment[component]!;
        const sampling = segment[component + 1]!;
        const table = segment[component + 2]!;
        const horizontal = sampling >> 4;
        const vertical = sampling & 15;
        if (components.has(id) || horizontal < 1 || horizontal > 4 || vertical < 1 || vertical > 4 || table > 3) {
          return false;
        }
        components.set(id, table);
      }
      progressive = marker === 0xc2;
      continue;
    }
    if (marker !== 0xda) return false; // SOS
    const count = segment[0]!;
    if (segment.length !== 4 + 2 * count || count < 1 || count > components.size) return false;
    const start = segment[segment.length - 3]!;
    const end = segment[segment.length - 2]!;
    const approximation = segment[segment.length - 1]!;
    const high = approximation >> 4;
    const low = approximation & 15;
    if (progressive ? end > 63 || start > end || (start === 0 ? end !== 0 : count !== 1) ||
        low > 13 || (high !== 0 && high !== low + 1) : start !== 0 || end !== 63 || approximation !== 0) return false;
    const scanComponents = new Set<number>();
    for (let component = 1; component <= count * 2; component += 2) {
      const id = segment[component]!;
      const selector = segment[component + 1]!;
      const dc = selector >> 4;
      const ac = selector & 15;
      const table = components.get(id);
      if (table === undefined || !quantization.has(table) || scanComponents.has(id) || dc > 3 || ac > 3 ||
          start === 0 && high === 0 && !huffman.has(dc) ||
          end > 0 && !huffman.has(0x10 | ac)) return false;
      scanComponents.add(id);
      if (start === 0 && high === 0) {
        if (scanned.has(id)) return false;
        scanned.add(id);
      } else if (!scanned.has(id)) return false;
    }
    offset = endOfScan(bytes, offset, restart);
    if (offset < 0) return false;
  }
  return false;
}
