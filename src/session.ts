import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { SearchAddon } from "@xterm/addon-search";
import { icon } from "./icons";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { api, type Connection, type Forward, type SessionEvent } from "./api";

export type SessionStatus = "connecting" | "authenticating" | "connected" | "reconnecting" | "closed" | "error";

/** Espera entre tentativas de reconexão automática (segundos) */
const RETRY_DELAYS = [2, 5, 10, 20, 30, 30, 60, 60];

export const IS_MAC = navigator.userAgent.includes("Mac");

const THEME = {
  background: "#0d1117",
  foreground: "#e6edf3",
  cursor: "#58a6ff",
  selectionBackground: "#264f78",
  black: "#484f58",
  red: "#ff7b72",
  green: "#3fb950",
  yellow: "#d29922",
  blue: "#58a6ff",
  magenta: "#bc8cff",
  cyan: "#39c5cf",
  white: "#b1bac4",
  brightBlack: "#6e7681",
  brightRed: "#ffa198",
  brightGreen: "#56d364",
  brightYellow: "#e3b341",
  brightBlue: "#79c0ff",
  brightMagenta: "#d2a8ff",
  brightCyan: "#56d4dd",
  brightWhite: "#ffffff",
};

const encoder = new TextEncoder();
let seq = 0;

export interface SessionHooks {
  onChange(s: Session): void;
  /** Pede senha/passphrase ao usuário; null = cancelou */
  askSecret(s: Session, kind: "password" | "passphrase", retry: boolean): Promise<string | null>;
  /** Abre um link clicado no terminal (no navegador do sistema, depois de confirmar) */
  openLink(uri: string): void;
  /** Pede ao usuário para conferir o fingerprint de um servidor novo; true = confiar */
  confirmHostKey(s: Session, k: { host: string; port: number; algorithm: string; fingerprint: string; mismatch: boolean }): Promise<boolean>;
  /** Atalhos do app: devolve true se o evento foi consumido */
  onAppKey(e: KeyboardEvent): boolean;
  /** Digitação do usuário (permite broadcast para outras sessões) */
  onInput(s: Session, bytes: Uint8Array): void;
  /** O terminal recebeu foco (clique num painel do split) */
  onFocus(s: Session): void;
}

export class Session {
  static fontSize = 14;
  /** Reconectar sozinho quando a conexão cair (preferência global) */
  static autoReconnect = true;
  /** Gravar toda sessão nova em arquivo (preferência global) */
  static logAll = false;

  readonly uid = `s${Date.now().toString(36)}-${++seq}`;
  /** id da tentativa de conexão atual (muda a cada reconexão) */
  id = "";
  private attempt = 0;
  readonly el: HTMLDivElement;
  /** Cabeçalho do painel, visível só no modo split */
  readonly head: HTMLDivElement;
  readonly term: Terminal;
  status: SessionStatus = "connecting";
  message = "";
  /** Teve saída nova enquanto a aba não estava visível */
  unread = false;
  title: string;
  /** Momento em que a sessão ficou "conectado" (para a barra de status) */
  connectedAt = 0;
  /** Gravação em arquivo: desejada e caminho do arquivo atual */
  logging = Session.logAll;
  logPath: string | null = null;
  /** Estado dos túneis desta sessão, por id do túnel */
  tunnels = new Map<string, { active: boolean; error: string | null }>();
  /** Túneis abertos à mão (para reabrir depois de uma reconexão) */
  private manualTunnels = new Set<string>();
  /** Reconexão automática em andamento */
  private retryN = 0;
  private retryTimer = 0;
  private retryAt = 0;
  private everConnected = false;

  private fit = new FitAddon();
  private search = new SearchAddon();
  private searchBar: HTMLDivElement | null = null;
  private banner: HTMLDivElement;
  private resizeTimer = 0;
  private visible = false;
  private secret: string | null = null;
  /** Fingerprints que o usuário conferiu e aceitou (enviados na próxima tentativa) */
  private trusted: string[] = [];

