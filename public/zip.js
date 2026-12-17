// Packs a folder into a single .zip in the browser, with no dependencies.
// Entries are stored uncompressed: the Blob only references the original files,
// so packing a large folder does not load it into memory.

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k += 1) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});

async function crc32(file) {
  let crc = 0xffffffff;
  const reader = file.stream().getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return (crc ^ 0xffffffff) >>> 0;
    for (let i = 0; i < value.length; i += 1) crc = CRC_TABLE[(crc ^ value[i]) & 0xff] ^ (crc >>> 8);
  }
}

function dosTime(ms) {
  const d = new Date(ms);
  const year = Math.min(Math.max(d.getFullYear(), 1980), 2107);
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/// Little-endian record from [byteWidth, value] pairs.
function record(fields) {
  const view = new DataView(new ArrayBuffer(fields.reduce((n, [width]) => n + width, 0)));
  let at = 0;
  for (const [width, value] of fields) {
    if (width === 2) view.setUint16(at, value, true);
    else view.setUint32(at, value, true);
    at += width;
  }
  return view.buffer;
}

/// `entries` is [{ path, file }]. Resolves to a zip Blob.
async function zipFiles(entries, onProgress = () => {}) {
  // Past these bounds a zip needs the zip64 extension.
  const total = entries.reduce((n, { path, file }) => n + file.size + path.length * 6 + 200, 0);
  if (entries.length > 65534 || total > 0xfffffffe) throw new RangeError('folder too large to zip');

  const body = [];
  const directory = [];
  let offset = 0;
  let directorySize = 0;

  for (const [index, { path, file }] of entries.entries()) {
    onProgress(index, entries.length);
    const name = new TextEncoder().encode(path);
    const { time, date } = dosTime(file.lastModified);
    const shared = [
      [2, 20], [2, 0x0800], [2, 0],            // version, UTF-8 names, stored
      [2, time], [2, date], [4, await crc32(file)],
      [4, file.size], [4, file.size],
      [2, name.length], [2, 0],
    ];
    body.push(record([[4, 0x04034b50], ...shared]), name, file);
    directory.push(
      record([[4, 0x02014b50], [2, 20], ...shared, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]]),
      name,
    );
    offset += 30 + name.length + file.size;
    directorySize += 46 + name.length;
  }

  const end = record([
    [4, 0x06054b50], [2, 0], [2, 0], [2, entries.length], [2, entries.length],
    [4, directorySize], [4, offset], [2, 0],
  ]);
  return new Blob([...body, ...directory, end], { type: 'application/zip' });
}
