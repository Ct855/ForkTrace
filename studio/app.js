const $ = (id) => document.getElementById(id);
const shapes = {
  plus: "M12 5v14M5 12h14",
  search: "M17 17l4 4M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0",
  help: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M9 9a3 3 0 1 1 4 2.8L12 13v1M12 17h.01",
  power: "M12 2v10M6 5a9 9 0 1 0 12 0",
  fork: "M6 3v12M6 15c0-6 12-1 12-9M21 5a3 3 0 1 1-6 0 3 3 0 1 1 6 0M9 18a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  box: "M3 7l9-5 9 5v10l-9 5-9-5zM3 7l9 5 9-5M12 12v10M7.5 4.5l9 5",
  menu: "M3 6h18M3 12h18M3 18h18",
  eye: "M2 12q10-16 20 0-10 16-20 0M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
  x: "M6 6l12 12M6 18L18 6",
  chat: "M20 15a4 4 0 0 1-4 4H9l-6 3V7a4 4 0 0 1 4-4h9a4 4 0 0 1 4 4z",
  edit: "M4 16L17 3l4 4L8 20l-5 1zM14 6l4 4",
  copy: "M9 9h12v12H9zM15 6V3H3v12h3",
  arrow: "M12 20V4M5 11l7-7 7 7",
  compare: "M3 4h7v16H3zM14 4h7v16h-7z",
  again: "M3 4v6h6M3 10a9 9 0 1 1 2 8",
  save: "M5 3h12l4 4v14H3V3zM8 3v6h8V3M8 21v-8h8v8",
  down: "M12 3v12M6 9l6 6 6-6M4 16v5h16v-5",
  spark:
    "M10 4l2.4 6.6L19 13l-6.6 2.4L10 22l-2.4-6.6L1 13l6.6-2.4zM19 2v6M16 5h6",
};
const icon = (n, size = 16) =>
  '<svg width="' +
  size +
  '" height="' +
  size +
  '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' +
  shapes[n] +
  '"/></svg>';
document
  .querySelectorAll("[data-i]")
  .forEach((i) => (i.innerHTML = icon(i.dataset.i, 17)));
const esc = (x) =>
  String(x ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
const btn = (a, label, i = "", id = "", cl = "") =>
  '<button class="' +
  cl +
  '" data-act="' +
  a +
  '" data-id="' +
  esc(id) +
  '">' +
  (i ? icon(i, 15) : "") +
  esc(label) +
  "</button>";
const time = (x) =>
  new Date(x).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });
let t,
  b,
  list = [],
  models = [],
  tab = "branches",
  timer,
  modalFns = [],
  working = false,
  provider = "manual";
