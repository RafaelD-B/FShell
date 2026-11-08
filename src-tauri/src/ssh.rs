//! Motor das sessões SSH: cada aba aberta é uma task tokio dona da conexão,
//! que recebe comandos (teclas, resize, fechar) por um canal e devolve a saída
//! do servidor para o front-end como bytes crus (sem JSON no caminho quente).

use crate::sessionlog::SessionLog;
use crate::store::{AuthMethod, Connection, Forward};
use russh::client;
use russh::keys::{self, HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{ChannelMsg, Disconnect};
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::ipc::{Channel, InvokeResponseBody};
use tokio::sync::mpsc;

pub enum Cmd {
    Data(Vec<u8>),
    Resize(u32, u32),
    /// Liga/desliga a gravação da sessão em arquivo
    SetLog(bool),
    /// Abre (on = true) ou fecha um túnel local
    Tunnel(Forward, bool),
    /// Abre um canal SFTP nesta conexão
    Sftp(tokio::sync::oneshot::Sender<Result<Arc<russh_sftp::client::SftpSession>, String>>),
    Close,
}

/// Eventos de controle enviados ao front-end (a saída do terminal vai por outro canal).
#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SessionEvent {
    Status { status: &'static str },
    Info { message: String },
    /// A conexão precisa de senha / passphrase da chave
    NeedSecret { kind: &'static str },
    Error { message: String, code: Option<&'static str> },
    /// `dropped`: a conexão caiu (rede, VPN, servidor) em vez de ser encerrada de propósito
    Closed { reason: String, dropped: bool },
    /// Gravação em arquivo ligada (path) ou desligada (null)
    Log { path: Option<String> },
    /// Estado de um túnel local
    Tunnel { id: String, active: bool, error: Option<String> },
    /// Servidor ainda não confiado: o usuário precisa conferir o fingerprint.
    /// `mismatch`: o ~/.ssh/known_hosts do OpenSSH tem outra chave para este host.
    HostKey { host: String, port: u16, algorithm: String, fingerprint: String, mismatch: bool },
}

#[derive(Default)]
pub struct Sessions {
    map: Mutex<HashMap<String, mpsc::UnboundedSender<Cmd>>>,
    /// Canais SFTP já abertos, por sessão
    sftp: Mutex<HashMap<String, Arc<russh_sftp::client::SftpSession>>>,
}

impl Sessions {
    pub fn send(&self, id: &str, cmd: Cmd) -> bool {
        match self.map.lock().unwrap().get(id) {
            Some(tx) => tx.send(cmd).is_ok(),
            None => false,
        }
    }

    fn insert(&self, id: String, tx: mpsc::UnboundedSender<Cmd>) {
        self.map.lock().unwrap().insert(id, tx);
    }

    fn remove(&self, id: &str) {
        self.map.lock().unwrap().remove(id);
        self.sftp.lock().unwrap().remove(id);
    }

    /// SFTP da sessão: reaproveita o canal aberto ou abre um novo
    pub async fn sftp(&self, id: &str) -> Result<Arc<russh_sftp::client::SftpSession>, String> {
        if let Some(s) = self.sftp.lock().unwrap().get(id) {
            return Ok(s.clone());
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        if !self.send(id, Cmd::Sftp(tx)) {
            return Err("Sessão desconectada".into());
        }
        let s = rx.await.map_err(|_| "Sessão desconectada".to_string())??;
        self.sftp.lock().unwrap().insert(id.to_string(), s.clone());
        Ok(s)
    }

    /// Esquece o canal SFTP (ex.: deu erro e precisa reabrir)
    pub fn drop_sftp(&self, id: &str) {
        self.sftp.lock().unwrap().remove(id);
    }

    /// Fecha todas as sessões (a interface recarregou e não as conhece mais)
    pub fn close_all(&self) {
        for tx in self.map.lock().unwrap().values() {
            let _ = tx.send(Cmd::Close);
        }
    }
}

// ---------------------------------------------------------------------------
// Verificação da chave do servidor
// ---------------------------------------------------------------------------
//
// - Já conhecida (known_hosts do app): conecta.
// - Desconhecida: só conecta se o usuário conferiu o fingerprint (lista `trusted`) ou
//   se a mesma chave já está no ~/.ssh/known_hosts do OpenSSH. Senão, pergunta.
// - Mudou: recusa (possível ataque man-in-the-middle ou instância recriada).
// - known_hosts ilegível: recusa (falha fechada).

enum HostKeyIssue {
    Changed(String),
    Unknown { fp: String, algorithm: String, mismatch: bool },
    Unreadable(String),
}

pub(crate) struct Handler {
    host: String,
    port: u16,
    known_hosts: PathBuf,
    events: Channel<SessionEvent>,
    /// Fingerprints que o usuário aceitou nesta tentativa de conexão
    trusted: Vec<String>,
    /// Por que a chave foi recusada, para dar uma mensagem clara
    issue: Arc<Mutex<Option<HostKeyIssue>>>,
}

impl client::Handler for Handler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let key = match server_key {
            PublicKeyOrCertificate::PublicKey { key, .. } => key.clone(),
            PublicKeyOrCertificate::Certificate(cert) => {
                keys::PublicKey::new(cert.public_key().clone(), "")
            }
        };
        let fp = key.fingerprint(HashAlg::Sha256).to_string();
        let algorithm = key.algorithm().as_str().to_string();
        let issue = match keys::check_known_hosts_path(&self.host, self.port, &key, &self.known_hosts) {
            Ok(true) => return Ok(true),
            Ok(false) => {
                let openssh = keys::check_known_hosts(&self.host, self.port, &key);
                let by_openssh = matches!(openssh, Ok(true));
                if by_openssh || self.trusted.iter().any(|t| *t == fp) {
                    if let Err(e) = keys::known_hosts::learn_known_hosts_path(&self.host, self.port, &key, &self.known_hosts) {
                        HostKeyIssue::Unreadable(e.to_string())
                    } else {
                        let how = if by_openssh { "confirmado pelo ~/.ssh/known_hosts" } else { "confirmado por você" };
                        let _ = self.events.send(SessionEvent::Info { message: format!("Novo host {how} ({algorithm} {fp})") });
                        return Ok(true);
                    }
                } else {
                    let mismatch = matches!(openssh, Err(keys::Error::KeyChanged { .. }));
                    HostKeyIssue::Unknown { fp, algorithm, mismatch }
                }
            }
            Err(keys::Error::KeyChanged { .. }) => HostKeyIssue::Changed(fp),
            Err(e) => HostKeyIssue::Unreadable(e.to_string()),
        };
        *self.issue.lock().unwrap() = Some(issue);
        Ok(false)
    }
}

// ---------------------------------------------------------------------------
// Conexão
// ---------------------------------------------------------------------------

pub struct ConnectParams {
    pub session_id: String,
    pub conn: Connection,
    /// Bastion (jump host), já resolvido a partir de conn.jump_id
    pub jump: Option<Connection>,
    pub secret: Option<String>,
    /// Fingerprints de host que o usuário acabou de conferir e aceitar
    pub trusted: Vec<String>,
    pub cols: u32,
    pub rows: u32,
    /// Gravar a sessão em arquivo desde o início
    pub log: bool,
    pub known_hosts: PathBuf,
    pub on_data: Channel<InvokeResponseBody>,
    pub on_event: Channel<SessionEvent>,
}

/// Erro com um código que o front-end entende (para pedir senha, esquecer host etc.)
pub(crate) struct SshError {
    pub(crate) message: String,
    code: Option<&'static str>,
}

impl<E: std::fmt::Display> From<E> for SshError {
    fn from(e: E) -> Self {
        SshError { message: e.to_string(), code: None }
    }
}

fn err(code: &'static str, message: impl Into<String>) -> SshError {
    SshError { message: message.into(), code: Some(code) }
}

pub fn spawn(sessions: Arc<Sessions>, p: ConnectParams) {
    let (tx, rx) = mpsc::unbounded_channel();
    sessions.insert(p.session_id.clone(), tx);
    tauri::async_runtime::spawn(async move {
        let id = p.session_id.clone();
        let events = p.on_event.clone();
        let (reason, dropped) = match run(p, rx).await {
            Ok(end) => end,
            Err(SshError { message, code }) => {
                if !matches!(code, Some("NEED_SECRET" | "HOST_KEY_UNKNOWN")) {
                    let _ = events.send(SessionEvent::Error { message: message.clone(), code });
                }
                // Falha de rede depois de conectado também conta como queda
                (message, code.is_none())
            }
        };
        sessions.remove(&id);
        let _ = events.send(SessionEvent::Closed { reason, dropped });
    });
}

fn is_encrypted_ppk(path: &std::path::Path) -> bool {
    std::fs::read_to_string(path)
        .map(|s| {
            s.starts_with("PuTTY-User-Key-File-")
                && s.lines().any(|l| l.starts_with("Encryption:") && !l.contains("none"))
        })
        .unwrap_or(false)
}

fn expand_home(path: &str) -> PathBuf {
    if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(path)
}

/// Lê a chave privada da conexão. `interactive`: pode pedir passphrase ao usuário.
fn load_key(
    c: &Connection,
    secret: Option<&str>,
    ev: &Channel<SessionEvent>,
    interactive: bool,
) -> Result<Option<keys::PrivateKey>, SshError> {
    if c.auth != AuthMethod::Key {
        return Ok(None);
    }
    let path = c
        .key_path
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| err("NO_KEY", format!("Nenhuma chave configurada para {}", c.name)))?;
    let path = expand_home(path.trim());
    let encrypted = |ev: &Channel<SessionEvent>| {
        if interactive {
            let _ = ev.send(SessionEvent::NeedSecret { kind: "passphrase" });
            err("NEED_SECRET", "A chave precisa de passphrase")
        } else {
            err("KEY", format!("A chave de {} tem passphrase; use o agente (ssh-agent/Pageant) para o bastion", c.name))
        }
    };
    match keys::load_secret_key(&path, secret) {
        Ok(k) => Ok(Some(k)),
        Err(keys::Error::KeyIsEncrypted) => Err(encrypted(ev)),
        // .ppk do PuTTY protegido: o erro não é KeyIsEncrypted, então olhamos o cabeçalho
        Err(_) if secret.is_none() && is_encrypted_ppk(&path) => Err(encrypted(ev)),
        Err(e) => Err(err("KEY", format!("Não foi possível ler a chave {}: {e}", path.display()))),
    }
}

fn client_config() -> Arc<client::Config> {
    Arc::new(client::Config {
        // Detecta queda (VPN, Wi-Fi) em ~45 s e evita idle timeout de NAT/ELB da AWS
        keepalive_interval: Some(Duration::from_secs(15)),
        keepalive_max: 3,
        inactivity_timeout: None,
        nodelay: true,
        ..Default::default()
    })
}

/// Abre a conexão SSH (handshake + verificação da chave do host), direto ou pelo bastion.
async fn handshake(
    c: &Connection,
    known_hosts: &PathBuf,
    trusted: &[String],
    ev: &Channel<SessionEvent>,
    via: Option<&client::Handle<Handler>>,
) -> Result<client::Handle<Handler>, SshError> {
    let issue = Arc::new(Mutex::new(None));
    let ssm = c.ssm_target();
    let handler = Handler {
        // Pelo SSM a chave do servidor é guardada pelo ID da instância (o IP pode mudar)
        host: ssm.unwrap_or(&c.host).to_string(),
        port: c.port,
        known_hosts: known_hosts.clone(),
        events: ev.clone(),
        trusted: trusted.to_vec(),
        issue: issue.clone(),
    };
    let mut ssm_errors = None;
    let ssm_stream = match ssm {
        Some(id) => {
            let _ = ev.send(SessionEvent::Info { message: format!("abrindo sessão SSM em {id}") });
            let (st, errs) = crate::aws::ssm_stream(id, c.port, c.aws_profile.as_deref(), c.aws_region.as_deref())
                .map_err(|e| err("SSM", e))?;
            ssm_errors = Some(errs);
            Some(st)
        }
        None => None,
    };
    let fut = async {
        if let Some(st) = ssm_stream {
            return client::connect_stream(client_config(), st, handler).await;
        }
        match via {
            None => client::connect(client_config(), (c.host.as_str(), c.port), handler).await,
            Some(jump) => {
                let ch = jump
                    .channel_open_direct_tcpip(c.host.as_str(), c.port as u32, "127.0.0.1", 0)
                    .await?;
                client::connect_stream(client_config(), ch.into_stream(), handler).await
            }
        }
    };
    // O SSM demora mais para abrir (chamada à API + handshake do plugin)
    let limit = if ssm.is_some() { 40 } else { 15 };
    let ssm_fail = || {
        ssm_errors
            .as_ref()
            .and_then(|e| crate::aws::ssm_error(e, c.aws_profile.as_deref()))
            .map(|m| err("SSM", format!("SSM: {m}")))
    };
    match tokio::time::timeout(Duration::from_secs(limit), fut).await {
        Err(_) => Err(ssm_fail().unwrap_or_else(|| err("TIMEOUT", format!("Tempo esgotado conectando em {}:{}", c.host, c.port)))),
        Ok(Err(e)) => {
            let issue = issue.lock().unwrap().take();
            if let Some(e) = ssm_fail() {
                if issue.is_none() {
                    return Err(e);
                }
            }
            let host = ssm.unwrap_or(&c.host).to_string();
            match issue {
                Some(HostKeyIssue::Changed(fp)) => {
                    return Err(err(
                        "HOST_KEY_CHANGED",
                        format!(
                            "A chave do servidor {} MUDOU (agora {fp}). Pode ser um ataque (man-in-the-middle) ou a instância foi recriada. Só confie na nova chave se tiver certeza.",
                            c.host
                        ),
                    ));
                }
                Some(HostKeyIssue::Unknown { fp, algorithm, mismatch }) => {
                    let _ = ev.send(SessionEvent::HostKey { host: host.clone(), port: c.port, algorithm, fingerprint: fp.clone(), mismatch });
                    return Err(err(
                        "HOST_KEY_UNKNOWN",
                        format!("Chave do servidor {host} ainda não confiada ({fp}). Conecte uma vez pelo FShell e confira o fingerprint."),
                    ));
                }
                Some(HostKeyIssue::Unreadable(why)) => {
                    return Err(err("HOST_KEY", format!("Não foi possível verificar a chave do servidor {host}: {why}")));
                }
                None => {}
            }
            let how = if via.is_some() { " pelo bastion" } else { "" };
            Err(err("CONNECT", format!("Falha ao conectar em {}:{}{how}: {e}", c.host, c.port)))
        }
        Ok(Ok(s)) => Ok(s),
    }
}

async fn authenticate(
    session: &mut client::Handle<Handler>,
    c: &Connection,
    key: Option<keys::PrivateKey>,
    secret: Option<&str>,
) -> Result<bool, SshError> {
    Ok(match c.auth {
        AuthMethod::Key => {
            let key = Arc::new(key.ok_or_else(|| err("NO_KEY", "Chave não carregada"))?);
            let hash = session.best_supported_rsa_hash().await?.flatten();
            session
                .authenticate_publickey(&c.user, PrivateKeyWithHashAlg::new(key, hash))
                .await?
                .success()
        }
        AuthMethod::Password => session
            .authenticate_password(&c.user, secret.unwrap_or_default())
            .await?
            .success(),
        AuthMethod::Agent => auth_agent(session, &c.user).await?,
    })
}

/// Conecta (via bastion ou SSM, se for o caso) e autentica. Devolve a sessão e o
/// handle do bastion, que precisa continuar vivo enquanto a sessão existir.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn connect_auth(
    c: &Connection,
    jump: Option<&Connection>,
    secret: Option<&str>,
    known_hosts: &PathBuf,
    trusted: &[String],
    ev: &Channel<SessionEvent>,
    interactive: bool,
) -> Result<(client::Handle<Handler>, Option<client::Handle<Handler>>), SshError> {
    // Carrega a chave antes de abrir o socket, para pedir passphrase sem custo de rede
    let key = load_key(c, secret, ev, interactive)?;
    if c.auth == AuthMethod::Password && secret.is_none() {
        let _ = ev.send(SessionEvent::NeedSecret { kind: "password" });
        return Err(err("NEED_SECRET", "Senha necessária"));
    }

    // Bastion: conecta e autentica nele primeiro, e abre o alvo por dentro dele
    // Pelo SSM o bastion é desnecessário (e ignorado)
    let jump_h = match jump.filter(|_| c.ssm_target().is_none()) {
        None => None,
        Some(j) => {
            if j.auth == AuthMethod::Password {
                return Err(err("JUMP", format!("O bastion {} precisa usar chave ou agente, não senha", j.name)));
            }
            let _ = ev.send(SessionEvent::Info { message: format!("conectando pelo bastion {} ({})", j.name, j.host) });
            let jkey = load_key(j, None, ev, false)?;
            let mut h = handshake(j, known_hosts, trusted, ev, None).await?;
            if !authenticate(&mut h, j, jkey, None).await? {
                return Err(err("AUTH", format!("O bastion {} recusou {}@{}", j.name, j.user, j.host)));
            }
            Some(h)
        }
    };

    let mut session = handshake(c, known_hosts, trusted, ev, jump_h.as_ref()).await?;
    let _ = ev.send(SessionEvent::Status { status: "authenticating" });
    if !authenticate(&mut session, c, key, secret).await? {
        if c.auth == AuthMethod::Password {
            let _ = ev.send(SessionEvent::NeedSecret { kind: "password" });
        }
        return Err(err("AUTH", format!("Autenticação recusada para {}@{}", c.user, c.host)));
    }
    Ok((session, jump_h))
}

