//! Painel SFTP: listar, enviar, baixar, renomear e apagar arquivos pela mesma conexão SSH
//! da aba (abre um canal "sftp" extra; não precisa autenticar de novo).

use russh_sftp::client::SftpSession;
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::ipc::Channel;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    name: String,
    path: String,
    is_dir: bool,
    is_link: bool,
    size: u64,
    mtime: u32,
    perm: String,
}

#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Progress {
    /// Bytes transferidos até agora / total (arquivos de uma pasta somados)
    Progress { done: u64, total: u64, file: String },
    Done { files: u32 },
    Error { message: String },
}

/// Transferências em andamento, para poder cancelar
#[derive(Default)]
pub struct Transfers(Mutex<HashMap<String, Arc<AtomicBool>>>);

impl Transfers {
    fn start(&self, id: &str) -> Arc<AtomicBool> {
        let f = Arc::new(AtomicBool::new(false));
        self.0.lock().unwrap().insert(id.to_string(), f.clone());
        f
    }
    fn end(&self, id: &str) {
        self.0.lock().unwrap().remove(id);
    }
    pub fn cancel(&self, id: &str) {
        if let Some(f) = self.0.lock().unwrap().get(id) {
            f.store(true, Ordering::Relaxed);
        }
    }
}

/// Nome vindo do servidor que vai virar arquivo local: não pode subir de pasta,
/// ser caminho absoluto nem conter separadores (um servidor malicioso poderia
/// mandar "../../.bashrc" ou "C:\\Windows\\..." e gravar fora da pasta escolhida).
pub fn safe_local_name(name: &str) -> Result<&str, String> {
    let bad = name.is_empty()
        || name == "."
        || name == ".."
        || name.chars().any(|c| matches!(c, '/' | '\\' | ':' | '\0') || c.is_control())
        || name.ends_with('.')
        || name.ends_with(' ');
    let base = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    let reserved = matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (base.len() == 4 && (base.starts_with("COM") || base.starts_with("LPT")) && base.as_bytes()[3].is_ascii_digit());
    if bad || reserved {
        Err(format!("nome de arquivo inseguro vindo do servidor: {name:?}"))
    } else {
        Ok(name)
    }
}

pub fn join(dir: &str, name: &str) -> String {
    if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

fn perm_string(mode: u32) -> String {
    let mut s = String::with_capacity(9);
    for shift in [6, 3, 0] {
        let b = (mode >> shift) & 7;
        s.push(if b & 4 != 0 { 'r' } else { '-' });
        s.push(if b & 2 != 0 { 'w' } else { '-' });
        s.push(if b & 1 != 0 { 'x' } else { '-' });
    }
    s
}

fn e2s(e: impl std::fmt::Display) -> String {
    let s = e.to_string();
    if s.contains("Permission denied") || s.contains("PermissionDenied") {
        "Permissão negada".into()
    } else if s.contains("No such file") || s.contains("NoSuchFile") {
        "Arquivo ou pasta não existe".into()
    } else {
        s
    }
}

pub async fn home(sftp: &SftpSession) -> Result<String, String> {
    sftp.canonicalize(".").await.map_err(e2s)
}

pub async fn list(sftp: &SftpSession, path: &str) -> Result<(String, Vec<Entry>), String> {
    let path = sftp.canonicalize(path).await.map_err(e2s)?;
    let rd = sftp.read_dir(path.as_str()).await.map_err(e2s)?;
    let mut out = vec![];
    for e in rd {
        let name = e.file_name();
        if name == "." || name == ".." {
            continue;
        }
        let m = e.metadata();
        let p = join(&path, &name);
        let is_link = m.is_symlink();
        // Link para pasta: segue o link para saber se dá para entrar
        let is_dir = if is_link {
            sftp.metadata(p.as_str()).await.map(|t| t.is_dir()).unwrap_or(false)
        } else {
            m.is_dir()
        };
        out.push(Entry {
            name,
            path: p,
            is_dir,
            is_link,
            size: m.size.unwrap_or(0),
            mtime: m.mtime.unwrap_or(0),
            perm: perm_string(m.permissions.unwrap_or(0)),
        });
    }
    out.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok((path, out))
}

pub async fn mkdir(sftp: &SftpSession, path: &str) -> Result<(), String> {
    sftp.create_dir(path).await.map_err(e2s)
}

pub async fn rename(sftp: &SftpSession, from: &str, to: &str) -> Result<(), String> {
    sftp.rename(from, to).await.map_err(e2s)
}

/// Apaga arquivo ou pasta (recursivo)
pub async fn remove(sftp: &SftpSession, path: &str) -> Result<(), String> {
    let m = sftp.symlink_metadata(path).await.map_err(e2s)?;
    if !m.is_dir() {
        return sftp.remove_file(path).await.map_err(e2s);
    }
    // Pilha explícita para evitar recursão async
    let mut stack = vec![(path.to_string(), false)];
    while let Some((dir, visited)) = stack.pop() {
        if visited {
            sftp.remove_dir(dir.as_str()).await.map_err(e2s)?;
            continue;
        }
        stack.push((dir.clone(), true));
        for e in sftp.read_dir(dir.as_str()).await.map_err(e2s)? {
            let n = e.file_name();
            if n == "." || n == ".." {
                continue;
            }
            let p = join(&dir, &n);
            if e.metadata().is_dir() && !e.metadata().is_symlink() {
                stack.push((p, false));
            } else {
                sftp.remove_file(p.as_str()).await.map_err(e2s)?;
            }
        }
    }
    Ok(())
}

struct Job {
    local: PathBuf,
    remote: String,
    size: u64,
}

const BUF: usize = 256 * 1024;

struct Reporter<'a> {
    ch: &'a Channel<Progress>,
    done: u64,
    total: u64,
    last: Instant,
}

