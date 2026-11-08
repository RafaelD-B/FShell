mod aws;
mod gates;
mod mcp;
mod import;
mod sessionlog;
mod sftp;
mod ssh;
mod store;

use ssh::{Cmd, ConnectParams, SessionEvent, Sessions};
use std::path::PathBuf;
use std::sync::Arc;
use store::{Connection, Store};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{Manager, State};

struct AppState {
    store: Store,
    sessions: Arc<Sessions>,
    known_hosts: PathBuf,
    config_dir: PathBuf,
    transfers: Arc<sftp::Transfers>,
    /// Pedidos de aprovação dos Gates esperando resposta do usuário
    approvals: Approvals,
    /// Cópia em memória dos arquivos de dados (snippets, settings, gates): é o que o
    /// processo MCP recebe, para que editar os arquivos por fora não mude os Gates.
    data: std::sync::Mutex<std::collections::HashMap<String, serde_json::Value>>,
}

type Approvals = Arc<std::sync::Mutex<std::collections::HashMap<String, tokio::sync::oneshot::Sender<bool>>>>;

/// Modo `fshell mcp`: servidor MCP para agentes de IA (sem janela)
pub fn run_mcp() {
    mcp::run()
}

type CmdResult<T> = Result<T, String>;

#[tauri::command]
fn list_connections(state: State<AppState>) -> Vec<Connection> {
    state.store.list()
}

#[tauri::command]
fn save_connection(state: State<AppState>, conn: Connection) -> CmdResult<Connection> {
    state.store.upsert(conn).map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_connection(state: State<AppState>, id: String) -> CmdResult<()> {
    state.store.delete(&id).map_err(|e| e.to_string())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn ssh_connect(
    state: State<AppState>,
    session_id: String,
    conn_id: String,
    secret: Option<String>,
    trusted: Option<Vec<String>>,
    cols: u32,
    rows: u32,
    log: Option<bool>,
    on_data: Channel<InvokeResponseBody>,
    on_event: Channel<SessionEvent>,
) -> CmdResult<()> {
    let conn = state
        .store
        .get(&conn_id)
        .ok_or_else(|| "Conexão não encontrada".to_string())?;
    let jump = match conn.jump_id.as_deref().filter(|j| !j.is_empty()) {
        None => None,
        Some(jid) if jid == conn.id => return Err("A conexão não pode ser o próprio bastion".into()),
        Some(jid) => Some(state.store.get(jid).ok_or("O bastion desta conexão foi excluído")?),
    };
    ssh::spawn(
        state.sessions.clone(),
        ConnectParams {
            session_id,
            jump,
            conn,
            secret,
            trusted: trusted.unwrap_or_default(),
            cols,
            rows,
            log: log.unwrap_or(false),
            known_hosts: state.known_hosts.clone(),
            on_data,
            on_event,
        },
    );
    Ok(())
}

/// Teclas digitadas. Recebe bytes crus no corpo da requisição (sem JSON).
#[tauri::command]
fn ssh_write(state: State<AppState>, request: tauri::ipc::Request<'_>) -> CmdResult<()> {
    let id = request
        .headers()
        .get("session-id")
        .and_then(|v| v.to_str().ok())
        .ok_or("session-id ausente")?;
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(b) => b.clone(),
        tauri::ipc::InvokeBody::Json(v) => v.as_str().unwrap_or_default().as_bytes().to_vec(),
    };
    state.sessions.send(id, Cmd::Data(bytes));
    Ok(())
}

#[tauri::command]
fn ssh_resize(state: State<AppState>, session_id: String, cols: u32, rows: u32) {
    state.sessions.send(&session_id, Cmd::Resize(cols, rows));
}

/// Chamado quando a interface inicia: sessões que sobraram de um reload ficariam órfãs,
/// segurando portas de túnel abertas.
#[tauri::command]
fn ssh_close_all(state: State<AppState>) {
    state.sessions.close_all();
}

#[tauri::command]
fn ssh_close(state: State<AppState>, session_id: String) {
    state.sessions.send(&session_id, Cmd::Close);
}

/// Arquivos JSON simples do app (snippets, preferências), no diretório de config.
const DATA_FILES: &[&str] = &["snippets", "settings", "gates"];

fn data_path(state: &AppState, name: &str) -> CmdResult<PathBuf> {
    if !DATA_FILES.contains(&name) {
        return Err(format!("arquivo desconhecido: {name}"));
    }
    Ok(state.config_dir.join(format!("{name}.json")))
}

/// Lê do cache em memória; na primeira vez, do disco
fn data_value(state: &AppState, name: &str) -> CmdResult<serde_json::Value> {
    if let Some(v) = state.data.lock().unwrap().get(name) {
        return Ok(v.clone());
    }
    let path = data_path(state, name)?;
    let v = match std::fs::read_to_string(&path) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| e.to_string())?,
        Err(_) => serde_json::Value::Null,
    };
    state.data.lock().unwrap().insert(name.to_string(), v.clone());
    Ok(v)
}

