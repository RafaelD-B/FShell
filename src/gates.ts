import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openFile } from "@tauri-apps/plugin-dialog";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import type { Connection } from "./api";
import { icon } from "./icons";

export type Policy = "readonly" | "approve" | "free";

export interface Gate {
  id: string;
  name: string;
  description: string;
  connId: string;
  user?: string | null;
  keyPath?: string | null;
  policy: Policy;
  runbookOnly: boolean;
  allow: string[];
  timeoutSecs: number;
  enabled: boolean;
}

interface GatesFile {
  enabled: boolean;
  gates: Gate[];
}

interface AuditEntry {
  ts: string;
  gate: string;
  command: string;
  decision: string;
  reason?: string | null;
  exitCode?: number | null;
  ms?: number | null;
  client?: string | null;
}

interface ApprovalRequest {
  id: string;
  gate: string;
  target: string;
  command: string;
  reason?: string | null;
  client?: string | null;
  prod: boolean;
}

export let gatesFile: GatesFile = { enabled: true, gates: [] };

export async function loadGates() {
  const v = await invoke<GatesFile | null>("load_data", { name: "gates" }).catch(() => null);
  gatesFile = v && Array.isArray(v.gates) ? { enabled: v.enabled !== false, gates: v.gates } : { enabled: true, gates: [] };
}

async function persist() {
  await invoke("save_data", { name: "gates", value: gatesFile });
}

const POLICY: Record<Policy, { label: string; hint: string }> = {
  readonly: { label: "Só leitura", hint: "Só comandos de leitura (ls, cat, tail, grep, df, ps, systemctl status, docker logs…). O resto é bloqueado." },
  approve: { label: "Pedir aprovação", hint: "Leitura roda direto. Qualquer outro comando abre um popup aqui no FShell para você aprovar ou negar (2 min)." },
  free: { label: "Livre", hint: "Qualquer comando roda sem perguntar. Em conexões de produção vira \"Pedir aprovação\"." },
};

const isProd = (c?: Connection) => !!c && ((c.color ?? "").toLowerCase() === "#f85149" || /prod/i.test(`${c.name} ${c.group}`));

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", html = "") => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html) e.innerHTML = html;
  return e;
};
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

// ---------------------------------------------------------------------------
// Lista na barra lateral
// ---------------------------------------------------------------------------

export function renderGates(box: HTMLElement, conns: Connection[], filter: string) {
  box.replaceChildren();
  const master = el("div", "gates-master" + (gatesFile.enabled ? " on" : ""));
  const sw = el("button", "switch" + (gatesFile.enabled ? " on" : ""));
  sw.title = gatesFile.enabled ? "Pausar todos os Gates" : "Reativar os Gates";
  sw.onclick = async () => {
    gatesFile.enabled = !gatesFile.enabled;
    await persist();
    renderGates(box, conns, filter);
  };
  master.append(sw, el("span", "", gatesFile.enabled ? "Agentes de IA podem usar os Gates" : "<b>Gates pausados</b>: nenhum agente acessa nada"));
  box.append(master);

  const actions = el("div", "gates-actions");
  const mk = (ic: string, label: string, fn: () => void) => {
    const b = el("button", "", `${icon(ic, 13)} ${label}`);
    b.onclick = fn;
    return b;
  };
  actions.append(
    mk("plug", "Conectar agente", () => agentSetup()),
    mk("clock", "Atividade", () => showActivity()),
  );
  box.append(actions);

  if (!gatesFile.gates.length) {
    box.append(
      el(
        "div",
        "hint gates-hint",
        "Um Gate libera um servidor para agentes de IA (Claude Code, Claude Desktop, Cursor…) via MCP, com regras: só leitura, pedir sua aprovação ou livre. O agente nunca vê suas conexões nem suas chaves.",
      ),
    );
  }
  const q = filter.trim().toLowerCase();
  for (const g of gatesFile.gates) {
    const c = conns.find((x) => x.id === g.connId);
    if (q && !`${g.name} ${g.description} ${c?.name ?? ""}`.toLowerCase().includes(q)) continue;
    const row = el("div", "gate" + (g.enabled && gatesFile.enabled ? "" : " off"));
    row.tabIndex = 0;
    const text = el("div", "conn-text");
    const n = el("div", "conn-name");
    n.textContent = g.name;
    const sub = el("div", "gate-sub");
    sub.textContent = c ? `${c.name} · ${g.runbookOnly ? "só runbooks" : POLICY[g.policy === "free" && isProd(c) ? "approve" : g.policy].label}` : "conexão excluída";
    text.append(n, sub);
    const right = el("div", "conn-right");
    if (isProd(c)) right.append(el("span", "prod-badge", "prod"));
    const eb = el("button", "row-btn", icon("edit", 14));
    eb.title = "Editar Gate";
    eb.onclick = (e) => {
      e.stopPropagation();
      editGate(g, conns).then((ch) => ch && renderGates(box, conns, filter));
    };
    right.append(eb);
    row.append(el("span", "gate-ico", icon("agent", 15)), text, right);
    row.onclick = () => editGate(g, conns).then((ch) => ch && renderGates(box, conns, filter));
    box.append(row);
  }
  const add = el("button", "add-row", `${icon("plus", 14)} Novo Gate`);
  add.onclick = () => editGate(null, conns).then((ch) => ch && renderGates(box, conns, filter));
  box.append(add);
}

