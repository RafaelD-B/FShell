import { invoke } from "@tauri-apps/api/core";
import { dataDir, join } from "@tauri-apps/api/path";
import { open as openFile, message } from "@tauri-apps/plugin-dialog";
import type { Connection } from "./api";
import { icon } from "./icons";

/** Uma conexão SSH encontrada no confCons.xml */
export interface Found {
  name: string;
  group: string;
  host: string;
  port: number;
  user: string;
  puttySession: string;
}

export interface ParseResult {
  items: Found[];
  skipped: number;
  encrypted: boolean;
}

interface Ctx {
  path: string[];
  user: string;
  port: number;
  putty: string;
}

const isTrue = (v: string | null) => (v ?? "").toLowerCase() === "true";

/** Lê o XML de conexões do mRemoteNG: pastas viram grupos, só SSH1/SSH2 entra. */
export function parseConfCons(xml: string): ParseResult {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.querySelector("parsererror")) throw new Error("O arquivo não é um XML válido.");
  const root = doc.documentElement;
  if (!/connections$/i.test(root.nodeName)) throw new Error("Não parece um confCons.xml do mRemoteNG.");
  if (isTrue(root.getAttribute("FullFileEncryption"))) return { items: [], skipped: 0, encrypted: true };

  const items: Found[] = [];
  let skipped = 0;

  const walk = (parent: Element, ctx: Ctx) => {
    for (const node of Array.from(parent.children)) {
      if (node.nodeName !== "Node") continue;
      const a = (k: string) => node.getAttribute(k) ?? "";
      const inherit = (k: string) => isTrue(node.getAttribute(`Inherit${k}`));
      const user = inherit("Username") ? ctx.user : a("Username") || ctx.user;
      const port = inherit("Port") ? ctx.port : Number(a("Port")) || ctx.port;
      const putty = inherit("PuttySession") ? ctx.putty : a("PuttySession") || ctx.putty;

      if (a("Type") === "Container") {
        walk(node, { path: [...ctx.path, a("Name")], user, port: ctx.port, putty });
        continue;
      }
      const proto = a("Protocol").toUpperCase();
      if (!proto.startsWith("SSH") || !a("Hostname").trim()) {
        skipped++;
        continue;
      }
      items.push({
        name: a("Name") || a("Hostname"),
        group: ctx.path.join(" / "),
        host: a("Hostname").trim(),
        port: port || 22,
        user: user.trim(),
        puttySession: putty === "Default Settings" ? "" : putty,
      });
    }
  };
  walk(root, { path: [], user: "", port: 22, putty: "" });
  return { items, skipped, encrypted: false };
}

const sameTarget = (a: { host: string; port: number; user: string }, b: { host: string; port: number; user: string }) =>
  a.host.toLowerCase() === b.host.toLowerCase() && a.port === b.port && a.user === b.user;

const DEFAULT_USER = "ec2-user";

/**
 * Fluxo completo: escolhe o arquivo, mostra a prévia e importa.
 * Devolve quantas conexões foram importadas (0 se cancelou).
 */
export async function importMRemoteNG(existing: Connection[]): Promise<number> {
  let defaultPath: string | undefined;
  try {
    defaultPath = await join(await dataDir(), "mRemoteNG", "confCons.xml");
  } catch {
    /* sem caminho padrão */
  }
  const path = await openFile({
    title: "Escolha o confCons.xml do mRemoteNG",
    multiple: false,
    directory: false,
    defaultPath,
    filters: [{ name: "Conexões do mRemoteNG", extensions: ["xml"] }],
  });
  if (typeof path !== "string") return 0;

  let result: ParseResult;
  try {
    result = parseConfCons(await invoke<string>("read_text_file", { path }));
  } catch (e) {
    await message(`Não foi possível ler o arquivo: ${e instanceof Error ? e.message : e}`, { title: "Importar", kind: "error" });
    return 0;
  }
  if (result.encrypted) {
    await message(
      "Este arquivo está todo criptografado. No mRemoteNG, vá em Ferramentas > Opções > Segurança, desmarque \"Criptografar arquivo de conexões completo\", salve e tente de novo (as senhas continuam protegidas).",
      { title: "Importar", kind: "warning" },
    );
    return 0;
  }
  if (!result.items.length) {
    await message(`Nenhuma conexão SSH encontrada${result.skipped ? ` (${result.skipped} de outros protocolos ignoradas)` : ""}.`, {
      title: "Importar",
      kind: "info",
    });
    return 0;
  }

  // Chaves .ppk das sessões PuTTY (só no Windows; no Mac volta vazio)
  const sessions = [...new Set(result.items.map((i) => i.puttySession).filter(Boolean))];
  const puttyKeys = sessions.length
    ? await invoke<Record<string, string>>("putty_session_keys", { sessions }).catch(() => ({}) as Record<string, string>)
    : {};

  return showPreview(result, puttyKeys, existing);
}