const drafts = new Map();
const pathTo = (head) => {
  const map = new Map(t.messages.map((m) => [m.id, m])),
    out = [];
  while (head) {
    const m = map.get(head);
    if (!m || out.length >= map.size) throw Error("消息路径异常");
    out.unshift(m);
    head = m.parent;
  }
  return out;
};
const pathNow = () => pathTo(b.head);
const pending = () => pathNow().at(-1)?.role === "user";
function toast(s) {
  clearTimeout(timer);
  $("toast").textContent = s;
  timer = setTimeout(() => ($("toast").textContent = ""), 4800);
}
async function api(op, args = {}) {
  const r = await fetch("api", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-ForkTrace": "1" },
    body: JSON.stringify({
      op,
      id: t?.id,
      rev: t?.rev,
      branch: b?.id,
      head: b?.head,
      ...args,
    }),
  });
  const data = await r.json();
  if (!r.ok) throw Error(data.error || "请求失败");
  return data;
}
function dialog(title, body, actions = [], wide = false) {
  $("dialogTitle").textContent = title;
  $("dialogBody").innerHTML = body;
  $("dialogActions").innerHTML =
    btn("close", "关闭") +
    actions
      .map(([label], i) =>
        btn(
          "modal",
          label,
          "",
          i,
          i === actions.length - 1 ? "primary" : "outline",
        ),
      )
      .join("");
  $("modal").className = wide ? "wider" : "";
  modalFns = actions.map((a) => a[1]);
  $("modal").showModal();
  $("dialogBody").scrollTop = 0;
}
function field(label, value = "", id = "input") {
  return (
    "<label>" +
    esc(label) +
    '<input id="' +
    id +
    '" value="' +
    esc(value) +
    '" autocomplete="off"></label>'
  );
}
function listView() {
  $("threads").innerHTML = list
    .filter((x) =>
      x.title.toLowerCase().includes($("search").value.toLowerCase()),
    )
    .map(
      (x) =>
        '<button data-act="thread" data-id="' +
        x.id +
        '" class="' +
        (x.id === t.id ? "chosen" : "") +
        '">' +
        icon("chat") +
        '<span class="ellipsis">' +
        esc(x.title) +
        "</span></button>",
    )
    .join("");
}
const key = () => b.id + ":" + b.head;
function remember() {
  if (t && b) drafts.set(key(), $("draft").value);
}
function resize() {
  const d = $("draft");
  d.style.height = "auto";
  d.style.height = Math.min(d.scrollHeight, 160) + "px";
}
async function load(id, branch) {
  const res = await api("load", { id });
  list = res.list;
  models = res.models;
  const tid = res.t.id;
  const chosen =
    branch || sessionStorage.getItem("route-" + tid) || res.position;
  t = res.t;
  b = t.branches.find((v) => v.id === chosen) || t.branches[0];
  await render();
}
function rich(content) {
  return content
    .split(String.fromCharCode(96).repeat(3))
    .map((s, i) =>
      i % 2
        ? "<pre>" + esc(s.trim()) + "</pre>"
        : esc(s)
            .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
            .replace(/\x60([^\x60\n]+)\x60/g, "<code>$1</code>"),
    )
    .join("");
}
function drawMessage(m) {
  const user = m.role === "user";
  let tools = user
    ? btn("retry", "再答一次", "again", m.id, "important") +
      btn("editPrompt", "改问法", "edit", m.id)
    : btn("fork", "从这里分叉", "fork", m.id, "important");
  tools += btn("copy", "复制", "copy", m.id);
  if (m.id === b.head) tools += btn("snapshot", "存快照", "save", m.id);
  for (const x of t.links.filter(
    (x) => x.routes.includes(b.id) && x.message === m.id,
  ))
    tools += btn("restore", x.label, "box", x.node, "linked");
  return (
    '<article class="msg ' +
    m.role +
    '">' +
    (user
      ? ""
      : '<div class="sender"><span class="avatar">' +
        icon("spark") +
        "</span>" +
        esc(m.author) +
        " <small>" +
        time(m.created) +
        "</small></div>") +
    '<div class="body">' +
    rich(m.content) +
    '</div><div class="tools">' +
    tools +
    "</div></article>"
  );
}
function options() {
  const wait = pending(),
    isApi = provider !== "manual";
  $("mode").innerHTML =
    "<b>" +
    icon("fork", 13) +
    " " +
    esc(b.name) +
    "</b> · " +
    (wait ? (isApi ? "等待模型回答" : "等待录入回答") : "写下你的问题");
  $("draft").hidden = !!(wait && isApi);
  $("draft").placeholder = wait
    ? "在这里粘贴或输入这条路线的回答…"
    : "输入问题，或从上面的消息分叉…";
  $("options").innerHTML =
    '<select aria-label="回答方式" id="provider"><option value="manual">手动交接</option>' +
    models
      .map(
        (m) =>
          '<option value="' +
          m.id +
          '" ' +
          (m.id === provider ? "selected" : "") +
          ">" +
          m.name +
          " API" +
          (m.enabled ? "" : " · 未配置") +
          "</option>",
      )
      .join("") +
    "</select>" +
    (wait && !isApi
      ? '<select aria-label="回答来源" id="author">' +
        ["Gemini", "ChatGPT", "DeepSeek", "Claude", "其他助手", "手动记录"]
          .map((x) => "<option>" + x + "</option>")
          .join("") +
        "</select>"
      : "");
  $("submit").innerHTML =
    (wait ? (isApi ? "确认发送" : "保存回答") : isApi ? "提问" : "保存问题") +
    icon(wait && !isApi ? "save" : "arrow");
  $("foot").textContent =
    wait && !isApi
      ? "点击「查看上下文」复制到新聊天，粘贴回复后继续。"
      : isApi
        ? "发送前可以核对内容。API 可能收费。"
        : "仅本地保存 · Ctrl + Enter 提交 · Enter 换行";
  resize();
}
async function render() {
  sessionStorage.setItem("last", t.id);
  sessionStorage.setItem("route-" + t.id, b.id);
  list = [{ id: t.id, title: t.title }, ...list.filter((x) => x.id !== t.id)];
  listView();
  $("title").innerHTML =
    '<span class="ellipsis">' +
    esc(t.title) +
    '</span><button data-act="renameThread" aria-label="重命名对话">' +
    icon("edit", 14) +
    "</button>";
  const chain = pathNow();
  $("meta").innerHTML =
    "<strong>" +
    esc(b.name) +
    "</strong>　·　" +
    chain.length +
    " 条消息　·　" +
    t.branches.length +
    " 条路线";
  $("messages").innerHTML = chain.length
    ? chain
        .map(
          (m) =>
            drawMessage(m) +
            (m.id === b.base
              ? '<div class="split">以上为共同上下文</div>'
              : ""),
        )
        .join("")
    : '<section class="empty"><div class="emblem">' +
      icon("fork", 36) +
      "</div><h1>" +
      (b.source ? "换个角度，重新开始" : "一个问题，试几条路线") +
      "</h1><p>从任意问题重新作答，或回到一条回答继续追问。各条路线只携带自己的历史。</p>" +
      (t.messages.length
        ? ""
        : btn("example", "体验分支示例", "spark", "", "outline")) +
      '<div class="example"><small>从一个问题开始</small>' +
      btn("prompt", "同一个游戏创意，可以有哪些不同玩法？", "chat", "0") +
      btn("prompt", "如何设计一个离线优先的笔记应用？", "chat", "1") +
      "</div></section>";
  $("draft").value = drafts.get(key()) || "";
  options();
  $("feed").scrollTop = $("feed").scrollHeight;
  await api("focus");
  await panel();
}
async function panel() {
  document
    .querySelectorAll(".tabs button")
    .forEach((e) => e.classList.toggle("selected", e.dataset.act === tab));
  const el = $("panel");
  if (tab === "branches") {
    el.innerHTML =
      '<div class="between"><span class="panelHead">全部路线 · ' +
      t.branches.length +
      "</span>" +
      btn("compare", "对比", "compare", "", "textbtn") +
      "</div>" +
      t.branches
        .map((r, i) => {
          const chain = pathTo(r.head),
            source = t.branches.find((x) => x.id === r.source);
          return (
            '<button class="route ' +
            (b.id === r.id ? "active" : "") +
            '" data-act="route" data-id="' +
            r.id +
            '"><div class="between"><b class="ellipsis">' +
            esc(r.name) +
            "</b>" +
            (b.id === r.id ? '<span class="badge">当前</span>' : "") +
            "</div><p>" +
            esc(chain.at(-1)?.content || "等待输入") +
            "</p><small>" +
            chain.length +
            " 条消息" +
            (source ? " · 分自 " + esc(source.name) : " · 起始路线") +
            "</small></button>"
          );
        })
        .join("") +
      '<div class="between">' +
      btn("renameBranch", "重命名", "edit", "", "textbtn") +
      btn("fork", "新分支", "plus", b.head || "", "textbtn") +
      '</div><div class="note">切换路线只会切换对话。需要恢复文件时，请在「项目快照」里预览并确认。</div>';
    return;
  }
  if (!t.project) {
    el.innerHTML =
      '<div class="section"><b>绑定本地项目</b><p>将当前消息关联到磁盘快照，之后可以单独恢复代码。纯聊天无需绑定。</p>' +
      btn("bind", "选择项目目录", "box", "", "primary wide") +
      "</div>";
    return;
  }
  el.innerHTML = "正在读取项目状态…";
  const s = await api("project");
  const links = t.links
    .filter(
      (x) =>
        x.routes.includes(b.id) && pathNow().some((m) => m.id === x.message),
    )
    .reverse();
  el.innerHTML =
    '<div class="between"><b>磁盘上的项目</b>' +
    btn("project", "刷新", "again", "", "textbtn") +
    '</div><div class="section"><b>' +
    esc(t.project.path) +
    "</b><p>" +
    esc(s.branch) +
    " · " +
    esc(s.current) +
    "<br>" +
    s.dirty +
    " 个变更 · " +
    s.skipped +
    " 项已跳过</p>" +
    btn("snapshot", "关联当前消息", "save", "", "primary wide") +
    (s.undo ? btn("undo", "撤销上次文件恢复", "again", "", "wide") : "") +
    "</div><b>当前路线 · " +
    links.length +
    " 个关联</b>" +
    links
      .map(
        (x) =>
          '<div class="section"><b>' +
          esc(x.label) +
          "</b><p>" +
          esc(x.node) +
          "</p>" +
          btn("restore", "预览恢复", "again", x.node, "outline") +
          "</div>",
      )
      .join("") +
    '<div class="note">聊天路线共用同一份磁盘文件。快照只保存已写入磁盘的受管文件。</div>';
}
function prepareFork(id, edit = false) {
  const point = pathNow().find((m) => m.id === id);
  const at = edit ? point.parent : (point?.id ?? null);
  const chain = pathTo(at);
  dialog(
    edit
      ? "修改问题，另开路线"
      : point?.role === "user"
        ? "同一问题，再答一次"
        : "回到这里，另开路线",
    "<p>将保留前 " +
      chain.length +
      " 条消息。原路线和后面的回答仍可随时查看。</p>" +
      field("新路线名称", "路线 " + (t.branches.length + 1)) +
      (point ? '<div class="context">' + esc(point.content) + "</div>" : ""),
    [
      [
        "创建分支",
        async () => {
          const name = $("input").value;
          const updated = await api("fork", { at, name });
          remember();
          t = updated;
          b = t.branches.at(-1);
          if (edit) drafts.set(key(), point.content);
          tab = "branches";
          await render();
          $("draft").focus();
        },
      ],
    ],
  );
}
function bodyText() {
  return pathNow()
    .map((m) => (m.role === "user" ? "用户" : "助手") + "\n" + m.content)
    .join("\n\n");
}
async function copy(s) {
  await navigator.clipboard.writeText(s);
  toast("已复制");
}
async function context() {
  const bundle = await api("export");
  const value = bodyText();
  dialog(
    "当前路线的上下文",
    "<p>仅含「" +
      esc(b.name) +
      "」的 " +
      pathNow().length +
      ' 条消息。手动交接请粘贴到目标助手的全新对话中，避免混入旧聊天。</p><div class="context">' +
      esc(value || "还没有消息") +
      '</div><p class="muted">JSON 额外包含项目与快照标识、消息编号和校验值，不含项目源码正文（除非正文已写入聊天）。</p>',
    [
      [
        "校验 JSON",
        () => {
          $("verify").click();
        },
      ],
      [
        "导出 JSON",
        () => {
          const link = document.createElement("a");
          link.href = URL.createObjectURL(
            new Blob([JSON.stringify(bundle, null, 2)], {
              type: "application/json",
            }),
          );
          link.download = "ForkTrace-" + b.id.slice(0, 8) + ".json";
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 5000);
        },
      ],
      ["复制对话", () => copy(value)],
    ],
    true,
  );
}
function compare() {
  if (t.branches.length < 2)
    throw Error("先从问题选择「再答一次」或从回答选择「从这里分叉」。");
  const other = t.branches.find((x) => x.id !== b.id);
  const column = (r) =>
    '<div><select aria-label="对比路线">' +
    t.branches
      .map(
        (a) =>
          '<option value="' +
          a.id +
          '" ' +
          (a === r ? "selected" : "") +
          ">" +
          esc(a.name) +
          "</option>",
      )
      .join("") +
    '</select><div class="contents"></div></div>';
  dialog(
    "并排比较路线",
    '<div class="pair">' + column(b) + column(other) + "</div>",
    [],
    true,
  );
  function update() {
    const cols = [...document.querySelectorAll(".pair select")];
    const paths = cols.map((x) =>
      pathTo(t.branches.find((r) => r.id === x.value).head),
    );
    let n = 0;
    while (paths[0][n] && paths[0][n].id === paths[1][n]?.id) n++;
    cols.forEach((el, i) => {
      el.onchange = update;
      el.nextElementSibling.innerHTML =
        '<p class="muted">共同历史 ' +
        n +
        " 条 · 以下仅显示分叉部分</p>" +
        (paths[i]
          .slice(n)
          .map(
            (m) =>
              '<div class="context"><b>' +
              esc(m.author) +
              "</b>\n" +
              esc(m.content) +
              "</div>",
          )
          .join("") || "暂无独立消息");
    });
  }
  update();
}
async function submit() {
  if (!pending() || provider === "manual") {
    const role = pending() ? "assistant" : "user";
    const updated = await api("append", {
      role,
      content: $("draft").value,
      author: $("author")?.value,
    });
    drafts.delete(key());
    t = updated;
    b = t.branches.find((x) => x.id === b.id);
    await render();
  }
  if (provider !== "manual" && pending()) {
    const p = models.find((x) => x.id === provider);
    if (!p.enabled) {
      dialog(
        "模型尚未配置",
        "<p>请在启动工作台的环境中配置 " +
          esc(p.key) +
          " 并重启，或者选择「手动交接」。不要把密钥填进聊天框。</p>",
      );
      return;
    }
    dialog(
      "发送至 " + p.name + " API",
      field("模型名称", p.model) +
        '<div class="warning">下方是将发送的全部对话内容。服务商可能收费。不会自动附加兄弟路线、项目文件或教训。</div><div class="context">' +
        esc(bodyText()) +
        "</div>",
      [
        [
          "确认并发送",
          async () => {
            const model = $("input").value;
            $("modal").close();
            $("busy").textContent = "正在等待 " + p.name + " 的回答…";
            const updated = await api("ask", {
              model,
              provider,
              confirm: true,
            });
            t = updated;
            b = t.branches.find((x) => x.id === b.id);
            await render();
          },
        ],
      ],
      true,
    );
  }
}
async function demo() {
  let t0 = await api("new");
  const change = async (op, args) => {
    const r = t0.branches.at(-1);
    t0 = await api(op, { id: t0.id, branch: r.id, head: r.head, ...args });
  };
  const add = (role, content) =>
    change("append", { role, content, author: "示例回答" });
  await add(
    "user",
    "给一家旧书店设计一个周末活动。预算只有 300 元，怎样吸引新读者？",
  );
  const q = t0.messages[0].id;
  await add(
    "assistant",
    "做一场「陌生人的书签」。请每位到店的人写一句推荐，夹进自己喜欢的旧书。下一位找到书签的读者，可以带走这本书和一句来自陌生人的话。",
  );
  await change("fork", { at: q, name: "路线 B · 声音地图" });
  await add(
    "assistant",
    "试试「听见这条街」。邀请街坊在书店门口录下 30 秒的老街故事，把声音和旧书配成一张步行地图。\n\n用 100 元印地图，120 元准备茶水，剩下 80 元做手写路标。",
  );
  await change("fork", { at: q, name: "路线 C · 夜读会" });
  await add(
    "assistant",
    "做一场「关灯后的第一章」。周六傍晚，请读者各选一本没读过的旧书，只读第一页，读完猜一猜这本书的结局。\n\n**预算**\n暖色灯串 90 元，热饮 150 元，结局卡片 60 元。",
  );
  t0 = await api("rename", {
    id: t0.id,
    rev: t0.rev,
    branch: t0.branches[0].id,
    head: t0.branches[0].head,
    kind: "thread",
    name: "旧书店的周末活动 · 示例",
  });
  tab = "branches";
  await load(t0.id, t0.branches[1].id);
}

