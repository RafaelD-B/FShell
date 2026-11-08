import { open as openFile, message } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { api, type AwsProfile, type Connection, type Ec2Instance } from "./api";
import { icon } from "./icons";

const REGIONS = [
  "us-east-1", "us-east-2", "us-west-1", "us-west-2", "sa-east-1", "ca-central-1",
  "eu-west-1", "eu-west-2", "eu-west-3", "eu-central-1", "eu-north-1",
  "ap-south-1", "ap-southeast-1", "ap-southeast-2", "ap-northeast-1", "ap-northeast-2",
];

type Via = "private" | "public" | "ssm";

function load<T>(k: string, d: T): T {
  try {
    const v = localStorage.getItem(k);
    return v ? (JSON.parse(v) as T) : d;
  } catch {
    return d;
  }
}
function save(k: string, v: unknown) {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* sem storage */
  }
}

/** Pasta de um caminho, com o separador dele (funciona com \ e /) */
function dirOf(p: string): { dir: string; sep: string } | null {
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i > 0 ? { dir: p.slice(0, i), sep: p[i] } : null;
}

/** Importa instâncias EC2 usando o AWS CLI. Devolve quantas conexões foram criadas. */
export async function importEc2(existing: Connection[]): Promise<number> {
  const profiles: AwsProfile[] = await api.awsProfiles().catch(() => []);
  const prefs = load("ec2Import", { profile: "", region: "", via: "private" as Via, user: "ec2-user", groupBy: "" });

  const dlg = document.createElement("dialog");
  dlg.className = "import-dialog ec2-dialog";
  dlg.innerHTML = `
    <h3>Importar instâncias EC2</h3>
    <p class="import-summary">Usa o AWS CLI e os perfis já configurados nesta máquina (inclusive SSO).</p>
    <div class="row">
      <label class="grow">Perfil <select name="profile"></select></label>
      <label class="grow">Região <input name="region" list="region-list" placeholder="us-east-1" spellcheck="false" /></label>
      <datalist id="region-list">${REGIONS.map((r) => `<option value="${r}"></option>`).join("")}</datalist>
      <label><button type="button" class="primary" data-act="fetch">${icon("refresh", 14)} Buscar</button></label>
    </div>
    <div class="ec2-results" hidden>
      <div class="row">
        <label class="grow">Conectar por
          <select name="via">
            <option value="private">IP privado (VPN / Direct Connect)</option>
            <option value="public">IP público</option>
            <option value="ssm">SSM Session Manager (sem IP nem porta aberta)</option>
          </select>
        </label>
        <label>Usuário <input name="user" class="ec2-user" spellcheck="false" /></label>
        <label>Agrupar por <select name="groupBy"></select></label>
      </div>
      <label>Chave (.pem / .ppk)
        <div class="row">
          <input name="defkey" class="grow" placeholder="Vazio = perguntar senha ao conectar" />
          <button type="button" data-act="browse">Procurar…</button>
        </div>
        <span class="ec2-keyhint">Se existir um arquivo com o nome do par de chaves da instância na mesma pasta (ex.: <code>meu-par.pem</code>), ele é usado.</span>
      </label>
      <div class="import-toolbar">
        <div class="filter">${icon("search", 13)}<input name="filter" placeholder="Filtrar por nome, tag, IP ou ID" spellcheck="false" /></div>
        <span class="grow"></span>
        <button type="button" class="link" data-act="all">Marcar todas</button>
        <button type="button" class="link" data-act="none">Desmarcar todas</button>
      </div>
      <div class="import-list"></div>
    </div>
    <div class="ec2-status"></div>
    <div class="actions">
      <span class="grow"></span>
      <button type="button" data-act="cancel">Cancelar</button>
      <button type="button" class="primary" data-act="ok" disabled>Importar</button>
    </div>`;

  const q = <T extends HTMLElement>(sel: string) => dlg.querySelector(sel) as T;
  const profSel = q<HTMLSelectElement>('[name="profile"]');
  const region = q<HTMLInputElement>('[name="region"]');
  const via = q<HTMLSelectElement>('[name="via"]');
  const user = q<HTMLInputElement>('[name="user"]');
  const groupBy = q<HTMLSelectElement>('[name="groupBy"]');
  const defkey = q<HTMLInputElement>('[name="defkey"]');
  const filter = q<HTMLInputElement>('[name="filter"]');
  const list = q<HTMLDivElement>(".import-list");
  const status = q<HTMLDivElement>(".ec2-status");
  const results = q<HTMLDivElement>(".ec2-results");
  const okBtn = q<HTMLButtonElement>('[data-act="ok"]');
  const fetchBtn = q<HTMLButtonElement>('[data-act="fetch"]');

  if (!profiles.length) profSel.append(new Option("default", "default"));
  for (const p of profiles) profSel.append(new Option(p.region ? `${p.name}  (${p.region})` : p.name, p.name));
  profSel.value = profiles.some((p) => p.name === prefs.profile) ? prefs.profile : profSel.options[0].value;
  const regionOf = (name: string) => profiles.find((p) => p.name === name)?.region ?? "";
  region.value = prefs.region || regionOf(profSel.value);
  profSel.onchange = () => (region.value = regionOf(profSel.value) || region.value);
  via.value = prefs.via;
  user.value = prefs.user || "ec2-user";
  defkey.value = load<string>("lastKeyPath", "");

  let items: Ec2Instance[] = [];
  let fetched = { profile: "", region: "" };
  const checked = new Set<string>();
  let keyFor = new Map<string, string>();

  const isDup = (i: Ec2Instance) =>
    existing.some((c) => c.instanceId === i.id || (!!i.privateIp && c.host === i.privateIp) || (!!i.publicIp && c.host === i.publicIp));
  const usable = (i: Ec2Instance) => !/windows/i.test(i.platform);
  const groupOf = (i: Ec2Instance) => {
    const base = `AWS / ${fetched.profile === "default" ? fetched.region : `${fetched.profile} / ${fetched.region}`}`;
    const tag = groupBy.value ? i.tags[groupBy.value] : "";
    return groupBy.value ? `${base} / ${tag || "(sem " + groupBy.value + ")"}` : base;
  };
  const hostOf = (i: Ec2Instance): string | null =>
    via.value === "public" ? i.publicIp : via.value === "private" ? i.privateIp : i.privateIp || i.id;
  const matches = (i: Ec2Instance) => {
    const terms = filter.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const hay = `${i.name} ${i.id} ${i.privateIp ?? ""} ${i.publicIp ?? ""} ${Object.entries(i.tags).map(([k, v]) => `${k}=${v} ${v}`).join(" ")}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  };
  const selectable = (i: Ec2Instance) => usable(i) && !!hostOf(i);

  const update = () => {
    const n = items.filter((i) => checked.has(i.id) && selectable(i)).length;
    okBtn.textContent = n === 1 ? "Importar 1 instância" : `Importar ${n} instâncias`;
    okBtn.disabled = n === 0;
  };

  const renderList = () => {
    list.replaceChildren();
    const shown = items.filter(matches).sort((a, b) => groupOf(a).localeCompare(groupOf(b)) || a.name.localeCompare(b.name));
    if (!shown.length) list.innerHTML = `<div class="hint">Nenhuma instância${filter.value ? " com esse filtro" : ""}.</div>`;
    let last: string | null = null;
    for (const i of shown) {
      const g = groupOf(i);
      if (g !== last) {
        last = g;
        list.append(Object.assign(document.createElement("div"), { className: "import-group", textContent: g }));
      }
      const row = document.createElement("label");
      const dup = isDup(i);
      const ok = selectable(i);
      row.className = "import-row" + (dup || !ok ? " dup" : "");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.disabled = !ok;
      cb.checked = ok && checked.has(i.id);
      cb.onchange = () => {
        if (cb.checked) checked.add(i.id);
        else checked.delete(i.id);
        update();
      };
      const st = document.createElement("i");
      st.className = `ec2-state st-${i.state}`;
      st.title = i.state;
      const name = Object.assign(document.createElement("span"), { className: "import-name", textContent: i.name });
      const host = Object.assign(document.createElement("span"), {
        className: "import-host",
        textContent: `${hostOf(i) ?? "sem IP " + (via.value === "public" ? "público" : "privado")}  ·  ${i.id}`,
      });
      row.append(cb, st, name, host);
      const k = keyFor.get(i.id);
      if (k && usable(i)) {
        const ki = Object.assign(document.createElement("span"), { className: "import-key", innerHTML: icon("key", 11) });
        ki.title = `Chave: ${k}`;
        row.append(ki);
      }
      const tag = !usable(i) ? "Windows" : dup ? "já existe" : i.state !== "running" ? i.state : "";
      if (tag) row.append(Object.assign(document.createElement("span"), { className: "import-dup", textContent: tag }));
      list.append(row);
    }
    update();
  };

  /** Para cada instância, procura <pasta da chave>/<KeyName>.pem|.ppk */
  const resolveKeys = async () => {
    keyFor = new Map();
    const base = defkey.value.trim();
    const d = base ? dirOf(base) : null;
    const names = [...new Set(items.map((i) => i.keyName).filter((x): x is string => !!x))];
    const found = new Map<string, string>();
    if (d && names.length) {
      const cands = names.flatMap((n) => [`${d.dir}${d.sep}${n}.pem`, `${d.dir}${d.sep}${n}.ppk`, `${d.dir}${d.sep}${n}`]);
      const ex = await api.filesExist(cands).catch(() => cands.map(() => false));
      names.forEach((n, j) => {
        const hit = [0, 1, 2].map((o) => j * 3 + o).find((ix) => ex[ix]);
        if (hit !== undefined) found.set(n, cands[hit]);
      });
    }
    for (const i of items) {
      const k = (i.keyName && found.get(i.keyName)) || base;
      if (k) keyFor.set(i.id, k);
    }
  };

  const doFetch = async () => {
    const p = profSel.value;
    const r = region.value.trim();
    status.className = "ec2-status";
    status.textContent = "Buscando instâncias…";
    fetchBtn.disabled = true;
    try {
      items = await api.ec2List(p, r);
      fetched = { profile: p, region: r || regionOf(p) || "região padrão" };
      save("ec2Import", { ...prefs, profile: p, region: r });
      checked.clear();
      for (const i of items) if (!isDup(i) && usable(i) && i.state === "running") checked.add(i.id);
      // Tags presentes, para agrupar
      const keys = new Map<string, number>();
      for (const i of items) for (const k of Object.keys(i.tags)) if (k !== "Name" && !k.startsWith("aws:")) keys.set(k, (keys.get(k) ?? 0) + 1);
      groupBy.replaceChildren(new Option("Só perfil / região", ""));
      for (const k of [...keys.keys()].sort()) groupBy.append(new Option(`Tag ${k}`, k));
      groupBy.value = keys.has(prefs.groupBy) ? prefs.groupBy : "";
      await resolveKeys();
      results.hidden = false;
      status.textContent = `${items.length} ${items.length === 1 ? "instância encontrada" : "instâncias encontradas"} em ${fetched.region}.`;
      renderList();
      filter.focus();
    } catch (e) {
      status.className = "ec2-status err";
      status.textContent = String(e);
    } finally {
      fetchBtn.disabled = false;
    }
  };

  via.onchange = renderList;
  groupBy.onchange = renderList;
  filter.oninput = renderList;
  defkey.onchange = async () => {
    await resolveKeys();
    renderList();
  };
  region.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      doFetch();
    }
  };

  document.body.append(dlg);
  dlg.showModal();
  fetchBtn.focus();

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
      else if (act === "fetch") doFetch();
      else if (act === "all" || act === "none") {
        for (const i of items.filter(matches)) {
          if (act === "all" && selectable(i) && !isDup(i)) checked.add(i.id);
          if (act === "none") checked.delete(i.id);
        }
        renderList();
      } else if (act === "browse") {
        const p = await openFile({ multiple: false, directory: false, title: "Chave da AWS" });
        if (typeof p === "string") {
          defkey.value = p;
          await resolveKeys();
          renderList();
        }
      } else if (act === "ok") {
        const ssm = via.value === "ssm";
        const conns: Connection[] = items
          .filter((i) => checked.has(i.id) && selectable(i))
          .map((i) => {
            const keyPath = keyFor.get(i.id) || null;
            const prod = /prod/i.test(`${i.name} ${Object.values(i.tags).join(" ")}`);
            return {
              id: "",
              name: i.name,
              group: groupOf(i),
              host: hostOf(i)!,
              port: 22,
              user: user.value.trim() || "ec2-user",
              auth: keyPath ? "key" : "password",
              keyPath,
              color: prod ? "#f85149" : null,
              instanceId: i.id,
              awsProfile: fetched.profile,
              awsRegion: region.value.trim() || null,
              viaSsm: ssm,
            } satisfies Connection;
          });
        save("ec2Import", { profile: fetched.profile, region: region.value.trim(), via: via.value, user: user.value.trim(), groupBy: groupBy.value });
        okBtn.disabled = true;
        try {
          finish(await invoke<number>("import_connections", { conns }));
        } catch (err) {
          okBtn.disabled = false;
          await message(`Erro ao importar: ${err}`, { title: "Importar", kind: "error" });
        }
      }
    });
  });
}