impl Reporter<'_> {
    fn add(&mut self, n: u64, file: &str) {
        self.done += n;
        if self.last.elapsed().as_millis() >= 120 {
            self.last = Instant::now();
            let _ = self.ch.send(Progress::Progress { done: self.done, total: self.total, file: file.to_string() });
        }
    }
}

/// Envia arquivos e pastas locais para a pasta remota `dest`
pub async fn upload(
    sftp: Arc<SftpSession>,
    transfers: &Transfers,
    id: &str,
    locals: Vec<String>,
    dest: String,
    ch: Channel<Progress>,
) {
    let cancel = transfers.start(id);
    let r = async {
        let mut dirs = vec![];
        let mut jobs = vec![];
        for l in &locals {
            let lp = PathBuf::from(l);
            let name = lp.file_name().map(|n| n.to_string_lossy().to_string()).ok_or("caminho inválido")?;
            collect_local(&lp, join(&dest, &name), &mut dirs, &mut jobs).map_err(|e| format!("{l}: {e}"))?;
        }
        let mut rep = Reporter { ch: &ch, done: 0, total: jobs.iter().map(|j| j.size).sum(), last: Instant::now() };
        for d in &dirs {
            if !sftp.try_exists(d.as_str()).await.unwrap_or(false) {
                sftp.create_dir(d.as_str()).await.map_err(|e| format!("{d}: {}", e2s(e)))?;
            }
        }
        let mut buf = vec![0u8; BUF];
        for j in &jobs {
            let mut src = tokio::fs::File::open(&j.local).await.map_err(|e| format!("{}: {e}", j.local.display()))?;
            let mut dst = sftp.create(j.remote.as_str()).await.map_err(|e| format!("{}: {}", j.remote, e2s(e)))?;
            let name = j.local.file_name().unwrap_or_default().to_string_lossy().to_string();
            loop {
                if cancel.load(Ordering::Relaxed) {
                    let _ = dst.shutdown().await;
                    drop(dst);
                    let _ = sftp.remove_file(j.remote.as_str()).await;
                    return Err("Cancelado".to_string());
                }
                let n = src.read(&mut buf).await.map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                dst.write_all(&buf[..n]).await.map_err(e2s)?;
                rep.add(n as u64, &name);
            }
            dst.shutdown().await.map_err(e2s)?;
        }
        Ok::<u32, String>(jobs.len() as u32)
    }
    .await;
    transfers.end(id);
    let _ = ch.send(match r {
        Ok(files) => Progress::Done { files },
        Err(message) => Progress::Error { message },
    });
}