#[tauri::command]
fn load_data(state: State<AppState>, name: String) -> CmdResult<serde_json::Value> {
    data_value(&state, &name)
}

#[tauri::command]
fn save_data(state: State<AppState>, name: String, value: serde_json::Value) -> CmdResult<()> {
    let path = data_path(&state, &name)?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(&value).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    std::fs::rename(tmp, path).map_err(|e| e.to_string())?;
    state.data.lock().unwrap().insert(name, value);
    Ok(())
}

/// Configuração servida ao processo MCP (Gates, snippets e conexões, da memória do app)
fn gates_config(app: &tauri::AppHandle) -> gates::AppConfig {
    let Some(state) = app.try_state::<AppState>() else { return Default::default() };
    let gates = data_value(&state, "gates").ok().and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default();
    gates::AppConfig {
        gates,
        snippets: data_value(&state, "snippets").unwrap_or_default(),
        connections: state.store.list(),
    }
}

#[tauri::command]
fn ssh_set_log(state: State<AppState>, session_id: String, on: bool) {
    state.sessions.send(&session_id, Cmd::SetLog(on));
}

#[tauri::command]
fn ssh_tunnel(state: State<AppState>, session_id: String, forward: store::Forward, on: bool) {
    state.sessions.send(&session_id, Cmd::Tunnel(forward, on));
}

#[tauri::command]
fn open_logs_dir() -> CmdResult<String> {
    let dir = sessionlog::logs_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.display().to_string())
}

#[tauri::command]
fn forget_host_key(state: State<AppState>, host: String, port: u16) -> CmdResult<()> {
    ssh::forget_host(&state.known_hosts, &host, port).map_err(|e| e.to_string())
}

#[tauri::command]
fn import_connections(state: State<AppState>, conns: Vec<Connection>) -> CmdResult<usize> {
    state.store.insert_many(conns).map_err(|e| e.to_string())
}

#[tauri::command]
fn read_text_file(path: String) -> CmdResult<String> {
    import::read_text_file(&path)
}

#[tauri::command]
fn putty_session_keys(sessions: Vec<String>) -> std::collections::HashMap<String, String> {
    import::putty_session_keys(sessions)
}

#[tauri::command]
fn aws_profiles() -> Vec<aws::AwsProfile> {
    aws::profiles()
}

#[tauri::command]
async fn aws_ec2_list(profile: Option<String>, region: Option<String>) -> CmdResult<Vec<aws::Ec2Instance>> {
    aws::list_instances(profile, region).await
}

#[tauri::command]
fn files_exist(paths: Vec<String>) -> Vec<bool> {
    paths.iter().map(|p| std::path::Path::new(p).is_file()).collect()
}

// ---------------------------------------------------------------------------
// SFTP
// ---------------------------------------------------------------------------

async fn sftp_of(state: &State<'_, AppState>, id: &str) -> CmdResult<Arc<russh_sftp::client::SftpSession>> {
    state.sessions.sftp(id).await
}

/// Erros de canal (sessão caiu) invalidam o SFTP guardado
fn sftp_err(state: &State<'_, AppState>, id: &str, e: String) -> String {
    if e.contains("closed") || e.contains("Timeout") || e.contains("timeout") {
        state.sessions.drop_sftp(id);
    }
    e
}

#[derive(serde::Serialize)]
struct Listing {
    path: String,
    entries: Vec<sftp::Entry>,
}

