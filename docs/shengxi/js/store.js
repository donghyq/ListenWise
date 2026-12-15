/* IndexedDB 存储层：所有数据都存在手机本地（书架/讲稿/音频），换设备或清缓存会丢。 */

const shengxiStore = (() => {
  "use strict";

  let dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open("shengxi", 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains("projects")) db.createObjectStore("projects", { keyPath: "id" });
        if (!db.objectStoreNames.contains("audios")) {
          const audios = db.createObjectStore("audios", { keyPath: "id" });
          audios.createIndex("projectId", "projectId");
        }
        if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv", { keyPath: "key" });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return dbPromise;
  }

  function tx(storeName, mode) {
    return openDB().then(db => db.transaction(storeName, mode).objectStore(storeName));
  }

  function requestToPromise(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function get(storeName, key) {
    return requestToPromise((await tx(storeName, "readonly")).get(key));
  }

  async function put(storeName, value) {
    return requestToPromise((await tx(storeName, "readwrite")).put(value));
  }

  async function remove(storeName, key) {
    return requestToPromise((await tx(storeName, "readwrite")).delete(key));
  }

  async function all(storeName) {
    return requestToPromise((await tx(storeName, "readonly")).getAll());
  }

  async function byProject(projectId) {
    const store = await tx("audios", "readonly");
    return requestToPromise(store.index("projectId").getAll(projectId));
  }

  /* ---- 设置（kv） ---- */

  const SETTINGS_KEY = "settings";

  async function getSettings() {
    const row = await get("kv", SETTINGS_KEY);
    return row?.value || {};
  }

  async function saveSettings(patch) {
    const current = await getSettings();
    const next = { ...current, ...patch };
    await put("kv", { key: SETTINGS_KEY, value: next });
    return next;
  }

  /* ---- 项目 ---- */

  const uuid = () => crypto.randomUUID();

  function now() { return new Date().toISOString(); }

  function newProject(name) {
    return {
      id: uuid(),
      name: name.trim() || "未命名项目",
      createdAt: now(),
      updatedAt: now(),
      material: "",           // 素材正文
      outline: null,          // { sections: [{id, heading, summary}] }
      content: null,          // { markdown, chapters: [{heading, body}], done: {sectionKey: text}, status, updatedAt }
      shareUrl: "",
    };
  }

  async function saveProject(project) {
    project.updatedAt = now();
    await put("projects", project);
    return project;
  }

  async function listProjects() {
    const projects = await all("projects");
    return projects.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
  }

  async function deleteProject(projectId) {
    const audios = await byProject(projectId);
    await Promise.all(audios.map(audio => remove("audios", audio.id)));
    await remove("projects", projectId);
  }

  /* ---- 音频 ---- */

  async function saveAudio(projectId, chapterIndex, heading, blob, duration) {
    const existing = (await byProject(projectId)).filter(audio => audio.chapterIndex === chapterIndex);
    await Promise.all(existing.map(audio => remove("audios", audio.id)));
    const audio = { id: uuid(), projectId, chapterIndex, heading, blob, duration: duration || 0, createdAt: now() };
    await put("audios", audio);
    return audio;
  }

  async function deleteAudio(audioId) {
    return remove("audios", audioId);
  }

  return {
    getSettings, saveSettings,
    newProject, saveProject, listProjects, deleteProject, getProject: id => get("projects", id),
    saveAudio, deleteAudio, audiosByProject: byProject,
  };
})();
