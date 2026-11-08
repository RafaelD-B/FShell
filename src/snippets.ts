import { invoke } from "@tauri-apps/api/core";
import { ask } from "@tauri-apps/plugin-dialog";
import { icon } from "./icons";

/** Comando salvo, que pode ser enviado para uma sessão (ou para todas, com broadcast). */
export interface Snippet {
  id: string;
  name: string;
  command: string;
  /** Enviar com Enter no final (executa). Sem isso o texto só é digitado. */
  run: boolean;
  /** Pode ser usado por agentes de IA nos Gates (modo "só snippets") */
  agent: boolean;
  group?: string;
}

export let snippets: Snippet[] = [];

export async function loadSnippets() {
  const v = await invoke<Snippet[] | null>("load_data", { name: "snippets" }).catch(() => null);
  snippets = Array.isArray(v) ? v : [];
}

async function persist() {
  await invoke("save_data", { name: "snippets", value: snippets });
}

/** Bytes que o terminal receberia se o usuário digitasse o snippet */
export function snippetBytes(s: Snippet): Uint8Array {
  let text = s.command.replace(/\r?\n/g, "\r");
  if (s.run && !text.endsWith("\r")) text += "\r";
  return new TextEncoder().encode(text);
}

export function filterSnippets(q: string): Snippet[] {
  const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const list = [...snippets].sort((a, b) => (a.group || "").localeCompare(b.group || "") || a.name.localeCompare(b.name));
  if (!terms.length) return list;
  return list.filter((s) => {
    const hay = `${s.name} ${s.command} ${s.group ?? ""}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

// ---------------------------------------------------------------------------
// Diálogo de edição
// ---------------------------------------------------------------------------

export function editSnippet(sn: Snippet | null): Promise<boolean> {
  const dlg = document.createElement("dialog");
  dlg.innerHTML = `
    <form method="dialog">
      <h3>${sn?.id ? "Editar snippet" : "Novo snippet"}</h3>
      <label>Nome <input name="name" required placeholder="Espaço em disco" /></label>
      <label>Grupo <input name="group" placeholder="Diagnóstico" /></label>
      <label>Comando
        <textarea name="command" required rows="4" spellcheck="false" placeholder="df -h; free -m; uptime"></textarea>
      </label>
      <label class="check"><input type="checkbox" name="run" /> Executar ao enviar (aperta Enter no final)</label>
      <label class="check"><input type="checkbox" name="agent" /> Agentes de IA podem usar este snippet (Gates)</label>
      <div class="actions">
        <button type="button" data-act="delete" class="danger" ${sn?.id ? "" : "hidden"}>Excluir</button>
        <span class="grow"></span>
        <button type="button" data-act="cancel">Cancelar</button>
        <button type="submit" class="primary">Salvar</button>
      </div>
    </form>`;
  const f = dlg.querySelector("form")!;
  const field = (n: string) => f.elements.namedItem(n) as HTMLInputElement;
  field("name").value = sn?.name ?? "";
  field("group").value = sn?.group ?? "";
  (f.elements.namedItem("command") as HTMLTextAreaElement).value = sn?.command ?? "";
  field("run").checked = sn?.run ?? true;
  field("agent").checked = sn?.agent ?? false;
  document.body.append(dlg);
  dlg.showModal();
  field("name").focus();

  return new Promise((resolve) => {
    const done = (changed: boolean) => {
      dlg.close();
      dlg.remove();
      resolve(changed);
    };
    dlg.addEventListener("cancel", () => done(false));
    f.addEventListener("click", async (e) => {
      const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
      if (act === "cancel") done(false);
      if (act === "delete" && sn?.id) {
        if (!(await ask(`Excluir o snippet "${sn.name}"?`, { title: "FShell", kind: "warning" }))) return;
        snippets = snippets.filter((x) => x.id !== sn.id);
        await persist();
        done(true);
      }
    });
    f.addEventListener("submit", async (e) => {
      e.preventDefault();
      const next: Snippet = {
        id: sn?.id || crypto.randomUUID(),
        name: field("name").value.trim(),
        group: field("group").value.trim(),
        command: (f.elements.namedItem("command") as HTMLTextAreaElement).value.replace(/\s+$/, ""),
        run: field("run").checked,
        agent: field("agent").checked,
      };
      const i = snippets.findIndex((x) => x.id === next.id);
      if (i >= 0) snippets[i] = next;
      else snippets.push(next);
      await persist();
      done(true);
    });
  });
}

// ---------------------------------------------------------------------------
// Paleta (⌘J / Ctrl+Shift+J): busca um snippet e envia
// ---------------------------------------------------------------------------

export function openPalette(onPick: (s: Snippet) => void, target: string) {
  const dlg = document.createElement("dialog");
  dlg.className = "palette";
  dlg.innerHTML = `
    <div class="palette-search">${icon("terminal", 15)}<input placeholder="Buscar snippet…" spellcheck="false" /></div>
    <div class="palette-target"></div>
    <div class="palette-list"></div>
    <div class="palette-foot"><span><kbd>↑</kbd><kbd>↓</kbd> escolher</span><span><kbd>Enter</kbd> enviar</span><span><kbd>Esc</kbd> fechar</span></div>`;
  dlg.querySelector(".palette-target")!.textContent = target;
  const input = dlg.querySelector("input")!;
  const list = dlg.querySelector(".palette-list") as HTMLDivElement;
  let sel = 0;
  let items: Snippet[] = [];
  const render = () => {
    items = filterSnippets(input.value);
    sel = Math.min(sel, Math.max(0, items.length - 1));
    list.replaceChildren();
    if (!items.length) {
      list.innerHTML = `<div class="hint">${snippets.length ? "Nenhum snippet encontrado." : "Nenhum snippet ainda. Crie um na aba Snippets da barra lateral."}</div>`;
      return;
    }
    items.forEach((s, i) => {
      const row = document.createElement("div");
      row.className = "palette-row" + (i === sel ? " sel" : "");
      const n = document.createElement("div");
      n.className = "pr-name";
      n.textContent = s.name;
      const c = document.createElement("div");
      c.className = "pr-cmd";
      c.textContent = s.command.split("\n")[0];
      row.append(n, c);
      if (!s.run) row.append(Object.assign(document.createElement("span"), { className: "pr-tag", textContent: "só digita" }));
      row.onmousemove = () => {
        if (sel !== i) {
          sel = i;
          render();
        }
      };
      row.onclick = () => pick(s);
      list.append(row);
    });
    list.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
  };
  const close = () => {
    dlg.close();
    dlg.remove();
  };
  const pick = (s: Snippet) => {
    close();
    onPick(s);
  };
  input.oninput = () => {
    sel = 0;
    render();
  };
  input.onkeydown = (e) => {
    if (e.key === "ArrowDown") sel = Math.min(sel + 1, items.length - 1);
    else if (e.key === "ArrowUp") sel = Math.max(sel - 1, 0);
    else if (e.key === "Enter" && items[sel]) {
      // Sem isso o keypress do Enter chega no terminal depois que a paleta fecha
      e.preventDefault();
      return pick(items[sel]);
    }
    else return;
    e.preventDefault();
    render();
  };
  dlg.addEventListener("cancel", close);
  dlg.addEventListener("click", (e) => e.target === dlg && close());
  document.body.append(dlg);
  render();
  dlg.showModal();
  input.focus();
}