function showPreview(result: ParseResult, puttyKeys: Record<string, string>, existing: Connection[]): Promise<number> {
  const dlg = document.createElement("dialog");
  dlg.className = "import-dialog";
  const groups = new Set(result.items.map((i) => i.group).filter(Boolean));
  const dupes = result.items.map((i) => existing.some((c) => sameTarget(c, { ...i, user: i.user || DEFAULT_USER })));
  const nDupes = dupes.filter(Boolean).length;

  dlg.innerHTML = `
    <h3>Importar do mRemoteNG</h3>
    <p class="import-summary"></p>
    <label>Chave padrão (.pem / .ppk) para as conexões sem chave
      <div class="row">
        <input name="defkey" class="grow" placeholder="Vazio = perguntar senha ao conectar" />
        <button type="button" data-act="browse">Procurar…</button>
      </div>
    </label>
    <label class="check"><input type="checkbox" name="skipdup" ${nDupes ? "checked" : "disabled"} /> Pular as que já existem${nDupes ? ` (${nDupes})` : ""}</label>
    <div class="import-toolbar">
      <button type="button" class="link" data-act="all">Marcar todas</button>
      <button type="button" class="link" data-act="none">Desmarcar todas</button>
    </div>
    <div class="import-list"></div>
    <div class="actions">
      <span class="grow"></span>
      <button type="button" data-act="cancel">Cancelar</button>
      <button type="button" class="primary" data-act="ok"></button>
    </div>`;
  dlg.querySelector(".import-summary")!.textContent =
    `${result.items.length} conexões SSH em ${groups.size} ${groups.size === 1 ? "pasta" : "pastas"}` +
    (result.skipped ? `; ${result.skipped} de outros protocolos (RDP, VNC…) foram ignoradas.` : ".") +
    " Senhas não são importadas.";

  const list = dlg.querySelector(".import-list") as HTMLDivElement;
  const boxes: HTMLInputElement[] = [];
  let lastGroup: string | null = null;
  result.items.forEach((it, i) => {
    if (it.group !== lastGroup) {
      lastGroup = it.group;
      const g = document.createElement("div");
      g.className = "import-group";
      g.textContent = it.group || "Sem grupo";
      list.append(g);
    }
    const row = document.createElement("label");
    row.className = "import-row" + (dupes[i] ? " dup" : "");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = !dupes[i];
    boxes.push(cb);
    const name = document.createElement("span");
    name.className = "import-name";
    name.textContent = it.name;
    const host = document.createElement("span");
    host.className = "import-host";
    host.textContent = `${it.user || DEFAULT_USER}@${it.host}${it.port !== 22 ? `:${it.port}` : ""}`;
    row.append(cb, name, host);
    const key = puttyKeys[it.puttySession];
    if (key) {
      const k = document.createElement("span");
      k.className = "import-key";
      k.innerHTML = icon("key", 11);
      k.title = `Chave da sessão PuTTY "${it.puttySession}": ${key}`;
      row.append(k);
    }
    if (dupes[i]) {
      const d = document.createElement("span");
      d.className = "import-dup";
      d.textContent = "já existe";
      row.append(d);
    }
    list.append(row);
  });

  const defkey = dlg.querySelector<HTMLInputElement>('[name="defkey"]')!;
  const skipdup = dlg.querySelector<HTMLInputElement>('[name="skipdup"]')!;
  const okBtn = dlg.querySelector<HTMLButtonElement>('[data-act="ok"]')!;
  const count = () => boxes.filter((b, i) => b.checked && !(skipdup.checked && dupes[i])).length;
  const update = () => {
    const n = count();
    okBtn.textContent = n === 1 ? "Importar 1 conexão" : `Importar ${n} conexões`;
    okBtn.disabled = n === 0;
  };
  try {
    defkey.value = localStorage.getItem("lastKeyPath") ? JSON.parse(localStorage.getItem("lastKeyPath")!) : "";
  } catch {
    /* sem storage */
  }
  list.addEventListener("change", update);
  skipdup.addEventListener("change", () => {
    boxes.forEach((b, i) => dupes[i] && (b.checked = !skipdup.checked));
    update();
  });
  update();
  document.body.append(dlg);
  dlg.showModal();

  return new Promise((resolve) => {
    const finish = (n: number) => {
      dlg.close();
      dlg.remove();
      resolve(n);
    };
    dlg.addEventListener("cancel", () => finish(0));
    dlg.addEventListener("click", async (e) => {
      const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
      if (!act) return;
      if (act === "cancel") finish(0);
      else if (act === "all" || act === "none") {
        boxes.forEach((b) => (b.checked = act === "all"));
        update();
      } else if (act === "browse") {
        const p = await openFile({ multiple: false, directory: false, title: "Chave padrão" });
        if (typeof p === "string") defkey.value = p;
      } else if (act === "ok") {
        const fallbackKey = defkey.value.trim();
        const conns: Connection[] = [];
        result.items.forEach((it, i) => {
          if (!boxes[i].checked || (skipdup.checked && dupes[i])) return;
          const keyPath = puttyKeys[it.puttySession] || fallbackKey || null;
          conns.push({
            id: "",
            name: it.name,
            group: it.group,
            host: it.host,
            port: it.port,
            user: it.user || DEFAULT_USER,
            auth: keyPath ? "key" : "password",
            keyPath,
            color: /prod/i.test(`${it.group} ${it.name}`) ? "#f85149" : null,
          });
        });
        okBtn.disabled = true;
        try {
          const n = await invoke<number>("import_connections", { conns });
          finish(n);
        } catch (err) {
          okBtn.disabled = false;
          await message(`Erro ao importar: ${err}`, { title: "Importar", kind: "error" });
        }
      }
    });
  });
}
