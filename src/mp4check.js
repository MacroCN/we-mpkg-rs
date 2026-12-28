'use strict';
/**
 * MP4 容器结构自检：只读 box 头与 moov，确认样本表和文件长度自洽。
 *
 * 起因：moov 在文件尾的 mp4，播放器开播前必须先去读尾部索引。服务端一旦把错位字节
 * 喂出去（分块覆盖有缺口、范围算偏），Media3 会按伪造的 sampleCount 去 new long[count]，
 * 真机上就是 2GB 分配 → OutOfMemoryError，表现是「有声音、没有画面」。
 * 所以在「整份缓存完成」时先把容器读一遍：样本表不自洽就不把这份文件当成可播源。
 *
 * 约定：
 *   - 不抛异常（读盘失败也走返回值），调用方不用包 try；
 *   - moov 超过 MAX_MOOV 直接放行（记为 skipped），不为了自检把内存撑爆；
 *   - 大文件只做粗校验（按 stsc 算总数、校 chunk 偏移），不逐样本建表。
 */

const MAX_MOOV = 8 * 1024 * 1024;
const MAX_TOP_BOXES = 64;
const MAX_BOX_HEADER = 16;
const MAX_CHILD_BOXES = 512;
// 样本表条目上限：正常长视频的样本数通常远低于这个数；超过后不再分配逐样本表，
// 改走 coarse 校验（只校验总数、chunk 区间和 stsc 总样本数），避免大样本表拖死手机。
// 这里必须同时限制 fixed stsz 与 stsc 的 samplesPerChunk，否则伪造 count 可以绕过逐样本循环。
const PER_SAMPLE_LIMIT = 2000000;
const MAX_COARSE_SAMPLES = 100000000;
const MAX_TIMING_ENTRIES = 1000000;
const MAX_STSC_ENTRIES = 200000;
const MAX_CHUNKS = 2000000;
const MAX_SAMPLES_PER_CHUNK = MAX_COARSE_SAMPLES;
// 合法的顶层 box 类型：第一个 box 不在这里面就当成非 mp4（webm/mkv 等）直接放行
const MP4_TOP = new Set([
  'ftyp', 'styp', 'moov', 'mdat', 'free', 'skip', 'wide', 'uuid',
  'sidx', 'moof', 'meta', 'pdin', 'junk', 'prfl', 'emsg',
]);

/** 读一个 box 头（size/type/头部长度），位置相对 buf 起点 */
function boxHeader(buf, pos, end) {
  if (pos + 8 > end) return { error: 'box 头不完整' };
  let size = buf.readUInt32BE(pos);
  const type = buf.toString('latin1', pos + 4, pos + 8);
  let header = 8;
  if (size === 1) {
    if (pos + 16 > end) return { error: `box ${type} 的 64 位长度不完整` };
    const big = buf.readBigUInt64BE(pos + 8);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) return { error: `box ${type} 长度超出可处理范围` };
    size = Number(big);
    header = 16;
  } else if (size === 0) {
    size = end - pos;
  }
  if (!Number.isFinite(size) || size < header) return { error: `box ${type} 长度非法（${size}）` };
  return { type, pos, size, header };
}

/** 遍历 [start,end) 里的同级 box；末尾不足 8 字节的填充放过 */
function children(buf, start, end) {
  const out = [];
  let pos = start;
  while (pos + 8 <= end) {
    const h = boxHeader(buf, pos, end);
    if (h.error) return { out, error: h.error };
    if (pos + h.size > end) return { out, error: `${h.type} 超出父 box 边界` };
    out.push(h);
    pos += h.size;
    if (out.length > MAX_CHILD_BOXES) return { out, error: '子 box 数量异常' };
  }
  if (end - pos >= 8) return { out, error: `父 box 尾部有 ${end - pos} 字节残渣` };
  return { out, error: null };
}