  constructor(
    public conn: Connection,
    private hooks: SessionHooks,
    host: HTMLElement,
  ) {
    this.title = conn.name;
    this.el = document.createElement("div");
    this.el.className = "pane";
    const termEl = document.createElement("div");
    termEl.className = "term";
    this.banner = document.createElement("div");
    this.banner.className = "banner";
    this.banner.hidden = true;
    this.head = document.createElement("div");
    this.head.className = "pane-head";
    this.el.append(this.head, termEl, this.banner);
    host.append(this.el);

    this.term = new Terminal({
      fontFamily: '"Cascadia Mono", Consolas, "SF Mono", Menlo, "DejaVu Sans Mono", monospace',
      fontSize: Session.fontSize,
      lineHeight: 1.1,
      cursorBlink: true,
      scrollback: 10000,
      allowProposedApi: true,
      macOptionIsMeta: true,
      rightClickSelectsWord: false,
      theme: THEME,
    });
    this.term.loadAddon(this.fit);
    this.term.loadAddon(new WebLinksAddon((e, uri) => {
      e.preventDefault();
      this.hooks.openLink(uri);
    }));
    this.term.loadAddon(this.search);
    this.term.open(termEl);

    this.term.onData((d) => this.hooks.onInput(this, encoder.encode(d)));
    this.term.onBinary((d) => {
      const bytes = new Uint8Array(d.length);
      for (let i = 0; i < d.length; i++) bytes[i] = d.charCodeAt(i) & 0xff;
      this.hooks.onInput(this, bytes);
    });
    this.term.textarea?.addEventListener("focus", () => this.hooks.onFocus(this));
    this.term.onTitleChange((t) => {
      this.title = t || this.conn.name;
      this.hooks.onChange(this);
    });
    // Estilo PuTTY/mRemoteNG: selecionar copia, botão direito cola
    this.term.onSelectionChange(() => {
      const sel = this.term.getSelection();
      if (sel) writeText(sel).catch(() => {});
    });
    termEl.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      this.paste();
    });
    this.term.attachCustomKeyEventHandler((e) => this.handleKey(e));

    new ResizeObserver(() => this.scheduleFit()).observe(this.el);
    this.connect();
  }

  private handleKey(e: KeyboardEvent): boolean {
    if (e.type !== "keydown") return true;
    if (this.hooks.onAppKey(e)) return false;
    const mod = IS_MAC ? e.metaKey : e.ctrlKey && e.shiftKey;
    if (mod && e.code === "KeyC") {
      const sel = this.term.getSelection();
      if (sel) writeText(sel).catch(() => {});
      e.preventDefault();
      return false;
    }
    if (mod && e.code === "KeyV") {
      this.paste();
      e.preventDefault();
      return false;
    }
    // Reconectar com Enter numa sessão fechada
    if (e.key === "Enter" && (this.status === "closed" || this.status === "error")) {
      this.reconnect();
      return false;
    }
    return true;
  }

  async paste() {
    try {
      const text = await readText();
      if (text) this.term.paste(text);
    } catch {
      /* clipboard vazio ou sem texto */
    }
  }

  /** Envia bytes para o servidor (ignorado se não estiver conectado) */
  send(bytes: Uint8Array) {
    if (this.status !== "connected") return;
    api.write(this.id, bytes).catch(() => {});
  }

  private connect() {
    const attempt = ++this.attempt;
    this.tunnels.clear();
    this.id = `${this.uid}-${attempt}`;
    const live = () => attempt === this.attempt;
    this.setStatus("connecting", "");
    this.showBanner(null);
    this.fitNow();
    api
      .connect(
        this.id,
        this.conn.id,
        this.secret,
        this.trusted,
        this.term.cols,
        this.term.rows,
        this.logging,
        (data) => {
          if (!live()) return;
          this.term.write(data);
          if (!this.visible && !this.unread) {
            this.unread = true;
            this.hooks.onChange(this);
          }
        },
        (ev) => live() && this.onEvent(ev),
      )
      .catch((e) => {
        if (live()) this.onEvent({ type: "error", message: String(e), code: null });
      });
  }

  private async onEvent(ev: SessionEvent) {
    switch (ev.type) {
      case "status":
        if (ev.status === "connected") {
          this.connectedAt = Date.now();
          this.everConnected = true;
          if (this.retryN) this.term.writeln("\x1b[32m[fshell] reconectado\x1b[0m");
          // Túneis automáticos o backend abre; os manuais reabrimos aqui
          for (const f of this.conn.forwards ?? []) if (!f.auto && this.manualTunnels.has(f.id)) api.tunnel(this.id, f, true).catch(() => {});
          this.retryN = 0;
        }
        this.setStatus(ev.status, "");
        if (ev.status === "connected") {
          this.showBanner(null);
          this.fitNow(true);
          if (this.visible) this.term.focus();
        }
        break;
      case "info":
        this.term.writeln(`${this.term.buffer.active.cursorX > 0 ? "\r\n" : ""}\x1b[2m[fshell] ${ev.message}\x1b[0m`);
        break;
      case "needSecret": {
        // Invalida a tentativa atual: o "closed" que vem em seguida não deve aparecer
        this.attempt++;
        const retry = this.secret !== null;
        this.secret = null;
        const s = await this.hooks.askSecret(this, ev.kind, retry);
        if (s === null) {
          this.setStatus("closed", "Cancelado");
          this.showBanner("Conexão cancelada.", false);
        } else {
          this.secret = s;
          this.connect();
        }
        break;
      }
      case "hostKey": {
        this.attempt++;
        const ok = await this.hooks.confirmHostKey(this, ev);
        if (ok) {
          this.trusted.push(ev.fingerprint);
          this.connect();
        } else {
          this.setStatus("closed", "Chave do servidor não confiada");
          this.term.writeln(`\r\n\x1b[33m● Conexão cancelada: chave do servidor não confiada (${ev.fingerprint}).\x1b[0m`);
          this.showBanner("Conexão cancelada: a chave do servidor não foi confiada.", false);
        }
        break;
      }
      case "tunnel":
        this.tunnels.set(ev.id, { active: ev.active, error: ev.error });
        if (ev.error) this.term.writeln(`\r\n\x1b[31m[fshell] ${ev.error}\x1b[0m`);
        this.hooks.onChange(this);
        break;
      case "log":
        this.logPath = ev.path;
        this.hooks.onChange(this);
        break;
      case "error":
        // Durante a reconexão automática, servidor fora do ar = tenta de novo depois
        if (this.retryN && (ev.code === "CONNECT" || ev.code === "TIMEOUT" || ev.code === null)) {
          this.scheduleRetry(ev.message);
          break;
        }
        this.setStatus("error", ev.message);
        this.term.writeln(`\r\n\x1b[31m✖ ${ev.message}\x1b[0m`);
        this.showBanner(ev.message, ev.code === "HOST_KEY_CHANGED");
        break;
      case "closed":
        if (this.status === "reconnecting") break;
        if (ev.dropped && Session.autoReconnect && this.everConnected) {
          this.term.writeln(`\r\n\x1b[33m● ${ev.reason}.\x1b[0m`);
          this.scheduleRetry(ev.reason);
          break;
        }
        if (this.status !== "error") {
          this.setStatus("closed", ev.reason);
          this.term.writeln(`\r\n\x1b[33m● ${ev.reason}. Enter para reconectar.\x1b[0m`);
          this.showBanner(ev.reason, false);
        }
        break;
    }
  }

  private showBanner(text: string | null, hostKeyChanged = false) {
    if (text === null) {
      this.banner.hidden = true;
      return;
    }
    this.banner.hidden = false;
    this.banner.replaceChildren();
    const msg = document.createElement("span");
    msg.textContent = text;
    const again = document.createElement("button");
    again.textContent = "Reconectar";
    again.className = "primary";
    again.onclick = () => this.reconnect();
    this.banner.append(msg);
    if (hostKeyChanged) {
      const forget = document.createElement("button");
      forget.textContent = "Confiar na nova chave e reconectar";
      forget.className = "danger";
      forget.onclick = async () => {
        // Pelo SSM a chave fica guardada pelo ID da instância
        const host = this.conn.viaSsm && this.conn.instanceId ? this.conn.instanceId : this.conn.host;
        await api.forgetHostKey(host, this.conn.port);
        this.reconnect();
      };
      this.banner.append(forget);
    }
    this.banner.append(again);
  }

  private scheduleRetry(why: string) {
    const delay = RETRY_DELAYS[this.retryN];
    if (delay === undefined) {
      this.retryN = 0;
      this.setStatus("error", `${why} (desisti após ${RETRY_DELAYS.length} tentativas)`);
      this.showBanner(`${why}. Não consegui reconectar.`, false);
      return;
    }
    this.retryN++;
    this.retryAt = Date.now() + delay * 1000;
    this.setStatus("reconnecting", why);
    this.showRetryBanner(why);
    clearTimeout(this.retryTimer);
    this.retryTimer = window.setTimeout(() => this.connect(), delay * 1000);
  }

  private showRetryBanner(why: string) {
    const tick = () => {
      if (this.status !== "reconnecting") return;
      const secs = Math.max(0, Math.ceil((this.retryAt - Date.now()) / 1000));
      msg.textContent = `${why}. Reconectando em ${secs} s (tentativa ${this.retryN} de ${RETRY_DELAYS.length})…`;
      if (secs > 0) setTimeout(tick, 500);
    };
    this.banner.hidden = false;
    this.banner.replaceChildren();
    const msg = document.createElement("span");
    const now = document.createElement("button");
    now.textContent = "Reconectar agora";
    now.className = "primary";
    now.onclick = () => {
      clearTimeout(this.retryTimer);
      this.connect();
    };
    const cancel = document.createElement("button");
    cancel.textContent = "Cancelar";
    cancel.onclick = () => this.cancelRetry();
    this.banner.append(msg, cancel, now);
    tick();
  }

  cancelRetry() {
    clearTimeout(this.retryTimer);
    this.retryN = 0;
    this.setStatus("closed", "Reconexão cancelada");
    this.showBanner("Reconexão cancelada.", false);
  }

  setTunnel(f: Forward, on: boolean) {
    if (on) this.manualTunnels.add(f.id);
    else this.manualTunnels.delete(f.id);
    if (this.status === "connected") api.tunnel(this.id, f, on).catch(() => {});
  }

  activeTunnels(): number {
    let n = 0;
    for (const t of this.tunnels.values()) if (t.active) n++;
    return n;
  }

  setLogging(on: boolean) {
    this.logging = on;
    if (this.status === "connected") api.setLog(this.id, on).catch(() => {});
    else this.hooks.onChange(this);
  }

  reconnect() {
    clearTimeout(this.retryTimer);
    this.retryN = 0;
    if (this.status === "connected" || this.status === "connecting" || this.status === "authenticating") {
      api.close(this.id).catch(() => {});
    }
    this.term.writeln("\r\n\x1b[2m[fshell] reconectando…\x1b[0m");
    this.connect();
  }

  private setStatus(s: SessionStatus, message: string) {
    this.status = s;
    this.message = message;
    this.hooks.onChange(this);
  }

  setVisible(v: boolean, focus = true) {
    this.visible = v;
    this.el.classList.toggle("active", v);
    if (v) {
      this.unread = false;
      requestAnimationFrame(() => {
        this.fitNow(true);
        if (focus) this.term.focus();
      });
    }
  }

  private scheduleFit() {
    clearTimeout(this.resizeTimer);
    this.resizeTimer = window.setTimeout(() => this.fitNow(true), 40);
  }

  private fitNow(notify = false) {
    if (!this.el.offsetWidth || !this.el.offsetHeight) return;
    const { cols, rows } = this.term;
    try {
      this.fit.fit();
    } catch {
      return;
    }
    const changed = cols !== this.term.cols || rows !== this.term.rows;
    if (changed) this.hooks.onChange(this);
    if (this.status === "connected" && (changed || notify)) {
      api.resize(this.id, this.term.cols, this.term.rows).catch(() => {});
    }
  }

  /** Barra de busca no scrollback do terminal (⌘F / Ctrl+Shift+F) */
  openSearch() {
    if (this.searchBar) {
      this.searchBar.querySelector("input")!.select();
      this.searchBar.querySelector("input")!.focus();
      return;
    }
    const bar = document.createElement("div");
    bar.className = "find-bar";
    bar.innerHTML = `${icon("search", 14)}<input placeholder="Buscar no terminal" spellcheck="false" />
      <span class="find-count"></span>
      <button class="row-btn" data-a="case" title="Diferenciar maiúsculas">Aa</button>
      <button class="row-btn" data-a="prev" title="Anterior (Shift+Enter)">${icon("chevup", 14)}</button>
      <button class="row-btn" data-a="next" title="Próximo (Enter)">${icon("chevdown", 14)}</button>
      <button class="row-btn" data-a="close" title="Fechar (Esc)">${icon("x", 14)}</button>`;
    const input = bar.querySelector("input")!;
    const count = bar.querySelector(".find-count") as HTMLSpanElement;
    let caseSensitive = false;
    const opts = () => ({
      caseSensitive,
      decorations: {
        matchBackground: "#d2992255",
        matchOverviewRuler: "#d29922",
        activeMatchBackground: "#d29922",
        activeMatchColorOverviewRuler: "#ffffff",
      },
    });
    const find = (back = false) => {
      if (!input.value) {
        this.search.clearDecorations();
        count.textContent = "";
        return;
      }
      const ok = back ? this.search.findPrevious(input.value, opts()) : this.search.findNext(input.value, opts());
      if (!ok) count.textContent = "nada";
    };
    this.search.onDidChangeResults(({ resultIndex, resultCount }) => {
      count.textContent = resultCount ? `${resultIndex + 1}/${resultCount}` : input.value ? "nada" : "";
    });
    input.oninput = () => find();
    input.onkeydown = (e) => {
      if (e.key === "Enter") find(e.shiftKey);
      else if (e.key === "Escape") this.closeSearch();
      else return;
      e.preventDefault();
    };
    bar.onclick = (e) => {
      const a = (e.target as HTMLElement).closest<HTMLElement>("[data-a]")?.dataset.a;
      if (a === "next") find();
      if (a === "prev") find(true);
      if (a === "close") this.closeSearch();
      if (a === "case") {
        caseSensitive = !caseSensitive;
        (e.target as HTMLElement).closest("button")!.classList.toggle("on", caseSensitive);
        find();
      }
    };
    this.el.append(bar);
    this.searchBar = bar;
    const sel = this.term.getSelection();
    if (sel && !sel.includes("\n")) input.value = sel;
    input.focus();
    input.select();
    if (input.value) find();
  }

  closeSearch() {
    this.search.clearDecorations();
    this.searchBar?.remove();
    this.searchBar = null;
    this.term.focus();
  }

  setFontSize(size: number) {
    this.term.options.fontSize = size;
    this.fitNow(true);
  }

  focus() {
    this.term.focus();
  }

  dispose() {
    clearTimeout(this.retryTimer);
    api.close(this.id).catch(() => {});
    this.term.dispose();
    this.el.remove();
  }
}
