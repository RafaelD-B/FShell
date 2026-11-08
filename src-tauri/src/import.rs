//! Apoio à importação do mRemoteNG: leitura do arquivo e das sessões PuTTY.
//! O parse do XML é feito no front-end (DOMParser), aqui só o que precisa do sistema.

use std::collections::HashMap;

/// Lê um arquivo de texto escolhido pelo usuário (limite de 20 MB).
pub fn read_text_file(path: &str) -> Result<String, String> {
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    if meta.len() > 20 * 1024 * 1024 {
        return Err("Arquivo grande demais (> 20 MB)".into());
    }
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    // confCons.xml costuma ser UTF-8 com BOM
    let text = String::from_utf8_lossy(&bytes);
    Ok(text.trim_start_matches('\u{feff}').to_string())
}

/// Nome da sessão como o PuTTY grava no registro (escape estilo URL).
#[cfg_attr(not(windows), allow(dead_code))]
fn putty_escape(name: &str) -> String {
    let mut out = String::new();
    for (i, b) in name.bytes().enumerate() {
        let esc = b == b' ' || b == b'\\' || b == b'*' || b == b'?' || b == b'%'
            || b < b' ' || b > b'~' || (b == b'.' && i == 0);
        if esc {
            out.push_str(&format!("%{b:02X}"));
        } else {
            out.push(b as char);
        }
    }
    out
}

/// Para cada sessão PuTTY pedida, devolve o caminho da chave (PublicKeyFile), se houver.
/// Fora do Windows não há registro: devolve vazio.
pub fn putty_session_keys(sessions: Vec<String>) -> HashMap<String, String> {
    #[allow(unused_mut)]
    let mut found = HashMap::new();
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        if let Ok(root) = hkcu.open_subkey(r"Software\SimonTatham\PuTTY\Sessions") {
            for name in sessions {
                if let Ok(k) = root.open_subkey(putty_escape(&name)) {
                    if let Ok(path) = k.get_value::<String, _>("PublicKeyFile") {
                        if !path.trim().is_empty() {
                            found.insert(name, path);
                        }
                    }
                }
            }
        }
    }
    #[cfg(not(windows))]
    let _ = sessions;
    found
}

#[cfg(test)]
mod tests {
    #[test]
    fn escape() {
        assert_eq!(super::putty_escape("AWS Prod"), "AWS%20Prod");
        assert_eq!(super::putty_escape(".x.y"), "%2Ex.y");
    }
}
