// 生成示例 WAV：第 N 题就是 N 声短“嘀”，方便课堂上演示时分辨题目。
// 用法：node scripts/make-sample-audio.mjs [输出目录]   （默认 audio/）
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const SAMPLE_RATE = 8000;

function wavBuffer(samples) {
  const dataSize = samples.length * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // fmt 块大小
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // 单声道
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(SAMPLE_RATE * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(samples[i], 44 + i * 2);
  }
  return buf;
}

function beepTrack(beepCount) {
  const beepLen = Math.floor(SAMPLE_RATE * 0.18);
  const pauseLen = Math.floor(SAMPLE_RATE * 0.14);
  const tail = Math.floor(SAMPLE_RATE * 0.25);
  const total = beepCount * (beepLen + pauseLen) + tail;
  const samples = new Int16Array(total);
  for (let b = 0; b < beepCount; b++) {
    const offset = b * (beepLen + pauseLen);
    for (let i = 0; i < beepLen; i++) {
      const t = i / SAMPLE_RATE;
      const envelope = Math.min(1, i / 200, (beepLen - i) / 400); // 防爆音
      samples[offset + i] = Math.round(Math.sin(2 * Math.PI * 660 * t) * 0.55 * 32767 * envelope);
    }
  }
  return samples;
}

const outDir = path.resolve(process.argv[2] || 'audio');
mkdirSync(outDir, { recursive: true });
for (let q = 1; q <= 5; q++) {
  const name = `${String(q).padStart(2, '0')}.wav`;
  writeFileSync(path.join(outDir, name), wavBuffer(beepTrack(q)));
  console.log('已生成', path.join(outDir, name), `（${q} 声嘀）`);
}
