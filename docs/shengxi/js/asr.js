/* 语音转文字（BYOK）：把音频交给 OpenAI 兼容的转写接口（如 Groq Whisper / 硅基流动 SenseVoice）。
 * 手机浏览器不能本地跑 whisper 模型，这里用云端 ASR API 实现「播客转逐字稿」。
 */

const shengxiASR = (() => {
  "use strict";

  // 常见服务预设：用户填上自己的 key 即可
  const PRESETS = {
    groq: { label: "Groq Whisper（有免费额度）", baseUrl: "https://api.groq.com/openai/v1", model: "whisper-large-v3-turbo" },
    siliconflow: { label: "硅基流动 SenseVoice（有免费额度）", baseUrl: "https://api.siliconflow.cn/v1", model: "FunAudioLLM/SenseVoiceSmall" },
    openai: { label: "OpenAI Whisper", baseUrl: "https://api.openai.com/v1", model: "whisper-1" },
  };

  function settingsOf(settings) {
    const provider = settings.asrProvider || "groq";
    const preset = PRESETS[provider] || {};
    return {
      provider,
      baseUrl: (settings.asrBaseUrl || preset.baseUrl || "").replace(/\/+$/, ""),
      apiKey: (settings.asrKey || "").trim(),
      model: settings.asrModel || preset.model || "",
    };
  }

  async function transcribe(file, { onStatus } = {}) {
    const settings = await shengxiStore.getSettings();
    const config = settingsOf(settings);
    if (!config.apiKey) throw new Error("还没配置转写服务的 API Key，先到「设置 → 语音转文字」里填上。");
    onStatus?.("上传音频（" + (file.size / 1048576).toFixed(1) + " MB）…");
    const form = new FormData();
    form.append("file", file, file.name || "audio.mp3");
    form.append("model", config.model);
    form.append("response_format", "json");
    let response;
    try {
      response = await fetch(config.baseUrl + "/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: "Bearer " + config.apiKey },
        body: form,
      });
    } catch (_) {
      throw new Error("转写请求失败：网络不通，或该服务不允许浏览器直接调用（CORS）。");
    }
    if (!response.ok) {
      let detail = "";
      try { detail = (await response.json())?.error?.message || ""; } catch (_) { /* 非 JSON */ }
      if (response.status === 401) throw new Error("转写服务的 API Key 无效，请到「设置」检查。");
      if (response.status === 413) throw new Error("音频文件太大，转写服务拒收。可以剪短后重试。");
      throw new Error("转写失败（" + response.status + "）" + (detail ? "：" + detail : ""));
    }
    const payload = await response.json();
    const text = (payload.text || payload.transcription || "").trim();
    if (!text) throw new Error("转写服务没有返回文字内容。");
    return text;
  }

  return { transcribe, PRESETS };
})();
