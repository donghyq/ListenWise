/* 声息手机版主逻辑：视图路由 + 生成流程 + 播放器。
 * 所有数据在 IndexedDB，音频 blob 也在本地；生成走 DeepSeek API，语音走 edge-tts 协议。
 */

(() => {
  "use strict";

  const view = document.getElementById("view");
  const toastEl = document.getElementById("toast");

  /* ---- 小工具 ---- */

  const $ = (selector, root = document) => root.querySelector(selector);
  const esc = value => String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

  let toastTimer = null;
  function toast(message, duration = 2600) {
    toastEl.textContent = message;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, duration);
  }

  function fmtTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
    const total = Math.round(seconds);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
  }

  const busy = { creating: false, outline: false, content: false, audio: false };

  function setBusy(key, value) { busy[key] = value; }

  /* ---- 路由 ---- */

  const routes = { shelf: renderShelf, new: renderNew, project: renderProject, listen: renderListen, settings: renderSettings };

  let currentAudioUrl = null;
  const player = {
    audio: null, chapters: [], index: -1, projectId: "",
    get playing() { return this.audio && !this.audio.paused; },
  };

  window.addEventListener("hashchange", route);
  document.addEventListener("DOMContentLoaded", () => {
    route();
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  });

  async function route() {
    const hash = location.hash || "#/";
    detachPlayerUrl();
    if (!hash.startsWith("#/")) { location.hash = "#/"; return; }
    const parts = hash.slice(2).split("/").filter(Boolean);
    document.querySelectorAll("#tabbar a").forEach(tab => tab.classList.toggle("on", tab.dataset.tab === parts[0]));
    hideTopbarAction();
    try {
      if (!parts.length) await renderShelf();
      else if (parts[0] === "new") await renderNew();
      else if (parts[0] === "settings") await renderSettings();
      else if (parts[0] === "p" && parts[1]) {
        if (parts[2] === "listen") await renderListen(parts[1]);
        else await renderProject(parts[1]);
      } else { location.hash = "#/"; }
    } catch (error) {
      console.error(error);
      view.innerHTML = `<div class="empty"><b>出了点问题</b>${esc(error.message)}</div>`;
    }
    window.scrollTo({ top: 0 });
  }

  function navigate(hash) { location.hash = hash; }

  function showTopbarAction(label, onClick) {
    const button = document.getElementById("topbar-action");
    button.hidden = false;
    button.textContent = label;
    button.onclick = onClick;
  }

  function hideTopbarAction() { document.getElementById("topbar-action").hidden = true; }

  /* ---- 书架 ---- */

  async function renderShelf() {
    const projects = await shengxiStore.listProjects();
    const settings = await shengxiStore.getSettings();
    const hasKey = Boolean((settings.deepseekKey || "").trim());
    view.innerHTML = `
      <div class="hero">
        <p class="eyebrow">声息 · 把稍后读，真的读完</p>
        <h1>把没有时间读完的东西，<br/><em>带到路上。</em></h1>
        <p class="hero-description">好文章存进收藏夹，就慢慢变成了「等有空再看」。只是这个「有空」，常常并不会真的出现。丢进声息：长文拆成一节一节的小课，地铁上读一节，睡觉前听一节。读到哪儿，它都替你记着。</p>
        <div class="hero-actions"><a class="btn" href="#/new">开始整理 <span class="btn-arrow">→</span></a></div>
      </div>
      ${hasKey ? "" : `<div class="banner"><b>先配置模型 Key</b>生成讲稿需要连接模型服务（DeepSeek / OpenAI / 兼容接口），Key 只存在本机。<div class="btn-row"><button class="btn small" data-nav="#/settings">去设置</button></div></div>`}
      ${projects.length ? `<div class="shelf-head"><p class="eyebrow">我的书架</p><h2>把存下来的东西，<br/>再遇见一次。</h2></div>` + projects.map(project => {
        const chapters = project.content ? shengxiLLM.parseChapters(project.content.markdown).length : 0;
        const status = project.content
          ? `<span class="chip good">${chapters} 章</span>`
          : project.outline ? `<span class="chip warn">大纲已就绪</span>` : `<span class="chip">待开始</span>`;
        return `<a class="card book-card" href="#/p/${project.id}">
          <div class="book-cover">${esc(project.name.slice(0, 1))}</div>
          <div class="book-info"><b>${esc(project.name)}</b>
            <div class="meta">${status}<span>${new Date(project.updatedAt).toLocaleDateString("zh-CN")}</span></div>
          </div>
          <span class="muted">›</span>
        </a>`;
      }).join("") : `<div class="empty"><b>书架还是空的</b>点下方「新建」，粘贴一篇文章开始。</div>`}
      <div class="card muted" style="text-align:center;font-size:12px">数据只存在这台设备的浏览器里 · 建议加到主屏幕使用</div>
    `;
    bindNav();
  }

  function bindNav() {
    document.querySelectorAll("[data-nav]").forEach(el => el.addEventListener("click", () => navigate(el.dataset.nav)));
  }

  /* ---- 新建 ---- */

  async function renderNew() {
    const settings = await shengxiStore.getSettings();
    const asrReady = Boolean((settings.asrKey || "").trim());
    view.innerHTML = `
      <div class="hero"><p class="eyebrow">新建</p><h1 style="font-size:24px">新建项目</h1><p>粘贴文章正文，或上传一段音频转成逐字稿。</p></div>
      <div class="card">
        <div class="field"><label>项目名称</label><input id="new-name" placeholder="比如：九月合规简讯" /></div>
        <div class="field"><label>素材正文</label><textarea id="new-material" placeholder="把文章内容粘贴到这里…"></textarea>
          <div class="hint" id="material-count">0 字</div></div>
        <button class="btn" id="create-btn">创建项目</button>
      </div>
      <div class="card">
        <h3>从音频转逐字稿</h3>
        <p class="muted" style="margin:0 0 10px">播客 / 录音文件转成文字再生成讲稿。需要先在设置里配置转写服务（如 Groq / 硅基流动，有免费额度）。</p>
        ${asrReady ? `<input type="file" id="asr-file" accept="audio/*" hidden />
          <button class="btn ghost" id="asr-btn">选择音频文件</button>
          <div class="loading-line" id="asr-status" hidden><span class="spinner"></span><span></span></div>`
        : `<div class="btn-row"><button class="btn ghost" data-nav="#/settings">去配置转写服务</button></div>`}
      </div>
    `;
    bindNav();
    const material = $("#new-material");
    material.addEventListener("input", () => { $("#material-count").textContent = material.value.length.toLocaleString("zh-CN") + " 字"; });
    $("#create-btn").addEventListener("click", async () => {
      if (busy.creating) return;
      const name = $("#new-name").value.trim();
      const text = material.value.trim();
      if (!name) { toast("先给项目起个名字"); return; }
      if (text.length < 50) { toast("素材正文太短了（至少 50 字）"); return; }
      setBusy("creating", true);
      try {
        const project = shengxiStore.newProject(name);
        project.material = text;
        await shengxiStore.saveProject(project);
        navigate("#/p/" + project.id);
      } catch (error) {
        toast(error.message, 5000);
      } finally {
        setBusy("creating", false);   // 不复位的话，回「新建」页后永远建不了第二个项目
      }
    });
    if (asrReady) bindASRFlow();
  }

  function bindASRFlow() {
    const fileInput = $("#asr-file");
    $("#asr-btn").addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      const statusLine = $("#asr-status");
      const statusText = $("span:last-child", statusLine);
      statusLine.hidden = false;
      if (file.size > 25 * 1048576) { toast("音频超过 25MB，多数转写服务会拒收，先剪短一点"); }
      try {
        const text = await shengxiASR.transcribe(file, { onStatus: message => { statusText.textContent = message; } });
        statusText.textContent = "转写完成（" + text.length.toLocaleString("zh-CN") + " 字），已填入素材";
        $("#new-material").value = text;
        $("#material-count").textContent = text.length.toLocaleString("zh-CN") + " 字";
        if (!$("#new-name").value.trim()) $("#new-name").value = file.name.replace(/\.[^.]+$/, "");
      } catch (error) {
        statusLine.hidden = true;
        toast(error.message, 5000);
      }
    });
  }

  /* ---- 项目详情 ---- */

  async function renderProject(projectId) {
    const project = await shengxiStore.getProject(projectId);
    if (!project) { navigate("#/"); return; }
    const audios = await shengxiStore.audiosByProject(projectId);
    const chapters = project.content ? shengxiLLM.parseChapters(project.content.markdown) : [];
    const audioReady = audios.length;
    const outlineDone = Boolean(project.outline?.sections?.length);
    const contentDone = chapters.length > 0;
    const contentBusy = busy.content;
    const audioBusy = busy.audio;
    view.innerHTML = `
      <div class="hero"><p class="eyebrow">项目</p><h1 style="font-size:22px">${esc(project.name)}</h1>
        <p>${project.material.length.toLocaleString("zh-CN")} 字素材 · ${outlineDone ? project.outline.sections.length + " 节" : "未分章"}${contentDone ? " · " + chapters.length + " 章讲稿" : ""}${audioReady ? " · " + audioReady + " 章音频" : ""}</p></div>

      <section class="card step-card">
        <div class="step-head"><span class="step-no ${outlineDone ? "done" : ""}">1</span><h3>大纲</h3></div>
        <div id="outline-area">${outlineDone ? renderOutlineList(project.outline) : `<p class="muted" style="margin:8px 0 0">让 AI 按内容把材料分成若干节，每节是一集 5-15 分钟的单元。</p>`}</div>
        <div class="btn-row">
          <button class="btn ${outlineDone ? "ghost small" : "small"}" id="outline-btn">${outlineDone ? "重新分章" : "生成大纲"}</button>
          ${outlineDone ? `<button class="btn small" id="content-btn" ${contentBusy ? "disabled" : ""}>${contentBusy ? "写作中…" : (contentDone ? "重新生成讲稿" : "生成讲稿")}</button>` : ""}
        </div>
        <div id="outline-progress" class="loading-line" ${busy.outline || contentBusy ? "" : "hidden"}><span class="spinner"></span><span>${busy.outline ? "正在分章…" : "正在写讲稿…"}</span></div>
        <div class="progressbar" id="content-progress" ${contentBusy ? "" : "hidden"}><i></i></div>
        <div class="muted" id="content-progress-text" ${contentBusy ? "" : "hidden"}>${contentBusy ? "准备中…" : ""}</div>
      </section>

      ${contentDone ? `
      <section class="card">
        <div class="spread"><h3>讲稿</h3><span class="chip good">${chapters.length} 章</span></div>
        <div class="btn-row">
          <button class="btn small" id="audio-btn" ${audioBusy ? "disabled" : ""}>${audioBusy ? "生成音频中…" : (audioReady >= chapters.length ? "重新生成全部音频" : "生成全部音频")}</button>
          <button class="btn ghost small" id="listen-btn">收听</button>
        </div>
        <div class="progressbar" id="audio-progress" ${audioBusy ? "" : "hidden"}><i></i></div>
        <div class="muted" id="audio-progress-text" ${audioBusy ? "" : "hidden"}></div>
        <details style="margin-top:12px"><summary class="muted" style="cursor:pointer">展开讲稿全文</summary>
          <div class="markdown" style="margin-top:12px">${renderMarkdown(project.content.markdown)}</div></details>
      </section>` : ""}

      <section class="card">
        <div class="spread"><h3>素材</h3><button class="btn ghost small" id="edit-material-btn">编辑</button></div>
        <p class="muted" style="margin:6px 0 0;max-height:90px;overflow:hidden">${esc(project.material.slice(0, 160))}…</p>
        <div class="field" id="material-editor" hidden>
          <textarea id="material-text" style="min-height:200px">${esc(project.material)}</textarea>
          <div class="btn-row"><button class="btn small" id="material-save">保存</button></div>
        </div>
      </section>

      <section class="card">
        <button class="btn danger" id="delete-btn">删除项目</button>
      </section>
    `;

    $("#edit-material-btn").addEventListener("click", () => { const editor = $("#material-editor"); editor.hidden = !editor.hidden; });
    $("#material-save").addEventListener("click", async () => {
      project.material = $("#material-text").value.trim();
      await shengxiStore.saveProject(project);
      toast("素材已保存");
      renderProject(projectId);
    });
    $("#delete-btn").addEventListener("click", async () => {
      if (!confirm("删除「" + project.name + "」？讲稿和音频一并删除，不可恢复。")) return;
      await shengxiStore.deleteProject(projectId);
      toast("已删除");
      navigate("#/");
    });
    $("#outline-btn").addEventListener("click", () => outlineFlow(project));
    const contentBtn = $("#content-btn");
    if (contentBtn) contentBtn.addEventListener("click", () => contentFlow(project));
    const audioBtn = $("#audio-btn");
    if (audioBtn) audioBtn.addEventListener("click", () => audioFlow(project));
    const listenBtn = $("#listen-btn");
    if (listenBtn) listenBtn.addEventListener("click", () => navigate("#/p/" + projectId + "/listen"));

    function renderOutlineList(outline) {
      return `<div>${outline.sections.map((section, index) => `
        <div class="section-item"><span class="idx">${String(index + 1).padStart(2, "0")}</span>
          <div><b>${esc(section.heading)}</b>${section.question ? `<div class="q">${esc(section.question)}</div>` : ""}</div>
        </div>`).join("")}</div>`;
    }
  }

  /* ---- 生成流程 ---- */

  async function outlineFlow(project) {
    if (busy.outline) return;
    // 重新分章会让旧讲稿和音频作废，先确认（不是静默删除）
    if (project.outline && project.content && !confirm("重新分章会让现有讲稿和音频失效并清空。确定继续？")) return;
    setBusy("outline", true);
    renderProject(project.id);
    try {
      const sections = await shengxiLLM.generateOutline(project.material);
      // 大纲变了，旧讲稿作废（音频也清掉，避免音字不一致）
      if (project.content) {
        const audios = await shengxiStore.audiosByProject(project.id);
        await Promise.all(audios.map(audio => shengxiStore.deleteAudio(audio.id)));
        project.content = null;
      }
      project.outline = { sections, createdAt: new Date().toISOString() };
      await shengxiStore.saveProject(project);
      toast("大纲好了，确认后生成讲稿");
    } catch (error) {
      toast(error.message, 5000);
    } finally {
      setBusy("outline", false);
      rerenderProject(project.id);
    }
  }

  // 只在用户还停留在这个项目页时才重渲染；否则不抢走当前页面
  function rerenderProject(projectId) {
    if (location.hash === "#/p/" + projectId) renderProject(projectId);
  }

  async function contentFlow(project, force = false) {
    if (busy.content) return;
    const sections = project.outline?.sections || [];
    if (!sections.length) { toast("先生成大纲"); return; }
    // 「重新生成讲稿」不能是空操作：清掉旧的逐节结果从头写（响应用户意图）
    const hasDone = project.content && Object.keys(project.content.done || {}).length > 0;
    if ((force || hasDone) && project.content?.markdown) {
      if (!confirm("重新生成会丢掉现有讲稿（音频也需要重新生成）。确定继续？")) return;
      project.content = { markdown: "", chapters: [], done: {}, status: "draft" };
      const audios = await shengxiStore.audiosByProject(project.id);
      await Promise.all(audios.map(audio => shengxiStore.deleteAudio(audio.id)));
    }
    setBusy("content", true);
    project.content = project.content || { markdown: "", chapters: [], done: {}, status: "draft" };
    project.content.done = project.content.done || {};
    await shengxiStore.saveProject(project);
    renderProject(project.id);

    const progress = percent => {
      const bar = $("#content-progress i");
      if (bar) bar.style.width = Math.round(percent * 100) + "%";
    };
    const label = text => { const el = $("#content-progress-text"); if (el) el.textContent = text; };
    const total = sections.length + (sections.length >= 2 ? 1 : 0);  // 含开场白
    let finished = 0;

    try {
      const materialBudget = charsPerSection(project.material, sections.length);
      // 开场白
      if (sections.length >= 2 && !project.content.done.opening) {
        label("正在写开场白…");
        const opening = await shengxiLLM.generateOpening(project.name, sections.map(s => s.heading));
        project.content.done.opening = opening;
        await shengxiStore.saveProject(project);
      }
      finished = Object.keys(project.content.done).length;
      progress(finished / total);

      for (let index = 0; index < sections.length; index += 1) {
        const section = sections[index];
        if (project.content.done[section.id]) { finished += 1; progress(finished / total); continue; }
        label(`正在写第 ${index + 1} / ${sections.length} 节：${section.heading}`);
        // 每节的历史上下文：上一节的结尾几句，保证承接自然
        const previous = index > 0 ? project.content.done[sections[index - 1].id] : "";
        const contextMaterial = buildSectionMaterial(project.material, index, sections.length, materialBudget)
          + (previous ? "\n\n（上一节结尾，供承接参考）\n" + previous.slice(-500) : "");
        const text = await shengxiLLM.generateSection({
          title: project.name,
          heading: section.heading,
          question: section.question,
          material: contextMaterial,
          allHeadings: sections.map(s => s.heading),
          sectionIndex: index,
          isFirst: index === 0,
          isLast: index === sections.length - 1,
        });
        project.content.done[section.id] = text;
        await shengxiStore.saveProject(project);   // 逐节落盘：中断后可以续跑
        finished += 1;
        progress(finished / total);
      }

      project.content.markdown = assembleMarkdown(project);
      project.content.chapters = shengxiLLM.parseChapters(project.content.markdown);
      project.content.status = "draft";
      await shengxiStore.saveProject(project);
      toast("讲稿生成完成，接着可以生成音频");
    } catch (error) {
      // 已完成的节已落盘，下次点「生成讲稿」会从断点继续
      toast(error.message + "（已完成的章节已保存，重试会从断点继续）", 6000);
    } finally {
      setBusy("content", false);
      rerenderProject(project.id);
    }
  }

  function charsPerSection(material, sectionCount) {
    // 简单平均分：材料按章节数均分，每节最多 12000 字（留给模型上下文）
    return Math.min(12000, Math.max(1500, Math.ceil(material.length / Math.max(1, sectionCount))));
  }

  function buildSectionMaterial(material, index, total, budget) {
    const start = Math.floor(material.length * (index / total));
    const end = Math.min(material.length, Math.floor(material.length * ((index + 1) / total)) + 600);
    return material.slice(start, Math.min(end, start + budget));
  }

  function assembleMarkdown(project) {
    const done = project.content.done;
    const sections = project.outline.sections;
    let markdown = "# " + project.name + "\n\n";
    if (done.opening) markdown += "## 开场\n\n" + done.opening + "\n\n";
    for (const section of sections) {
      markdown += "## " + section.heading + "\n\n" + (done[section.id] || "") + "\n\n";
    }
    return markdown.trim();
  }

  async function audioFlow(project) {
    if (busy.audio) return;
    const chapters = project.content ? shengxiLLM.parseChapters(project.content.markdown) : [];
    if (!chapters.length) { toast("先生成讲稿"); return; }
    setBusy("audio", true);
    renderProject(project.id);
    const progress = percent => { const bar = $("#audio-progress i"); if (bar) bar.style.width = Math.round(percent * 100) + "%"; };
    const label = text => { const el = $("#audio-progress-text"); if (el) el.textContent = text; };
    const settings = await shengxiStore.getSettings();
    let finished = 0;
    const failures = [];
    try {
      for (let index = 0; index < chapters.length; index += 1) {
        const chapter = chapters[index];
        label(`正在合成 ${index + 1} / ${chapters.length}：${chapter.heading}`);
        try {
          const text = shengxiLLM.spokenText(chapter.body);
          const blob = await shengxiTTS.synthesize(text, {
            voice: settings.ttsVoice || "zh-CN-XiaoxiaoNeural",
            rate: settings.ttsRate || "+0%",
          });
          const duration = await blobDuration(blob);
          await shengxiStore.saveAudio(project.id, index, chapter.heading, blob, duration);
        } catch (error) {
          failures.push(chapter.heading + "：" + error.message);
        }
        finished += 1;
        progress(finished / chapters.length);
      }
      if (failures.length) toast("有 " + failures.length + " 章失败：" + failures[0], 6000);
      else toast("全部音频生成完成");
    } finally {
      setBusy("audio", false);
      rerenderProject(project.id);
    }
  }

  function blobDuration(blob) {
    return new Promise(resolve => {
      const audio = new Audio();
      audio.preload = "metadata";
      audio.onloadedmetadata = () => { resolve(audio.duration || 0); URL.revokeObjectURL(audio.src); };
      audio.onerror = () => resolve(0);
      audio.src = URL.createObjectURL(blob);
    });
  }

  /* ---- 收听 ---- */

  function detachPlayerUrl() {
    if (player.audio) { player.audio.pause(); }
    if (currentAudioUrl) { URL.revokeObjectURL(currentAudioUrl); currentAudioUrl = null; }
  }

  async function renderListen(projectId) {
    const project = await shengxiStore.getProject(projectId);
    if (!project || !project.content) { navigate("#/p/" + projectId); return; }
    const audios = (await shengxiStore.audiosByProject(projectId)).sort((a, b) => a.chapterIndex - b.chapterIndex);
    const chapters = shengxiLLM.parseChapters(project.content.markdown);
    const audioMap = new Map(audios.map(audio => [audio.chapterIndex, audio]));
    player.projectId = projectId;
    player.chapters = chapters.map((chapter, index) => ({ ...chapter, index, audio: audioMap.get(index) || null }));

    view.innerHTML = `
      <div class="hero"><p class="eyebrow">收听</p><h1 style="font-size:22px">${esc(project.name)}</h1><p>${chapters.length} 章 · ${audios.length} 章音频就绪</p></div>
      <section class="card player-card">
        <div class="player-chapter" id="player-title">选择一章开始收听</div>
        <div class="player-meta" id="player-meta">${audios.length ? "点下方章节播放" : "还没有音频：回到项目页点「生成全部音频」"}</div>
        <div class="timeline-wrap">
          <div class="timeline" id="timeline"><i id="timeline-fill"></i></div>
          <span class="time"><span id="time-current">0:00</span> / <span id="time-total">0:00</span></span>
        </div>
        <div class="controls">
          <button class="ctrl" id="btn-prev">⏮</button>
          <button class="play-btn" id="btn-play">▶</button>
          <button class="ctrl" id="btn-next">⏭</button>
        </div>
        <div class="rates">${[1, 1.25, 1.5, 2].map(rate => `<button class="rate" data-rate="${rate}">${rate}×</button>`).join("")}</div>
      </section>
      <section class="card">
        <div class="spread"><h3>章节</h3><span class="muted">${audios.length}/${chapters.length} 就绪</span></div>
        ${player.chapters.map(chapter => `
          <div class="chapter-row" data-index="${chapter.index}">
            <span class="no">${String(chapter.index + 1).padStart(2, "0")}</span>
            <span class="name">${esc(chapter.heading)}</span>
            ${chapter.audio ? `<span class="dur">${fmtTime(chapter.audio.duration)}</span>` : `<span class="todo">未生成</span>`}
          </div>`).join("")}
      </section>
    `;
    bindPlayer(project);
  }

  function bindPlayer(project) {
    const audio = player.audio || (player.audio = new Audio());
    const $play = $("#btn-play");
    const rate = Number(localStorage.getItem("shengxi-rate") || 1);

    document.querySelectorAll(".rate").forEach(button => {
      button.classList.toggle("on", Number(button.dataset.rate) === rate);
      button.addEventListener("click", () => {
        localStorage.setItem("shengxi-rate", button.dataset.rate);
        audio.playbackRate = Number(button.dataset.rate);
        document.querySelectorAll(".rate").forEach(el => el.classList.toggle("on", el === button));
      });
    });

    const posKey = index => "shengxi-pos:" + player.projectId + ":" + index;

    function playChapter(index) {
      const chapter = player.chapters[index];
      if (!chapter) return;
      if (!chapter.audio) { toast("这一章还没有生成音频"); return; }
      player.index = index;
      // 换源前先回收旧的 blob URL，否则连续切章会漏内存
      if (currentAudioUrl) URL.revokeObjectURL(currentAudioUrl);
      currentAudioUrl = URL.createObjectURL(chapter.audio.blob);
      audio.src = currentAudioUrl;
      audio.playbackRate = Number(localStorage.getItem("shengxi-rate") || 1);
      const saved = Number(localStorage.getItem(posKey(index)) || 0);
      const resume = saved > 3 && chapter.audio.duration && saved < chapter.audio.duration - 5;
      $("#player-title").textContent = chapter.heading;
      $("#player-meta").textContent = resume ? "从上次停下的地方继续" : (project.name + " · " + (index + 1) + "/" + player.chapters.length);
      document.querySelectorAll(".chapter-row").forEach(row => row.classList.toggle("on", Number(row.dataset.index) === index));
      audio.addEventListener("loadedmetadata", () => {
        const duration = chapter.audio.duration || audio.duration || 0;
        $("#time-total").textContent = fmtTime(duration);
        if (resume) audio.currentTime = saved;
      }, { once: true });
      audio.play().catch(() => {});
      if ("mediaSession" in navigator) {
        navigator.mediaSession.metadata = new MediaMetadata({ title: chapter.heading, artist: project.name, album: "声息" });
      }
      localStorage.setItem("shengxi-last:" + player.projectId, String(index));
    }

    audio.onplay = () => { $play.textContent = "⏸"; };
    audio.onpause = () => { $play.textContent = "▶"; };
    audio.ontimeupdate = () => {
      const fill = $("#timeline-fill");
      if (fill && audio.duration) {
        fill.style.width = (audio.currentTime / audio.duration * 100) + "%";
        $("#time-current").textContent = fmtTime(audio.currentTime);
        if (player.index >= 0) localStorage.setItem(posKey(player.index), String(audio.currentTime));
      }
    };
    audio.onended = () => {
      // 自然播完：接着下一章
      if (player.index >= 0 && player.index < player.chapters.length - 1) playChapter(player.index + 1);
      else $play.textContent = "▶";
    };

    $play.addEventListener("click", () => {
      if (!audio.src) {
        const ready = player.chapters.findIndex(chapter => chapter.audio);
        if (ready >= 0) playChapter(ready); else toast("还没有音频");
        return;
      }
      if (audio.paused) audio.play().catch(() => {}); else audio.pause();
    });
    $("#btn-prev").addEventListener("click", () => {
      if (audio.currentTime > 4 && !audio.paused) { audio.currentTime = 0; return; }
      for (let index = player.index - 1; index >= 0; index -= 1) if (player.chapters[index].audio) { playChapter(index); return; }
      toast("已经是第一章");
    });
    $("#btn-next").addEventListener("click", () => {
      for (let index = player.index + 1; index < player.chapters.length; index += 1) if (player.chapters[index].audio) { playChapter(index); return; }
      toast("已经是最后一章");
    });
    $("#timeline").addEventListener("click", event => {
      if (!audio.duration) return;
      const rect = event.currentTarget.getBoundingClientRect();
      audio.currentTime = Math.min(Math.max((event.clientX - rect.left) / rect.width, 0), 1) * audio.duration;
    });
    document.querySelectorAll(".chapter-row").forEach(row => row.addEventListener("click", () => playChapter(Number(row.dataset.index))));

    // 恢复上次收听的章节（只选中，不自动播放）
    const last = Number(localStorage.getItem("shengxi-last:" + player.projectId) || -1);
    const startIndex = player.chapters[last]?.audio ? last : player.chapters.findIndex(chapter => chapter.audio);
    if (startIndex >= 0) {
      const chapter = player.chapters[startIndex];
      $("#player-title").textContent = chapter.heading;
      $("#player-meta").textContent = project.name + " · " + (startIndex + 1) + "/" + player.chapters.length;
      $("#time-total").textContent = fmtTime(chapter.audio.duration || 0);
      document.querySelectorAll(".chapter-row").forEach(row => row.classList.toggle("on", Number(row.dataset.index) === startIndex));
    }
  }

  /* ---- 设置 ---- */

  async function renderSettings() {
    const settings = await shengxiStore.getSettings();
    const asrProvider = settings.asrProvider || "groq";
    const llmProvider = settings.llmProvider || "deepseek";
    const llmConfig = shengxiLLM.resolveProvider(settings);
    const preset = shengxiLLM.PROVIDERS[llmProvider] || shengxiLLM.PROVIDERS.deepseek;
    const modelIsPreset = preset.models.some(([value]) => value === llmConfig.model);
    const modelOptions = preset.models.map(([value, label]) => `<option value="${value}" ${llmConfig.model === value ? "selected" : ""}>${label}</option>`).join("")
      + `<option value="custom" ${modelIsPreset ? "" : "selected"}>自定义模型…</option>`;
    view.innerHTML = `
      <div class="hero"><p class="eyebrow">设置</p><h1 style="font-size:24px">设置</h1><p>所有 key 只保存在这台设备上，不上传任何服务器。</p></div>
      <details class="settings-group" open>
        <summary>模型服务（生成讲稿用）</summary>
        <div class="body">
          <div class="field"><label>服务商</label>
            <select id="llm-provider">
              ${Object.entries(shengxiLLM.PROVIDERS).map(([value, provider]) => `<option value="${value}" ${llmProvider === value ? "selected" : ""}>${provider.label}</option>`).join("")}
            </select>
          </div>
          <div class="field"><label>API Key</label><input id="deepseek-key" type="password" placeholder="粘贴 API Key，仅保存于本机" value="${esc(settings.deepseekKey || "")}" /></div>
          <div class="field" id="model-field"><label>模型</label>
            <select id="deepseek-model">${modelOptions}</select>
          </div>
          <div class="field" id="custom-model-field" ${modelIsPreset ? "hidden" : ""}><label>自定义模型名称</label><input id="deepseek-model-custom" placeholder="例如：deepseek-chat" value="${esc(modelIsPreset ? "" : (settings.deepseekModel || ""))}" /></div>
          <div class="field" id="base-url-field"><label>Base URL</label><input id="deepseek-base-url" placeholder="${preset.baseUrl || "https://api.example.com/v1"}" value="${esc(settings.deepseekBaseUrl || "")}" /></div>
          <div class="hint" id="provider-hint">${llmProvider === "deepseek" ? "在 platform.deepseek.com 创建 Key，格式 sk- 开头。" : "填入对应服务商的 Key；Base URL 留空则用默认地址。"}</div>
          <div class="btn-row"><button class="btn ghost small" id="test-llm">测试连接</button></div>
          <div class="loading-line" id="llm-test-line" hidden><span class="spinner"></span><span></span></div>
        </div>
      </details>
      <details class="settings-group">
        <summary>语音合成（Edge TTS）</summary>
        <div class="body">
          <div class="field"><label>音色</label>
            <select id="tts-voice">
              ${[["zh-CN-XiaoxiaoNeural", "晓晓 · 温柔女声（默认）"], ["zh-CN-YunxiNeural", "云希 · 青年男声"], ["zh-CN-YunjianNeural", "云健 · 磁性男声"], ["zh-CN-XiaoyiNeural", "晓伊 · 活泼女声"]]
                .map(([value, label]) => `<option value="${value}" ${(settings.ttsVoice || "zh-CN-XiaoxiaoNeural") === value ? "selected" : ""}>${label}</option>`).join("")}
            </select>
          </div>
          <div class="field"><label>语速</label>
            <select id="tts-rate">
              ${[["-10%", "慢一点"], ["+0%", "正常"], ["+10%", "稍快"], ["+25%", "很快"]]
                .map(([value, label]) => `<option value="${value}" ${(settings.ttsRate || "+0%") === value ? "selected" : ""}>${label}</option>`).join("")}
            </select>
          </div>
          <div class="hint">使用微软 Edge 的免费朗读接口，无需任何 key；部分网络（公司/校园网）可能需要代理。</div>
        </div>
      </details>
      <details class="settings-group" ${settings.asrKey ? "" : ""}>
        <summary>语音转文字（可选，用于播客转逐字稿）</summary>
        <div class="body">
          <div class="field"><label>服务</label>
            <select id="asr-provider">
              ${Object.entries(shengxiASR.PRESETS).map(([value, preset]) => `<option value="${value}" ${asrProvider === value ? "selected" : ""}>${preset.label}</option>`).join("")}
            </select>
          </div>
          <div class="field"><label>API Key</label><input id="asr-key" type="password" placeholder="填入对应服务的 key" value="${esc(settings.asrKey || "")}" /></div>
          <div class="hint">Groq（console.groq.com）和硅基流动（siliconflow.cn）都有免费额度。</div>
        </div>
      </details>
      <div class="card"><button class="btn" id="save-settings">保存设置</button></div>
      <p class="muted" style="text-align:center;font-size:12px">声息手机版 · 数据仅存本地<br/>清除浏览器数据会删除全部项目与音频</p>
    `;
    const collectSettings = () => {
      const selectedModel = $("#deepseek-model").value;
      return {
        llmProvider: $("#llm-provider").value,
        deepseekKey: $("#deepseek-key").value.trim(),
        deepseekModel: selectedModel === "custom" ? $("#deepseek-model-custom").value.trim() : selectedModel,
        deepseekBaseUrl: $("#deepseek-base-url").value.trim(),
        ttsVoice: $("#tts-voice").value,
        ttsRate: $("#tts-rate").value,
        asrProvider: $("#asr-provider").value,
        asrKey: $("#asr-key").value.trim(),
      };
    };
    $("#save-settings").addEventListener("click", async () => {
      await shengxiStore.saveSettings(collectSettings());
      toast("设置已保存");
    });
    // 服务商切换：模型选项 / Base URL 占位跟着变
    $("#llm-provider").addEventListener("change", event => {
      const provider = shengxiLLM.PROVIDERS[event.target.value] || shengxiLLM.PROVIDERS.deepseek;
      const select = $("#deepseek-model");
      select.innerHTML = provider.models.map(([value, label]) => `<option value="${value}">${label}</option>`).join("")
        + `<option value="custom">自定义模型…</option>`;
      $("#deepseek-base-url").placeholder = provider.baseUrl || "https://api.example.com/v1";
      $("#provider-hint").textContent = event.target.value === "deepseek" ? "在 platform.deepseek.com 创建 Key，格式 sk- 开头。" : "填入对应服务商的 Key；Base URL 留空则用默认地址。";
      $("#custom-model-field").hidden = true;
    });
    $("#deepseek-model").addEventListener("change", event => {
      $("#custom-model-field").hidden = event.target.value !== "custom";
      if (event.target.value === "custom") $("#deepseek-model-custom").focus();
    });
    $("#test-llm").addEventListener("click", async () => {
      const line = $("#llm-test-line");
      const text = $("span:last-child", line);
      line.hidden = false;
      text.textContent = "正在发送一条极短测试请求…";
      try {
        // 先保存当前表单再测（await，避免测到旧配置）
        await shengxiStore.saveSettings(collectSettings());
        const { text: reply } = await shengxiLLM.chat([{ role: "user", content: "只回复两个字：收到" }], { maxTokens: 20, temperature: 0 });
        text.textContent = "连接正常，模型返回：" + reply.trim().slice(0, 40);
      } catch (error) {
        text.textContent = error.message;
      }
    });
  }

  /* ---- 渲染工具 ---- */

  function renderMarkdown(markdown) {
    return String(markdown || "").split("\n").map(line => {
      const trimmed = line.trim();
      if (!trimmed) return "";
      if (trimmed.startsWith("## ")) return `<h2>${esc(trimmed.slice(3))}</h2>`;
      if (trimmed.startsWith("# ")) return `<h2>${esc(trimmed.slice(2))}</h2>`;
      return `<p>${esc(trimmed)}</p>`;
    }).join("");
  }
})();