function childOf(buf, parent, type) {
  const r = children(buf, parent.pos + parent.header, parent.pos + parent.size);
  if (r.error) return null;
  return r.out.find((k) => k.type === type) || null;
}

async function readBoxAt(readAt, pos, fileSize) {
  const len = Math.min(MAX_BOX_HEADER, fileSize - pos);
  const head = await readAt(pos, len);
  if (!head || head.length < 8) return { error: '文件头读取不完整' };
  const h = boxHeader(head, 0, head.length);
  if (h.error) return h;
  // size==0 在 ISO BMFF 里表示「延伸到文件末尾」：头缓冲最多只读到 16 字节，
  // 必须用真实文件长度计算，否则顶层 box 会被截成 8/16 字节。
  const size = head.readUInt32BE(0) === 0 ? fileSize - pos : h.size;
  if (!Number.isFinite(size) || size < h.header) return { error: `box ${h.type} 长度非法（${size}）` };
  return { type: h.type, size, header: h.header };
}

/** moof 是否带合法 mfhd（movie fragment header）子 box：过滤伪造的空壳 moof，避免绕过容器自检 */
async function moofHasMfhd(readAt, box) {
  const inner = box.size - box.header;
  if (inner < 16) return false;
  let head;
  try { head = await readAt(box.pos + box.header, 16); } catch { return false; }
  if (!head || head.length < 16) return false;
  const h = boxHeader(head, 0, head.length);
  return !h.error && h.type === 'mfhd' && h.size >= 16 && h.size <= inner;
}

/** 扫顶层 box：只读每个 box 的头，mdat 这种大块按 size 跳过，不读内容 */
async function topBoxes(readAt, fileSize) {
  const boxes = [];
  let pos = 0;
  while (pos < fileSize && boxes.length < MAX_TOP_BOXES) {
    if (fileSize - pos < 8) return { boxes, error: '' }; // 尾部填充，放过
    const b = await readBoxAt(readAt, pos, fileSize);
    if (b.error) return { boxes, error: `顶层 box 损坏：${b.error}` };
    if (pos + b.size > fileSize) {
      return { boxes, error: `顶层 box ${b.type} 超出文件末尾（${pos}+${b.size}>${fileSize}）` };
    }
    const entry = { type: b.type, pos, size: b.size, header: b.header };
    if (b.type === 'moof') entry.validMoof = await moofHasMfhd(readAt, entry);
    boxes.push(entry);
    pos += b.size;
  }
  if (pos < fileSize) {
    // 分片 MP4 通常有大量 moof/mdat 对，超过 64 个顶层 box 是正常形态；
    // 只要前 64 个里已经看到带 mfhd 的合法 moof，就交给 inspectFile 按分片文件跳过校验。
    if (boxes.some((b) => b.type === 'moof' && b.validMoof)) return { boxes, error: '' };
    return { boxes, error: `顶层 box 没有覆盖整个文件（剩 ${fileSize - pos} 字节）` };
  }
  return { boxes, error: '' };
}

/** stsz：固定样本大小或逐样本大小表 */
function parseStsz(buf, b) {
  if (b.size < 20) return { error: 'stsz box 太短' };
  const fixed = buf.readUInt32BE(b.pos + 12);
  const count = buf.readUInt32BE(b.pos + 16);
  if (count > MAX_COARSE_SAMPLES) {
    return { error: `stsz 样本数 ${count} 超过上限 ${MAX_COARSE_SAMPLES}` };
  }
  if (fixed === 0) {
    // 头部 20 字节之后才是样本表：4 字节/条，装不下就说明 count 是假的
    const maxByBox = Math.floor((b.size - 20) / 4);
    if (count > maxByBox) {
      return { error: `stsz 声明 ${count} 个样本，但 box 长度只装得下 ${maxByBox} 个` };
    }
    // 超大样本表不分配 Uint32Array：正常长视频可能有几百万个样本，
    // 逐样本建表和边界检查会把手机内存/CPU 拖死；总数和 chunk 表仍由 coarse 校验。
    if (count > PER_SAMPLE_LIMIT) return { count, fixed, sizes: null, coarse: true };
    const sizes = new Uint32Array(count);
    for (let i = 0; i < count; i++) sizes[i] = buf.readUInt32BE(b.pos + 20 + i * 4);
    return { count, fixed, sizes };
  }
  if (count > PER_SAMPLE_LIMIT) return { count, fixed, sizes: null, coarse: true };
  return { count, fixed, sizes: null };
}