// ---------------------------------------------------------------------------
// Editar Gate
// ---------------------------------------------------------------------------

function editGate(g: Gate | null, conns: Connection[]): Promise<boolean> {
  const dlg = el("dialog", "gate-dialog");
  dlg.innerHTML = `
    <form method="dialog">
      <h3>${g ? "Editar Gate" : "Novo Gate"}</h3>
      <div class="row">
        <label class="grow">Nome para o agente <input name="name" required placeholder="api-prod" spellcheck="false" pattern="[A-Za-z0-9._\\-]+" title="Letras, números, ponto, hífen e sublinhado" /></label>
        <label class="grow">Servidor (conexão salva) <select name="connId" required></select></label>
      </div>
      <label>Descrição (o agente vê) <input name="description" placeholder="API de pagamentos em produção; logs em /var/log/api" /></label>
      <div class="row">
        <label class="grow">Usuário próprio do Gate <input name="user" placeholder="o da conexão" spellcheck="false" /></label>
        <label class="grow">Chave própria do Gate
          <div class="row"><input name="keyPath" class="grow" placeholder="a da conexão" spellcheck="false" /><button type="button" data-a="browse">…</button></div>
        </label>
      </div>
      <p class="gate-note">Dica: crie no servidor um usuário só para agentes (ex.: <code>ai-readonly</code>) e use uma chave sem passphrase só para ele. Chaves com passphrase e senha não funcionam aqui; o agente SSH (ssh-agent/Pageant) funciona.</p>
      <div class="policy">
        ${(["readonly", "approve", "free"] as Policy[])
          .map(
            (p) => `<label class="pol"><input type="radio" name="policy" value="${p}" /><span><b>${POLICY[p].label}</b><small>${POLICY[p].hint}</small></span></label>`,
          )
          .join("")}
      </div>
      <p class="gate-warn" hidden>Esta conexão é de produção: "Livre" vale como "Pedir aprovação".</p>
      <label class="check"><input type="checkbox" name="runbookOnly" /> Só runbooks: o agente só pode rodar snippets marcados "agentes podem usar"</label>
      <label>Também liberar sem aprovação (um por linha; precisa ser o comando exato, ou termine com " *" para aceitar argumentos)
        <textarea name="allow" rows="3" spellcheck="false" placeholder="systemctl restart nginx&#10;journalctl -u api *"></textarea>
      </label>
      <div class="row">
        <label class="grow">Testar um comando <input name="test" placeholder="ex.: tail -n 50 /var/log/syslog" spellcheck="false" /></label>
        <label class="port" style="width:120px">Timeout (s) <input name="timeoutSecs" type="number" min="5" max="3600" /></label>
      </div>
      <div class="gate-test"></div>
      <label class="check"><input type="checkbox" name="enabled" /> Gate ativo</label>
      <div class="actions">
        <button type="button" class="danger" data-a="delete" ${g ? "" : "hidden"}>Excluir</button>
        <span class="grow"></span>
        <button type="button" data-a="cancel">Cancelar</button>
        <button type="submit" class="primary">Salvar</button>
      </div>
    </form>`;
  const f = dlg.querySelector("form")!;
  const fld = <T extends HTMLElement = HTMLInputElement>(n: string) => f.elements.namedItem(n) as unknown as T;
  const sel = fld<HTMLSelectElement>("connId");
  for (const c of [...conns].sort((a, b) => a.name.localeCompare(b.name))) sel.append(new Option(`${c.name}  (${c.user}@${c.host})`, c.id));
  fld("name").value = g?.name ?? "";
  fld("description").value = g?.description ?? "";
  sel.value = g?.connId ?? "";
  fld("user").value = g?.user ?? "";
  fld("keyPath").value = g?.keyPath ?? "";
  const pol = g?.policy ?? "readonly";
  (f.querySelector(`input[name="policy"][value="${pol}"]`) as HTMLInputElement).checked = true;
  fld("runbookOnly").checked = g?.runbookOnly ?? false;
  fld<HTMLTextAreaElement>("allow").value = (g?.allow ?? []).join("\n");
  fld("timeoutSecs").value = String(g?.timeoutSecs ?? 60);
  fld("enabled").checked = g?.enabled ?? true;

  const warn = dlg.querySelector<HTMLElement>(".gate-warn")!;
  const syncWarn = () => {
    const c = conns.find((x) => x.id === sel.value);
    const p = (f.querySelector('input[name="policy"]:checked') as HTMLInputElement | null)?.value;
    warn.hidden = !(isProd(c) && p === "free");
    if (!fld("name").value && c) fld("name").value = c.name.replace(/[^A-Za-z0-9._-]+/g, "-");
  };
  f.addEventListener("change", syncWarn);
  syncWarn();

  const testOut = dlg.querySelector<HTMLElement>(".gate-test")!;
  const runTest = async () => {
    const cmd = fld("test").value.trim();
    if (!cmd) return (testOut.textContent = "");
    const allow = fld<HTMLTextAreaElement>("allow").value.split("\n").map((s) => s.trim()).filter(Boolean);
    const p = (f.querySelector('input[name="policy"]:checked') as HTMLInputElement).value as Policy;
    const prod = isProd(conns.find((x) => x.id === sel.value));
    try {
      await invoke("gate_check_command", { command: cmd, allow });
      testOut.className = "gate-test ok";
      testOut.textContent = "✓ Roda direto (leitura ou liberado).";
    } catch (why) {
      const eff = p === "free" && prod ? "approve" : p;
      testOut.className = "gate-test " + (eff === "readonly" ? "err" : "warn");
      testOut.textContent = fld("runbookOnly").checked
        ? "✗ Bloqueado: o Gate é só runbooks."
        : eff === "readonly"
          ? `✗ Bloqueado: ${why}.`
          : eff === "approve"
            ? `? Vai pedir sua aprovação (${why}).`
            : "✓ Roda direto (política livre).";
    }
  };
  fld("test").addEventListener("input", runTest);
  f.addEventListener("change", runTest);

  document.body.append(dlg);
  dlg.showModal();
  fld(g ? "description" : "connId").focus();

  return new Promise((resolve) => {
    const done = (v: boolean) => {
      dlg.close();
      dlg.remove();
      resolve(v);
    };
    dlg.addEventListener("cancel", () => done(false));
    f.addEventListener("click", async (e) => {
      const a = (e.target as HTMLElement).closest<HTMLElement>("[data-a]")?.dataset.a;
      if (a === "cancel") done(false);
      if (a === "browse") {
        const p = await openFile({ multiple: false, directory: false, title: "Chave do Gate" });
        if (typeof p === "string") fld("keyPath").value = p;
      }
      if (a === "delete" && g) {
        gatesFile.gates = gatesFile.gates.filter((x) => x.id !== g.id);
        await persist();
        done(true);
      }
    });
    f.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = fld("name").value.trim();
      if (gatesFile.gates.some((x) => x.name.toLowerCase() === name.toLowerCase() && x.id !== g?.id)) {
        testOut.className = "gate-test err";
        testOut.textContent = `Já existe um Gate chamado "${name}".`;
        return;
      }
      const next: Gate = {
        id: g?.id ?? crypto.randomUUID(),
        name,
        description: fld("description").value.trim(),
        connId: sel.value,
        user: fld("user").value.trim() || null,
        keyPath: fld("keyPath").value.trim() || null,
        policy: (f.querySelector('input[name="policy"]:checked') as HTMLInputElement).value as Policy,
        runbookOnly: fld("runbookOnly").checked,
        allow: fld<HTMLTextAreaElement>("allow").value.split("\n").map((s) => s.trim()).filter(Boolean),
        timeoutSecs: Math.max(5, Math.min(3600, Number(fld("timeoutSecs").value) || 60)),
        enabled: fld("enabled").checked,
      };
      const i = gatesFile.gates.findIndex((x) => x.id === next.id);
      if (i >= 0) gatesFile.gates[i] = next;
      else gatesFile.gates.push(next);
      await persist();
      done(true);
    });
  });
}

