/* 浏览器端 Edge TTS 客户端：手机里直接合成 MP3，不依赖任何服务器。
 *
 * 协议对接微软 Edge「大声朗读」的 WebSocket 接口（与桌面端 edge-tts 同一个服务）。
 * Sec-MS-GEC v2 令牌算法改编自 msedge-tts（MIT License, © Migushthe2nd），
 * 音频拼接思路参考 rany2/edge-tts（GPL-3.0）的协议分析文章。
 *
 * 说明：这是非官方接口，微软改算法时这里要跟着更新；失败时上层负责提示。
 */
const shengxiTTS = (() => {
  "use strict";

  const TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
  const WSS_URL = "wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1";
  const SEC_MS_GEC_VERSION = "2-143.0.3650.96";
  const EDGE_COPYRIGHT = "Copyright (C) Microsoft Corporation. All rights reserved.";
  const OUTPUT_FORMAT = "audio-24khz-48kbitrate-mono-mp3";

  const toHex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  const swapHalves = value => ((value << 16) | (value >>> 16)) >>> 0;

  /* ---- Sec-MS-GEC v2 令牌：<CS64 校验>-<SHA-256> ---- */

  function cs64(message, digest) {
    const view = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
    const keyA = (view.getUint32(0, true) | 1) >>> 0;
    const keyB = (view.getUint32(4, true) | 1) >>> 0;
    const padded = new Uint8Array(Math.ceil(message.length / 8) * 8);
    padded.set(message);
    const words = new DataView(padded.buffer);
    const swapTerm = (word, key, swappedWord, swappedSum, swappedProduct) => {
      const sum = Math.imul(word, key) + Math.imul(swapHalves(word), swappedWord);
      const product = Math.imul(swapHalves(sum), swappedSum) >>> 0;
      return (Math.imul(swapHalves(product), swappedProduct) + product) >>> 0;
    };
    const mixStep = (value, multipliers) => {
      for (const multiplier of multipliers) value = Math.imul(swapHalves(value), multiplier) >>> 0;
      return value;
    };
    let swapSum = 0, lastSwap = 0, mix = 0, mixSum = 0;
    for (let offset = 0; offset < padded.length; offset += 8) {
      const first = words.getUint32(offset, true);
      const second = words.getUint32(offset + 4, true);
      swapSum = (swapSum + swapTerm(first, keyA, 0xEF0569FB, 0x76F50F34, 0xC3EFEA97)
        + swapTerm(second, keyB, 0xC31713DB, 0x1881CE3C, 0x35BD1EC9)) >>> 0;
      lastSwap = swapTerm(second, keyB, 0xC31713DB, 0x1881CE3C, 0x35BD1EC9);
      mix = mixStep(Math.imul(mix + first, keyA), [0xCF98B111, 0x87085B9F, 0x12CEB96D, 0x257E1D83]);
      mixSum = (mixSum + mix) >>> 0;
      mix = mixStep(Math.imul(mix + second, keyB), [0xA27416F5, 0xD38396FF, 0x7C932B89, 0xBFA49F69]);
      mixSum = (mixSum + mix) >>> 0;
    }
    const out = new Uint8Array(8);
    const outView = new DataView(out.buffer);
    outView.setUint32(0, (lastSwap ^ mix) >>> 0, true);
    outView.setUint32(4, (swapSum ^ mixSum) >>> 0, true);
    return out;
  }

  async function generateSecMsGec() {
    const ticks = Math.floor(Date.now() / 1000) + 11644473600;
    const rounded = ticks - (ticks % 300);
    const windowsTicks = rounded * 10000000;
    const message = new TextEncoder().encode(EDGE_COPYRIGHT + `${windowsTicks}${TRUSTED_CLIENT_TOKEN}`);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", message));
    return `${toHex(cs64(message, digest))}-${toHex(digest)}`;
  }

  /* ---- WebSocket 协议 ---- */

  const escapeXml = text => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

  function configFrame() {
    return `X-Timestamp:${new Date().toUTCString()}\r\n`
      + "Content-Type:application/json; charset=utf-8\r\n"
      + "Path:speech.config\r\n\r\n"
      + JSON.stringify({ context: { synthesis: { audio: {
        metadataoptions: { sentenceBoundaryEnabled: "false", wordBoundaryEnabled: "false" },
        outputFormat: OUTPUT_FORMAT,
      } } } }) + "\r\n";
  }

  function ssmlFrame(requestId, text, voice, rate) {
    const ssml = "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>"
      + `<voice name='${voice}'><prosody pitch='+0Hz' rate='${rate}' volume='+0%'>`
      + `${escapeXml(text)}</prosody></voice></speak>`;
    return `X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\n`
      + `X-Timestamp:${new Date().toUTCString()}Z\r\nPath:ssml\r\n\r\n${ssml}`;
  }

  function synthesizeChunk(text, voice, rate, timeoutMs) {
    return new Promise(async (resolve, reject) => {
      let url;
      try {
        const secGec = await generateSecMsGec();
        url = `${WSS_URL}?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}`
          + `&Sec-MS-GEC=${encodeURIComponent(secGec)}`
          + `&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`
          + `&ConnectionId=${crypto.randomUUID().replace(/-/g, "")}`;
      } catch (error) { reject(error); return; }
      const ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
      const chunks = [];
      let settled = false;
      const timer = setTimeout(() => finish(new Error("TTS 合成超时")), timeoutMs);
      function finish(error) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { ws.close(); } catch (_) { /* 已关闭 */ }
        if (error) reject(error);
        else if (!chunks.length) reject(new Error("TTS 没有返回音频"));
        else resolve(new Blob(chunks, { type: "audio/mpeg" }));
      }
      ws.onopen = () => {
        ws.send(configFrame());
        ws.send(ssmlFrame(crypto.randomUUID().replace(/-/g, ""), text, voice, rate));
      };
      ws.onmessage = event => {
        if (typeof event.data === "string") {
          if (event.data.includes("Path:turn.end")) finish(null);
          return;
        }
        const buffer = new Uint8Array(event.data);
        if (buffer.length < 4) return;
        const headerLength = (buffer[0] << 8) | buffer[1];
        const header = new TextDecoder().decode(buffer.subarray(2, 2 + headerLength));
        if (header.includes("Path:audio")) chunks.push(buffer.subarray(2 + headerLength + 2));
      };
      ws.onerror = () => finish(new Error("TTS 连接失败（网络或服务不可用）"));
      ws.onclose = event => { if (!settled) finish(new Error("TTS 连接中断：" + (event.reason || event.code))); };
    });
  }

  /* ---- 对外接口 ---- */

  function splitText(text, maxLen = 1500) {
    const parts = [];
    let current = "";
    const sentences = text.split(/([。！？!?\n])/);
    for (let i = 0; i < sentences.length; i += 2) {  // 句子 + 分隔符成对取出
      const sentence = (sentences[i] || "") + (sentences[i + 1] || "");
      if (!sentence) continue;
      if (sentence.length > maxLen) {
        if (current.trim()) { parts.push(current); current = ""; }
        for (let start = 0; start < sentence.length; start += maxLen) parts.push(sentence.slice(start, start + maxLen));
        continue;
      }
      if ((current + sentence).length > maxLen && current) { parts.push(current); current = ""; }
      current += sentence;
    }
    if (current.trim()) parts.push(current);
    return parts.filter(part => part.trim());
  }

  async function synthesize(text, options = {}) {
    const voice = options.voice || "zh-CN-XiaoxiaoNeural";
    const rate = options.rate || "+0%";
    const onProgress = options.onProgress || (() => {});
    const timeoutMs = options.timeoutMs || 90000;
    const parts = splitText(text);
    if (!parts.length) throw new Error("没有可合成的文本");
    const blobs = [];
    for (let i = 0; i < parts.length; i += 1) {
      blobs.push(await synthesizeChunk(parts[i], voice, rate, timeoutMs));
      onProgress((i + 1) / parts.length);
    }
    return new Blob(blobs, { type: "audio/mpeg" });
  }

  return { synthesize, splitText, _internal: { generateSecMsGec, synthesizeChunk } };
})();
