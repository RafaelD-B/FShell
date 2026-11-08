//! `fshell mcp`: servidor MCP (JSON-RPC 2.0 por stdin/stdout, uma mensagem por linha)
//! que expõe os Gates para agentes de IA (Claude Code, Claude Desktop, Cursor...).

use crate::gates::{self, AppConfig, ApprovalReply, ApprovalRequest, AuditEntry, Gate, GatesFile, IpcInfo, Policy};
use crate::ssh::{self, Handler, SessionEvent};
use crate::store::Connection;
use russh::{client, ChannelMsg};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::time::{Duration, Instant};
use tauri::ipc::Channel;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

const MAX_OUT: usize = 64 * 1024;

struct Conn {
    session: client::Handle<Handler>,
    _jump: Option<client::Handle<Handler>>,
}

struct Server {
    dir: PathBuf,
    conns: HashMap<String, Conn>,
    client: Option<String>,
    /// Configuração atual, pedida ao app a cada chamada de ferramenta
    cfg: AppConfig,
}

fn log(msg: &str) {
    eprintln!("[fshell mcp] {msg}");
}

pub fn run() {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("tokio");
    rt.block_on(async {
        let mut srv = Server { dir: gates::config_dir(), conns: HashMap::new(), client: None, cfg: AppConfig::default() };
        let mut lines = BufReader::new(tokio::io::stdin()).lines();
        let mut out = tokio::io::stdout();
        log(&format!("pronto (config em {})", srv.dir.display()));
        while let Ok(Some(line)) = lines.next_line().await {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let msg: Value = match serde_json::from_str(line) {
                Ok(v) => v,
                Err(e) => {
                    let r = json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":format!("JSON inválido: {e}")}});
                    let _ = out.write_all(format!("{r}\n").as_bytes()).await;
                    let _ = out.flush().await;
                    continue;
                }
            };
            // Lotes (array) não são usados pelos clientes atuais; tratamos um a um
            let msgs = if let Value::Array(a) = msg { a } else { vec![msg] };
            for m in msgs {
                if let Some(reply) = srv.handle(m).await {
                    let _ = out.write_all(format!("{reply}\n").as_bytes()).await;
                    let _ = out.flush().await;
                }
            }
        }
    });
}

fn text_result(text: impl Into<String>, is_error: bool) -> Value {
    json!({ "content": [{ "type": "text", "text": text.into() }], "isError": is_error })
}

fn tools() -> Value {
    json!([
        {
            "name": "list_gates",
            "description": "Lista os Gates (servidores) que o usuário liberou para você no FShell, com a política de cada um. Comece por aqui.",
            "inputSchema": { "type": "object", "properties": {} },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "run_command",
            "description": "Executa um comando shell não interativo num Gate via SSH e devolve a saída e o código de saída. Comandos de leitura rodam direto (um comando por vez: só pipes |, sem ; && $() ou redirecionamento para arquivo); os demais dependem da política do Gate (podem ser bloqueados ou precisar da aprovação do usuário, que pode demorar até 2 minutos). Não use comandos interativos (vim, less, top sem -b).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "gate": { "type": "string", "description": "Nome do Gate (veja list_gates)" },
                    "command": { "type": "string", "description": "Comando a executar, ex.: df -h" },
                    "reason": { "type": "string", "description": "Por que você precisa rodar isso (aparece para o usuário ao pedir aprovação)" }
                },
                "required": ["gate", "command"]
            }
        },
        {
            "name": "list_snippets",
            "description": "Lista os runbooks (snippets) que o usuário liberou para agentes. Eles seguem a política do Gate: os que alteram o servidor são bloqueados em Gates só leitura e pedem aprovação nos demais.",
            "inputSchema": { "type": "object", "properties": {} },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "run_snippet",
            "description": "Executa um runbook (snippet liberado para agentes) num Gate.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "gate": { "type": "string" },
                    "snippet": { "type": "string", "description": "Nome do snippet (veja list_snippets)" }
                },
                "required": ["gate", "snippet"]
            }
        }
    ])
}

