'use strict';
const fs = require('node:fs');
const Mp4 = require('../core/mp4');
const Spade = require('../core/spade');
const {readFullySync}=require('../util/common');
module.exports = offlineDecrypt;
async function offlineDecrypt(spadeAB64, ctPath, outPath) {
  const sp = Spade.spadeToKey(spadeAB64, 0);
  const key = sp.key;
  if (!Spade.isValidKey(key)) {
    throw new Error('spade 解包失败（可能为 ver2/AES-GCM 或格式异常）');
  }

  const outSize = fs.statSync(ctPath).size;

  // ---- 1. 定位并仅加载 moov 段 ----
  let analysis;
  const raf = fs.openSync(ctPath, 'r');
  try {
    const fileLen = fs.fstatSync(raf).size;
    const moov = Mp4.findMoov(new Mp4.FileHeadReader(raf), fileLen);
    if (moov === null) throw new Error('密文文件无moov 盒（不是有效的 MP4）');
    if (moov.size > 0x7FFFFFFF - 8) {
      throw new Error('moov 段异常过大，无法载入内存');
    }
    const moovBuf = Buffer.alloc(moov.size);
    readFullySync(raf, moovBuf, 0, moovBuf.length, moov.start);
    analysis = Mp4.analyzeEncryptedTracks(new Mp4.ByteView(moovBuf, moov.start));
  } finally {
    fs.closeSync(raf);
  }
  if (analysis.tracks.length === 0) throw new Error('密文文件无加密轨');

  // 视频轨用于 IV 自证；随后所有加密轨（视频+音频）统一用同一 content key 解密
  let video = null;
  for (const t of analysis.tracks) {
    if (t.handler === 'vide') { video = t; break; }
  }
  if (video === null) video = analysis.tracks[0];

  // ---- 2. 复制密文到 outPath（同路径时跳过：调用方已直接落在 outPath）----
  // fs.copyFileSync 由内核完成复制，无需手写 64KB 循环。
  if (ctPath !== outPath) fs.copyFileSync(ctPath, outPath);

  // ---- 3. 逐样本原地解密 ----
  let decrypted = 0;
  // 样本缓冲取 256KB：足够覆盖绝大多数样本，又不会让并发时堆占用膨胀
  const out = fs.openSync(outPath, 'r+');
  try {
    const store = new Mp4.RafStore(out, 256 * 1024);

    // ⚠️ 必须先verify 再 decrypt：若顺序颠倒，样本 0 已是明文，
    // avccSelfOk 仍会通过，导致错误的 content key 被误判为合法。
    const cands = Mp4.trackBaseIvCandidates(video);
    const vIv = Mp4.verifyVideoIv(store, video, key, cands);
    if (vIv === null) {
      throw new Error('content key 与密文不匹配（spade 与该密文不对应，或为 ver2 视频）');
    }

    for (const t of analysis.tracks) {
      // 每条轨用各自的逐样本 IV；缺失时才回退到该轨的 base_iv
      let iv;
      if (t === video) {
        iv = vIv;
      } else {
        const tc = Mp4.trackBaseIvCandidates(t);
        iv = tc.length === 0 ? vIv : tc[0];
      }
      decrypted += Mp4.decryptTrack(store, t, key, iv).decrypted;
    }
  } finally {
    fs.closeSync(out);
  }


  if (!decrypted) throw Error('Invalid media');
}
