//! Gravação da sessão em arquivo de texto, sem as sequências de controle do terminal.

use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::PathBuf;

/// Pasta local do app (fora de Documentos, que costuma sincronizar com iCloud/OneDrive):
/// Windows %LOCALAPPDATA%\\dev.fshell.app\\logs, macOS ~/Library/Application Support/dev.fshell.app/logs
pub fn logs_dir() -> PathBuf {
    dirs::data_local_dir()
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."))
        .join("dev.fshell.app")
        .join("logs")
}

/// Só o próprio usuário lê os logs (o conteúdo pode ter segredos que apareceram na tela)
#[cfg(unix)]
fn restrict(path: &std::path::Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode));
}
#[cfg(not(unix))]
fn restrict(_: &std::path::Path, _: u32) {}

fn safe(name: &str) -> String {
    name.chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' { c } else { '_' })
        .collect()
}

#[derive(Clone, Copy, PartialEq)]
enum St {
    Text,
    Esc,
    Csi,
    Osc,
    OscEsc,
}

pub struct SessionLog {
    pub path: PathBuf,
    out: BufWriter<File>,
    st: St,
}

impl SessionLog {
    pub fn create(conn_name: &str, host: &str) -> std::io::Result<Self> {
        let dir = logs_dir();
        std::fs::create_dir_all(&dir)?;
        restrict(&dir, 0o700);
        let now = chrono::Local::now();
        let path = dir.join(format!("{}_{}.log", safe(conn_name), now.format("%Y-%m-%d_%H-%M-%S")));
        let file = File::create(&path)?;
        restrict(&path, 0o600);
        let mut out = BufWriter::new(file);
        writeln!(out, "# FShell: {conn_name} ({host}), início {}", now.format("%Y-%m-%d %H:%M:%S"))?;
        Ok(SessionLog { path, out, st: St::Text })
    }

    /// Escreve a saída do servidor tirando cores, movimentos de cursor e títulos (OSC).
    pub fn write(&mut self, data: &[u8]) {
        let mut buf = Vec::with_capacity(data.len());
        for &b in data {
            self.st = match (self.st, b) {
                (St::Text, 0x1b) => St::Esc,
                (St::Text, b'\r') => St::Text,
                (St::Text, 0x07) | (St::Text, 0x00) => St::Text,
                (St::Text, 0x08) => {
                    buf.pop();
                    St::Text
                }
                (St::Text, c) => {
                    buf.push(c);
                    St::Text
                }
                (St::Esc, b'[') => St::Csi,
                (St::Esc, b']') => St::Osc,
                (St::Esc, _) => St::Text,
                (St::Csi, c) if (0x40..=0x7e).contains(&c) => St::Text,
                (St::Csi, _) => St::Csi,
                (St::Osc, 0x07) => St::Text,
                (St::Osc, 0x1b) => St::OscEsc,
                (St::Osc, _) => St::Osc,
                (St::OscEsc, b'\\') => St::Text,
                (St::OscEsc, _) => St::Osc,
            };
        }
        let _ = self.out.write_all(&buf);
    }

    pub fn flush(&mut self) {
        let _ = self.out.flush();
    }
}

impl Drop for SessionLog {
    fn drop(&mut self) {
        let _ = writeln!(self.out, "\n# fim {}", chrono::Local::now().format("%Y-%m-%d %H:%M:%S"));
        let _ = self.out.flush();
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn strips_ansi() {
        let mut l = super::SessionLog::create("teste", "h").unwrap();
        l.write(b"\x1b[01;32muser@vm\x1b[00m:~$ ls\r\n\x1b]0;title\x07ok\n");
        l.flush();
        let p = l.path.clone();
        drop(l);
        let s = std::fs::read_to_string(&p).unwrap();
        assert!(s.contains("user@vm:~$ ls\nok\n"), "{s}");
        std::fs::remove_file(p).unwrap();
    }
}