async fn run(p: ConnectParams, mut rx: mpsc::UnboundedReceiver<Cmd>) -> Result<(String, bool), SshError> {
    let ev = &p.on_event;
    let c = &p.conn;
    let _ = ev.send(SessionEvent::Status { status: "connecting" });

    let (session, jump) = connect_auth(c, p.jump.as_ref(), p.secret.as_deref(), &p.known_hosts, &p.trusted, ev, true).await?;
    let _jump = jump;
    let session = Arc::new(session);
    let channel = session.channel_open_session().await?;
    channel
        .request_pty(false, "xterm-256color", p.cols, p.rows, 0, 0, &[])
        .await?;
    channel.request_shell(false).await?;
    let _ = ev.send(SessionEvent::Status { status: "connected" });

    let (mut read, write) = channel.split();
    let mut exit_code: Option<u32> = None;
    let mut log: Option<SessionLog> = None;
    let set_log = |log: &mut Option<SessionLog>, on: bool| {
        if on && log.is_none() {
            match SessionLog::create(&c.name, &c.host) {
                Ok(l) => {
                    let _ = ev.send(SessionEvent::Log { path: Some(l.path.display().to_string()) });
                    *log = Some(l);
                }
                Err(e) => {
                    let _ = ev.send(SessionEvent::Info { message: format!("Não foi possível gravar o log: {e}") });
                }
            }
        } else if !on && log.is_some() {
            *log = None;
            let _ = ev.send(SessionEvent::Log { path: None });
        }
    };
    set_log(&mut log, p.log);

    // Túneis locais (-L): cada um é uma task com o listener; fecham junto com a sessão
    let mut tunnels: HashMap<String, tauri::async_runtime::JoinHandle<()>> = HashMap::new();
    let open_tunnel = |tunnels: &mut HashMap<String, tauri::async_runtime::JoinHandle<()>>, f: Forward| {
        let session = session.clone();
        let ev = ev.clone();
        let id = f.id.clone();
        if let Some(old) = tunnels.remove(&id) {
            old.abort();
        }
        tunnels.insert(
            id.clone(),
            tauri::async_runtime::spawn(async move {
                let listener = match tokio::net::TcpListener::bind(("127.0.0.1", f.local_port)).await {
                    Ok(l) => l,
                    Err(e) => {
                        let _ = ev.send(SessionEvent::Tunnel {
                            id,
                            active: false,
                            error: Some(format!("Porta local {} indisponível: {e}", f.local_port)),
                        });
                        return;
                    }
                };
                let _ = ev.send(SessionEvent::Tunnel { id: id.clone(), active: true, error: None });
                loop {
                    let Ok((mut sock, peer)) = listener.accept().await else { break };
                    let session = session.clone();
                    let f = f.clone();
                    let ev = ev.clone();
                    tokio::spawn(async move {
                        match session
                            .channel_open_direct_tcpip(f.remote_host.as_str(), f.remote_port as u32, "127.0.0.1", peer.port() as u32)
                            .await
                        {
                            Ok(ch) => {
                                let mut stream = ch.into_stream();
                                let _ = tokio::io::copy_bidirectional(&mut sock, &mut stream).await;
                            }
                            Err(e) => {
                                let _ = ev.send(SessionEvent::Info {
                                    message: format!("túnel {}: o servidor não abriu {}:{} ({e})", f.local_port, f.remote_host, f.remote_port),
                                });
                            }
                        }
                    });
                }
            }),
        );
    };
    for f in c.forwards.iter().filter(|f| f.auto) {
        open_tunnel(&mut tunnels, f.clone());
    }
    let mut flush = tokio::time::interval(Duration::from_secs(2));
    let (reason, dropped) = loop {
        tokio::select! {
            msg = read.wait() => match msg {
                Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                    if let Some(l) = log.as_mut() { l.write(&data); }
                    let _ = p.on_data.send(InvokeResponseBody::Raw(data.to_vec()));
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => exit_code = Some(exit_status),
                // EOF costuma vir antes do exit-status: só encerra no Close
                Some(ChannelMsg::Eof) => {}
                Some(ChannelMsg::Close) => {
                    break match exit_code {
                        Some(code) => (format!("Sessão encerrada (código {code})"), false),
                        None => ("Conexão encerrada pelo servidor".to_string(), false),
                    };
                }
                None => {
                    break match exit_code {
                        Some(code) => (format!("Sessão encerrada (código {code})"), false),
                        None => ("A conexão caiu".to_string(), true),
                    };
                }
                _ => {}
            },
            cmd = rx.recv() => match cmd {
                Some(Cmd::Data(bytes)) => {
                    if write.data(&bytes[..]).await.is_err() {
                        break ("A conexão caiu".to_string(), true);
                    }
                }
                Some(Cmd::Resize(cols, rows)) => { let _ = write.window_change(cols, rows, 0, 0).await; }
                Some(Cmd::SetLog(on)) => set_log(&mut log, on),
                Some(Cmd::Sftp(reply)) => {
                    let session = session.clone();
                    tauri::async_runtime::spawn(async move {
                        let r = async {
                            let ch = session.channel_open_session().await.map_err(|e| e.to_string())?;
                            ch.request_subsystem(true, "sftp").await.map_err(|e| e.to_string())?;
                            let cfg = russh_sftp::client::Config { request_timeout_secs: 30, ..Default::default() };
                            russh_sftp::client::SftpSession::new_with_config(ch.into_stream(), cfg)
                                .await
                                .map(Arc::new)
                                .map_err(|e| format!("O servidor não aceitou SFTP: {e}"))
                        }
                        .await;
                        let _ = reply.send(r);
                    });
                }
                Some(Cmd::Tunnel(f, true)) => open_tunnel(&mut tunnels, f),
                Some(Cmd::Tunnel(f, false)) => {
                    if let Some(t) = tunnels.remove(&f.id) { t.abort(); }
                    let _ = ev.send(SessionEvent::Tunnel { id: f.id, active: false, error: None });
                }
                Some(Cmd::Close) | None => {
                    let _ = write.close().await;
                    break ("Sessão fechada".to_string(), false);
                }
            },
            _ = flush.tick() => { if let Some(l) = log.as_mut() { l.flush(); } }
        }
    };
    drop(log);
    for (_, t) in tunnels.drain() {
        t.abort();
    }
    let _ = session
        .disconnect(Disconnect::ByApplication, "", "en")
        .await;
    Ok((reason, dropped))
}

