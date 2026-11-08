//! Integração com a AWS através do AWS CLI já instalado e configurado na máquina
//! (perfis, SSO, credenciais): listar instâncias EC2 e abrir SSH via SSM Session Manager.
//! Usar o CLI evita embutir o SDK (binário bem maior) e respeita a configuração existente.

use serde::Serialize;
use std::collections::BTreeMap;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, ReadBuf};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AwsProfile {
    pub name: String,
    pub region: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ec2Instance {
    pub id: String,
    pub name: String,
    pub state: String,
    pub private_ip: Option<String>,
    pub public_ip: Option<String>,
    pub key_name: Option<String>,
    pub platform: String,
    pub az: String,
    pub tags: BTreeMap<String, String>,
}

/// Monta um comando `aws ...` que também funciona quando o app foi aberto pelo Finder
/// (no macOS o PATH de apps gráficos não inclui o Homebrew).
fn aws(profile: Option<&str>, region: Option<&str>) -> Command {
    let mut cmd = Command::new("aws");
    #[cfg(target_os = "macos")]
    {
        let path = std::env::var("PATH").unwrap_or_default();
        cmd.env("PATH", format!("/opt/homebrew/bin:/usr/local/bin:/usr/local/sessionmanagerplugin/bin:{path}"));
    }
    #[cfg(windows)]
    {
        // Sem isso pisca uma janela de console a cada chamada
        cmd.creation_flags(0x0800_0000);
    }
    if let Some(p) = profile.filter(|p| !p.is_empty()) {
        cmd.args(["--profile", p]);
    }
    if let Some(r) = region.filter(|r| !r.is_empty()) {
        cmd.args(["--region", r]);
    }
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    cmd
}

fn spawn_error(e: std::io::Error) -> String {
    if e.kind() == std::io::ErrorKind::NotFound {
        "AWS CLI não encontrado. Instale o AWS CLI v2 (https://aws.amazon.com/cli/) e configure um perfil com `aws configure` ou `aws configure sso`.".into()
    } else {
        format!("Não foi possível executar o AWS CLI: {e}")
    }
}

/// Deixa a mensagem do CLI mais útil para os erros mais comuns
fn friendly(stderr: &str, profile: Option<&str>) -> String {
    let s = stderr.trim();
    let p = profile.filter(|p| !p.is_empty()).unwrap_or("default");
    if s.contains("Token has expired") || s.contains("SSO session") || s.contains("sso") && s.contains("expired") {
        return format!("A sessão SSO do perfil \"{p}\" expirou. Rode `aws sso login --profile {p}` e tente de novo.");
    }
    if s.contains("Unable to locate credentials") {
        return format!("O perfil \"{p}\" não tem credenciais. Configure com `aws configure --profile {p}`.");
    }
    if s.contains("SessionManagerPlugin is not found") {
        return "O Session Manager plugin não está instalado. Instale: https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html".into();
    }
    if s.contains("TargetNotConnected") {
        return "a instância não está disponível no SSM. Verifique se ela está ligada, se o SSM Agent está rodando e se ela tem uma IAM role com AmazonSSMManagedInstanceCore.".into();
    }
    if s.contains("AccessDeniedException") && s.contains("ssm:StartSession") {
        return format!("o perfil \"{p}\" não tem permissão ssm:StartSession nesta instância.");
    }
    if s.contains("You must specify a region") {
        return "Informe a região (ex.: us-east-1).".into();
    }
    let last = s.lines().filter(|l| !l.trim().is_empty()).last().unwrap_or(s);
    last.to_string()
}

/// Perfis de ~/.aws/config e ~/.aws/credentials, com a região padrão de cada um
pub fn profiles() -> Vec<AwsProfile> {
    let dir = std::env::var_os("AWS_CONFIG_FILE")
        .map(std::path::PathBuf::from)
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .or_else(|| dirs::home_dir().map(|h| h.join(".aws")));
    let Some(dir) = dir else { return vec![] };
    let mut out: BTreeMap<String, Option<String>> = BTreeMap::new();
    for (file, is_config) in [("config", true), ("credentials", false)] {
        let Ok(text) = std::fs::read_to_string(dir.join(file)) else { continue };
        let mut cur: Option<String> = None;
        for line in text.lines() {
            let l = line.trim();
            if l.starts_with('[') && l.ends_with(']') {
                let sec = l[1..l.len() - 1].trim();
                cur = if is_config {
                    if sec == "default" {
                        Some("default".into())
                    } else {
                        sec.strip_prefix("profile ").map(|s| s.trim().to_string())
                    }
                } else {
                    Some(sec.to_string())
                };
                if let Some(c) = &cur {
                    out.entry(c.clone()).or_insert(None);
                }
            } else if let (Some(c), Some((k, v))) = (&cur, l.split_once('=')) {
                if k.trim() == "region" {
                    out.insert(c.clone(), Some(v.trim().to_string()));
                }
            }
        }
    }
    out.into_iter().map(|(name, region)| AwsProfile { name, region }).collect()
}

pub async fn list_instances(profile: Option<String>, region: Option<String>) -> Result<Vec<Ec2Instance>, String> {
    let out = aws(profile.as_deref(), region.as_deref())
        .args([
            "ec2",
            "describe-instances",
            "--output",
            "json",
            "--filters",
            "Name=instance-state-name,Values=pending,running,stopping,stopped",
        ])
        .output()
        .await
        .map_err(spawn_error)?;
    if !out.status.success() {
        return Err(friendly(&String::from_utf8_lossy(&out.stderr), profile.as_deref()));
    }
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).map_err(|e| format!("Resposta inesperada do AWS CLI: {e}"))?;
    Ok(parse_instances(&v))
}

