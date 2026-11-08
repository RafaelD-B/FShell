//! Persistência das conexões salvas num JSON simples no diretório de config do app.
//! Senhas nunca são gravadas em disco: são pedidas no momento da conexão.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum AuthMethod {
    /// Chave privada (PEM/OpenSSH), ex.: o .pem da AWS
    Key,
    /// Senha (perguntada a cada conexão)
    Password,
    /// ssh-agent / Pageant
    Agent,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub group: String,
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
    pub user: String,
    pub auth: AuthMethod,
    #[serde(default)]
    pub key_path: Option<String>,
    /// Cor opcional da aba (ex.: vermelho para produção)
    #[serde(default)]
    pub color: Option<String>,
    /// Conexão salva usada como bastion / jump host
    #[serde(default)]
    pub jump_id: Option<String>,
    /// Túneis locais (-L) desta conexão
    #[serde(default)]
    pub forwards: Vec<Forward>,
    /// ID da instância EC2 (preenchido na importação da AWS)
    #[serde(default)]
    pub instance_id: Option<String>,
    #[serde(default)]
    pub aws_profile: Option<String>,
    #[serde(default)]
    pub aws_region: Option<String>,
    /// Conectar pelo SSM Session Manager (AWS-StartSSHSession) em vez de TCP direto
    #[serde(default)]
    pub via_ssm: bool,
}

impl Connection {
    /// Instância alvo do SSM, quando a conexão usa SSM
    pub fn ssm_target(&self) -> Option<&str> {
        if !self.via_ssm {
            return None;
        }
        self.instance_id.as_deref().filter(|s| !s.is_empty())
    }
}

/// Túnel local: 127.0.0.1:local_port -> remote_host:remote_port (visto do servidor)
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Forward {
    pub id: String,
    #[serde(default)]
    pub name: String,
    pub local_port: u16,
    pub remote_host: String,
    pub remote_port: u16,
    /// Abre sozinho quando a sessão conecta
    #[serde(default)]
    pub auto: bool,
}

fn default_port() -> u16 {
    22
}

pub struct Store {
    path: PathBuf,
    conns: Mutex<Vec<Connection>>,
}

impl Store {
    pub fn load(dir: PathBuf) -> Self {
        let path = dir.join("connections.json");
        let conns = std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        Store {
            path,
            conns: Mutex::new(conns),
        }
    }

    pub fn list(&self) -> Vec<Connection> {
        self.conns.lock().unwrap().clone()
    }

    pub fn get(&self, id: &str) -> Option<Connection> {
        self.conns.lock().unwrap().iter().find(|c| c.id == id).cloned()
    }

    pub fn upsert(&self, mut conn: Connection) -> anyhow::Result<Connection> {
        if conn.id.is_empty() {
            conn.id = uuid::Uuid::new_v4().to_string();
        }
        let mut conns = self.conns.lock().unwrap();
        match conns.iter_mut().find(|c| c.id == conn.id) {
            Some(existing) => *existing = conn.clone(),
            None => conns.push(conn.clone()),
        }
        self.save(&conns)?;
        Ok(conn)
    }

    /// Insere várias conexões de uma vez (importação), com uma única escrita em disco.
    pub fn insert_many(&self, new: Vec<Connection>) -> anyhow::Result<usize> {
        let mut conns = self.conns.lock().unwrap();
        let n = new.len();
        for mut c in new {
            if c.id.is_empty() {
                c.id = uuid::Uuid::new_v4().to_string();
            }
            conns.push(c);
        }
        self.save(&conns)?;
        Ok(n)
    }

    pub fn delete(&self, id: &str) -> anyhow::Result<()> {
        let mut conns = self.conns.lock().unwrap();
        conns.retain(|c| c.id != id);
        self.save(&conns)
    }

    fn save(&self, conns: &[Connection]) -> anyhow::Result<()> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        // Escreve num arquivo temporário e renomeia, para não corromper em caso de queda
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_string_pretty(conns)?)?;
        std::fs::rename(tmp, &self.path)?;
        Ok(())
    }
}