// ---------------------------------------------------------------------------
// Conectar um agente (config MCP)
// ---------------------------------------------------------------------------

async function agentSetup() {
  const exe = await invoke<string>("mcp_command");
  const json = JSON.stringify({ mcpServers: { fshell: { command: exe, args: ["mcp"] } } }, null, 2);
  const cli = `claude mcp add fshell -- "${exe}" mcp`;
  const dlg = el("dialog", "agent-dialog");
  dlg.innerHTML = `
    <h3>Conectar um agente de IA</h3>
    <p class="import-summary">O agente inicia o FShell em modo MCP (<code>fshell mcp</code>) e só enxerga os Gates. Deixe o FShell aberto para aprovar comandos.</p>
    <label>Claude Code (terminal)</label>
    <div class="codebox"><pre></pre><button type="button" data-c="cli">${icon("copy", 13)}</button></div>
    <label>Claude Desktop, Cursor e outros (JSON de configuração MCP)</label>
    <div class="codebox"><pre></pre><button type="button" data-c="json">${icon("copy", 13)}</button></div>
    <p class="gate-note">No Claude Desktop: Configurações → Desenvolvedor → Editar configuração, e junte o bloco acima em <code>mcpServers</code>.</p>
    <div class="actions"><span class="grow"></span><button type="button" class="primary" data-x>Fechar</button></div>`;
  const pres = dlg.querySelectorAll("pre");
  pres[0].textContent = cli;
  pres[1].textContent = json;
  dlg.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    const c = t.closest<HTMLElement>("[data-c]")?.dataset.c;
    if (c) {
      writeText(c === "cli" ? cli : json).catch(() => {});
      const b = t.closest("button")!;
      b.classList.add("copied");
      setTimeout(() => b.classList.remove("copied"), 900);
    }
    if (t.closest("[data-x]")) dlg.close();
  });
  dlg.addEventListener("close", () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

// ---------------------------------------------------------------------------
// Atividade (auditoria)
// ---------------------------------------------------------------------------

const DECISION_CLASS: Record<string, string> = { permitido: "ok", aprovado: "warn", negado: "err", bloqueado: "err", erro: "err" };

async function showActivity() {
  const dlg = el("dialog", "activity-dialog");
  dlg.innerHTML = `
    <div class="act-head"><h3>Atividade dos agentes</h3><span class="grow"></span><button type="button" class="ghost-btn" data-r title="Atualizar">${icon("refresh", 15)}</button><button type="button" class="ghost-btn" data-x title="Fechar">${icon("x", 15)}</button></div>
    <div class="act-list"></div>`;
  const list = dlg.querySelector<HTMLElement>(".act-list")!;
  const draw = async () => {
    const items = await invoke<AuditEntry[]>("gates_audit", { limit: 300 }).catch(() => []);
    list.replaceChildren();
    if (!items.length) list.append(el("div", "hint", "Nenhum comando ainda."));
    for (const a of items) {
      const r = el("div", "act-row");
      r.innerHTML = `<span class="act-dec ${DECISION_CLASS[a.decision] ?? ""}">${esc(a.decision)}</span><span class="act-ts">${esc(a.ts)}</span><span class="act-gate">${esc(a.gate)}</span><code class="act-cmd"></code><span class="act-meta"></span>`;
      r.querySelector(".act-cmd")!.textContent = a.command;
      const meta = [a.exitCode != null ? `exit ${a.exitCode}` : "", a.ms != null ? `${a.ms} ms` : "", a.client ?? ""].filter(Boolean).join(" · ");
      r.querySelector(".act-meta")!.textContent = meta;
      if (a.reason) r.title = a.reason;
      list.append(r);
    }
  };
  dlg.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    if (t.closest("[data-r]")) draw();
    if (t.closest("[data-x]")) dlg.close();
  });
  const timer = setInterval(draw, 3000);
  dlg.addEventListener("close", () => {
    clearInterval(timer);
    dlg.remove();
  });
  document.body.append(dlg);
  dlg.showModal();
  draw();
}

