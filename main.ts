import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';

const SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

// CRC32 table
const crcTable = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  crcTable[i] = c;
}

function crc32(type: string, data: Uint8Array): Uint8Array {
  let crc = 0xffffffff;
  for (let i = 0; i < 4; i++) {
    crc = crcTable[(crc ^ type.charCodeAt(i)) & 0xff] ^ (crc >>> 8);
  }
  for (let i = 0; i < data.length; i++) {
    crc = crcTable[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  crc = ~crc;
  const buf = new Uint8Array(4);
  buf[0] = (crc >>> 24) & 0xff;
  buf[1] = (crc >>> 16) & 0xff;
  buf[2] = (crc >>> 8) & 0xff;
  buf[3] = crc & 0xff;
  return buf;
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const lenBuf = new Uint8Array(4);
  const len = data.length;
  lenBuf[0] = (len >>> 24) & 0xff;
  lenBuf[1] = (len >>> 16) & 0xff;
  lenBuf[2] = (len >>> 8) & 0xff;
  lenBuf[3] = len & 0xff;

  const crc = crc32(type, data);
  const typeBuf = new TextEncoder().encode(type);

  const chunk = new Uint8Array(4 + 4 + data.length + 4);
  chunk.set(lenBuf, 0);
  chunk.set(typeBuf, 4);
  chunk.set(data, 8);
  chunk.set(crc, 8 + data.length);
  return chunk;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(buffer: Uint8Array, id: string): { width: number; height: number; samples: Uint8Array } {
  for (let i = 0; i < 8; i++) {
    if (buffer[i] !== SIGNATURE[i]) {
      throw new Error(`Instance ${id}: Invalid PNG signature`);
    }
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idatChunks: Uint8Array[] = [];

  while (offset < buffer.length) {
    if (offset + 12 > buffer.length) {
      throw new Error(`Instance ${id}: Unexpected end of PNG chunks`);
    }
    const length =
      (buffer[offset] << 24) |
      (buffer[offset + 1] << 16) |
      (buffer[offset + 2] << 8) |
      buffer[offset + 3];
    const type = String.fromCharCode(
      buffer[offset + 4],
      buffer[offset + 5],
      buffer[offset + 6],
      buffer[offset + 7]
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buffer.length) {
      throw new Error(`Instance ${id}: Chunk data out of bounds`);
    }
    const data = buffer.subarray(dataStart, dataEnd);

    if (type === 'IHDR') {
      width =
        (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height =
        (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      colorType = data[9];
      if (data[8] !== 8 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) {
        throw new Error(`Instance ${id}: Unsupported IHDR parameters`);
      }
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width === 0 || height === 0 || idatChunks.length === 0) {
    throw new Error(`Instance ${id}: Missing IHDR or IDAT chunks`);
  }

  let totalIdatLen = 0;
  for (const chunk of idatChunks) totalIdatLen += chunk.length;
  const combinedIdat = new Uint8Array(totalIdatLen);
  let pos = 0;
  for (const chunk of idatChunks) {
    combinedIdat.set(chunk, pos);
    pos += chunk.length;
  }

  let inflated: Uint8Array;
  try {
    inflated = zlib.inflateSync(combinedIdat);
  } catch (err: any) {
    throw new Error(`Instance ${id}: Failed to inflate IDAT: ${err.message}`);
  }

  if (colorType !== 6) {
    throw new Error(`Instance ${id}: Expected colour type 6 for input, got ${colorType}`);
  }

  const rowSize = 1 + width * 4;
  if (inflated.length !== height * rowSize) {
    throw new Error(`Instance ${id}: Inflated data size mismatch`);
  }

  const unfiltered = new Uint8Array(height * width * 4);
  for (let y = 0; y < height; y++) {
    const rowOffset = y * rowSize;
    const filterType = inflated[rowOffset];
    const rowOut = new Uint8Array(width * 4);
    for (let x = 0; x < width * 4; x++) {
      const cur = inflated[rowOffset + 1 + x];
      const left = x >= 4 ? rowOut[x - 4] : 0;
      const up = y > 0 ? unfiltered[(y - 1) * width * 4 + x] : 0;
      const upperLeft = x >= 4 && y > 0 ? unfiltered[(y - 1) * width * 4 + x - 4] : 0;

      let val = cur;
      if (filterType === 1) {
        val = cur + left;
      } else if (filterType === 2) {
        val = cur + up;
      } else if (filterType === 3) {
        val = cur + Math.floor((left + up) / 2);
      } else if (filterType === 4) {
        val = cur + paethPredictor(left, up, upperLeft);
      } else if (filterType !== 0) {
        throw new Error(`Instance ${id}: Unknown PNG filter type ${filterType}`);
      }
      rowOut[x] = val & 0xff;
    }
    unfiltered.set(rowOut, y * width * 4);
  }

  return { width, height, samples: unfiltered };
}

function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array) {
  const len = cur.length;
  for (let x = 0; x < len; x++) {
    const c = cur[x];
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev ? prev[x] : 0;
    const upperLeft = (x >= bpp && prev) ? prev[x - bpp] : 0;

    let pred = 0;
    if (type === 1) pred = left;
    else if (type === 2) pred = up;
    else if (type === 3) pred = Math.floor((left + up) / 2);
    else if (type === 4) pred = paethPredictor(left, up, upperLeft);

    out[x] = (c - pred) & 0xff;
  }
}

function filteredBytes(samples: Uint8Array, width: number, height: number, bpp: number, choice: number | string): Uint8Array {
  const rowLen = width * bpp;
  const out = new Uint8Array(height * (1 + rowLen));

  for (let y = 0; y < height; y++) {
    const curRow = samples.subarray(y * rowLen, (y + 1) * rowLen);
    const prevRow = y > 0 ? samples.subarray((y - 1) * rowLen, y * rowLen) : null;
    const rowOffset = y * (1 + rowLen);

    let chosenType = 0;
    if (typeof choice === 'number') {
      chosenType = choice;
      out[rowOffset] = chosenType;
      filterRow(chosenType, curRow, prevRow, bpp, out.subarray(rowOffset + 1, rowOffset + 1 + rowLen));
    } else if (choice === 'minsum') {
      let bestSum = Infinity;
      let bestType = 0;
      const cand = new Uint8Array(rowLen);
      for (let t = 0; t <= 4; t++) {
        filterRow(t, curRow, prevRow, bpp, cand);
        let sum = 0;
        for (let i = 0; i < rowLen; i++) {
          const v = cand[i];
          sum += v > 127 ? v - 256 : v;
        }
        if (sum < bestSum) {
          bestSum = sum;
          bestType = t;
        }
      }
      chosenType = bestType;
      out[rowOffset] = chosenType;
      filterRow(chosenType, curRow, prevRow, bpp, out.subarray(rowOffset + 1, rowOffset + 1 + rowLen));
    } else if (choice === 'pairs') {
      let bestPairs = Infinity;
      let bestType = 0;
      const cand = new Uint8Array(1 + rowLen);
      for (let t = 0; t <= 4; t++) {
        cand[0] = t;
        filterRow(t, curRow, prevRow, bpp, cand.subarray(1));
        const pairsSet = new Set<number>();
        for (let i = 0; i < cand.length - 1; i++) {
          pairsSet.add((cand[i] << 8) | cand[i + 1]);
        }
        const count = pairsSet.size;
        if (count < bestPairs) {
          bestPairs = count;
          bestType = t;
        }
      }
      chosenType = bestType;
      out[rowOffset] = chosenType;
      filterRow(chosenType, curRow, prevRow, bpp, out.subarray(rowOffset + 1, rowOffset + 1 + rowLen));
    } else if (choice === 'brute') {
      let bestLen = Infinity;
      let bestType = 0;
      const cand = new Uint8Array(1 + rowLen);
      const dictStart = Math.max(0, rowOffset - 32768);
      const dict = dictStart < rowOffset ? out.subarray(dictStart, rowOffset) : undefined;

      for (let t = 0; t <= 4; t++) {
        cand[0] = t;
        filterRow(t, curRow, prevRow, bpp, cand.subarray(1));
        const opts: zlib.ZlibOptions = { level: 4, memLevel: 9 };
        if (dict && dict.length > 0) opts.dictionary = dict;
        const comp = zlib.deflateSync(cand, opts);
        if (comp.length < bestLen) {
          bestLen = comp.length;
          bestType = t;
        }
      }
      chosenType = bestType;
      out[rowOffset] = chosenType;
      filterRow(chosenType, curRow, prevRow, bpp, out.subarray(rowOffset + 1, rowOffset + 1 + rowLen));
    }
  }
  return out;
}

function processImage(inputPath: string, outputPath: string, id: string) {
  const fileBuf = fs.readFileSync(inputPath);
  const { width, height, samples } = decodePng(fileBuf, id);

  let opaque = true;
  let grey = true;
  const colorMap = new Map<number, { count: number; firstIndex: number; r: number; g: number; b: number; a: number }>();
  const uniqueColors: number[] = [];

  let pixelIndex = 0;
  for (let i = 0; i < samples.length; i += 4) {
    const r = samples[i];
    const g = samples[i + 1];
    const b = samples[i + 2];
    const a = samples[i + 3];

    if (a !== 255) opaque = false;
    if (r !== g || g !== b) grey = false;

    const key = (r * 16777216) + (g * 65536) + (b * 256) + a;
    let entry = colorMap.get(key);
    if (!entry) {
      entry = { count: 0, firstIndex: pixelIndex, r, g, b, a };
      colorMap.set(key, entry);
      uniqueColors.push(key);
    }
    entry.count++;
    pixelIndex++;
  }

  const palettePossible = colorMap.size <= 256;
  const forms: {
    name: string;
    bpp: number;
    colorType: number;
    samples: Uint8Array;
    plte?: Uint8Array;
    trns?: Uint8Array;
    filterChoices: (number | string)[];
  }[] = [];

  if (palettePossible) {
    const countColors = Array.from(colorMap.values()).sort((x, y) => y.count - x.count || x.firstIndex - y.firstIndex);
    const countPlte = new Uint8Array(countColors.length * 3);
    let hasTrnsCount = false;
    const countTrnsArr: number[] = [];
    const countColorMap = new Map<number, number>();

    for (let i = 0; i < countColors.length; i++) {
      const c = countColors[i];
      countPlte[i * 3] = c.r;
      countPlte[i * 3 + 1] = c.g;
      countPlte[i * 3 + 2] = c.b;
      countTrnsArr.push(c.a);
      if (c.a < 255) hasTrnsCount = true;
      const key = (c.r * 16777216) + (c.g * 65536) + (c.b * 256) + c.a;
      countColorMap.set(key, i);
    }

    const countSamples = new Uint8Array(width * height);
    for (let i = 0, p = 0; i < samples.length; i += 4, p++) {
      const key = (samples[i] * 16777216) + (samples[i + 1] * 65536) + (samples[i + 2] * 256) + samples[i + 3];
      countSamples[p] = countColorMap.get(key)!;
    }

    forms.push({
      name: 'count-palette',
      bpp: 1,
      colorType: 3,
      samples: countSamples,
      plte: countPlte,
      trns: hasTrnsCount ? new Uint8Array(countTrnsArr) : undefined,
      filterChoices: [0],
    });

    const lumColors = Array.from(colorMap.values()).sort((x, y) => {
      const lumX = 0.299 * x.r + 0.587 * x.g + 0.114 * x.b;
      const lumY = 0.299 * y.r + 0.587 * y.g + 0.114 * y.b;
      return lumX - lumY || x.firstIndex - y.firstIndex;
    });
    const lumPlte = new Uint8Array(lumColors.length * 3);
    let hasTrnsLum = false;
    const lumTrnsArr: number[] = [];
    const lumColorMap = new Map<number, number>();

    for (let i = 0; i < lumColors.length; i++) {
      const c = lumColors[i];
      lumPlte[i * 3] = c.r;
      lumPlte[i * 3 + 1] = c.g;
      lumPlte[i * 3 + 2] = c.b;
      lumTrnsArr.push(c.a);
      if (c.a < 255) hasTrnsLum = true;
      const key = (c.r * 16777216) + (c.g * 65536) + (c.b * 256) + c.a;
      lumColorMap.set(key, i);
    }

    const lumSamples = new Uint8Array(width * height);
    for (let i = 0, p = 0; i < samples.length; i += 4, p++) {
      const key = (samples[i] * 16777216) + (samples[i + 1] * 65536) + (samples[i + 2] * 256) + samples[i + 3];
      lumSamples[p] = lumColorMap.get(key)!;
    }

    forms.push({
      name: 'lum-palette',
      bpp: 1,
      colorType: 3,
      samples: lumSamples,
      plte: lumPlte,
      trns: hasTrnsLum ? new Uint8Array(lumTrnsArr) : undefined,
      filterChoices: [0, 'minsum', 'brute'],
    });
  }

  if (!palettePossible || grey) {
    let transKey: { r: number; g: number; b: number } | null = null;
    if (!opaque) {
      let singleKey: { r: number; g: number; b: number } | null = null;
      let validKey = true;
      for (let i = 0; i < samples.length; i += 4) {
        if (samples[i + 3] < 255) {
          const r = samples[i];
          const g = samples[i + 1];
          const b = samples[i + 2];
          if (!singleKey) {
            singleKey = { r, g, b };
          } else if (singleKey.r !== r || singleKey.g !== g || singleKey.b !== b) {
            validKey = false;
            break;
          }
        }
      }
      if (validKey) transKey = singleKey;
    }

    let colorType = 6;
    let bpp = 4;
    let channelSamples: Uint8Array;
    let trns: Uint8Array | undefined;

    if (grey) {
      colorType = opaque || transKey ? 0 : 4;
      bpp = colorType === 0 ? 1 : 2;
      channelSamples = new Uint8Array(width * height * bpp);
      for (let i = 0, p = 0; i < samples.length; i += 4, p += bpp) {
        channelSamples[p] = samples[i];
        if (bpp === 2) {
          channelSamples[p + 1] = samples[i + 3];
        }
      }
      if (!opaque && transKey) {
        trns = new Uint8Array([0, transKey.r]);
      }
    } else {
      colorType = opaque || transKey ? 2 : 6;
      bpp = colorType === 2 ? 3 : 4;
      channelSamples = new Uint8Array(width * height * bpp);
      for (let i = 0, p = 0; i < samples.length; i += 4, p += bpp) {
        channelSamples[p] = samples[i];
        channelSamples[p + 1] = samples[i + 1];
        channelSamples[p + 2] = samples[i + 2];
        if (bpp === 4) {
          channelSamples[p + 3] = samples[i + 3];
        }
      }
      if (!opaque && transKey) {
        trns = new Uint8Array([0, transKey.r, 0, transKey.g, 0, transKey.b]);
      }
    }

    forms.push({
      name: 'channel',
      bpp,
      colorType,
      samples: channelSamples,
      trns,
      filterChoices: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
    });
  }

  let bestScore = Infinity;
  let bestFiltered: Uint8Array | null = null;
  let bestColorType = 6;
  let bestPlte: Uint8Array | undefined;
  let bestTrns: Uint8Array | undefined;

  for (const form of forms) {
    const plteOverhead = form.plte ? 12 + form.plte.length : 0;
    const trnsOverhead = form.trns ? 12 + form.trns.length : 0;

    for (const choice of form.filterChoices) {
      const filt = filteredBytes(form.samples, width, height, form.bpp, choice);
      const zlibBytes = zlib.deflateSync(filt, { level: 6, memLevel: 8 });
      const score = zlibBytes.length + plteOverhead + trnsOverhead;

      if (score < bestScore) {
        bestScore = score;
        bestFiltered = filt;
        bestColorType = form.colorType;
        bestPlte = form.plte;
        bestTrns = form.trns;
      }
    }
  }

  if (!bestFiltered) {
    throw new Error(`Instance ${id}: No valid form screened`);
  }

  let bestStream = zlib.deflateSync(bestFiltered, { level: 6, memLevel: 8 });
  let minStreamLen = bestStream.length;

  const sweepSettings: { level: number; memLevel: number; strategy?: number }[] = [
    { level: 9, memLevel: 9 },
    { level: 9, memLevel: 8 },
    { level: 9, memLevel: 9, strategy: zlib.Z_FILTERED },
    { level: 9, memLevel: 9, strategy: zlib.Z_HUFFMAN_ONLY },
    { level: 9, memLevel: 9, strategy: zlib.Z_RLE },
    { level: 6, memLevel: 9 },
    { level: 9, memLevel: 8, strategy: zlib.Z_FILTERED },
  ];

  for (const set of sweepSettings) {
    const opts: zlib.ZlibOptions = { level: set.level, memLevel: set.memLevel };
    if (set.strategy !== undefined) opts.strategy = set.strategy;
    const comp = zlib.deflateSync(bestFiltered, opts);
    if (comp.length < minStreamLen) {
      minStreamLen = comp.length;
      bestStream = comp;
    }
  }

  const chunks: Uint8Array[] = [];
  chunks.push(SIGNATURE);

  const ihdrData = new Uint8Array(13);
  ihdrData[0] = (width >>> 24) & 0xff;
  ihdrData[1] = (width >>> 16) & 0xff;
  ihdrData[2] = (width >>> 8) & 0xff;
  ihdrData[3] = width & 0xff;
  ihdrData[4] = (height >>> 24) & 0xff;
  ihdrData[5] = (height >>> 16) & 0xff;
  ihdrData[6] = (height >>> 8) & 0xff;
  ihdrData[7] = height & 0xff;
  ihdrData[8] = 8;
  ihdrData[9] = bestColorType;
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;
  chunks.push(makeChunk('IHDR', ihdrData));

  if (bestPlte) {
    chunks.push(makeChunk('PLTE', bestPlte));
  }
  if (bestTrns) {
    chunks.push(makeChunk('tRNS', bestTrns));
  }

  chunks.push(makeChunk('IDAT', bestStream));
  chunks.push(makeChunk('IEND', new Uint8Array(0)));

  let totalLen = 0;
  for (const c of chunks) totalLen += c.length;
  const outPng = new Uint8Array(totalLen);
  let off = 0;
  for (const c of chunks) {
    outPng.set(c, off);
    off += c.length;
  }

  if (outPng.length > 4194304) {
    throw new Error(`Instance ${id}: Output size ${outPng.length} exceeds 4,194,304 bytes`);
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, outPng);
}

function main() {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

  if (!fs.existsSync(inputDir)) {
    console.error(`Input directory not found: ${inputDir}`);
    process.exit(1);
  }

  const entries = fs.readdirSync(inputDir, { withFileTypes: true });
  const subdirs = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();

  for (const id of subdirs) {
    const inputPath = path.join(inputDir, id, 'image.png');
    const outputPath = path.join(outputDir, id, 'image.png');
    try {
      processImage(inputPath, outputPath, id);
    } catch (err: any) {
      throw new Error(`Instance ${id}: ${err.message}`);
    }
  }
}

main();