#[tauri::command]
async fn sftp_list(state: State<'_, AppState>, session_id: String, path: Option<String>) -> CmdResult<Listing> {
    let s = sftp_of(&state, &session_id).await?;
    let path = match path.filter(|p| !p.is_empty()) {
        Some(p) => p,
        None => sftp::home(&s).await.map_err(|e| sftp_err(&state, &session_id, e))?,
    };
    let (path, entries) = sftp::list(&s, &path).await.map_err(|e| sftp_err(&state, &session_id, e))?;
    Ok(Listing { path, entries })
}

#[tauri::command]
async fn sftp_mkdir(state: State<'_, AppState>, session_id: String, path: String) -> CmdResult<()> {
    let s = sftp_of(&state, &session_id).await?;
    sftp::mkdir(&s, &path).await
}

#[tauri::command]
async fn sftp_rename(state: State<'_, AppState>, session_id: String, from: String, to: String) -> CmdResult<()> {
    let s = sftp_of(&state, &session_id).await?;
    sftp::rename(&s, &from, &to).await
}

#[tauri::command]
async fn sftp_remove(state: State<'_, AppState>, session_id: String, path: String) -> CmdResult<()> {
    let s = sftp_of(&state, &session_id).await?;
    sftp::remove(&s, &path).await
}

#[tauri::command]
async fn sftp_upload(
    state: State<'_, AppState>,
    session_id: String,
    transfer_id: String,
    locals: Vec<String>,
    dest: String,
    on_progress: Channel<sftp::Progress>,
) -> CmdResult<()> {
    let s = sftp_of(&state, &session_id).await?;
    let t = state.transfers.clone();
    tauri::async_runtime::spawn(async move { sftp::upload(s, &t, &transfer_id, locals, dest, on_progress).await });
    Ok(())
}

#[tauri::command]
async fn sftp_download(
    state: State<'_, AppState>,
    session_id: String,
    transfer_id: String,
    remotes: Vec<String>,
    dest: String,
    on_progress: Channel<sftp::Progress>,
) -> CmdResult<()> {
    let s = sftp_of(&state, &session_id).await?;
    let t = state.transfers.clone();
    tauri::async_runtime::spawn(async move { sftp::download(s, &t, &transfer_id, remotes, dest, on_progress).await });
    Ok(())
}

#[tauri::command]
fn sftp_cancel(state: State<AppState>, transfer_id: String) {
    state.transfers.cancel(&transfer_id);
}

#[tauri::command]
fn downloads_dir() -> Option<String> {
    dirs::download_dir().or_else(dirs::home_dir).map(|p| p.display().to_string())
}

// ---------------------------------------------------------------------------
// Gates
// ---------------------------------------------------------------------------

/// Escuta em 127.0.0.1 (porta aleatória + token em gates-ipc.json) os pedidos de
/// aprovação do processo `fshell mcp` e mostra o popup no app.
/// A janela só pode mostrar o próprio app: qualquer navegação para fora é bloqueada
/// (links do terminal abrem no navegador do sistema, depois de confirmar).
fn nav_guard() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("nav-guard")
        .on_navigation(|_, url| {
            let local = matches!(url.host_str(), Some("localhost" | "tauri.localhost" | "ipc.localhost"));
            match url.scheme() {
                "tauri" | "asset" | "about" | "data" | "blob" => true,
                "http" | "https" => local,
                _ => false,
            }
        })
        .build()
}