/// Autentica usando o agente do sistema: ssh-agent (macOS/Linux),
/// OpenSSH Agent do Windows ou Pageant.
async fn auth_agent(session: &mut client::Handle<Handler>, user: &str) -> Result<bool, SshError> {
    #[cfg(unix)]
    let mut agent = keys::agent::client::AgentClient::connect_env()
        .await
        .map_err(|e| err("AGENT", format!("ssh-agent indisponível: {e}")))?
        .dynamic();
    #[cfg(windows)]
    let mut agent = match keys::agent::client::AgentClient::connect_named_pipe(r"\\.\pipe\openssh-ssh-agent").await {
        Ok(a) => a.dynamic(),
        Err(_) => keys::agent::client::AgentClient::connect_pageant()
            .await
            .map_err(|e| err("AGENT", format!("Nem OpenSSH Agent nem Pageant disponíveis: {e}")))?
            .dynamic(),
    };

    let identities = agent.request_identities().await.map_err(SshError::from)?;
    if identities.is_empty() {
        return Err(err("AGENT", "O agente não tem nenhuma chave carregada"));
    }
    let hash = session.best_supported_rsa_hash().await?.flatten();
    for id in identities {
        let key = id.public_key().into_owned();
        match session.authenticate_publickey_with(user, key, hash, &mut agent).await {
            Ok(r) if r.success() => return Ok(true),
            _ => continue,
        }
    }
    Ok(false)
}

/// Remove as entradas de um host do known_hosts do app (instância recriada etc.)
pub fn forget_host(known_hosts: &PathBuf, host: &str, port: u16) -> std::io::Result<()> {
    let Ok(content) = std::fs::read_to_string(known_hosts) else {
        return Ok(());
    };
    let pattern = if port == 22 { host.to_string() } else { format!("[{host}]:{port}") };
    let kept: Vec<&str> = content
        .lines()
        .filter(|line| {
            let hosts = line.split_whitespace().next().unwrap_or("");
            !hosts.split(',').any(|h| h == pattern)
        })
        .collect();
    let mut out = kept.join("\n");
    if !out.is_empty() {
        out.push('\n');
    }
    std::fs::write(known_hosts, out)
}
