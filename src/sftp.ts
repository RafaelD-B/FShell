import { Channel, invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ask, open as openFile } from "@tauri-apps/plugin-dialog";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { icon } from "./icons";
import type { Session } from "./session";

interface Entry {
  name: string;
  path: string;
  isDir: boolean;
  isLink: boolean;
  size: number;
  mtime: number;
  perm: string;
}

type Progress =
  | { type: "progress"; done: number; total: number; file: string }
  | { type: "done"; files: number }
  | { type: "error"; message: string };

type MenuItem = [string, () => void] | null;

export interface SftpHooks {
  showMenu(e: MouseEvent, items: MenuItem[]): void;
  /** O painel abriu/fechou (para re-renderizar a barra superior) */
  onToggle(): void;
}

const fmtSize = (n: number) => {
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
};

const fmtDate = (t: number) => {
  if (!t) return "";
  const d = new Date(t * 1000);
  const now = new Date();
  const p = (x: number) => String(x).padStart(2, "0");
  return d.getFullYear() === now.getFullYear()
    ? `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`
    : `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`;
};

const parentOf = (p: string) => {
  const t = p.replace(/\/+$/, "");
  const i = t.lastIndexOf("/");
  return i <= 0 ? "/" : t.slice(0, i);
};
const joinPath = (d: string, n: string) => (d.endsWith("/") ? d + n : `${d}/${n}`);
/** Aspas simples para o shell remoto */
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function promptText(title: string, value: string, okLabel = "OK"): Promise<string | null> {
  const dlg = document.createElement("dialog");
  dlg.innerHTML = `<form method="dialog"><h3></h3><input name="v" spellcheck="false" /><div class="actions"><span class="grow"></span><button type="button" data-x>Cancelar</button><button type="submit" class="primary"></button></div></form>`;
  dlg.querySelector("h3")!.textContent = title;
  dlg.querySelector<HTMLButtonElement>("button.primary")!.textContent = okLabel;
  const input = dlg.querySelector("input")!;
  input.value = value;
  document.body.append(dlg);
  dlg.showModal();
  input.focus();
  // Seleciona o nome sem a extensão
  const dot = value.lastIndexOf(".");
  input.setSelectionRange(0, dot > 0 ? dot : value.length);
  return new Promise((resolve) => {
    const done = (v: string | null) => {
      dlg.close();
      dlg.remove();
      resolve(v);
    };
    dlg.addEventListener("cancel", () => done(null));
    dlg.querySelector("[data-x]")!.addEventListener("click", () => done(null));
    dlg.querySelector("form")!.addEventListener("submit", (e) => {
      e.preventDefault();
      done(input.value.trim() || null);
    });
  });
}

let tid = 0;

export class SftpPanel {
  readonly el: HTMLElement;
  open = false;
  private session: Session | null = null;
  /** Pasta atual por sessão (uid) */
  private cwd = new Map<string, string>();
  private entries: Entry[] = [];
  private selected = new Set<string>();
  private lastClicked: string | null = null;
  private loading = false;
  private loadedFor = "";
  private pathInput: HTMLInputElement;
  private list: HTMLDivElement;
  private note: HTMLDivElement;
  private xfers: HTMLDivElement;