impl Server {
    async fn handle(&mut self, m: Value) -> Option<Value> {
        let id = m.get("id").cloned();
        let method = m.get("method").and_then(Value::as_str).unwrap_or("");
        let params = m.get("params").cloned().unwrap_or(Value::Null);
        // Notificações (sem id) não têm resposta
        let id = id?;
        let result: Result<Value, (i64, String)> = match method {
            "initialize" => {
                self.client = params["clientInfo"]["name"].as_str().map(str::to_string);
                let version = params["protocolVersion"].as_str().unwrap_or("2025-06-18");
                Ok(json!({
                    "protocolVersion": version,
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "fshell", "version": env!("CARGO_PKG_VERSION") },
                    "instructions": "Acesso SSH controlado pelo usuário (FShell Gates). Use list_gates para ver os servidores disponíveis e run_command para comandos não interativos. Prefira comandos de leitura; comandos que alteram o servidor podem ser negados ou precisar de aprovação. Explique o motivo no campo reason."
                }))
            }
            "ping" => Ok(json!({})),
            "tools/list" => Ok(json!({ "tools": tools() })),
            "tools/call" => {
                let name = params["name"].as_str().unwrap_or("");
                let args = params.get("arguments").cloned().unwrap_or(json!({}));
                Ok(self.call(name, &args).await)
            }
            "resources/list" => Ok(json!({ "resources": [] })),
            "prompts/list" => Ok(json!({ "prompts": [] })),
            _ => Err((-32601, format!("Método não suportado: {method}"))),
        };
        Some(match result {
            Ok(r) => json!({ "jsonrpc": "2.0", "id": id, "result": r }),
            Err((code, message)) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }),
        })
    }

    fn file(&self) -> Result<GatesFile, String> {
        let f = self.cfg.gates.clone();
        if !f.enabled {
            return Err("Os Gates estão pausados pelo usuário no FShell.".into());
        }
        Ok(f)
    }

    fn find_gate(&self, name: &str) -> Result<Gate, String> {
        let f = self.file()?;
        let names: Vec<_> = f.gates.iter().filter(|g| g.enabled).map(|g| g.name.clone()).collect();
        f.gates
            .into_iter()
            .find(|g| g.enabled && (g.name.eq_ignore_ascii_case(name) || g.id == name))
            .ok_or_else(|| format!("Gate \"{name}\" não existe ou está desativado. Disponíveis: {}", if names.is_empty() { "nenhum".into() } else { names.join(", ") }))
    }

    async fn call(&mut self, name: &str, args: &Value) -> Value {
        let s = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        match fetch_config(&self.dir).await {
            Ok(c) => self.cfg = c,
            Err(e) => return text_result(e, true),
        }
        match name {
            "list_gates" => match self.list_gates() {
                Ok(t) => text_result(t, false),
                Err(e) => text_result(e, true),
            },
            "list_snippets" => text_result(self.list_snippets(), false),
            "run_command" => {
                let (gate, command) = (s("gate"), s("command"));
                if command.trim().is_empty() {
                    return text_result("Informe o comando.", true);
                }
                let reason = Some(s("reason")).filter(|r| !r.trim().is_empty());
                self.run_command(&gate, command.trim(), reason, false).await
            }
            "run_snippet" => {
                let (gate, sn) = (s("gate"), s("snippet"));
                let snippets = agent_snippets(&self.cfg.snippets);
                match snippets.iter().find(|x| x.0.eq_ignore_ascii_case(&sn) || x.2 == sn) {
                    Some((name, cmd, _)) => self.run_command(&gate, cmd.trim(), Some(format!("runbook \"{name}\"")), true).await,
                    None => text_result(format!("Snippet \"{sn}\" não existe ou não está liberado para agentes."), true),
                }
            }
            _ => text_result(format!("Ferramenta desconhecida: {name}"), true),
        }
    }

    fn list_gates(&self) -> Result<String, String> {
        let f = self.file()?;
        let mut out = vec![];
        for g in f.gates.iter().filter(|g| g.enabled) {
            let Some(c) = self.cfg.connections.iter().find(|c| c.id == g.conn_id) else { continue };
            let c = c.clone();
            let p = gates::effective_policy(g, &c);
            let mut line = format!("- {}", g.name);
            if !g.description.trim().is_empty() {
                line += &format!(": {}", g.description.trim());
            }
            line += &format!(
                "\n  política: {}{}{}",
                if g.runbook_only { "só runbooks (use run_snippet)" } else { gates::policy_label(p) },
                if gates::is_prod(&c) { " · PRODUÇÃO" } else { "" },
                format!(" · timeout {} s", g.timeout_secs)
            );
            if !g.allow.is_empty() && !g.runbook_only {
                line += &format!("\n  também liberado: {}", g.allow.join(", "));
            }
            out.push(line);
        }
        Ok(if out.is_empty() {
            "Nenhum Gate liberado. Peça ao usuário para criar um em FShell → Gates.".into()
        } else {
            format!("Gates disponíveis:\n{}", out.join("\n"))
        })
    }

    fn list_snippets(&self) -> String {
        let list = agent_snippets(&self.cfg.snippets);
        if list.is_empty() {
            return "Nenhum snippet liberado para agentes.".into();
        }
        list.iter().map(|(n, c, _)| format!("- {n}: {}", c.lines().next().unwrap_or(""))).collect::<Vec<_>>().join("\n")
    }

    async fn run_command(&mut self, gate_name: &str, command: &str, reason: Option<String>, runbook: bool) -> Value {
        let gate = match self.find_gate(gate_name) {
            Ok(g) => g,
            Err(e) => return text_result(e, true),
        };
        let (conn, jump) = match gates::gate_connection(&gate, &self.cfg.connections) {
            Ok(x) => x,
            Err(e) => return text_result(e, true),
        };
        let policy = gates::effective_policy(&gate, &conn);
        let mut entry = AuditEntry {
            ts: gates::now(),
            gate: gate.name.clone(),
            command: command.to_string(),
            decision: String::new(),
            reason: reason.clone(),
            exit_code: None,
            ms: None,
            client: self.client.clone(),
        };
        let deny = |entry: &mut AuditEntry, decision: &str, msg: String, dir: &PathBuf| {
            entry.decision = decision.into();
            entry.reason = Some(msg.clone());
            gates::audit(dir, entry);
            text_result(msg, true)
        };

        // Política
        // Runbooks seguem a mesma política dos comandos: o arquivo de snippets fica no
        // disco e não pode servir de atalho para rodar qualquer coisa sem aprovação.
        let mut decision = "permitido";
        if !runbook && gate.runbook_only {
            return deny(&mut entry, "bloqueado", format!("O Gate {} só aceita runbooks. Use list_snippets / run_snippet.", gate.name), &self.dir);
        }
        let ro = gates::check_readonly(command, &gate.allow);
        match (policy, ro) {
            (_, Ok(())) | (Policy::Free, _) => {}
            (Policy::Readonly, Err(why)) => {
                let what = if runbook { "este runbook altera o servidor" } else { why.as_str() };
                return deny(
                    &mut entry,
                    "bloqueado",
                    format!("Bloqueado: o Gate {} é só leitura e {what}. Use comandos de leitura ou peça ao usuário para mudar a política.", gate.name),
                    &self.dir,
                );
            }
            (Policy::Approve, Err(why)) => {
                let target = format!("{}@{} ({})", conn.user, conn.host, conn.name);
                match ask_approval(&self.dir, &gate, &target, command, reason.clone(), self.client.clone(), gates::is_prod(&conn)).await {
                    Ok(true) => decision = "aprovado",
                    Ok(false) => {
                        return deny(&mut entry, "negado", format!("O usuário negou o comando ({why})."), &self.dir);
                    }
                    Err(e) => return deny(&mut entry, "negado", format!("Não foi possível pedir aprovação: {e}"), &self.dir),
                }
            }
        }

        // Execução
        let t0 = Instant::now();
        let r = self.exec(&gate, &conn, jump.as_ref(), command).await;
        entry.ms = Some(t0.elapsed().as_millis() as u64);
        match r {
            Ok((code, out)) => {
                entry.decision = decision.into();
                entry.exit_code = code;
                gates::audit(&self.dir, &entry);
                let code_s = code.map(|c| c.to_string()).unwrap_or_else(|| "?".into());
                let body = if out.trim().is_empty() { "(sem saída)".to_string() } else { out };
                text_result(format!("{body}\n[exit code: {code_s}]"), code.is_some_and(|c| c != 0))
            }
            Err(e) => {
                entry.decision = "erro".into();
                entry.reason = Some(e.clone());
                gates::audit(&self.dir, &entry);
                text_result(e, true)
            }
        }
    }

    async fn session_for(&mut self, gate: &Gate, conn: &Connection, jump: Option<&Connection>) -> Result<&mut Conn, String> {
        if !self.conns.contains_key(&gate.id) || self.conns[&gate.id].session.is_closed() {
            let ev: Channel<SessionEvent> = Channel::new(|_| Ok(()));
            let known = self.dir.join("known_hosts");
            let (session, jh) = ssh::connect_auth(conn, jump, None, &known, &[], &ev, false)
                .await
                .map_err(|e| format!("Falha ao conectar no Gate {}: {}", gate.name, e.message))?;
            self.conns.insert(gate.id.clone(), Conn { session, _jump: jh });
        }
        Ok(self.conns.get_mut(&gate.id).unwrap())
    }

    async fn exec(&mut self, gate: &Gate, conn: &Connection, jump: Option<&Connection>, command: &str) -> Result<(Option<u32>, String), String> {
        let timeout = Duration::from_secs(gate.timeout_secs.clamp(5, 3600));
        // Uma nova tentativa se a conexão guardada tiver caído
        for attempt in 0..2 {
            let c = self.session_for(gate, conn, jump).await?;
            let ch = match c.session.channel_open_session().await {
                Ok(ch) => ch,
                Err(e) => {
                    self.conns.remove(&gate.id);
                    if attempt == 0 {
                        continue;
                    }
                    return Err(format!("Falha ao abrir canal: {e}"));
                }
            };
            return run_on_channel(ch, command, timeout).await;
        }
        unreachable!()
    }
}