fn collect_local(p: &Path, remote: String, dirs: &mut Vec<String>, jobs: &mut Vec<Job>) -> std::io::Result<()> {
    let m = std::fs::metadata(p)?;
    if m.is_dir() {
        dirs.push(remote.clone());
        let mut entries: Vec<_> = std::fs::read_dir(p)?.filter_map(|e| e.ok()).collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let name = e.file_name().to_string_lossy().to_string();
            collect_local(&e.path(), join(&remote, &name), dirs, jobs)?;
        }
    } else {
        jobs.push(Job { local: p.to_path_buf(), remote, size: m.len() });
    }
    Ok(())
}

/// Baixa arquivos/pastas remotos para a pasta local `dest`
pub async fn download(
    sftp: Arc<SftpSession>,
    transfers: &Transfers,
    id: &str,
    remotes: Vec<String>,
    dest: String,
    ch: Channel<Progress>,
) {
    let cancel = transfers.start(id);
    let r = async {
        let mut dirs: Vec<PathBuf> = vec![];
        let mut jobs = vec![];
        for r in &remotes {
            let name = r.trim_end_matches('/').rsplit('/').next().unwrap_or("arquivo").to_string();
            let base = PathBuf::from(&dest);
            let root = base.join(safe_local_name(&name)?);
            // Percorre a árvore remota
            let mut stack = vec![(r.clone(), root)];
            while let Some((rp, lp)) = stack.pop() {
                let m = sftp.metadata(rp.as_str()).await.map_err(|e| format!("{rp}: {}", e2s(e)))?;
                if m.is_dir() {
                    dirs.push(lp.clone());
                    for e in sftp.read_dir(rp.as_str()).await.map_err(e2s)? {
                        let n = e.file_name();
                        if n == "." || n == ".." {
                            continue;
                        }
                        let local = lp.join(safe_local_name(&n)?);
                        if !local.starts_with(&base) {
                            return Err(format!("caminho fora da pasta de destino: {}", local.display()));
                        }
                        stack.push((join(&rp, &n), local));
                    }
                } else {
                    jobs.push(Job { local: lp, remote: rp, size: m.size.unwrap_or(0) });
                }
            }
        }
        let mut rep = Reporter { ch: &ch, done: 0, total: jobs.iter().map(|j| j.size).sum(), last: Instant::now() };
        for d in &dirs {
            tokio::fs::create_dir_all(d).await.map_err(|e| format!("{}: {e}", d.display()))?;
        }
        let mut buf = vec![0u8; BUF];
        for j in &jobs {
            let mut src = sftp.open(j.remote.as_str()).await.map_err(|e| format!("{}: {}", j.remote, e2s(e)))?;
            let mut dst = tokio::fs::File::create(&j.local).await.map_err(|e| format!("{}: {e}", j.local.display()))?;
            let name = j.remote.rsplit('/').next().unwrap_or_default().to_string();
            loop {
                if cancel.load(Ordering::Relaxed) {
                    drop(dst);
                    let _ = tokio::fs::remove_file(&j.local).await;
                    return Err("Cancelado".to_string());
                }
                let n = src.read(&mut buf).await.map_err(e2s)?;
                if n == 0 {
                    break;
                }
                dst.write_all(&buf[..n]).await.map_err(|e| e.to_string())?;
                rep.add(n as u64, &name);
            }
            dst.flush().await.map_err(|e| e.to_string())?;
        }
        Ok::<u32, String>(jobs.len() as u32)
    }
    .await;
    transfers.end(id);
    let _ = ch.send(match r {
        Ok(files) => Progress::Done { files },
        Err(message) => Progress::Error { message },
    });
}

#[cfg(test)]
mod tests {
    #[test]
    fn perms_and_join() {
        assert_eq!(super::perm_string(0o100755), "rwxr-xr-x");
        assert_eq!(super::join("/", "etc"), "/etc");
        assert_eq!(super::join("/home/a", "b"), "/home/a/b");
    }

    #[test]
    fn unsafe_names() {
        for n in ["..", ".", "", "../x", "a/b", "..\\..\\x", "C:x", "/etc/passwd", "a\nb", "NUL", "com1.txt", "x.", "x "] {
            assert!(super::safe_local_name(n).is_err(), "{n:?}");
        }
        for n in ["app.log", ".bashrc", "relatório 2026.csv", "com10", "console.log"] {
            assert!(super::safe_local_name(n).is_ok(), "{n:?}");
        }
    }
}