/** stz2：4/8/16 位紧凑样本大小 */
function parseStz2(buf, b) {
  if (b.size < 20) return { error: 'stz2 box 太短' };
  const fieldSize = buf.readUInt8(b.pos + 15);
  const count = buf.readUInt32BE(b.pos + 16);
  if (count > MAX_COARSE_SAMPLES) {
    return { error: `stz2 样本数 ${count} 超过上限 ${MAX_COARSE_SAMPLES}` };
  }
  if (fieldSize !== 4 && fieldSize !== 8 && fieldSize !== 16) {
    return { error: `stz2 字段宽度非法（${fieldSize}）` };
  }
  const maxByBox = Math.floor(((b.size - 20) * 8) / fieldSize);
  if (count > maxByBox) {
    return { error: `stz2 声明 ${count} 个样本，但 box 长度只装得下 ${maxByBox} 个` };
  }
  if (count > PER_SAMPLE_LIMIT) return { count, fixed: 0, sizes: null, coarse: true };
  const sizes = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    const bit = i * fieldSize;
    const byte = b.pos + 20 + (bit >> 3);
    if (fieldSize === 16) sizes[i] = buf.readUInt16BE(byte);
    else if (fieldSize === 8) sizes[i] = buf.readUInt8(byte);
    else {
      const v = buf.readUInt8(byte);
      sizes[i] = (i % 2 === 0) ? (v >> 4) : (v & 0x0f);
    }
  }
  return { count, fixed: 0, sizes };
}

/** stts：合计样本数应与 stsz 一致 */
function parseStts(buf, b) {
  if (b.size < 16) return { error: 'stts box 太短' };
  const n = buf.readUInt32BE(b.pos + 12);
  if (n > MAX_TIMING_ENTRIES) return { error: `stts 记录数 ${n} 超过上限 ${MAX_TIMING_ENTRIES}` };
  if (16 + n * 8 > b.size) return { error: `stts 声明 ${n} 条记录，超出 box 长度` };
  let total = 0;
  for (let i = 0; i < n; i++) total += buf.readUInt32BE(b.pos + 16 + i * 8);
  return { total };
}

/** stsc：每段 chunk 的样本数 */
function parseStsc(buf, b) {
  if (b.size < 16) return { error: 'stsc box 太短' };
  const n = buf.readUInt32BE(b.pos + 12);
  if (n > MAX_STSC_ENTRIES) return { error: `stsc 记录数 ${n} 超过上限 ${MAX_STSC_ENTRIES}` };
  if (16 + n * 12 > b.size) return { error: `stsc 声明 ${n} 条记录，超出 box 长度` };
  const entries = [];
  for (let i = 0; i < n; i++) {
    const firstChunk = buf.readUInt32BE(b.pos + 16 + i * 12);
    const samplesPerChunk = buf.readUInt32BE(b.pos + 20 + i * 12);
    if (!samplesPerChunk || samplesPerChunk > MAX_SAMPLES_PER_CHUNK) {
      return { error: `stsc 第 ${i + 1} 条 samplesPerChunk=${samplesPerChunk} 超出上限 ${MAX_SAMPLES_PER_CHUNK}` };
    }
    entries.push({ firstChunk, samplesPerChunk });
  }
  return { entries };
}