async fn run_on_channel(mut ch: russh::Channel<client::Msg>, command: &str, timeout: Duration) -> Result<(Option<u32>, String), String> {
    ch.exec(true, command).await.map_err(|e| e.to_string())?;
    let mut out: Vec<u8> = vec![];
    let mut truncated = false;
    let mut code = None;
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let msg = match tokio::time::timeout_at(deadline, ch.wait()).await {
            Err(_) => {
                let _ = ch.close().await;
                let partial = String::from_utf8_lossy(&out).to_string();
                return Err(format!("Tempo esgotado ({} s). Saída parcial:\n{partial}", timeout.as_secs()));
            }
            Ok(m) => m,
        };
        match msg {
            Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                if out.len() < MAX_OUT {
                    let room = MAX_OUT - out.len();
                    out.extend_from_slice(&data[..data.len().min(room)]);
                    if data.len() > room {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
            }
            Some(ChannelMsg::ExitStatus { exit_status }) => code = Some(exit_status),
            Some(ChannelMsg::Eof) => {}
            Some(ChannelMsg::Close) | None => break,
            _ => {}
        }
    }
    let mut s = String::from_utf8_lossy(&out).to_string();
    if truncated {
        s.push_str(&format!("\n[saída cortada em {} KB; filtre com grep/head/tail]", MAX_OUT / 1024));
    }
    Ok((code, s))
}

