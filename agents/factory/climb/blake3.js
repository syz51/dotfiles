// Zero-dependency standard BLAKE3-256 implementation for deterministic pre-judge checkpointing.
// Matches the official BLAKE3 specification (https://github.com/BLAKE3-team/BLAKE3-specs).
const IV = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const MSG_PERMUTATION = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];

const CHUNK_START = 1 << 0;
const CHUNK_END = 1 << 1;
const PARENT = 1 << 2;
const ROOT = 1 << 3;

const BLOCK_LEN = 64;
const CHUNK_LEN = 1024;

function rotr32(x, n) {
  return (x >>> n) | (x << (32 - n));
}

function g(state, a, b, c, d, mx, my) {
  state[a] = (state[a] + state[b] + mx) >>> 0;
  state[d] = rotr32(state[d] ^ state[a], 16) >>> 0;
  state[c] = (state[c] + state[d]) >>> 0;
  state[b] = rotr32(state[b] ^ state[c], 12) >>> 0;
  state[a] = (state[a] + state[b] + my) >>> 0;
  state[d] = rotr32(state[d] ^ state[a], 8) >>> 0;
  state[c] = (state[c] + state[d]) >>> 0;
  state[b] = rotr32(state[b] ^ state[c], 7) >>> 0;
}

function round(state, m) {
  g(state, 0, 4, 8, 12, m[0], m[1]);
  g(state, 1, 5, 9, 13, m[2], m[3]);
  g(state, 2, 6, 10, 14, m[4], m[5]);
  g(state, 3, 7, 11, 15, m[6], m[7]);
  g(state, 0, 5, 10, 15, m[8], m[9]);
  g(state, 1, 6, 11, 12, m[10], m[11]);
  g(state, 2, 7, 8, 13, m[12], m[13]);
  g(state, 3, 4, 9, 14, m[14], m[15]);
}

function permute(m) {
  const next = new Uint32Array(16);
  for (let i = 0; i < 16; i++) next[i] = m[MSG_PERMUTATION[i]];
  return next;
}

function compress(cv, blockWords, counter, blockLen, flags) {
  const state = new Uint32Array([
    cv[0], cv[1], cv[2], cv[3],
    cv[4], cv[5], cv[6], cv[7],
    IV[0], IV[1], IV[2], IV[3],
    counter >>> 0,
    Math.floor(counter / 0x100000000) >>> 0,
    blockLen >>> 0,
    flags >>> 0,
  ]);
  let m = new Uint32Array(blockWords);
  for (let r = 0; r < 7; r++) {
    round(state, m);
    if (r < 6) m = permute(m);
  }
  for (let i = 0; i < 8; i++) {
    state[i] = (state[i] ^ state[i + 8]) >>> 0;
    state[i + 8] = (state[i + 8] ^ cv[i]) >>> 0;
  }
  return state;
}

function first8Words(state) {
  return state.subarray(0, 8);
}

function wordsFromLittleEndianBytes(bytes, offset, length) {
  const words = new Uint32Array(16);
  for (let i = 0; i < length; i++) {
    words[i >>> 2] |= bytes[offset + i] << ((i & 3) * 8);
  }
  return words;
}

function outputChainingValue(out) {
  return first8Words(compress(out.inputCv, out.blockWords, out.counter, out.blockLen, out.flags));
}

function outputRootBytes(out, outLen = 32) {
  const result = new Uint8Array(outLen);
  let offset = 0;
  let outputBlockCounter = 0;
  while (offset < outLen) {
    const words = compress(out.inputCv, out.blockWords, outputBlockCounter++, out.blockLen, out.flags | ROOT);
    for (let i = 0; i < 16 && offset < outLen; i++) {
      const w = words[i];
      for (let b = 0; b < 4 && offset < outLen; b++) {
        result[offset++] = (w >>> (b * 8)) & 0xff;
      }
    }
  }
  return result;
}

function parentOutput(leftCv, rightCv) {
  const blockWords = new Uint32Array(16);
  blockWords.set(leftCv, 0);
  blockWords.set(rightCv, 8);
  return { inputCv: IV, blockWords, counter: 0, blockLen: BLOCK_LEN, flags: PARENT };
}

function parentCv(leftCv, rightCv) {
  return outputChainingValue(parentOutput(leftCv, rightCv));
}

function chunkOutput(bytes, start, end, chunkCounter) {
  let cv = new Uint32Array(IV);
  const totalLen = end - start;
  if (totalLen === 0) {
    return {
      inputCv: cv,
      blockWords: new Uint32Array(16),
      counter: chunkCounter,
      blockLen: 0,
      flags: CHUNK_START | CHUNK_END,
    };
  }
  let pos = start;
  let blocksCompressed = 0;
  while (end - pos > BLOCK_LEN) {
    const blockWords = wordsFromLittleEndianBytes(bytes, pos, BLOCK_LEN);
    const flags = blocksCompressed === 0 ? CHUNK_START : 0;
    cv = new Uint32Array(first8Words(compress(cv, blockWords, chunkCounter, BLOCK_LEN, flags)));
    pos += BLOCK_LEN;
    blocksCompressed++;
  }
  const rem = end - pos;
  const blockWords = wordsFromLittleEndianBytes(bytes, pos, rem);
  const flags = (blocksCompressed === 0 ? CHUNK_START : 0) | CHUNK_END;
  return { inputCv: cv, blockWords, counter: chunkCounter, blockLen: rem, flags };
}

export function blake3(input, outLen = 32) {
  const bytes =
    input instanceof Uint8Array
      ? input
      : typeof input === "string"
        ? new TextEncoder().encode(input)
        : new Uint8Array(input);

  if (bytes.length <= CHUNK_LEN) {
    return outputRootBytes(chunkOutput(bytes, 0, bytes.length, 0), outLen);
  }

  const cvStack = [];
  let offset = 0;
  let chunkCounter = 0;

  while (bytes.length - offset > CHUNK_LEN) {
    const out = chunkOutput(bytes, offset, offset + CHUNK_LEN, chunkCounter);
    let newCv = outputChainingValue(out);
    let totalChunks = chunkCounter + 1;
    while ((totalChunks & 1) === 0) {
      newCv = parentCv(cvStack.pop(), newCv);
      totalChunks >>>= 1;
    }
    cvStack.push(newCv);
    offset += CHUNK_LEN;
    chunkCounter++;
  }

  let output = chunkOutput(bytes, offset, bytes.length, chunkCounter);
  while (cvStack.length > 0) {
    output = parentOutput(cvStack.pop(), outputChainingValue(output));
  }
  return outputRootBytes(output, outLen);
}

export function blake3Hex(input, outLen = 32) {
  const digest = blake3(input, outLen);
  let hex = "";
  for (let i = 0; i < digest.length; i++) hex += digest[i].toString(16).padStart(2, "0");
  return hex;
}

export const blake3Tag = (input) => `blake3:${blake3Hex(input)}`;