/** stco / co64：chunk 的文件偏移 */
function parseChunkOffsets(buf, b, is64) {
  if (b.size < 16) return { error: `${b.type} box 太短` };
  const n = buf.readUInt32BE(b.pos + 12);
  if (n > MAX_CHUNKS) return { error: `${b.type} chunk 数 ${n} 超过上限 ${MAX_CHUNKS}` };
  const unit = is64 ? 8 : 4;
  if (16 + n * unit > b.size) return { error: `${b.type} 声明 ${n} 个 chunk，超出 box 长度` };
  const offsets = new Array(n);
  for (let i = 0; i < n; i++) {
    if (is64) {
      const v = buf.readBigUInt64BE(b.pos + 16 + i * 8);
      offsets[i] = v > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(v);
    } else {
      offsets[i] = buf.readUInt32BE(b.pos + 16 + i * 4);
    }
  }
  return { offsets };
}

/**
 * 按 stsc/stco/stsz 重建样本布局，检查：
 *   1. 每个 chunk 偏移落在某个 mdat 数据区内；
 *   2. stsc 推出的样本总数等于 stsz 声明；
 *   3. 逐样本时每个样本的 [offset, offset+size) 不越出它所在的 mdat。
 *
 * mdatRanges 是数组：MP4 允许出现多个 mdat，不能只看第一个。
 */
function checkSamples(stsz, chunkOffsets, stsc, mdatRanges) {
  const inMdat = (pos, end) => mdatRanges.some((r) => pos >= r.start && end <= r.end);
  for (const off of chunkOffsets) {
    if (!mdatRanges.some((r) => off >= r.start && off <= r.end)) {
      const desc = mdatRanges.map((r) => `${r.start}-${r.end}`).join('、');
      return { error: `chunk 偏移 ${off} 不在 mdat 数据区内（${desc}）` };
    }
  }
  const { count, fixed, sizes } = stsz;
  const nChunks = chunkOffsets.length;
  const ranges = [];
  let total = 0;
  if (stsc.length && stsc[0].firstChunk !== 1) {
    return { error: `stsc 的第一条记录必须从 chunk 1 开始（实际 ${stsc[0].firstChunk}）` };
  }
  for (let i = 0; i < stsc.length; i++) {
    const cur = stsc[i];
    const nextFirst = i + 1 < stsc.length ? stsc[i + 1].firstChunk : nChunks + 1;
    if (cur.firstChunk < 1 || cur.firstChunk > nChunks) {
      return { error: `stsc 的起始 chunk ${cur.firstChunk} 越界（共 ${nChunks} 块）` };
    }
    if (nextFirst <= cur.firstChunk) return { error: 'stsc 记录没有按 chunk 递增' };
    const to = Math.min(nextFirst - 1, nChunks);
    const chunksInRange = to - cur.firstChunk + 1;
    const add = chunksInRange * cur.samplesPerChunk;
    // 先做溢出/超额判断：即使伪造了一条超大 stsc，也不能等到这里把 total 累加到天文数字。
    if (!Number.isSafeInteger(add) || add > count - total) {
      return { error: `样本数不一致：stsz 声明 ${count}，stsc 推出的数量已超过它` };
    }
    total += add;
    ranges.push({ from: cur.firstChunk - 1, to: to - 1, spc: cur.samplesPerChunk });
  }
  if (total !== count) {
    return { error: `样本数不一致：stsz 声明 ${count}，stsc 推出 ${total}` };
  }
  // 只有逐样本大小已知时才做逐样本边界检查；否则总数对上就够了。
  // 超大样本表（coarse）不分配 sizes，也不逐样本扫描；固定样本大小 > 上限时同理。
  if (stsz.coarse || (fixed === 0 && !sizes)) return { total, coarse: true };
  let idx = 0;
  for (const r of ranges) {
    for (let ci = r.from; ci <= r.to; ci++) {
      let pos = chunkOffsets[ci];
      for (let k = 0; k < r.spc; k++) {
        const size = fixed > 0 ? fixed : sizes[idx];
        if (!inMdat(pos, pos + size)) {
          return { error: `第 ${idx + 1} 个样本越出 mdat（${pos}+${size}）` };
        }
        pos += size;
        idx++;
      }
    }
  }
  return { total };
}