fn parse_instances(v: &serde_json::Value) -> Vec<Ec2Instance> {
    let s = |v: &serde_json::Value, k: &str| v.get(k).and_then(|x| x.as_str()).map(str::to_string);
    let mut list = vec![];
    for r in v["Reservations"].as_array().into_iter().flatten() {
        for i in r["Instances"].as_array().into_iter().flatten() {
            let tags: BTreeMap<String, String> = i["Tags"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|t| Some((s(t, "Key")?, s(t, "Value").unwrap_or_default())))
                .collect();
            let id = s(i, "InstanceId").unwrap_or_default();
            list.push(Ec2Instance {
                name: tags.get("Name").cloned().filter(|n| !n.is_empty()).unwrap_or_else(|| id.clone()),
                id,
                state: i["State"]["Name"].as_str().unwrap_or("").to_string(),
                private_ip: s(i, "PrivateIpAddress"),
                public_ip: s(i, "PublicIpAddress"),
                key_name: s(i, "KeyName"),
                platform: s(i, "PlatformDetails").or_else(|| s(i, "Platform")).unwrap_or_else(|| "Linux/UNIX".into()),
                az: i["Placement"]["AvailabilityZone"].as_str().unwrap_or("").to_string(),
                tags,
            });
        }
    }
    list.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    list
}

// ---------------------------------------------------------------------------
// SSH sobre SSM: `aws ssm start-session --document-name AWS-StartSSHSession`
// devolve o fluxo TCP da porta 22 da instância no stdin/stdout do processo,
// igual a um ProxyCommand do OpenSSH. Não precisa de IP acessível nem de porta aberta.
// ---------------------------------------------------------------------------

pub struct ProcStream {
    _child: Child,
    rd: ChildStdout,
    wr: ChildStdin,
}

impl AsyncRead for ProcStream {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.rd).poll_read(cx, buf)
    }
}

impl AsyncWrite for ProcStream {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.wr).poll_write(cx, buf)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.wr).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.wr).poll_shutdown(cx)
    }
}

/// Abre o túnel SSM. O texto do stderr fica em `errors` para explicar uma falha.
pub fn ssm_stream(
    instance_id: &str,
    port: u16,
    profile: Option<&str>,
    region: Option<&str>,
) -> Result<(ProcStream, Arc<Mutex<String>>), String> {
    let mut cmd = aws(profile, region);
    cmd.args([
        "ssm",
        "start-session",
        "--target",
        instance_id,
        "--document-name",
        "AWS-StartSSHSession",
        "--parameters",
        &format!("portNumber={port}"),
    ])
    .stdin(Stdio::piped())
    .kill_on_drop(true);
    let mut child = cmd.spawn().map_err(spawn_error)?;
    let errors = Arc::new(Mutex::new(String::new()));
    if let Some(mut se) = child.stderr.take() {
        let errors = errors.clone();
        tauri::async_runtime::spawn(async move {
            let mut buf = vec![0u8; 4096];
            while let Ok(n) = se.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                let mut e = errors.lock().unwrap();
                if e.len() < 16_384 {
                    e.push_str(&String::from_utf8_lossy(&buf[..n]));
                }
            }
        });
    }
    let rd = child.stdout.take().ok_or("sem stdout do AWS CLI")?;
    let wr = child.stdin.take().ok_or("sem stdin do AWS CLI")?;
    Ok((ProcStream { _child: child, rd, wr }, errors))
}

pub fn ssm_error(errors: &Mutex<String>, profile: Option<&str>) -> Option<String> {
    let e = errors.lock().unwrap();
    if e.trim().is_empty() {
        None
    } else {
        Some(friendly(&e, profile))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_describe_instances() {
        let v: serde_json::Value = serde_json::from_str(
            r#"{"Reservations":[{"Instances":[
              {"InstanceId":"i-2","State":{"Name":"running"},"PrivateIpAddress":"10.0.0.2","KeyName":"aws",
               "Placement":{"AvailabilityZone":"us-east-1a"},"Tags":[{"Key":"Name","Value":"web"},{"Key":"Env","Value":"prod"}]},
              {"InstanceId":"i-1","State":{"Name":"stopped"},"Placement":{"AvailabilityZone":"us-east-1b"}}
            ]}]}"#,
        )
        .unwrap();
        let l = parse_instances(&v);
        assert_eq!(l.len(), 2);
        assert_eq!(l[0].name, "i-1");
        assert_eq!(l[1].name, "web");
        assert_eq!(l[1].tags["Env"], "prod");
        assert_eq!(l[1].private_ip.as_deref(), Some("10.0.0.2"));
    }
}
