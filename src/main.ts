import { invoke } from "@tauri-apps/api/core";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import "@xterm/xterm/css/xterm.css";
import "./style.css";
import { open as openFile, ask, message } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, type Connection, type Forward } from "./api";
import { IS_MAC, Session } from "./session";
import { AUTH_ICON, AUTH_LABEL, icon } from "./icons";
import { importMRemoteNG } from "./importer";
import { importEc2 } from "./ec2";
import { SftpPanel } from "./sftp";
import { gatesFile, listenApprovals, loadGates, renderGates } from "./gates";
import { editSnippet, filterSnippets, loadSnippets, openPalette, snippetBytes, snippets, type Snippet } from "./snippets";

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;

const COLORS = ["", "#f85149", "#d29922", "#3fb950", "#58a6ff", "#bc8cff", "#39c5cf"];
const MOD_LABEL = IS_MAC ? "⌘" : "Ctrl+Shift+";

// ---------------------------------------------------------------------------
// Estado
// ---------------------------------------------------------------------------

let connections: Connection[] = [];
const sessions: Session[] = [];
let active: Session | null = null;
const collapsed = new Set<string>(loadJSON("collapsedGroups", []));

function loadJSON<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}
function saveJSON(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* sem storage: só perde a preferência */
  }
}

const panes = $("#panes");
const tabsEl = $("#tabs");
const connsEl = $("#connections");
const search = $<HTMLInputElement>("#search");

const AVATAR_COLORS = ["#58a6ff", "#bc8cff", "#39c5cf", "#d29922", "#3fb950", "#f778ba", "#ff9e64"];