function handlerOf(buf, mdia) {
  const kids = children(buf, mdia.pos + mdia.header, mdia.pos + mdia.size);
  if (kids.error) return '';
  const h = kids.out.find((k) => k.type === 'hdlr');
  if (!h || h.size < 20) return '';
  return buf.toString('latin1', h.pos + 16, h.pos + 20);
}

/** 校验单条轨道；没有样本表的轨道（提示轨等）返回 skip */
function analyzeTrack(buf, trak, mdatRanges) {
  const mdia = childOf(buf, trak, 'mdia');
  if (!mdia) return { skip: true };
  const minf = childOf(buf, mdia, 'minf');
  if (!minf) return { skip: true };
  const stbl = childOf(buf, minf, 'stbl');
  if (!stbl) return { skip: true };

  const kids = children(buf, stbl.pos + stbl.header, stbl.pos + stbl.size);
  if (kids.error) return { ok: false, reason: `stbl 结构损坏：${kids.error}` };
  const find = (t) => kids.out.find((k) => k.type === t) || null;
  const handler = handlerOf(buf, mdia);
  const label = handler === 'vide' ? '视频轨' : handler === 'soun' ? '音频轨' : `轨道(${handler || '?'})`;

  const stszBox = find('stsz') || find('stz2');
  if (!stszBox) {
    if (handler === 'vide' || handler === 'soun') return { ok: false, reason: `${label}缺少 stsz 样本表` };
    return { skip: true };
  }
  const stsz = stszBox.type === 'stsz' ? parseStsz(buf, stszBox) : parseStz2(buf, stszBox);
  if (stsz.error) return { ok: false, reason: `${label}：${stsz.error}` };

  const sttsBox = find('stts');
  if (sttsBox) {
    const stts = parseStts(buf, sttsBox);
    if (stts.error) return { ok: false, reason: `${label}：${stts.error}` };
    if (stts.total !== stsz.count) {
      return { ok: false, reason: `${label}：stts 合计 ${stts.total} 个样本，stsz 声明 ${stsz.count}` };
    }
  }

  const stscBox = find('stsc');
  const stcoBox = find('stco') || find('co64');
  if (!stscBox || !stcoBox) return { ok: false, reason: `${label}缺少 chunk 表（stsc/stco）` };
  const stsc = parseStsc(buf, stscBox);
  if (stsc.error) return { ok: false, reason: `${label}：${stsc.error}` };
  const co = parseChunkOffsets(buf, stcoBox, stcoBox.type === 'co64');
  if (co.error) return { ok: false, reason: `${label}：${co.error}` };
  if (!co.offsets.length) return { ok: false, reason: `${label}的 chunk 表为空` };

  const s = checkSamples(stsz, co.offsets, stsc.entries, mdatRanges);
  if (s.error) return { ok: false, reason: `${label}：${s.error}` };
  return { ok: true, info: { handler, samples: stsz.count, chunks: co.offsets.length, coarse: !!s.coarse } };
}

/**
 * 自检入口。
 * @param {(pos:number,len:number)=>Promise<Buffer>} readAt 随机读
 * @param {number} fileSize 文件总长
 * @returns {Promise<{ok:boolean, faststart:boolean, reason:string, moov:object|null, mdat:object|null, tracks:Array, skipped?:boolean}>}
 */
