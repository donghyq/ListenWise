/* 生成层：DeepSeek 直连 + 播客风提示词（移植自桌面端 main.py 的 podcast 分支逻辑）。
 * key 只存在手机本地 IndexedDB，请求直接发往 api.deepseek.com。
 */

const shengxiLLM = (() => {
  "use strict";

  const DEFAULT_MODEL = "deepseek-chat";

  // 与桌面端「模型由你选择」一致的思路：服务商预设 + 自定义兼容接口
  const PROVIDERS = {
    deepseek: { label: "DeepSeek", baseUrl: "https://api.deepseek.com", models: [["deepseek-chat", "deepseek-chat（通用）"], ["deepseek-reasoner", "deepseek-reasoner（推理）"]] },
    openai: { label: "OpenAI", baseUrl: "https://api.openai.com/v1", models: [["gpt-4.1-mini", "gpt-4.1-mini（便宜快）"], ["gpt-4o", "gpt-4o（更强）"], ["gpt-4o-mini", "gpt-4o-mini"]] },
    custom: { label: "兼容接口 / 企业网关", baseUrl: "", models: [] },
  };

  function resolveProvider(settings) {
    const provider = settings.llmProvider || "deepseek";
    const preset = PROVIDERS[provider] || PROVIDERS.deepseek;
    return {
      provider,
      baseUrl: (settings.deepseekBaseUrl || preset.baseUrl || "").replace(/\/+$/, ""),
      model: settings.deepseekModel || preset.models?.[0]?.[0] || DEFAULT_MODEL,
    };
  }

  async function chat(messages, { temperature = 0.55, maxTokens = 8000, stream = false, onDelta, signal } = {}) {
    const settings = await shengxiStore.getSettings();
    const apiKey = (settings.deepseekKey || "").trim();
    if (!apiKey) throw new Error("还没配置模型 API Key，先到「设置」里填上。");
    const config = resolveProvider(settings);
    if (!config.baseUrl) throw new Error("还没填模型服务的 Base URL，先到「设置」里补上。");
    const response = await fetch(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
      body: JSON.stringify({
        model: config.model,
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: Boolean(stream),
      }),
      signal,
    });
    if (!response.ok) {
      let detail = "";
      try {
        const body = await response.json();
        detail = body?.error?.message || "";
      } catch (_) { /* 响应体不是 JSON */ }
      if (response.status === 401) throw new Error("模型 API Key 无效或已过期，请到「设置」检查。");
      if (response.status === 402) throw new Error("模型账户余额不足，请充值后再试。");
      if (response.status === 429) throw new Error("请求太频繁，稍等几秒再试。");
      throw new Error("模型请求失败（" + response.status + "）" + (detail ? "：" + detail : ""));
    }
    if (!stream) {
      const payload = await response.json();
      return { text: payload?.choices?.[0]?.message?.content || "", usage: payload?.usage || null };
    }
    // 流式：边收边回调
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let text = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const data = trimmed.slice(5).trim();
        if (data === "[DONE]") continue;
        try {
          const parsed = JSON.parse(data);
          const delta = parsed?.choices?.[0]?.delta?.content || "";
          if (delta) { text += delta; onDelta?.(delta, text); }
        } catch (_) { /* 跳过不完整的行 */ }
      }
    }
    return { text, usage: null };
  }

  /* ---- 文本清洗（与桌面端 spoken_text / strip_written_markers 对齐） ---- */

  const SPOKEN_STATE_TAG_RE = /\s*[[【]\s*(?:sent|draft|final|已发送|已发布|草稿)\s*[\]】]\s*/gi;

  function spokenText(text) {
    let value = String(text || "").replace(SPOKEN_STATE_TAG_RE, " ").replace(/_/g, " ");
    value = value.replace(/(\d{4})\s*[-/年]\s*(\d{1,2})\s*[-/月]\s*(\d{1,2})\s*日?/g, "$1年$2月$3日");
    value = value.replace(/(\d{4})\s*[-/]\s*(\d{1,2})(?![\d/年月日-])/g, "$1年$2月");
    value = value.replace(/(?<=\d)-(?=\d)/g, "到");
    value = value.replace(/(?<=[年月])0(?=\d)/g, "");
    return value.replace(/·/g, "，");
  }

  function stripWrittenMarkers(text) {
    return String(text || "").replace(/\*\*([^*]+)\*\*/g, "$1");
  }

  /* ---- 大纲 ---- */

  const OUTLINE_SYSTEM = "你是法律学习内容的设计者，负责把一份材料划分成适合碎片化学习的章节。"
    + "章节划分对应学习节奏：一章是一次 5-15 分钟的完整学习单元。";

  function outlinePrompt(material, feedback) {
    const clipped = material.length > 60000 ? material.slice(0, 60000) + "\n\n（材料过长，已截取前 6 万字用于分章）" : material;
    let prompt = "下面是一份材料的正文。请设计章节划分：\n"
      + "1. 每章围绕一个完整的学习主题；篇幅充足的材料（1 万字以上）目标每章 1500–4000 字，通常切成 4–12 章。\n"
      + "2. 全文只有几千字时不要合成一章：尽可能按内容自然分段，每章 300–1500 字即可。\n"
      + "3. 不要同时选择父子主题；章节按材料顺序排列，尽量覆盖全文。\n"
      + "4. 为每章设计一个具体的学习问题（这一章要弄清楚什么），避免空泛套话；问题不超过 40 字。\n"
      + "5. 为每章起一个简洁标题：用 5–20 字概括本章学习主题；不要带“第X章”字样。\n"
      + "6. 直接输出 JSON，不要任何解释性文字。\n\n"
      + "材料：\n" + clipped + "\n\n"
      + '只输出 JSON，格式：{"sections":[{"title":"章节标题","question":"学习问题","summary":"这一章会讲什么，不超过60字"}]}';
    if (feedback && feedback.trim()) prompt += "\n\n用户对上一版章节划分的意见（必须遵守，优先级高于上述默认规则）：\n" + feedback.trim().slice(0, 2000);
    return prompt;
  }

  function parseOutlineJson(text) {
    const cleaned = text.replace(/^```(?:json)?/m, "").replace(/```\s*$/m, "").trim();
    let payload;
    try { payload = JSON.parse(cleaned); }
    catch (_) {
      // 被截断时逐个抢救完整的章节对象
      const rescued = [];
      for (const match of cleaned.matchAll(/\{[^{}]*"title"[^{}]*\}/g)) {
        try { rescued.push(JSON.parse(match[0])); } catch (_e) { /* 跳过 */ }
      }
      if (!rescued.length) throw new Error("模型返回的章节划分不可用，重试一次看看");
      payload = { sections: rescued };
    }
    const items = Array.isArray(payload?.sections) ? payload.sections : null;
    if (!items || !items.length) throw new Error("模型返回的章节划分不可用，重试一次看看");
    return items.slice(0, 12).map((item, index) => ({
      id: "s" + (index + 1),
      heading: String(item.title || item.heading || "第" + (index + 1) + "节").replace(/^第[0-9一二三四五六七八九十百]+章\s*[·:：]?\s*/, "").slice(0, 40),
      question: String(item.question || "").slice(0, 60),
      summary: String(item.summary || "").slice(0, 120),
    }));
  }

  async function generateOutline(material, feedback) {
    const { text } = await chat([
      { role: "system", content: OUTLINE_SYSTEM },
      { role: "user", content: outlinePrompt(material, feedback) },
    ], { temperature: 0.2, maxTokens: 4000 });
    return parseOutlineJson(text);
  }

  /* ---- 开场白（对齐桌面端 generate_podcast_opening） ---- */

  async function generateOpening(outlineTitle, headings) {
    const prompt = "请为一期中文播客节目写一段开场白，直接输出可朗读的口播正文。\n\n"
      + "本期总标题：" + outlineTitle + "\n"
      + "今天要讲的内容依次是：" + headings.join("；") + "\n\n"
      + "要求：\n"
      + "1. 像主播开播：先一句话把听众带进来，再用两三句概括本期主线，自然预告今天要讲的几块内容（可以归纳成“几件事”“几个话题”，不必逐字念标题）。\n"
      + "2. 只做引入和预告：不展开任何具体事实、数字、日期或法规细节，这些留给后面各节。\n"
      + "3. 不新增材料外信息；不写“作为 AI”等元话语；不用小标题、列表或加粗。\n"
      + "4. 长度 120–260 字，结尾用一句话把话头交给第一节（如“我们先从……说起”），但不要直接开始讲第一节的内容。";
    const { text } = await chat([
      { role: "system", content: "你是面向专业听众的深度播客主播，忠实于材料，不编造事实。用说的语言写作：像在对一位聪明的听众讲课，而不是在写文章。" },
      { role: "user", content: prompt },
    ], { temperature: 0.55, maxTokens: 1000 });
    return stripWrittenMarkers(text.replace(/^(?:#{1,6}[ \t]+[^\n]*\r?\n+)+/, "").trim());
  }

  /* ---- 单节讲稿（对齐桌面端 podcast v4 分支） ---- */

  const SECTION_SYSTEM = "你是面向专业听众的深度播客主播，忠实于材料，不编造事实。"
    + "用说的语言写作：像在对一位聪明的听众讲课，而不是在写文章。";

  function sectionPrompt(context) {
    const { title, heading, question, material, allHeadings, sectionIndex, isFirst, isLast } = context;
    let prompt = "请撰写中文播客节目中的一个完整章节讲稿。\n\n"
      + "总标题：" + title + "\n"
      + "本节标题：" + heading + "\n"
      + (question ? "本节要讲清的问题：" + question + "\n" : "")
      + "参考篇幅：材料量对应的自然讲透长度（不设上限，以讲透为准）\n"
      + "写作画像：深度播客改写——原文每万字改写不少于三千字，深度优先于篇幅\n\n"
      + "本节材料：\n" + material + "\n\n"
      + "写作边界：\n"
      + "1. 只根据上方材料写作，不得编造材料外的法规、案例、事实、数字或引述。\n"
      + "2. 不要出现“作为 AI”“根据材料显示”“本节内容仅供参考”等元话语或免责声明。\n"
      + "3. 使用自然连贯、适合朗读的段落，解释必要术语和因果关系；不要把材料简单压缩成项目符号。\n"
      + "4. 这是给人听的口播稿，不是给人看的文章：通篇写成连贯的口播段落，不要小标题、项目符号、"
      + "加粗标签或冒号引导的列举式。书面标签必须改写成口语引导，例如："
      + "不要写“**西班牙。** 2026年7月28日，西班牙部长会议批准……”，要写“我们先看西班牙。2026年7月28日，西班牙部长会议批准了……”；"
      + "不要写“电力自由市场：自2027年11月25日起……”，要写“先说电力自由市场。从2027年11月底开始……”。"
      + "“我们先看……”“你可能会问……”这类引导语可以自然使用；每个知识层收尾用一两句收束核心判断。"
      + "若本节不是全文第一节，开头先用一两句话自然承接上一节的话题（全文结构见提示末尾），再进入本节，不要生硬另起炉灶。\n"
      + "5. 篇幅不设上限：材料扎实就充分展开，深度优先于篇幅（原文每万字改写不少于三千字）；"
      + "宁可详尽，不可遗漏知识点；不为了凑短而删减关键事实、数字、日期与规则细节。\n\n"
      + "全文结构：" + allHeadings.join(" → ");
    if (isFirst) {
      prompt += "\n\n问候与本期预告已经放在全文最前面的“开场白”里，这一节不要重复问好或预告，顺着开场白的话头直接进入正题。";
    }
    if (isLast) {
      prompt += "\n\n这是全篇最后一节，结尾用一两句话自然收束整个话题（不要写“以上就是全部内容”这类套话）。";
    }
    return prompt;
  }

  async function generateSection(context, onDelta, signal) {
    const { text } = await chat([
      { role: "system", content: SECTION_SYSTEM },
      { role: "user", content: sectionPrompt(context) },
    ], { temperature: 0.55, maxTokens: 8000, stream: Boolean(onDelta), onDelta, signal });
    let sectionText = text.replace(/^(?:#{1,6}[ \t]+[^\n]*\r?\n+)+/, "").trim();
    // 撞 token 上限时可能截断在句中：退回到最后一个完整句
    if (sectionText && !/[。！？"”’）)]$/.test(sectionText.trimEnd())) {
      const cut = Math.max(sectionText.lastIndexOf("。"), sectionText.lastIndexOf("！"), sectionText.lastIndexOf("？"));
      if (cut > 0) sectionText = sectionText.slice(0, cut + 1);
    }
    return stripWrittenMarkers(sectionText);
  }

  /* ---- Markdown 解析 ---- */

  function parseChapters(markdown) {
    const chapters = [];
    let current = null;
    for (const line of String(markdown || "").split("\n")) {
      const match = /^##[ \t]+(.+?)\s*$/.exec(line);
      if (match) {
        current = { heading: match[1].trim(), body: "" };
        chapters.push(current);
      } else if (current) {
        current.body += line + "\n";
      }
    }
    chapters.forEach(chapter => { chapter.body = chapter.body.trim(); });
    return chapters;
  }

  return { chat, generateOutline, generateOpening, generateSection, parseChapters, spokenText, stripWrittenMarkers, PROVIDERS, resolveProvider };
})();