function connColor(c: Connection): string {
  if (c.color) return c.color;
  let h = 0;
  for (const ch of c.name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

function initials(name: string): string {
  const parts = name.split(/[-_.\s]+/).filter(Boolean);
  const s = parts.length >= 2 ? parts[0][0] + parts[1][0] : name.slice(0, 2);
  return s.toUpperCase();
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", html = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html) e.innerHTML = html;
  return e;
}

function iconBtn(name: string, title: string, onclick: (e: MouseEvent) => void, cls = "ghost-btn"): HTMLButtonElement {
  const b = el("button", cls, icon(name));
  b.title = title;
  b.onclick = (e) => {
    e.stopPropagation();
    onclick(e);
  };
  return b;
}

function escapeHtml(t: string): string {
  return t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function ago(ms: number): string {
  const m = Math.floor((Date.now() - ms) / 60000);
  if (m < 1) return "agora";
  if (m < 60) return `há ${m} min`;
  const h = Math.floor(m / 60);
  return `há ${h} h ${m % 60} min`;
}

// ---------------------------------------------------------------------------
// Sessões (abas verticais)
// ---------------------------------------------------------------------------

const hooks = {
  onChange: () => render(),
  askSecret,
  confirmHostKey,
  openLink,
  onAppKey: (e: KeyboardEvent) => handleAppKey(e),
  onInput: (s: Session, bytes: Uint8Array) => {
    // Broadcast: o que é digitado num painel do split vai para todos os painéis que estão recebendo
    if (broadcast && split && splitSet.has(s) && !muted.has(s)) {
      for (const t of shown()) if (!muted.has(t)) t.send(bytes);
    } else s.send(bytes);
  },
  onFocus: (s: Session) => {
    if (split && s !== active && splitSet.has(s)) {
      active = s;
      render();
    }
  },
};

// ---------------------------------------------------------------------------
// Split + broadcast
// ---------------------------------------------------------------------------

/** Modo split ligado: mostra as sessões de splitSet lado a lado */
let split = false;
const splitSet = new Set<Session>();
/** Digitar num painel envia para todos os painéis do split */
let broadcast = false;
/** Painéis que não recebem o broadcast */
const muted = new Set<Session>();

/** Sessões visíveis agora, na ordem das abas */
function shown(): Session[] {
  if (split) return sessions.filter((x) => splitSet.has(x));
  return active ? [active] : [];
}

let lastActive: Session | null = null;
const lastVisible = new Set<Session>();

/** Aplica o layout. Só mexe em visibilidade/foco quando algo mudou, para não roubar o foco da busca. */
function layout(focus = true) {
  const vis = shown();
  const activeChanged = active !== lastActive;
  lastActive = active;
  const n = vis.length;
  panes.classList.toggle("split", split);
  panes.classList.toggle("broadcast", split && broadcast);
  const cols = n <= 1 ? 1 : n <= 4 ? 2 : 3;
  panes.style.setProperty("--cols", String(cols));
  panes.style.setProperty("--rows", String(Math.max(1, Math.ceil(n / cols))));
  for (const x of sessions) {
    const on = vis.includes(x);
    if (on !== lastVisible.has(x) || (activeChanged && x === active)) {
      x.setVisible(on, focus && x === active);
      if (on) lastVisible.add(x);
      else lastVisible.delete(x);
    }
    x.el.style.order = String(vis.indexOf(x));
    // O último painel ocupa as células que sobraram na última linha
    const idx = vis.indexOf(x);
    const spare = cols * Math.ceil(n / cols) - n;
    x.el.style.gridColumn = split && idx === n - 1 && spare ? `span ${spare + 1}` : "";
    x.el.classList.toggle("focused", split && x === active);
    x.el.classList.toggle("muted", split && broadcast && muted.has(x));
    renderPaneHead(x);
  }
}

function renderPaneHead(x: Session) {
  if (!split) return;
  x.head.replaceChildren();
  x.head.style.setProperty("--c", connColor(x.conn));
  const dot = el("span", `top-dot st-${x.status}`);
  const name = el("span", "ph-name");
  name.textContent = x.conn.name;
  const host = el("span", "ph-host");
  host.textContent = `${x.conn.user}@${x.conn.host}`;
  x.head.append(dot, name, host, el("span", "grow"));
  if (broadcast) {
    const lbl = el("label", "ph-bc" + (muted.has(x) ? "" : " on"));
    const cb = el("input");
    cb.type = "checkbox";
    cb.checked = !muted.has(x);
    cb.onchange = () => {
      if (cb.checked) muted.delete(x);
      else muted.add(x);
      layout(false);
      renderTopbar();
    };
    lbl.append(cb, document.createTextNode(" recebe"));
    lbl.title = "Este painel recebe o que for digitado nos outros";
    x.head.append(lbl);
  }
  x.head.append(iconBtn("x", "Tirar do split", () => removeFromSplit(x), "row-btn"));
  x.head.onmousedown = (e) => {
    // Cliques no "recebe" ou no X não devem re-renderizar o cabeçalho antes do click
    if ((e.target as HTMLElement).closest("label, button")) return;
    if (active !== x) {
      active = x;
      render();
      x.focus();
    }
  };
}

function setSplit(on: boolean) {
  split = on && sessions.length > 1;
  if (split && splitSet.size < 2) {
    splitSet.clear();
    for (const x of sessions.slice(0, 9)) splitSet.add(x);
  }
  if (!split) broadcast = false;
  if (split && active && !splitSet.has(active)) active = shown()[0] ?? active;
  render();
}

function toggleInSplit(x: Session) {
  if (splitSet.has(x)) splitSet.delete(x);
  else splitSet.add(x);
  if (!split && active && active !== x) splitSet.add(active);
  split = splitSet.size >= 2;
  if (!split) {
    broadcast = false;
    splitSet.clear();
  }
  active = x;
  render();
}

function removeFromSplit(x: Session) {
  splitSet.delete(x);
  muted.delete(x);
  if (splitSet.size < 2) {
    split = false;
    broadcast = false;
    active = [...splitSet][0] ?? x;
    splitSet.clear();
  } else if (active === x) active = shown()[0];
  render();
}

function setBroadcast(on: boolean) {
  if (on && !split) setSplit(true);
  broadcast = on && split;
  render();
  active?.focus();
}

let recents: string[] = loadJSON("recents", []);

function openSession(conn: Connection) {
  const s = new Session(conn, hooks, panes);
  sessions.push(s);
  recents = [conn.id, ...recents.filter((id) => id !== conn.id)].slice(0, 6);
  saveJSON("recents", recents);
  activate(s);
}

function activate(s: Session | null) {
  active = s;
  // No split, clicar numa aba de fora troca para a visão simples dela
  if (split && s && !splitSet.has(s)) split = false;
  $("#empty").hidden = sessions.length > 0;
  render();
  renderConnections();
}

async function closeSession(s: Session) {
  if (s.status === "connected") {
    const ok = await ask(`Fechar a sessão "${s.conn.name}"?`, { title: "FShell", kind: "warning" });
    if (!ok) return;
  }
  const idx = sessions.indexOf(s);
  if (idx < 0) return;
  sessions.splice(idx, 1);
  if (splitSet.has(s)) {
    splitSet.delete(s);
    muted.delete(s);
    if (splitSet.size < 2) {
      split = false;
      broadcast = false;
      splitSet.clear();
    }
  }
  s.dispose();
  if (active === s) activate(sessions[Math.min(idx, sessions.length - 1)] ?? null);
  else {
    render();
    renderConnections();
  }
}

function cycle(delta: number) {
  if (!sessions.length) return;
  const idx = active ? sessions.indexOf(active) : 0;
  activate(sessions[(idx + delta + sessions.length) % sessions.length]);
}

const STATUS_LABEL: Record<string, string> = {
  connecting: "Conectando…",
  authenticating: "Autenticando…",
  connected: "Conectado",
  reconnecting: "Reconectando…",
  closed: "Desconectado",
  error: "Erro",
};

let dragging: Session | null = null;

function render() {
  layout();
  sftp.sync(active);
  renderTabs();
  renderTopbar();
  renderStatusbar();
  renderEmpty();
}

function renderTabs() {
  tabsEl.replaceChildren(
    ...sessions.map((s, i) => {
      const li = el(
        "li",
        `tab st-${s.status}` +
          (s === active ? " active" : "") +
          (s.unread ? " unread" : "") +
          (split && splitSet.has(s) ? " in-split" : "") +
          (split && broadcast && splitSet.has(s) && !muted.has(s) ? " bc" : ""),
      );
      li.draggable = true;
      li.title = `${s.conn.user}@${s.conn.host}:${s.conn.port}\n${STATUS_LABEL[s.status]}${s.message ? ` — ${s.message}` : ""}`;
      li.style.setProperty("--c", connColor(s.conn));

      const av = el("div", "avatar");
      av.textContent = initials(s.conn.name);
      av.append(el("span", "dot"));
      const text = el("div", "tab-text");
      const name = el("div", "tab-name");
      name.textContent = s.conn.name;
      const sub = el("div", "tab-sub");
      sub.textContent = s.status === "connected" ? `${s.conn.user}@${s.conn.host}` : STATUS_LABEL[s.status];
      text.append(name, sub);
      const right = el("div", "tab-right");
      if (split && broadcast && splitSet.has(s) && !muted.has(s)) right.append(el("span", "bc-pill", icon("broadcast", 12)));
      else if (split && splitSet.has(s)) right.append(el("span", "split-pill", icon("grid", 12)));
      if (s.unread) right.append(el("span", "unread-pill", "novo"));
      else if (i < 9) right.append(el("span", "tab-num", IS_MAC ? `⌘${i + 1}` : `${i + 1}`));
      right.append(iconBtn("x", "Fechar sessão", () => closeSession(s), "tab-close"));
      li.append(av, text, right);

      li.onclick = (e) => {
        // Ctrl/⌘ + clique: põe/tira a aba do split
        if (e.ctrlKey || e.metaKey) toggleInSplit(s);
        else if (split && splitSet.has(s)) {
          active = s;
          render();
          s.focus();
        } else activate(s);
      };
      li.onauxclick = (e) => e.button === 1 && closeSession(s);
      li.oncontextmenu = (e) => {
        e.preventDefault();
        showMenu(e, [
          ["Reconectar", () => s.reconnect()],
          ["Duplicar sessão", () => openSession(s.conn)],
          [splitSet.has(s) && split ? "Tirar do split" : "Colocar no split", () => (splitSet.has(s) && split ? removeFromSplit(s) : toggleInSplit(s))],
          ["Editar conexão", () => editConnection(s.conn)],
          null,
          ["Fechar", () => closeSession(s)],
        ]);
      };
      li.ondragstart = () => {
        dragging = s;
        li.classList.add("dragging");
      };
      li.ondragend = () => {
        dragging = null;
        renderTabs();
      };
      li.ondragover = (e) => {
        e.preventDefault();
        if (!dragging || dragging === s) return;
        const from = sessions.indexOf(dragging);
        const to = sessions.indexOf(s);
        sessions.splice(from, 1);
        sessions.splice(to, 0, dragging);
        renderTabs();
      };
      return li;
    }),
  );
  $("#sessions-section").hidden = sessions.length === 0;
  $("#session-count").textContent = sessions.length ? String(sessions.length) : "";
  document.title = active ? `${active.conn.name} — FShell` : "FShell";
}

function renderTopbar() {
  const info = $("#top-info");
  const actions = $("#top-actions");
  if (!active) {
    info.innerHTML = `<span class="top-title muted">Nenhuma sessão aberta</span>`;
    actions.replaceChildren(iconBtn("plus", "Nova conexão", () => editConnection(null)));
    return;
  }
  const s = active;
  info.replaceChildren();
  info.style.setProperty("--c", connColor(s.conn));
  const dot = el("span", `top-dot st-${s.status}`);
  const title = el("span", "top-title");
  title.textContent = s.conn.name;
  const host = el("span", "top-host");
  host.textContent = `${s.conn.user}@${s.conn.host}${s.conn.port !== 22 ? `:${s.conn.port}` : ""}`;
  info.append(dot, title, host);
  if (s.conn.group) {
    const g = el("span", "pill");
    g.textContent = s.conn.group;
    info.append(g);
  }
  if (split) {
    const n = shown().filter((x) => !muted.has(x)).length;
    const p = el("span", broadcast ? "pill bc" : "pill split", broadcast ? `${icon("broadcast", 12)} Transmitindo para ${n}` : `${icon("grid", 12)} Split: ${shown().length}`);
    info.append(p);
  }
  const splitBtn = iconBtn("grid", `Split (${MOD_LABEL}\\)`, () => setSplit(!split));
  splitBtn.classList.toggle("on", split);
  splitBtn.disabled = sessions.length < 2;
  const bcBtn = iconBtn("broadcast", `Digitar em todos os painéis (${MOD_LABEL}I)`, () => setBroadcast(!broadcast));
  bcBtn.classList.toggle("on-warn", broadcast);
  bcBtn.disabled = sessions.length < 2;
  actions.replaceChildren(
    splitBtn,
    bcBtn,
    el("span", "sep"),
    iconBtn("find", `Buscar no terminal (${MOD_LABEL}F)`, () => s.openSearch()),
    iconBtn("snippet", `Snippets (${MOD_LABEL}J)`, () => openSnippetPalette()),
    logBtn(s),
    tunnelBtn(s),
    sftpBtn(),
    el("span", "sep"),
    iconBtn("refresh", `Reconectar (${MOD_LABEL}R)`, () => s.reconnect()),
    iconBtn("copy", `Duplicar sessão (${MOD_LABEL}D)`, () => openSession(s.conn)),
    iconBtn("edit", "Editar conexão", () => editConnection(s.conn)),
    iconBtn("x", `Fechar sessão (${MOD_LABEL}W)`, () => closeSession(s)),
  );
}

function logBtn(s: Session) {
  const b = iconBtn("rec", s.logging ? `Gravando em ${s.logPath ?? "arquivo"} (clique para parar)` : "Gravar sessão em arquivo", () => {
    s.setLogging(!s.logging);
    render();
  });
  b.classList.toggle("on-rec", s.logging);
  return b;
}

const sftp = new SftpPanel($("#sftp"), {
  showMenu: (e, items) => showMenu(e, items),
  onToggle: () => renderTopbar(),
});

function sftpBtn() {
  const b = iconBtn("folder", `Arquivos / SFTP (${MOD_LABEL}E)`, () => sftp.toggle());
  b.classList.toggle("on", sftp.open);
  return b;
}

function tunnelBtn(s: Session) {
  const n = s.activeTunnels();
  const total = s.conn.forwards?.length ?? 0;
  const b = iconBtn("plug", total ? `Túneis: ${n} de ${total} abertos` : "Túneis (port forwarding)", (e) => openTunnels(s, e));
  b.classList.toggle("on", n > 0);
  if (n) b.append(el("span", "btn-badge", String(n)));
  return b;
}

function openTunnels(s: Session, e: MouseEvent) {
  const pop = el("div", "popover");
  const draw = () => {
    pop.replaceChildren(el("h4", "", "Túneis"));
    const list = s.conn.forwards ?? [];
    if (!list.length) pop.append(el("div", "pop-note", "Esta conexão não tem túneis. Configure em Editar conexão → Bastion e túneis."));
    for (const f of list) {
      const st = s.tunnels.get(f.id);
      const row = el("div", "tun-row" + (st?.active ? " on" : ""));
      const sw = el("button", "switch" + (st?.active ? " on" : ""));
      sw.title = st?.active ? "Fechar túnel" : "Abrir túnel";
      sw.onclick = () => {
        s.setTunnel(f, !st?.active);
        setTimeout(draw, 300);
      };
      const t = el("div", "tun-text");
      const a = el("div", "tun-addr");
      a.textContent = `localhost:${f.localPort}`;
      const r = el("div", "tun-remote");
      r.textContent = `→ ${f.remoteHost}:${f.remotePort}${f.auto ? " · automático" : ""}`;
      t.append(a, r);
      if (st?.error) t.append(Object.assign(el("div", "tun-err"), { textContent: st.error }));
      const copy = iconBtn("copy", "Copiar endereço local", () => writeText(`localhost:${f.localPort}`).catch(() => {}), "row-btn");
      row.append(sw, t, copy);
      pop.append(row);
    }
    const edit = el("button", "link", "Editar túneis…");
    edit.onclick = () => {
      close();
      editConnection(s.conn);
    };
    pop.append(edit);
    if (s.status !== "connected") pop.append(el("div", "pop-note", "Os túneis abrem quando a sessão estiver conectada."));
  };
  draw();
  document.body.append(pop);
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  pop.style.left = `${Math.min(r.left, window.innerWidth - 340)}px`;
  pop.style.top = `${r.bottom + 6}px`;
  const close = () => {
    pop.remove();
    document.removeEventListener("mousedown", outside, true);
    clearInterval(timer);
  };
  const outside = (ev: MouseEvent) => !pop.contains(ev.target as Node) && close();
  const timer = setInterval(draw, 1000);
  setTimeout(() => document.addEventListener("mousedown", outside, true));
}

function openSnippetPalette() {
  openPalette(sendSnippet, snippetTarget());
}

function renderStatusbar() {
  const bar = $("#statusbar");
  if (!active) {
    bar.innerHTML = `<span>${sessions.length} sessões</span><span class="grow"></span><span>Fonte ${Session.fontSize}px</span>`;
    return;
  }
  const s = active;
  const parts: string[] = [];
  parts.push(`<span class="sb-status st-${s.status}"><i></i>${STATUS_LABEL[s.status]}${s.status === "connected" && s.connectedAt ? ` ${ago(s.connectedAt)}` : ""}</span>`);
  parts.push(`<span>${icon(AUTH_ICON[s.conn.auth], 12)} ${AUTH_LABEL[s.conn.auth]}</span>`);
  if (s.activeTunnels()) parts.push(`<span class="sb-tun">${icon("plug", 12)} ${s.activeTunnels()} ${s.activeTunnels() === 1 ? "túnel" : "túneis"}</span>`);
  if (s.conn.viaSsm && s.conn.instanceId) parts.push(`<span title="SSM Session Manager">${icon("server", 12)} via SSM · ${escapeHtml(s.conn.instanceId)}</span>`);
  else if (s.conn.jumpId) {
    const j = connections.find((x) => x.id === s.conn.jumpId);
    if (j) parts.push(`<span title="Bastion">${icon("server", 12)} via ${escapeHtml(j.name)}</span>`);
  }
  if (s.logging) parts.push(`<span class="sb-rec" title="${(s.logPath ?? "").replace(/"/g, "&quot;")}"><i></i>Gravando</span>`);
  parts.push(`<span class="grow"></span>`);
  parts.push(`<span>${s.term.cols}×${s.term.rows}</span>`);
  parts.push(`<span>UTF-8</span>`);
  parts.push(`<span title="${IS_MAC ? "⌘" : "Ctrl+"}= / − / 0">Fonte ${Session.fontSize}px</span>`);
  bar.innerHTML = parts.join("");
}
setInterval(renderStatusbar, 30000);

function renderEmpty() {
  if (sessions.length) return;
  const box = $("#recents");
  const list = recents.map((id) => connections.find((c) => c.id === id)).filter(Boolean) as Connection[];
  const show = list.length ? list : connections.slice(0, 6);
  box.replaceChildren();
  if (!show.length) {
    const b = el("button", "primary big", `${icon("plus")} Adicionar conexão`);
    b.onclick = () => editConnection(null);
    const more = el("p", "first-import", `Importar: <button class="link" data-k="ec2">AWS (EC2)</button> · <button class="link" data-k="mremoteng">mRemoteNG</button>`);
    more.onclick = (e) => {
      const k = (e.target as HTMLElement).closest<HTMLElement>("[data-k]")?.dataset.k;
      if (k) runImport(k as "ec2" | "mremoteng");
    };
    const wrap = el("div", "empty-actions");
    wrap.append(b, more);
    box.append(wrap);
    return;
  }
  box.append(el("div", "recents-title", list.length ? "Recentes" : "Conexões"));
  const grid = el("div", "cards");
  for (const c of show) {
    const card = el("button", "card");
    card.style.setProperty("--c", connColor(c));
    const av = el("div", "avatar");
    av.textContent = initials(c.name);
    const t = el("div", "card-text");
    const n = el("div", "card-name");
    n.textContent = c.name;
    const h = el("div", "card-host");
    h.textContent = `${c.user}@${c.host}`;
    t.append(n, h);
    card.append(av, t);
    card.onclick = () => openSession(c);
    grid.append(card);
  }
  box.append(grid);
}

// ---------------------------------------------------------------------------
// Conexões salvas
// ---------------------------------------------------------------------------

function filtered(): Connection[] {
  const q = search.value.trim().toLowerCase();
  const list = [...connections].sort(
    (a, b) => (a.group || "").localeCompare(b.group || "") || a.name.localeCompare(b.name),
  );
  if (!q) return list;
  const terms = q.split(/\s+/);
  return list.filter((c) => {
    const hay = `${c.name} ${c.host} ${c.group} ${c.user}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

function renderConnections() {
  const list = filtered();
  const searching = search.value.trim() !== "";
  $("#conn-count").textContent = connections.length ? String(connections.length) : "";
  const groups = new Map<string, Connection[]>();
  for (const c of list) {
    const g = c.group?.trim() || "Sem grupo";
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(c);
  }

  if (!connections.length) {
    connsEl.innerHTML = `<div class="first-run"><p>Nenhuma conexão salva.</p><button class="primary" id="first-conn">Adicionar conexão</button><p class="first-import">Importar: <button class="link" id="first-ec2">AWS (EC2)</button> · <button class="link" id="first-import">mRemoteNG</button></p></div>`;
    $("#first-conn").onclick = () => editConnection(null);
    $("#first-import").onclick = () => runImport("mremoteng");
    $("#first-ec2").onclick = () => runImport("ec2");
    return;
  }
  if (!list.length) {
    connsEl.innerHTML = `<div class="hint">Nada encontrado para "<b></b>".</div>`;
    connsEl.querySelector("b")!.textContent = search.value.trim();
    return;
  }

  const openCount = new Map<string, number>();
  for (const s of sessions) openCount.set(s.conn.id, (openCount.get(s.conn.id) ?? 0) + 1);

  const frag = document.createDocumentFragment();
  let first = true;
  for (const [g, items] of groups) {
    const isCollapsed = !searching && collapsed.has(g);
    const head = el("div", "group" + (isCollapsed ? " collapsed" : ""), `<span class="chev">▾</span>`);
    const label = el("span", "group-name");
    label.textContent = g;
    head.append(label, el("span", "count", String(items.length)));
    head.onclick = () => {
      if (collapsed.has(g)) collapsed.delete(g);
      else collapsed.add(g);
      saveJSON("collapsedGroups", [...collapsed]);
      renderConnections();
    };
    frag.append(head);
    if (isCollapsed) continue;

    for (const c of items) {
      const row = el("div", "conn" + (searching && first ? " first" : ""));
      first = false;
      row.tabIndex = 0;
      row.style.setProperty("--c", connColor(c));
      row.title = `${c.user}@${c.host}:${c.port} · ${AUTH_LABEL[c.auth]}\nDois cliques para conectar`;
      const bar = el("span", "conn-bar");
      const text = el("div", "conn-text");
      const name = el("div", "conn-name");
      name.textContent = c.name;
      const sub = el("div", "conn-sub", icon(AUTH_ICON[c.auth], 11));
      sub.append(` ${c.host}${c.port !== 22 ? `:${c.port}` : ""}`);
      text.append(name, sub);
      const n = openCount.get(c.id);
      const right = el("div", "conn-right");
      if (n) right.append(el("span", "open-badge", n > 1 ? `${n} abertas` : "aberta"));
      right.append(
        iconBtn("edit", "Editar", () => editConnection(c), "row-btn"),
        iconBtn("play", "Conectar", () => openSession(c), "row-btn play"),
      );
      row.append(bar, text, right);
      row.ondblclick = () => openSession(c);
      row.onkeydown = (e) => e.key === "Enter" && openSession(c);
      row.oncontextmenu = (e) => {
        e.preventDefault();
        showMenu(e, [
          ["Conectar", () => openSession(c)],
          ["Editar", () => editConnection(c)],
          ["Duplicar", () => editConnection({ ...c, id: "", name: `${c.name} (cópia)` })],
          null,
          ["Excluir", () => removeConnection(c)],
        ]);
      };
      frag.append(row);
    }
  }
  connsEl.replaceChildren(frag);
}

async function reloadConnections() {
  connections = await api.listConnections();
  renderConnections();
  renderEmpty();
  $("#group-list").replaceChildren(
    ...[...new Set(connections.map((c) => c.group).filter(Boolean))].map((g) => {
      const o = document.createElement("option");
      o.value = g;
      return o;
    }),
  );
}

async function removeConnection(c: Connection) {
  const ok = await ask(`Excluir a conexão "${c.name}"?`, { title: "FShell", kind: "warning" });
  if (!ok) return;
  await api.deleteConnection(c.id);
  await reloadConnections();
}

search.oninput = () => (sideTab === "snips" ? renderSnippets() : sideTab === "gates" ? drawGates() : renderConnections());
search.onkeydown = (e) => {
  if (e.key === "Enter" && sideTab === "snips") {
    e.preventDefault();
    const sn = filterSnippets(search.value)[0];
    if (sn) sendSnippet(sn);
    return;
  }
  if (e.key === "Enter") {
    const c = filtered()[0];
    if (c) {
      openSession(c);
      search.value = "";
      renderConnections();
    }
  } else if (e.key === "Escape") {
    search.value = "";
    renderConnections();
    active?.term.focus();
  } else if (e.key === "ArrowDown") {
    e.preventDefault();
    (connsEl.querySelector(".conn") as HTMLElement | null)?.focus();
  }
};
connsEl.onkeydown = (e) => {
  const cur = document.activeElement as HTMLElement;
  if (!cur?.classList.contains("conn")) return;
  const rows = [...connsEl.querySelectorAll<HTMLElement>(".conn")];
  const i = rows.indexOf(cur);
  if (e.key === "ArrowDown") rows[i + 1]?.focus();
  else if (e.key === "ArrowUp") (i > 0 ? rows[i - 1] : search).focus();
  else return;
  e.preventDefault();
};

// ---------------------------------------------------------------------------
// Abas da barra lateral: Conexões | Snippets
// ---------------------------------------------------------------------------

let sideTab: "conns" | "snips" | "gates" = "conns";

function setSideTab(t: "conns" | "snips" | "gates") {
  sideTab = t;
  $("#seg-conns").classList.toggle("on", t === "conns");
  $("#seg-snips").classList.toggle("on", t === "snips");
  $("#connections").hidden = t !== "conns";
  $("#seg-gates").classList.toggle("on", t === "gates");
  $("#snippets").hidden = t !== "snips";
  $("#gates").hidden = t !== "gates";
  search.placeholder = t === "snips" ? "Buscar snippet" : t === "gates" ? "Buscar Gate" : "Buscar conexão";
  if (t === "snips") renderSnippets();
  else if (t === "gates") drawGates();
  else renderConnections();
}

function drawGates() {
  renderGates($("#gates"), connections, search.value);
  $("#gate-count").textContent = gatesFile.gates.length ? String(gatesFile.gates.length) : "";
}
$("#seg-gates").onclick = () => setSideTab("gates");
loadGates().then(() => ($("#gate-count").textContent = gatesFile.gates.length ? String(gatesFile.gates.length) : ""));
listenApprovals();
$("#seg-conns").onclick = () => setSideTab("conns");
$("#seg-snips").onclick = () => setSideTab("snips");

// ---------------------------------------------------------------------------
// Snippets
// ---------------------------------------------------------------------------

/** Para onde vai um snippet agora (texto para mostrar ao usuário) */
function snippetTarget(): string {
  if (!active) return "Abra uma sessão para enviar snippets";
  if (split && broadcast && splitSet.has(active)) {
    const n = shown().filter((x) => !muted.has(x)).length;
    return `Enviar para ${n} painéis (broadcast ligado)`;
  }
  return `Enviar para ${active.conn.name}`;
}

function sendSnippet(sn: Snippet) {
  if (!active) {
    message("Abra uma sessão antes de enviar um snippet.", { title: "Snippets", kind: "info" });
    return;
  }
  // Passa pelo mesmo caminho da digitação: respeita o broadcast
  hooks.onInput(active, snippetBytes(sn));
  active.focus();
}

function renderSnippets() {
  const box = $("#snippets");
  $("#snip-count").textContent = snippets.length ? String(snippets.length) : "";
  const list = filterSnippets(search.value);
  box.replaceChildren();
  const add = el("button", "add-row", `${icon("plus", 14)} Novo snippet`);
  add.onclick = async () => (await editSnippet(null)) && renderSnippets();
  if (!snippets.length) {
    box.append(el("div", "hint", `Guarde comandos que você usa sempre e envie com um clique ou com <kbd>${MOD_LABEL}J</kbd>. Com o broadcast ligado, vão para todos os painéis.`), add);
    return;
  }
  let group: string | null = null;
  for (const sn of list) {
    const g = sn.group || "Geral";
    if (g !== group) {
      group = g;
      const h = el("div", "group");
      h.textContent = g;
      box.append(h);
    }
    const row = el("div", "snip");
    row.tabIndex = 0;
    row.title = `${sn.command}\n\nClique para enviar${sn.run ? " e executar" : " (só digita)"}`;
    const text = el("div", "conn-text");
    const n = el("div", "conn-name");
    n.textContent = sn.name;
    const c = el("div", "snip-cmd");
    c.textContent = sn.command.split("\n")[0];
    text.append(n, c);
    const right = el("div", "conn-right");
    if (sn.agent) right.append(el("span", "agent-badge", "agente"));
    right.append(
      iconBtn("edit", "Editar", async () => (await editSnippet(sn)) && renderSnippets(), "row-btn"),
      iconBtn("play", sn.run ? "Enviar e executar" : "Enviar (só digita)", () => sendSnippet(sn), "row-btn play"),
    );
    row.append(text, right);
    row.onclick = () => sendSnippet(sn);
    row.onkeydown = (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      sendSnippet(sn);
    };
    box.append(row);
  }
  if (!list.length) box.append(el("div", "hint", "Nenhum snippet encontrado."));
  box.append(add);
}

// ---------------------------------------------------------------------------
// Preferências
// ---------------------------------------------------------------------------

interface Settings {
  autoReconnect: boolean;
  logAll: boolean;
}

async function loadSettings() {
  const v = await invoke<Partial<Settings> | null>("load_data", { name: "settings" }).catch(() => null);
  Session.autoReconnect = v?.autoReconnect ?? true;
  Session.logAll = v?.logAll ?? false;
}

function saveSettings() {
  const v: Settings = { autoReconnect: Session.autoReconnect, logAll: Session.logAll };
  invoke("save_data", { name: "settings", value: v }).catch(() => {});
}

async function openSettings(e: MouseEvent) {
  const dir = await api.logsDir().catch(() => "");
  const pop = el("div", "popover");
  pop.innerHTML = `
    <h4>Preferências</h4>
    <label class="check"><input type="checkbox" name="ar" /> Reconectar automaticamente quando a conexão cair</label>
    <label class="check"><input type="checkbox" name="la" /> Gravar todas as sessões novas em arquivo</label>
    <div class="pop-note">Os logs ficam em <code></code></div>
    <button type="button" data-a="copy">Copiar caminho da pasta de logs</button>`;
  pop.querySelector("code")!.textContent = dir;
  const ar = pop.querySelector<HTMLInputElement>('[name="ar"]')!;
  const la = pop.querySelector<HTMLInputElement>('[name="la"]')!;
  ar.checked = Session.autoReconnect;
  la.checked = Session.logAll;
  ar.onchange = () => {
    Session.autoReconnect = ar.checked;
    saveSettings();
  };
  la.onchange = () => {
    Session.logAll = la.checked;
    saveSettings();
  };
  pop.querySelector<HTMLButtonElement>('[data-a="copy"]')!.onclick = () => {
    writeText(dir).catch(() => {});
    close();
  };
  document.body.append(pop);
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  pop.style.left = `${r.left}px`;
  pop.style.top = `${r.bottom + 6}px`;
  const close = () => {
    pop.remove();
    document.removeEventListener("mousedown", outside, true);
  };
  const outside = (ev: MouseEvent) => !pop.contains(ev.target as Node) && close();
  setTimeout(() => document.addEventListener("mousedown", outside, true));
}

// ---------------------------------------------------------------------------
// Formulário de conexão
// ---------------------------------------------------------------------------

const dlg = $<HTMLDialogElement>("#conn-dialog");
const form = $<HTMLFormElement>("#conn-form");
let selectedColor = "";

function field(name: string) {
  return form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement;
}

function renderColors() {
  $("#color-picker").replaceChildren(
    ...COLORS.map((c) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "swatch" + (c === selectedColor ? " selected" : "") + (c ? "" : " none");
      if (c) b.style.background = c;
      b.title = c ? c : "Sem cor";
      b.onclick = () => {
        selectedColor = c;
        renderColors();
      };
      return b;
    }),
  );
}

function syncAuthFields() {
  $("#key-row").hidden = field("auth").value !== "key";
}

function editConnection(c: Connection | null) {
  form.reset();
  $("#conn-title").textContent = c?.id ? "Editar conexão" : "Nova conexão";
  $("#btn-delete").hidden = !c?.id;
  field("id").value = c?.id ?? "";
  field("name").value = c?.name ?? "";
  field("group").value = c?.group ?? "";
  field("host").value = c?.host ?? "";
  field("port").value = String(c?.port ?? 22);
  field("user").value = c?.user ?? "ec2-user";
  field("auth").value = c?.auth ?? "key";
  field("keyPath").value = c?.keyPath ?? loadJSON<string>("lastKeyPath", "");
  selectedColor = c?.color ?? "";
  renderColors();
  syncAuthFields();
  // Bastion: qualquer outra conexão salva
  const jsel = $<HTMLSelectElement>("#jump-select");
  jsel.replaceChildren(new Option("Nenhum (conexão direta)", ""));
  for (const o of [...connections].sort((a, b) => a.name.localeCompare(b.name))) {
    if (o.id !== c?.id) jsel.append(new Option(`${o.name}  (${o.user}@${o.host})`, o.id));
  }
  jsel.value = c?.jumpId ?? "";
  field("instanceId").value = c?.instanceId ?? "";
  field("awsProfile").value = c?.awsProfile ?? "";
  field("awsRegion").value = c?.awsRegion ?? "";
  (field("viaSsm") as HTMLInputElement).checked = !!c?.viaSsm;
  api.awsProfiles().then((ps) => {
    $("#aws-profiles").replaceChildren(...ps.map((p) => new Option(p.region ?? "", p.name)));
  }).catch(() => {});
  fwdDraft = (c?.forwards ?? []).map((f) => ({ ...f }));
  renderFwdDraft();
  ($("#adv") as HTMLDetailsElement).open = !!(c?.jumpId || fwdDraft.length || c?.viaSsm);
  dlg.showModal();
  field(c?.id ? "host" : "name").focus();
}

field("auth").addEventListener("change", syncAuthFields);

let fwdDraft: Forward[] = [];

function renderFwdDraft() {
  const box = $("#fwd-list");
  box.replaceChildren();
  const jumpName = connections.find((x) => x.id === $<HTMLSelectElement>("#jump-select").value)?.name;
  const n = fwdDraft.length;
  const ssm = (field("viaSsm") as HTMLInputElement).checked;
  $("#adv-summary").textContent = [ssm ? "via SSM" : jumpName ? `via ${jumpName}` : "", n ? `${n} ${n === 1 ? "túnel" : "túneis"}` : ""].filter(Boolean).join(" · ");
  for (const f of fwdDraft) {
    const row = el("div", "fwd-row");
    const num = (v: number, ph: string, set: (n: number) => void) => {
      const i = el("input");
      i.type = "number";
      i.min = "1";
      i.max = "65535";
      i.placeholder = ph;
      i.value = v ? String(v) : "";
      i.oninput = () => set(Number(i.value) || 0);
      return i;
    };
    const host = el("input");
    host.placeholder = "host remoto (ex.: localhost ou endpoint do RDS)";
    host.value = f.remoteHost;
    host.oninput = () => (f.remoteHost = host.value.trim());
    const auto = el("label", "check small");
    const cb = el("input");
    cb.type = "checkbox";
    cb.checked = f.auto;
    cb.onchange = () => (f.auto = cb.checked);
    auto.append(cb, document.createTextNode(" abrir ao conectar"));
    const del = iconBtn("x", "Remover túnel", () => {
      fwdDraft = fwdDraft.filter((x) => x !== f);
      renderFwdDraft();
    }, "row-btn");
    row.append(
      num(f.localPort, "local", (v) => (f.localPort = v)),
      el("span", "fwd-arrow", "→"),
      host,
      el("span", "fwd-arrow", ":"),
      num(f.remotePort, "porta", (v) => (f.remotePort = v)),
      auto,
      del,
    );
    box.append(row);
  }
}
$("#jump-select").addEventListener("change", renderFwdDraft);
field("viaSsm").addEventListener("change", () => {
  if ((field("viaSsm") as HTMLInputElement).checked && !field("instanceId").value.trim()) field("instanceId").focus();
  renderFwdDraft();
});
$("#btn-add-fwd").onclick = () => {
  fwdDraft.push({ id: crypto.randomUUID(), name: "", localPort: 0, remoteHost: "localhost", remotePort: 0, auto: false });
  renderFwdDraft();
  ($("#fwd-list").lastElementChild?.querySelector("input") as HTMLInputElement | null)?.focus();
};
$("#btn-cancel").onclick = () => dlg.close();
$("#btn-delete").onclick = async () => {
  const c = connections.find((x) => x.id === field("id").value);
  if (c) {
    dlg.close();
    await removeConnection(c);
  }
};
$("#btn-browse").onclick = async () => {
  const path = await openFile({
    multiple: false,
    directory: false,
    title: "Escolha a chave privada",
  });
  if (typeof path === "string") field("keyPath").value = path;
};

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const action = (e.submitter as HTMLButtonElement | null)?.value;
  const conn: Connection = {
    id: field("id").value,
    name: field("name").value.trim(),
    group: field("group").value.trim(),
    host: field("host").value.trim(),
    port: Number(field("port").value) || 22,
    user: field("user").value.trim(),
    auth: field("auth").value as Connection["auth"],
    keyPath: field("auth").value === "key" ? field("keyPath").value.trim() || null : null,
    color: selectedColor || null,
    jumpId: $<HTMLSelectElement>("#jump-select").value || null,
    forwards: fwdDraft.filter((f) => f.localPort && f.remotePort && f.remoteHost),
    instanceId: field("instanceId").value.trim() || null,
    awsProfile: field("awsProfile").value.trim() || null,
    awsRegion: field("awsRegion").value.trim() || null,
    viaSsm: (field("viaSsm") as HTMLInputElement).checked && !!field("instanceId").value.trim(),
  };
  if (conn.keyPath) saveJSON("lastKeyPath", conn.keyPath);
  try {
    const saved = await api.saveConnection(conn);
    dlg.close();
    await reloadConnections();
    // Atualiza sessões abertas que usam esta conexão (nome/cor)
    for (const s of sessions) if (s.conn.id === saved.id) s.conn = saved;
    render();
    if (action === "connect") openSession(saved);
  } catch (err) {
    await message(`Erro ao salvar: ${err}`, { title: "FShell", kind: "error" });
  }
});

// ---------------------------------------------------------------------------
// Senha / passphrase
// ---------------------------------------------------------------------------

const secretDlg = $<HTMLDialogElement>("#secret-dialog");
const secretInput = $<HTMLInputElement>("#secret-input");
$("#secret-cancel").onclick = () => secretDlg.close("");

/** Links do terminal: só http(s), sempre no navegador do sistema e só depois de confirmar */
async function openLink(uri: string) {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return;
  const ok = await ask(`Abrir no navegador?\n\n${url.href}`, { title: "Abrir link", kind: "info", okLabel: "Abrir", cancelLabel: "Cancelar" });
  if (ok) await openUrl(url.href).catch((e) => message(`Não foi possível abrir o link: ${e}`, { title: "FShell", kind: "error" }));
}

async function confirmHostKey(
  s: Session,
  k: { host: string; port: number; algorithm: string; fingerprint: string; mismatch: boolean },
): Promise<boolean> {
  activate(s);
  const where = k.port === 22 ? k.host : `${k.host}:${k.port}`;
  const text =
    `Primeira conexão com ${where} (${s.conn.name}).\n\n` +
    `${k.algorithm}\n${k.fingerprint}\n\n` +
    (k.mismatch ? "ATENÇÃO: o ~/.ssh/known_hosts deste computador tem OUTRA chave para este servidor.\n\n" : "") +
    "Confira o fingerprint antes de confiar (na AWS: EC2 → Instância → Ações → Monitorar → Obter log do sistema, ou rode ssh-keygen -lf no servidor). Se não for o esperado, alguém pode estar interceptando a conexão.";
  const ok = await ask(text, { title: "Confiar neste servidor?", kind: "warning", okLabel: "Confiar e conectar", cancelLabel: "Cancelar" });
  setTimeout(() => s.focus(), 0);
  return ok;
}

function askSecret(s: Session, kind: "password" | "passphrase", retry: boolean): Promise<string | null> {
  activate(s);
  const what = kind === "password" ? `Senha de ${s.conn.user}@${s.conn.host}` : `Passphrase da chave de ${s.conn.name}`;
  $("#secret-title").textContent = retry ? `${what} (incorreta, tente de novo)` : what;
  secretInput.value = "";
  secretDlg.returnValue = "";
  secretDlg.showModal();
  secretInput.focus();
  return new Promise((resolve) => {
    secretDlg.addEventListener(
      "close",
      () => {
        const v = secretDlg.returnValue === "ok" ? secretInput.value : null;
        secretInput.value = "";
        // O <dialog> devolve o foco para quem tinha antes (ex.: a busca); queremos o terminal
        setTimeout(() => s.focus(), 0);
        resolve(v);
      },
      { once: true },
    );
  });
}

// ---------------------------------------------------------------------------
// Menu de contexto
// ---------------------------------------------------------------------------

type MenuItem = [string, () => void] | null;
const menu = $("#ctx-menu");

function showMenu(e: MouseEvent, items: MenuItem[]) {
  menu.replaceChildren(
    ...items.map((it) => {
      if (!it) {
        const hr = document.createElement("hr");
        return hr;
      }
      const b = document.createElement("button");
      b.textContent = it[0];
      b.onclick = () => {
        menu.hidden = true;
        it[1]();
      };
      return b;
    }),
  );
  menu.hidden = false;
  const { innerWidth: w, innerHeight: h } = window;
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(e.clientX, w - r.width - 4)}px`;
  menu.style.top = `${Math.min(e.clientY, h - r.height - 4)}px`;
}
document.addEventListener("mousedown", (e) => {
  if (!menu.hidden && !menu.contains(e.target as Node)) menu.hidden = true;
});

// ---------------------------------------------------------------------------
// Atalhos de teclado
// ---------------------------------------------------------------------------

const SHORTCUTS: [string, string][] = [
  [`${MOD_LABEL}K`, "Buscar / abrir conexão"],
  [`${MOD_LABEL}N`, "Nova conexão"],
  [`${MOD_LABEL}W`, "Fechar sessão"],
  [`${MOD_LABEL}D`, "Duplicar sessão"],
  [`${MOD_LABEL}R`, "Reconectar"],
  [`${MOD_LABEL}1…9`, "Ir para a aba"],
  ["Ctrl+Tab", "Próxima aba"],
  [`${MOD_LABEL}J`, "Enviar um snippet"],
  [`${MOD_LABEL}F`, "Buscar no terminal"],
  [`${MOD_LABEL}E`, "Arquivos (SFTP): arraste arquivos para enviar"],
  [`${MOD_LABEL}B`, "Mostrar/ocultar barra lateral"],
  [`${MOD_LABEL}\\`, "Split: ver as sessões lado a lado"],
  [`${MOD_LABEL}I`, "Digitar em todos os painéis do split"],
  [IS_MAC ? "⌘ + clique na aba" : "Ctrl + clique na aba", "Pôr/tirar a aba do split"],
  [IS_MAC ? "⌘= / ⌘−" : "Ctrl+= / Ctrl+−", "Aumentar / diminuir fonte"],
  [IS_MAC ? "⌘C / ⌘V" : "Ctrl+Shift+C / V", "Copiar / colar"],
  ["Botão direito", "Colar (selecionar já copia)"],
];
$("#shortcut-table").innerHTML = SHORTCUTS.map(([k, d]) => `<tr><td><kbd>${k}</kbd></td><td>${d}</td></tr>`).join("");
$("#search-ico").innerHTML = icon("search", 14);
$("#search-kbd").textContent = `${MOD_LABEL}K`;
$("#btn-new").innerHTML = icon("plus");
$("#btn-import").innerHTML = icon("import");
$("#btn-import").onclick = (e) => {
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  showMenu({ clientX: r.left, clientY: r.bottom + 4 } as MouseEvent, [
    ["Instâncias EC2 (AWS)…", () => runImport("ec2")],
    ["mRemoteNG (confCons.xml)…", () => runImport("mremoteng")],
  ]);
  e.stopPropagation();
};

async function runImport(kind: "mremoteng" | "ec2") {
  const n = kind === "ec2" ? await importEc2(connections) : await importMRemoteNG(connections);
  if (!n) return;
  await reloadConnections();
  await message(`${n} ${n === 1 ? "conexão importada" : "conexões importadas"}.`, { title: "Importar", kind: "info" });
}
$("#btn-sidebar").innerHTML = icon("sidebar");

// Tamanho da fonte do terminal (vale para todas as sessões)
Session.fontSize = loadJSON("fontSize", 14);
function setFontSize(size: number) {
  Session.fontSize = Math.max(9, Math.min(28, size));
  saveJSON("fontSize", Session.fontSize);
  for (const s of sessions) s.setFontSize(Session.fontSize);
  renderStatusbar();
}

// Barra lateral recolhível
function toggleSidebar(force?: boolean) {
  const hidden = $("#app").classList.toggle("no-sidebar", force);
  saveJSON("sidebarHidden", hidden);
  setTimeout(() => active?.focus(), 0);
}
toggleSidebar(loadJSON("sidebarHidden", false));
$("#btn-sidebar").onclick = () => toggleSidebar();

function handleAppKey(e: KeyboardEvent): boolean {
  if (e.ctrlKey && e.key === "Tab") {
    cycle(e.shiftKey ? -1 : 1);
    return stop(e);
  }
  // Zoom da fonte: Ctrl (Windows) / ⌘ (macOS) com = - 0
  const zoomMod = IS_MAC ? e.metaKey : e.ctrlKey && !e.shiftKey;
  if (zoomMod && !e.altKey) {
    if (e.code === "Equal" || e.code === "NumpadAdd") return setFontSize(Session.fontSize + 1), stop(e);
    if (e.code === "Minus" || e.code === "NumpadSubtract") return setFontSize(Session.fontSize - 1), stop(e);
    if (e.code === "Digit0" || e.code === "Numpad0") return setFontSize(14), stop(e);
  }
  const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && e.shiftKey && !e.metaKey;
  if (!mod) return false;
  switch (e.code) {
    case "KeyK":
    case "KeyT":
      search.focus();
      search.select();
      return stop(e);
    case "KeyN":
      editConnection(null);
      return stop(e);
    case "KeyW":
      if (active) closeSession(active);
      return stop(e);
    case "KeyD":
      if (active) openSession(active.conn);
      return stop(e);
    case "KeyR":
      active?.reconnect();
      return stop(e);
    case "KeyB":
      toggleSidebar();
      return stop(e);
    case "KeyJ":
      openSnippetPalette();
      return stop(e);
    case "KeyF":
      active?.openSearch();
      return stop(e);
    case "KeyE":
      if (active) sftp.toggle();
      return stop(e);
    case "Backslash":
      setSplit(!split);
      return stop(e);
    case "KeyI":
      setBroadcast(!broadcast);
      return stop(e);
  }
  const n = /^Digit([1-9])$/.exec(e.code);
  if (n) {
    const s = sessions[Number(n[1]) - 1];
    if (s) activate(s);
    return stop(e);
  }
  return false;
}

function stop(e: KeyboardEvent) {
  e.preventDefault();
  e.stopPropagation();
  return true;
}

document.addEventListener("keydown", (e) => {
  if (dlg.open || secretDlg.open) return;
  handleAppKey(e);
});

// ---------------------------------------------------------------------------
// Redimensionar sidebar
// ---------------------------------------------------------------------------

const app = $("#app");
const setSidebar = (w: number) => app.style.setProperty("--sidebar-w", `${Math.max(180, Math.min(520, w))}px`);
setSidebar(loadJSON("sidebarWidth", 260));
$("#resizer").onpointerdown = (e) => {
  e.preventDefault();
  const el = e.currentTarget as HTMLElement;
  el.setPointerCapture(e.pointerId);
  el.onpointermove = (m) => setSidebar(m.clientX);
  el.onpointerup = (u) => {
    el.onpointermove = null;
    saveJSON("sidebarWidth", Math.max(180, Math.min(520, u.clientX)));
    active?.term.focus();
  };
};

$("#btn-new").onclick = () => editConnection(null);

// ---------------------------------------------------------------------------
$("#btn-settings").innerHTML = icon("gear");
$("#btn-settings").onclick = (e) => openSettings(e);
loadSettings();
invoke("ssh_close_all").catch(() => {});
loadSnippets().then(() => ($("#snip-count").textContent = snippets.length ? String(snippets.length) : ""));
reloadConnections().then(() => search.focus());
render();