// ---------------------------------------------------------------------------
// Popup de aprovação
// ---------------------------------------------------------------------------

const open = new Map<string, HTMLDialogElement>();

export function listenApprovals() {
  listen<ApprovalRequest>("gate-approval", (e) => showApproval(e.payload)).catch(() => {});
  listen<string>("gate-approval-expired", (e) => {
    const d = open.get(e.payload);
    if (d) {
      d.close();
    }
  }).catch(() => {});
}

function showApproval(r: ApprovalRequest) {
  const dlg = el("dialog", "approval" + (r.prod ? " prod" : ""));
  dlg.innerHTML = `
    <div class="ap-top">${icon("agent", 18)}<div><h3>Um agente quer rodar um comando</h3><div class="ap-sub"></div></div></div>
    <pre class="ap-cmd"></pre>
    <div class="ap-reason" hidden></div>
    <div class="actions"><span class="ap-timer"></span><span class="grow"></span><button type="button" data-d="0">Negar</button><button type="button" class="primary" data-d="1">Aprovar</button></div>`;
  dlg.querySelector(".ap-sub")!.innerHTML = `Gate <b>${esc(r.gate)}</b> · ${esc(r.target)}${r.prod ? ' · <span class="prod-badge">PRODUÇÃO</span>' : ""}${r.client ? ` · via ${esc(r.client)}` : ""}`;
  dlg.querySelector(".ap-cmd")!.textContent = r.command;
  if (r.reason) {
    const re = dlg.querySelector<HTMLElement>(".ap-reason")!;
    re.hidden = false;
    re.textContent = `Motivo: ${r.reason}`;
  }
  let left = 120;
  const timerEl = dlg.querySelector<HTMLElement>(".ap-timer")!;
  const tick = () => (timerEl.textContent = `Nega sozinho em ${left}s`);
  tick();
  const t = setInterval(() => {
    left--;
    tick();
    if (left <= 0) dlg.close();
  }, 1000);
  let answered = false;
  const answer = (ok: boolean) => {
    if (answered) return;
    answered = true;
    invoke("gate_reply", { id: r.id, approved: ok }).catch(() => {});
    dlg.close();
  };
  dlg.addEventListener("click", (e) => {
    const d = (e.target as HTMLElement).closest<HTMLElement>("[data-d]")?.dataset.d;
    if (d) answer(d === "1");
  });
  // Esc nega
  dlg.addEventListener("cancel", (e) => {
    e.preventDefault();
    answer(false);
  });
  dlg.addEventListener("close", () => {
    clearInterval(t);
    open.delete(r.id);
    dlg.remove();
  });
  open.set(r.id, dlg);
  document.body.append(dlg);
  dlg.showModal();
  // Foco no Negar: Enter por engano não aprova
  dlg.querySelector<HTMLButtonElement>('[data-d="0"]')!.focus();
}