fn start_approval_server(app: tauri::AppHandle, dir: PathBuf, approvals: Approvals) {
    use tauri::Emitter;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
    tauri::async_runtime::spawn(async move {
        let listener = match tokio::net::TcpListener::bind(("127.0.0.1", 0)).await {
            Ok(l) => l,
            Err(e) => return eprintln!("gates: não foi possível escutar: {e}"),
        };
        let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
        let token = uuid::Uuid::new_v4().to_string();
        let path = dir.join("gates-ipc.json");
        let _ = std::fs::write(&path, serde_json::to_string(&gates::IpcInfo { port, token: token.clone() }).unwrap_or_default());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        }
        loop {
            let Ok((sock, _)) = listener.accept().await else { continue };
            let (app, approvals, token) = (app.clone(), approvals.clone(), token.clone());
            tauri::async_runtime::spawn(async move {
                let (rd, mut wr) = sock.into_split();
                let mut line = String::new();
                let mut rd = tokio::io::BufReader::new(rd);
                if rd.read_line(&mut line).await.unwrap_or(0) == 0 {
                    return;
                }
                let Ok(raw) = serde_json::from_str::<serde_json::Value>(line.trim()) else { return };
                if raw.get("token").and_then(|t| t.as_str()) != Some(token.as_str()) {
                    return;
                }
                if raw.get("kind").and_then(|k| k.as_str()) == Some("config") {
                    let out = serde_json::to_string(&gates_config(&app)).unwrap_or_default() + "\n";
                    let _ = wr.write_all(out.as_bytes()).await;
                    return;
                }
                let Ok(mut req) = serde_json::from_value::<gates::ApprovalRequest>(raw) else { return };
                req.token.clear();
                req.id = uuid::Uuid::new_v4().to_string();
                let (tx, rx) = tokio::sync::oneshot::channel();
                approvals.lock().unwrap().insert(req.id.clone(), tx);
                let _ = app.emit("gate-approval", req.clone());
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.unminimize();
                    let _ = w.show();
                    let _ = w.set_focus();
                    let _ = w.request_user_attention(Some(tauri::UserAttentionType::Critical));
                }
                let timeout = std::time::Duration::from_secs(gates::APPROVAL_TIMEOUT_SECS);
                let reply = match tokio::time::timeout(timeout, rx).await {
                    Ok(Ok(ok)) => gates::ApprovalReply { approved: ok, note: None },
                    _ => {
                        approvals.lock().unwrap().remove(&req.id);
                        let _ = app.emit("gate-approval-expired", req.id.clone());
                        gates::ApprovalReply { approved: false, note: Some("o usuário não respondeu em 2 minutos".into()) }
                    }
                };
                let out = serde_json::to_string(&reply).unwrap_or_default() + "\n";
                let _ = wr.write_all(out.as_bytes()).await;
            });
        }
    });
}

#[tauri::command]
fn gate_reply(state: State<AppState>, id: String, approved: bool) {
    if let Some(tx) = state.approvals.lock().unwrap().remove(&id) {
        let _ = tx.send(approved);
    }
}

#[tauri::command]
fn gates_audit(state: State<AppState>, limit: Option<usize>) -> Vec<gates::AuditEntry> {
    gates::read_audit(&state.config_dir, limit.unwrap_or(300))
}

/// Comando que o agente usa para iniciar o servidor MCP
#[tauri::command]
fn mcp_command() -> String {
    std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_else(|_| "fshell".into())
}

#[tauri::command]
fn gate_check_command(command: String, allow: Vec<String>) -> Result<(), String> {
    gates::check_readonly(&command, &allow)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(nav_guard())
        .setup(|app| {
            let dir = app.path().app_config_dir()?;
            std::fs::create_dir_all(&dir)?;
            let approvals: Approvals = Default::default();
            start_approval_server(app.handle().clone(), dir.clone(), approvals.clone());
            app.manage(AppState {
                store: Store::load(dir.clone()),
                sessions: Arc::new(Sessions::default()),
                known_hosts: dir.join("known_hosts"),
                config_dir: dir.clone(),
                transfers: Arc::new(sftp::Transfers::default()),
                approvals,
                data: Default::default(),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_connections,
            save_connection,
            delete_connection,
            ssh_connect,
            ssh_write,
            ssh_resize,
            ssh_close,
            ssh_close_all,
            forget_host_key,
            ssh_set_log,
            ssh_tunnel,
            load_data,
            save_data,
            open_logs_dir,
            import_connections,
            read_text_file,
            putty_session_keys,
            aws_profiles,
            aws_ec2_list,
            files_exist,
            sftp_list,
            sftp_mkdir,
            sftp_rename,
            sftp_remove,
            sftp_upload,
            sftp_download,
            sftp_cancel,
            downloads_dir,
            gate_reply,
            gates_audit,
            mcp_command,
            gate_check_command,
        ])
        .run(tauri::generate_context!())
        .expect("erro ao iniciar o FShell");
}
