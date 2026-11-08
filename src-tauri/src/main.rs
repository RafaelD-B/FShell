// Evita abrir uma janela de console extra no Windows em release
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `fshell mcp`: servidor MCP dos Gates para agentes de IA (stdin/stdout, sem janela)
    if std::env::args().nth(1).as_deref() == Some("mcp") {
        return fshell_lib::run_mcp();
    }
    fshell_lib::run()
}