/// (nome, comando, id) dos snippets com "agent": true
fn agent_snippets(v: &Value) -> Vec<(String, String, String)> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter(|s| s["agent"].as_bool() == Some(true))
        .filter_map(|s| Some((s["name"].as_str()?.to_string(), s["command"].as_str()?.to_string(), s["id"].as_str().unwrap_or("").to_string())))
        .collect()
}

/// Pede a configuração dos Gates ao app aberto (porta e token em gates-ipc.json)
async fn fetch_config(dir: &PathBuf) -> Result<AppConfig, String> {
    const CLOSED: &str = "O FShell precisa estar aberto para os Gates funcionarem.";
    let info: IpcInfo = std::fs::read_to_string(dir.join("gates-ipc.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .ok_or(CLOSED)?;
    let mut sock = tokio::net::TcpStream::connect(("127.0.0.1", info.port)).await.map_err(|_| CLOSED.to_string())?;
    let line = json!({ "token": info.token, "kind": "config" }).to_string() + "\n";
    sock.write_all(line.as_bytes()).await.map_err(|e| e.to_string())?;
    let mut rd = BufReader::new(sock);
    let mut resp = String::new();
    let n = tokio::time::timeout(Duration::from_secs(10), rd.read_line(&mut resp))
        .await
        .map_err(|_| CLOSED.to_string())?
        .map_err(|e| e.to_string())?;
    if n == 0 {
        return Err(CLOSED.into());
    }
    serde_json::from_str(resp.trim()).map_err(|e| format!("resposta inválida do FShell: {e}"))
}

async fn ask_approval(
    dir: &PathBuf,
    gate: &Gate,
    target: &str,
    command: &str,
    reason: Option<String>,
    client: Option<String>,
    prod: bool,
) -> Result<bool, String> {
    let info: IpcInfo = std::fs::read_to_string(dir.join("gates-ipc.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .ok_or("o FShell precisa estar aberto para aprovar comandos")?;
    let mut sock = tokio::net::TcpStream::connect(("127.0.0.1", info.port))
        .await
        .map_err(|_| "o FShell precisa estar aberto para aprovar comandos".to_string())?;
    let req = ApprovalRequest {
        token: info.token,
        id: String::new(),
        gate: gate.name.clone(),
        target: target.to_string(),
        command: command.to_string(),
        reason,
        client,
        prod,
    };
    let line = serde_json::to_string(&req).map_err(|e| e.to_string())? + "\n";
    sock.write_all(line.as_bytes()).await.map_err(|e| e.to_string())?;
    let mut rd = BufReader::new(sock);
    let mut resp = String::new();
    let n = tokio::time::timeout(Duration::from_secs(gates::APPROVAL_TIMEOUT_SECS + 10), rd.read_line(&mut resp))
        .await
        .map_err(|_| "sem resposta do usuário".to_string())?
        .map_err(|e| e.to_string())?;
    if n == 0 {
        return Err("o FShell fechou a conexão".into());
    }
    let r: ApprovalReply = serde_json::from_str(resp.trim()).map_err(|e| e.to_string())?;
    if let Some(note) = r.note.filter(|_| !r.approved) {
        return Err(note);
    }
    Ok(r.approved)
}