function bind() {
  dialog(
    "为本对话绑定一个本地项目",
    field("项目目录的绝对路径", "", "root") +
      '<div class="warning">首次绑定会扫描该目录并在项目外保存初始快照。请先用测试项目。该对话的所有分支共享同一项目，切换聊天不会切换代码。</div>',
    [
      [
        "绑定并初始化",
        async () => {
          t = await api("bind", { root: $("root").value, confirm: true });
          b = t.branches.find((x) => x.id === b.id);
          tab = "project";
          await render();
        },
      ],
    ],
  );
}
function snapshot() {
  if (!b.head) throw Error("先保存一条消息，再关联快照。");
  if (!t.project) return bind();
  dialog(
    "把磁盘快照关联到当前消息",
    field("快照名称", "快照 " + (t.links.length + 1)) +
      "<p>" +
      esc(t.project.path) +
      '</p><div class="context">' +
      esc(pathNow().at(-1).content.slice(0, 240)) +
      "</div>",
    [
      [
        "保存并关联",
        async () => {
          t = await api("snapshot", { label: $("input").value, confirm: true });
          b = t.branches.find((x) => x.id === b.id);
          tab = "project";
          await render();
          toast("已保存磁盘快照");
        },
      ],
    ],
  );
}
async function restore(node, undo) {
  const req = { node, undo };
  const plan = await api("plan", req);
  const desc = plan.changes
    .map(
      (c) => (!c.after ? "删除" : !c.before ? "新增" : "覆盖") + "  " + c.path,
    )
    .join("\n");
  dialog(
    undo ? "撤销文件恢复" : "确认恢复项目文件",
    '<div class="warning">此操作将修改实际磁盘文件，对所有路线生效。先保存编辑器中未写入磁盘的内容。操作前将创建安全快照。</div><p>' +
      esc(t.project.path) +
      "<br>目标分支 " +
      esc(plan.branch) +
      " · " +
      plan.changes.length +
      ' 个变更</p><div class="context">' +
      esc(desc || "无文件内容差异，仅更新项目状态。") +
      "</div>",
    [
      [
        "确认修改磁盘",
        async () => {
          const result = await api("restore", {
            ...req,
            confirm: true,
            token: plan.token,
            project: plan.project,
            stateRev: plan.rev,
          });
          tab = "project";
          await panel();
          toast("恢复完成，安全节点 " + result.safety);
        },
      ],
    ],
  );
}
const verify = document.createElement("input");
verify.type = "file";
verify.id = "verify";
verify.accept = ".json";
verify.hidden = true;
document.body.append(verify);
verify.onchange = async () => {
  try {
    if (!verify.files[0]) return;
    const bundle = JSON.parse(await verify.files[0].text());
    await api("verify", { bundle });
    $("modal").close();
    toast("校验通过，与当前路线和版本一致");
  } catch (e) {
    $("modal").close();
    toast(e.message);
  } finally {
    verify.value = "";
  }
};
async function run(a, id, button) {
  if (a === "close") return $("modal").close();
  if (a === "modal") {
    const current = modalFns;
    await current[Number(id)]();
    if (current === modalFns) $("modal").close();
    return;
  }
  if (a === "menu" || a === "panel") {
    document.body.classList.toggle(a);
    return;
  }
  if (a === "new" || a === "thread" || a === "example") {
    remember();
    tab = "branches";
    document.body.classList.remove("menu");
    if (a === "example") return demo();
    $("search").value = "";
    return load(a === "new" ? (await api("new")).id : id);
  }
  if (a === "import") {
    dialog(
      "导入已有聊天",
      '<p>粘贴带角色的多轮文本、标准 messages 数组，或选择工作台导出的单路线 JSON。只导入文字，新对话不绑定项目。</p><input type="file" id="infile" accept=".txt,.md,.json"><textarea id="intext" placeholder="用户：第一问&#10;Gemini：第一次回答&#10;用户：继续追问&#10;助手：第二次回答"></textarea>',
      [
        [
          "检查消息",
          async () => {
            const raw = $("intext").value;
            const preview = await api("import", { text: raw });
            dialog(
              "核对 " + preview.length + " 条消息",
              "<p>请核对角色、内容和分界，确认后存为新的本地对话。</p>" +
                preview
                  .map(
                    (m) =>
                      '<div class="context"><b>' +
                      esc(m.author) +
                      "</b>\n" +
                      esc(m.content) +
                      "</div>",
                  )
                  .join(""),
              [
                [
                  "确认导入",
                  async () => {
                    const next = await api("import", {
                      text: raw,
                      confirm: true,
                    });
                    remember();
                    provider = "manual";
                    tab = "branches";
                    document.body.classList.remove("menu");
                    $("search").value = "";
                    await load(next.id);
                  },
                ],
              ],
              true,
            );
          },
        ],
      ],
      true,
    );
    $("infile").onchange = async (e) => {
      const f = e.target.files[0];
      if (f) {
        if (f.size > 4000000) {
          $("modal").close();
          toast("文件过大");
          return;
        }
        $("intext").value = await f.text();
      }
    };
    return;
  }
  if (a === "renameThread" || a === "renameBranch") {
    const isThread = a === "renameThread";
    dialog(
      isThread ? "修改对话标题" : "重命名路线",
      field("名称", isThread ? t.title : b.name),
      [
        [
          "保存",
          async () => {
            t = await api("rename", {
              name: $("input").value,
              kind: isThread ? "thread" : "branch",
            });
            b = t.branches.find((x) => x.id === b.id);
            remember();
            await render();
          },
        ],
      ],
    );
  }
  if (a === "prompt") {
    $("draft").value = button.textContent.trim();
    $("draft").focus();
    resize();
  }
  if (a === "route") {
    remember();
    b = t.branches.find((x) => x.id === id);
    document.body.classList.remove("panel");
    return render();
  }
  if (["branches", "project"].includes(a)) {
    tab = a;
    return panel();
  }
  if (a === "submit") return submit();
  if (a === "context") return context();
  if (a === "compare") return compare();
  if (a === "copy") return copy(pathNow().find((x) => x.id === id).content);
  if (["fork", "retry", "editPrompt"].includes(a))
    return prepareFork(id, a === "editPrompt");
  if (a === "bind") return bind();
  if (a === "snapshot") return snapshot();
  if (a === "restore" || a === "undo") return restore(id, a === "undo");
  if (a === "help")
    dialog(
      "使用指南",
      "<p><b>1　同题多答</b><br>在同一条问题下点「再答一次」，新路线不会继承上次回答。点「改问法」则回到该问题前，可编辑后重新提问。</p><p><b>2　回到过去</b><br>从任意回答点「从这里分叉」，选择继续追问的起点。右侧可返回原路线或并排比较。</p><p><b>3　与助手交流</b><br>手动交接时，复制上下文到全新聊天，粘贴回答并保存。直接调用模型时，服务端从环境变量取密钥，逐次确认发送。" +
        esc(models.map((m) => m.key).join("、")) +
        "。</p><p><b>4　项目回滚</b><br>可选绑定一个目录，存快照关联到当前消息。恢复文件需单独预览确认。对话分支不隔离磁盘。</p><p>记录仅在本机明文保存。未提交的草稿在刷新后丢失。JSON 可校验版本或导入为独立对话，不提供账号身份认证。</p>",
    );
  if (a === "quit")
    dialog(
      "关闭本机服务",
      "<p>已保存的消息和分支会保留，其他打开的工作台页面将断开。</p>",
      [
        [
          "停止服务",
          async () => {
            await api("quit");
            document.body.innerHTML =
              '<main style="padding:32px">工作台已关闭，可以关闭此标签页。</main>';
          },
        ],
      ],
    );
}
document.addEventListener("click", async (e) => {
  const target = e.target.closest("[data-act]");
  if (!e.target.closest("aside,dialog,[data-act=menu],[data-act=panel]"))
    document.body.classList.remove("menu", "panel");
  if (!target || working) return;
  working = true;
  $("draft").readOnly = true;
  $("submit").disabled = true;
  document.body.setAttribute("aria-busy", "true");
  $("busy").textContent = "正在处理…";
  const busy = setTimeout(() => ($("busy").hidden = false), 180);
  try {
    await run(target.dataset.act, target.dataset.id, target);
  } catch (err) {
    if ($("modal")?.open) $("modal").close();
    toast(err.message);
  } finally {
    working = false;
    if ($("draft")) $("draft").readOnly = false;
    if ($("submit")) $("submit").disabled = false;
    document.body.removeAttribute("aria-busy");
    clearTimeout(busy);
    if ($("busy")) $("busy").hidden = true;
  }
});
$("search").oninput = listView;
$("options").onchange = (e) => {
  if (e.target.id === "provider") {
    provider = e.target.value;
    options();
  }
};
$("draft").oninput = () => {
  remember();
  resize();
};
$("draft").onkeydown = (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.isComposing)
    $("submit").click();
};
try {
  const initial = await api("start");
  const last = sessionStorage.getItem("last");
  await load(initial.list.some((x) => x.id === last) ? last : initial.t.id);
} catch (err) {
  toast(err.message);
}