  constructor(
    host: HTMLElement,
    private hooks: SftpHooks,
  ) {
    this.el = host;
    host.innerHTML = `
      <div class="sftp-head">
        <span class="sftp-title">${icon("folder", 14)} Arquivos</span>
        <span class="grow"></span>
        <button class="ghost-btn" data-a="up" title="Pasta acima">${icon("up", 15)}</button>
        <button class="ghost-btn" data-a="home" title="Pasta inicial">${icon("home", 15)}</button>
        <button class="ghost-btn" data-a="refresh" title="Atualizar">${icon("refresh", 15)}</button>
        <button class="ghost-btn" data-a="mkdir" title="Nova pasta">${icon("newfolder", 15)}</button>
        <button class="ghost-btn" data-a="upload" title="Enviar arquivos…">${icon("upload", 15)}</button>
        <button class="ghost-btn" data-a="close" title="Fechar painel">${icon("x", 15)}</button>
      </div>
      <input class="sftp-path" spellcheck="false" />
      <div class="sftp-list" tabindex="0"></div>
      <div class="sftp-note"></div>
      <div class="sftp-xfers"></div>
      <div class="sftp-drop"><div>${icon("upload", 28)}<span></span></div></div>`;
    this.pathInput = host.querySelector(".sftp-path")!;
    this.list = host.querySelector(".sftp-list")!;
    this.note = host.querySelector(".sftp-note")!;
    this.xfers = host.querySelector(".sftp-xfers")!;

    host.querySelector(".sftp-head")!.addEventListener("click", (e) => {
      const a = (e.target as HTMLElement).closest<HTMLElement>("[data-a]")?.dataset.a;
      if (a === "up") this.go(parentOf(this.path));
      if (a === "home") this.go("");
      if (a === "refresh") this.reload();
      if (a === "mkdir") this.mkdir();
      if (a === "upload") this.pickUpload();
      if (a === "close") this.toggle(false);
    });
    this.pathInput.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.go(this.pathInput.value.trim());
      }
      if (e.key === "Escape") this.pathInput.value = this.path;
    };
    this.list.onkeydown = (e) => this.onKey(e);
    this.list.addEventListener("contextmenu", (e) => {
      if ((e.target as HTMLElement).closest(".sftp-row")) return;
      e.preventDefault();
      this.hooks.showMenu(e, [
        ["Nova pasta…", () => this.mkdir()],
        ["Enviar arquivos…", () => this.pickUpload()],
        ["Enviar pasta…", () => this.pickUpload(true)],
        null,
        ["Copiar caminho", () => writeText(this.path).catch(() => {})],
        ["Ir para esta pasta no terminal", () => this.cdHere(this.path)],
        ["Atualizar", () => this.reload()],
      ]);
    });
    this.setupDrop();
  }

  private get path() {
    return (this.session && this.cwd.get(this.session.uid)) || "";
  }

  toggle(on = !this.open) {
    this.open = on;
    this.el.hidden = !on;
    if (on) this.loadedFor = "";
    this.hooks.onToggle();
    this.sync(this.session);
  }

  /** Chamado quando a sessão ativa muda ou o status dela muda */
  sync(s: Session | null) {
    this.session = s;
    if (!this.open) return;
    if (!s || s.status !== "connected") {
      this.entries = [];
      this.list.replaceChildren();
      this.loadedFor = "";
      this.setNote(s ? "A sessão não está conectada." : "Abra uma sessão para ver os arquivos.");
      this.pathInput.value = "";
      return;
    }
    // Recarrega quando muda de sessão (ou reconectou: id novo)
    if (this.loadedFor !== s.id) this.go(this.path);
  }

  private setNote(t: string, err = false) {
    this.note.textContent = t;
    this.note.className = "sftp-note" + (err ? " err" : "");
  }

  reload() {
    return this.go(this.path);
  }

  async go(path: string) {
    const s = this.session;
    if (!s || s.status !== "connected" || this.loading) return;
    this.loading = true;
    this.el.classList.add("loading");
    try {
      const r = await invoke<{ path: string; entries: Entry[] }>("sftp_list", { sessionId: s.id, path: path || null });
      if (this.session !== s) return;
      this.cwd.set(s.uid, r.path);
      this.loadedFor = s.id;
      this.entries = r.entries;
      this.selected.clear();
      this.pathInput.value = r.path;
      const nd = r.entries.filter((e) => e.isDir).length;
      this.setNote(`${nd} ${nd === 1 ? "pasta" : "pastas"}, ${r.entries.length - nd} ${r.entries.length - nd === 1 ? "arquivo" : "arquivos"}`);
      this.render();
    } catch (e) {
      this.setNote(String(e), true);
      if (!this.loadedFor) this.list.replaceChildren();
      this.pathInput.value = this.path;
    } finally {
      this.loading = false;
      this.el.classList.remove("loading");
    }
  }

  private render() {
    const showHidden = this.el.classList.contains("show-hidden");
    this.list.replaceChildren();
    if (this.path !== "/") {
      const up = this.row({ name: "..", path: parentOf(this.path), isDir: true, isLink: false, size: 0, mtime: 0, perm: "" }, true);
      this.list.append(up);
    }
    for (const e of this.entries) {
      if (!showHidden && e.name.startsWith(".")) continue;
      this.list.append(this.row(e));
    }
    const hidden = this.entries.filter((e) => e.name.startsWith(".")).length;
    if (hidden) {
      const t = document.createElement("button");
      t.className = "link sftp-hidden-toggle";
      t.textContent = showHidden ? "Ocultar arquivos ocultos" : `Mostrar ${hidden} ${hidden === 1 ? "oculto" : "ocultos"}`;
      t.onclick = () => {
        this.el.classList.toggle("show-hidden");
        this.render();
      };
      this.list.append(t);
    }
  }

  private row(e: Entry, isUp = false) {
    const r = document.createElement("div");
    r.className = "sftp-row" + (e.isDir ? " dir" : "") + (this.selected.has(e.path) ? " sel" : "");
    r.dataset.path = e.path;
    r.draggable = false;
    r.innerHTML = `${icon(isUp ? "up" : e.isDir ? "folder" : e.isLink ? "link" : "file", 14)}<span class="sn"></span><span class="ss"></span><span class="sd"></span>`;
    r.querySelector(".sn")!.textContent = e.name;
    r.querySelector(".ss")!.textContent = e.isDir ? "" : fmtSize(e.size);
    r.querySelector(".sd")!.textContent = fmtDate(e.mtime);
    if (!isUp) r.title = `${e.name}\n${e.perm}${e.isDir ? "" : `  ·  ${e.size.toLocaleString("pt-BR")} bytes`}${e.isLink ? "  ·  link" : ""}`;
    r.onclick = (ev) => {
      if (isUp) return;
      this.select(e.path, ev);
    };
    r.ondblclick = () => (e.isDir ? this.go(e.path) : this.download([e.path]));
    r.oncontextmenu = (ev) => {
      ev.preventDefault();
      if (isUp) return;
      if (!this.selected.has(e.path)) this.select(e.path);
      const paths = [...this.selected];
      const one = paths.length === 1;
      this.hooks.showMenu(ev, [
        ...(e.isDir && one ? ([["Abrir", () => this.go(e.path)]] as MenuItem[]) : []),
        [one ? "Baixar para Downloads" : `Baixar ${paths.length} itens para Downloads`, () => this.download(paths)],
        ["Baixar para…", () => this.download(paths, true)],
        null,
        ...(one ? ([["Renomear…", () => this.rename(e)]] as MenuItem[]) : []),
        ["Copiar caminho", () => writeText(paths.join("\n")).catch(() => {})],
        ...(e.isDir && one ? ([["Ir para esta pasta no terminal", () => this.cdHere(e.path)]] as MenuItem[]) : []),
        null,
        [one ? "Apagar…" : `Apagar ${paths.length} itens…`, () => this.remove(paths)],
      ]);
    };
    return r;
  }

  private select(path: string, ev?: MouseEvent) {
    const multi = ev && (ev.ctrlKey || ev.metaKey);
    if (ev?.shiftKey && this.lastClicked) {
      const vis = [...this.list.querySelectorAll<HTMLElement>(".sftp-row")].map((r) => r.dataset.path!);
      const a = vis.indexOf(this.lastClicked);
      const b = vis.indexOf(path);
      if (a >= 0 && b >= 0) {
        if (!multi) this.selected.clear();
        for (const p of vis.slice(Math.min(a, b), Math.max(a, b) + 1)) if (this.entries.some((e) => e.path === p)) this.selected.add(p);
      }
    } else if (multi) {
      if (this.selected.has(path)) this.selected.delete(path);
      else this.selected.add(path);
      this.lastClicked = path;
    } else {
      this.selected = new Set([path]);
      this.lastClicked = path;
    }
    for (const r of this.list.querySelectorAll<HTMLElement>(".sftp-row")) r.classList.toggle("sel", this.selected.has(r.dataset.path!));
  }

  private onKey(e: KeyboardEvent) {
    const rows = [...this.list.querySelectorAll<HTMLElement>(".sftp-row")];
    const i = rows.findIndex((r) => r.dataset.path === this.lastClicked);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))];
      if (n) {
        this.select(n.dataset.path!);
        n.scrollIntoView({ block: "nearest" });
      }
    } else if (e.key === "Enter" && i >= 0) {
      rows[i].dispatchEvent(new MouseEvent("dblclick"));
    } else if (e.key === "Backspace") {
      this.go(parentOf(this.path));
    } else if ((e.key === "Delete" || (e.key === "Backspace" && e.metaKey)) && this.selected.size) {
      this.remove([...this.selected]);
    } else if (e.key === "F2" && this.selected.size === 1) {
      const en = this.entries.find((x) => this.selected.has(x.path));
      if (en) this.rename(en);
    }
  }

  private async mkdir() {
    const n = await promptText("Nova pasta", "", "Criar");
    if (!n || !this.session) return;
    try {
      await invoke("sftp_mkdir", { sessionId: this.session.id, path: joinPath(this.path, n) });
      await this.reload();
    } catch (e) {
      this.setNote(String(e), true);
    }
  }

  private async rename(e: Entry) {
    const n = await promptText("Renomear", e.name, "Renomear");
    if (!n || n === e.name || !this.session) return;
    try {
      await invoke("sftp_rename", { sessionId: this.session.id, from: e.path, to: joinPath(parentOf(e.path), n) });
      await this.reload();
    } catch (err) {
      this.setNote(String(err), true);
    }
  }

  private async remove(paths: string[]) {
    if (!this.session) return;
    const names = paths.map((p) => p.split("/").pop());
    const dirs = this.entries.filter((e) => paths.includes(e.path) && e.isDir).length;
    const msg =
      paths.length === 1
        ? `Apagar "${names[0]}"${dirs ? " e tudo dentro dela" : ""}? Não dá para desfazer.`
        : `Apagar ${paths.length} itens${dirs ? " (pastas com todo o conteúdo)" : ""}? Não dá para desfazer.`;
    if (!(await ask(msg, { title: "Apagar no servidor", kind: "warning", okLabel: "Apagar", cancelLabel: "Cancelar" }))) return;
    for (const p of paths) {
      try {
        await invoke("sftp_remove", { sessionId: this.session.id, path: p });
      } catch (e) {
        this.setNote(`${p.split("/").pop()}: ${e}`, true);
        break;
      }
    }
    await this.reload();
  }

  private cdHere(path: string) {
    if (!this.session) return;
    this.session.send(new TextEncoder().encode(`cd ${shq(path)}\r`));
    this.session.focus();
  }

  private async pickUpload(dir = false) {
    const p = await openFile({ multiple: !dir, directory: dir, title: dir ? "Enviar pasta" : "Enviar arquivos" });
    if (!p) return;
    this.upload(Array.isArray(p) ? p : [p], this.path);
  }

  upload(locals: string[], dest: string) {
    const s = this.session;
    if (!s || s.status !== "connected" || !locals.length) return;
    const name = locals.length === 1 ? locals[0].split(/[\\/]/).pop()! : `${locals.length} itens`;
    this.transfer("up", name, dest, (ch, id) => invoke("sftp_upload", { sessionId: s.id, transferId: id, locals, dest, onProgress: ch }), () => {
      if (this.session === s && this.path === dest) this.reload();
    });
  }

  private async download(remotes: string[], choose = false) {
    const s = this.session;
    if (!s) return;
    let dest: string | null = await invoke<string | null>("downloads_dir");
    if (choose || !dest) {
      const p = await openFile({ directory: true, multiple: false, title: "Baixar para a pasta…", defaultPath: dest ?? undefined });
      if (typeof p !== "string") return;
      dest = p;
    }
    const d = dest;
    const name = remotes.length === 1 ? remotes[0].split("/").pop()! : `${remotes.length} itens`;
    this.transfer("down", name, d, (ch, id) => invoke("sftp_download", { sessionId: s.id, transferId: id, remotes, dest: d, onProgress: ch }));
  }

  private transfer(dir: "up" | "down", name: string, where: string, start: (ch: Channel<Progress>, id: string) => Promise<unknown>, onDone?: () => void) {
    const id = `t${++tid}`;
    const row = document.createElement("div");
    row.className = "xfer";
    row.innerHTML = `<div class="xfer-top">${icon(dir === "up" ? "upload" : "import", 13)}<span class="xn"></span><span class="xp">0%</span><button class="row-btn" title="Cancelar">${icon("x", 12)}</button></div><div class="bar"><i></i></div><div class="xd"></div>`;
    row.querySelector(".xn")!.textContent = name;
    const xd = row.querySelector<HTMLElement>(".xd")!;
    xd.textContent = dir === "up" ? `→ ${where}` : `→ ${where}`;
    const pct = row.querySelector<HTMLElement>(".xp")!;
    const bar = row.querySelector<HTMLElement>(".bar i")!;
    const btn = row.querySelector<HTMLButtonElement>("button")!;
    let finished = false;
    const end = () => {
      finished = true;
      btn.title = "Remover da lista";
    };
    btn.onclick = () => (finished ? row.remove() : invoke("sftp_cancel", { transferId: id }));
    this.xfers.append(row);
    const t0 = Date.now();
    const ch = new Channel<Progress>();
    ch.onmessage = (m) => {
      if (m.type === "progress") {
        const p = m.total ? Math.floor((m.done / m.total) * 100) : 0;
        bar.style.width = `${p}%`;
        const secs = (Date.now() - t0) / 1000;
        pct.textContent = `${p}%`;
        xd.textContent = `${m.file} · ${fmtSize(m.done)} de ${fmtSize(m.total)}${secs > 1 ? ` · ${fmtSize(m.done / secs)}/s` : ""}`;
      } else if (m.type === "done") {
        end();
        bar.style.width = "100%";
        row.classList.add("ok");
        pct.textContent = "✓";
        xd.textContent = `${m.files} ${m.files === 1 ? "arquivo" : "arquivos"} ${dir === "up" ? "enviado" : "baixado"}${m.files === 1 ? "" : "s"} para ${where}`;
        if (dir === "down") {
          xd.classList.add("clickable");
          xd.title = "Copiar caminho";
          xd.onclick = () => writeText(where).catch(() => {});
        }
        onDone?.();
        setTimeout(() => row.remove(), 8000);
      } else {
        end();
        row.classList.add("err");
        pct.textContent = "";
        xd.textContent = m.message;
      }
    };
    start(ch, id).catch((e) => {
      end();
      row.classList.add("err");
      xd.textContent = String(e);
    });
  }

  // Arrastar arquivos do sistema para o painel (o Tauri entrega os caminhos)
  private setupDrop() {
    const overlay = this.el.querySelector<HTMLElement>(".sftp-drop")!;
    const label = overlay.querySelector("span")!;
    const hit = (pos: { x: number; y: number }) => {
      const x = pos.x / window.devicePixelRatio;
      const y = pos.y / window.devicePixelRatio;
      const r = this.el.getBoundingClientRect();
      if (this.el.hidden || x < r.left || x > r.right || y < r.top || y > r.bottom) return null;
      const under = document.elementFromPoint(x, y)?.closest<HTMLElement>(".sftp-row.dir");
      const p = under?.dataset.path;
      return p && under.querySelector(".sn")?.textContent !== ".." ? p : this.path;
    };
    getCurrentWebview()
      .onDragDropEvent((ev) => {
        const p = ev.payload;
        if (p.type === "leave") {
          overlay.classList.remove("on");
          return;
        }
        const target = hit(p.position);
        if (p.type === "over" || p.type === "enter") {
          const ok = !!target && this.session?.status === "connected";
          overlay.classList.toggle("on", ok);
          if (ok) label.textContent = `Enviar para ${target}`;
          for (const r of this.list.querySelectorAll<HTMLElement>(".sftp-row.dir")) r.classList.toggle("drop", r.dataset.path === target && target !== this.path);
        } else if (p.type === "drop") {
          overlay.classList.remove("on");
          for (const r of this.list.querySelectorAll(".drop")) r.classList.remove("drop");
          if (target && this.session?.status === "connected") this.upload(p.paths, target);
        }
      })
      .catch(() => {});
  }
}