async function inspectFile(readAt, fileSize) {
  const res = { ok: false, faststart: false, reason: '', moov: null, mdat: null, tracks: [] };
  if (!Number.isFinite(fileSize) || fileSize <= 0) { res.reason = '文件长度无效'; return res; }

  // 先认容器类型：webm/mkv/avi 这些没有 moov，不能按 mp4 判死
  const first = await readAt(0, Math.min(8, fileSize)).catch(() => null);
  if (!first || first.length < 8) {
    res.ok = true;
    res.skipped = true;
    res.reason = '文件头不足 8 字节，跳过自检';
    return res;
  }
  const firstType = first.toString('latin1', 4, 8);
  if (!MP4_TOP.has(firstType)) {
    res.ok = true;
    res.skipped = true;
    res.notMp4 = true;
    res.reason = `不是 mp4（首个 box 是 ${firstType}），跳过自检`;
    return res;
  }

  let top;
  try {
    top = await topBoxes(readAt, fileSize);
  } catch (e) {
    res.reason = `读取 box 头失败：${e && e.message ? e.message : e}`;
    return res;
  }
  if (top.error) { res.reason = top.error; return res; }

  const moovs = top.boxes.filter((b) => b.type === 'moov');
  const mdats = top.boxes.filter((b) => b.type === 'mdat');
  if (!moovs.length) { res.reason = '没有 moov（不是完整的 mp4）'; return res; }
  if (moovs.length > 1) { res.reason = `存在 ${moovs.length} 个 moov`; return res; }
  if (!mdats.length) { res.reason = '没有 mdat 数据区'; return res; }

  const moov = moovs[0];
  const mdat = mdats[0];
  res.faststart = moov.pos < mdat.pos;
  res.moov = { offset: moov.pos, size: moov.size };
  res.mdat = { offset: mdat.pos, size: mdat.size };
  res.mdats = mdats.map((m) => ({ offset: m.pos, size: m.size }));

  // 分片 MP4（moof/trun）用 moof 描述样本，moov 里通常没有完整 stsz/stco。
  // 这类文件是合法的，不能按传统 MP4 的样本表去判死；直接跳过结构校验。
  if (top.boxes.some((b) => b.type === 'moof' && b.validMoof)) {
    res.ok = true;
    res.skipped = true;
    res.fragmented = true;
    res.reason = '分片 MP4（含 moof），跳过结构校验';
    return res;
  }

  if (moov.size > MAX_MOOV) {
    res.ok = true;
    res.skipped = true;
    res.reason = `moov 有 ${moov.size} 字节，超过自检上限，跳过结构校验`;
    return res;
  }

  let buf;
  try {
    buf = await readAt(moov.pos, moov.size);
  } catch (e) {
    res.reason = `读取 moov 失败：${e && e.message ? e.message : e}`;
    return res;
  }
  if (!buf || buf.length !== moov.size) {
    res.reason = `moov 读取不完整（${buf ? buf.length : 0}/${moov.size}）`;
    return res;
  }

  const kids = children(buf, moov.header, moov.size);
  if (kids.error) { res.reason = `moov 内部结构损坏：${kids.error}`; return res; }
  if (kids.out.some((k) => k.type === 'mvex')) {
    res.ok = true;
    res.skipped = true;
    res.fragmented = true;
    res.reason = '分片 MP4（moov 含 mvex），跳过结构校验';
    return res;
  }
  const traks = kids.out.filter((k) => k.type === 'trak');
  if (!traks.length) { res.reason = 'moov 里没有 trak'; return res; }

  const mdatRanges = mdats.map((m) => ({ start: m.pos + m.header, end: m.pos + m.size }));
  let checked = 0;
  for (const trak of traks) {
    const r = analyzeTrack(buf, trak, mdatRanges);
    if (r.skip) continue;
    checked++;
    if (!r.ok) {
      res.tracks.push({ ok: false, reason: r.reason });
      res.reason = r.reason;
      return res;
    }
    res.tracks.push(r.info);
  }
  if (!checked) { res.reason = '没有任何带样本表的轨道，无法确认可播'; return res; }

  res.ok = true;
  return res;
}

/** 测试/小文件用：整份已在内存里 */
function inspectBuffer(buf) {
  return inspectFile(async (pos, len) => buf.subarray(pos, pos + len), buf.length);
}

module.exports = { inspectFile, inspectBuffer, MAX_MOOV };
