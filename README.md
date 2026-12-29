# FShell

> [!WARNING]
> **Em desenvolvimento.** O FShell ainda está em fase ativa de desenvolvimento: funcionalidades e formatos de configuração podem mudar entre versões, e ainda não foi validado em todos os ambientes. Use por sua conta e risco.
>
> Este repositório é público apenas para leitura. Não são aceitas contribuições externas (pull requests, issues ou commits).

Gerenciador de conexões SSH leve e rápido, com sessões em **abas verticais**. Pensado para o dia a dia com instâncias Linux na AWS.

![FShell](docs/screenshots/screenshot.png)

- **Tauri v2 + Rust** (`russh`): executável de ~5 MB, usa a webview do sistema (WebView2 no Windows, WebKit no macOS).
- **xterm.js** como terminal (o mesmo do VS Code), com 10.000 linhas de scrollback.
- Interface em TypeScript puro, sem framework.

## Funcionalidades

- Conexões salvas com nome, grupo, host, porta, usuário e cor da aba.
- Autenticação por **chave privada** (`.pem` da AWS, RSA/ED25519/ECDSA, com ou sem passphrase), **senha** ou **ssh-agent** (OpenSSH Agent / Pageant no Windows, ssh-agent no macOS).
- Senhas e passphrases **nunca são gravadas em disco**: são pedidas ao conectar e ficam só na memória da sessão (para reconectar).
- Abas verticais com status (conectando / conectado / erro / desconectado), indicador de saída nova em aba de fundo, arrastar para reordenar, botão do meio fecha.
- Várias sessões para a mesma conexão (duplicar sessão).
- Busca instantânea: `Ctrl+Shift+K`, digite parte do nome/host/grupo e **Enter** conecta no primeiro resultado.
- Keepalive a cada 15 s (evita queda por idle em NAT/ELB da AWS) e **reconexão automática** quando a conexão cai (tentativas em 2 s, 5 s, 10 s… até 1 min). Um `exit` normal não reconecta. Dá para desligar na engrenagem.
- Verificação da chave do host: na **primeira conexão** o FShell mostra o fingerprint e pergunta se você confia (a não ser que a mesma chave já esteja no `~/.ssh/known_hosts` do OpenSSH). Se a chave **mudar**, a conexão é recusada, com botão para confiar na nova chave depois de conferir (útil quando a instância é recriada com o mesmo IP). Se o `known_hosts` não puder ser lido, a conexão também é recusada.
- Links no terminal abrem no navegador do sistema, só `http(s)` e só depois de confirmar. A janela do app não navega para fora dele.
- Copiar ao selecionar e colar com o botão direito, como no PuTTY.
- Enter numa sessão caída reconecta.
- Barra superior com a sessão ativa (host, grupo, reconectar/duplicar/editar/fechar) e barra de status (tempo conectado, método de auth, tamanho do terminal, fonte).
- Tela inicial com as conexões recentes; barra lateral recolhível e redimensionável.
- **Split**: várias sessões lado a lado em grade (`Ctrl+Shift+\` ou Ctrl+clique nas abas). Com **broadcast** ligado (`Ctrl+Shift+I`), o que você digita vai para todos os painéis; desmarque "recebe" num painel para deixá-lo de fora.
- **Snippets**: comandos salvos (aba Snippets na barra lateral) que podem só digitar ou executar. A paleta `Ctrl+Shift+J` busca e envia para a sessão ativa, ou para todas com broadcast.
- **Busca no terminal** (`Ctrl+Shift+F`) com contagem e diferenciação de maiúsculas.
- **Logs de sessão**: botão de gravar na barra superior (ou "gravar todas" na engrenagem). O texto vai, sem códigos de cor, para a pasta local do app (`%LOCALAPPDATA%\dev.fshell.app\logs` no Windows, `~/Library/Application Support/dev.fshell.app/logs` no macOS), fora de Documentos para não sincronizar com OneDrive/iCloud. No macOS/Linux só o seu usuário consegue ler os arquivos.
- **Bastion / jump host**: escolha outra conexão salva como bastion em "Bastion e túneis" no diálogo da conexão. A conexão passa pelo bastion sem expor nada localmente (a senha do bastion não é suportada; use chave ou agent).
- **Túneis (port forwarding local, `-L`)**: ex. `localhost:5433 → meu-banco.rds.amazonaws.com:5432`. Podem abrir sozinhos ao conectar ou ser ligados/desligados no botão de tomada da barra superior. Reabrem após uma reconexão.

## Arquivos (SFTP)

Botão de pasta na barra superior (`Ctrl+Shift+E` / `⌘E`) abre o painel de arquivos da sessão ativa, pela mesma conexão (sem autenticar de novo; funciona via bastion e SSM).

- Ao baixar, nomes de arquivo vindos do servidor que tentem sair da pasta de destino (`../`, `/`, `\`, `C:`, nomes reservados do Windows) são recusados.
- **Arraste arquivos ou pastas** do Explorer/Finder para o painel para enviar à pasta atual, ou solte em cima de uma pasta da lista para enviar para ela.
- Duplo clique numa pasta entra; num arquivo, baixa para Downloads. Botão direito: baixar para outra pasta, renomear (`F2`), apagar (`Delete`), copiar caminho e "ir para esta pasta no terminal" (envia `cd`).
- Pastas são enviadas e baixadas com todo o conteúdo. As transferências mostram progresso e velocidade e podem ser canceladas.
- Seleção múltipla com Ctrl/⌘ e Shift; arquivos ocultos ficam escondidos até clicar em "Mostrar ocultos".

## Gates para agentes de IA (MCP)

Aba **Gates** na barra lateral. Um Gate libera um servidor para agentes de IA (Claude Code, Claude Desktop, Cursor…) via MCP, com regras. O agente **só enxerga os Gates**: nunca suas conexões, chaves ou senhas.

- Cada Gate aponta para uma conexão salva e pode ter **usuário e chave próprios** (recomendado: um usuário só para agentes no servidor). Bastion e SSM funcionam.
- Políticas (Gates novos começam em **Só leitura**):
  - **Só leitura**: nega por padrão. Só passam comandos da lista de leitura (`ls`, `cat`, `tail`, `grep`, `df`, `ps`, `systemctl status`, `docker logs`, `kubectl get`…), um por vez, com pipes `|` e redirecionamento só para `/dev/null`. São recusados: `;` `&&` `||` `&`, `$` e crases, barra invertida, `<` `>` para arquivo, `{}` `[]` `()` `#`, caminho no nome do comando, variáveis de ambiente (exceto `LANG`/`LC_*`/`TZ`) e opções que escrevem ou alteram algo (`sort -o`, `find -delete/-exec`, `ip link set`, `date -s`, `sysctl -w/-p`, `journalctl --vacuum`, `yum history undo`, `kubectl get secrets`…). Subcomandos vêm antes das opções (`systemctl status nginx --no-pager`).
  - **Pedir aprovação**: leitura roda direto; o resto abre um popup no FShell com o comando e o motivo, e você aprova ou nega (nega sozinho em 2 min).
  - **Livre**: roda tudo. Em conexões de produção (cor vermelha ou "prod" no nome/grupo) vale como "Pedir aprovação".
- **Só runbooks**: o agente só pode rodar snippets marcados "Agentes de IA podem usar". Runbooks seguem a política do Gate: se alteram o servidor, são bloqueados em Gates só leitura e pedem aprovação nos demais.
- Lista de comandos extras liberados por Gate: o comando precisa ser **exatamente** igual (ex.: `systemctl restart nginx`), ou terminar com ` *` para aceitar argumentos (ex.: `journalctl -u api *`). Há um campo para testar se um comando roda direto, pede aprovação ou é bloqueado.
- **Pausar todos** (chave geral), timeout por Gate e **Atividade**: log de tudo que os agentes pediram (permitido, aprovado, negado, bloqueado), em `gates-audit.jsonl`.
- **Conectar agente** mostra o comando pronto. Exemplo no Claude Code:
  ```
  claude mcp add fshell -- "C:\caminho\fshell.exe" mcp
  ```
  No Claude Desktop/Cursor: `{"mcpServers": {"fshell": {"command": "<caminho do fshell>", "args": ["mcp"]}}}`.
- Ferramentas MCP: `list_gates`, `run_command` (gate, command, reason), `list_snippets`, `run_snippet`.
- O FShell precisa estar **aberto** para os Gates funcionarem: o processo MCP recebe Gates, snippets e conexões da memória do app, não dos arquivos. Assim, editar `gates.json`/`snippets.json`/`connections.json` por fora enquanto o app está aberto não muda o que os agentes podem fazer.
- **Limite importante**: um agente que tem terminal no seu computador (Claude Code, Cursor) roda com o seu usuário e consegue ler suas chaves `.pem` e usar `ssh` direto, sem passar pelo FShell. Os Gates protegem de verdade agentes sem acesso ao disco (Claude Desktop) ou agentes rodando em sandbox/contêiner/outro usuário do sistema. Em qualquer caso, use no Gate um **usuário próprio no servidor, sem sudo**: é a barreira mais forte.

## Importar do mRemoteNG

Clique no ícone de download ao lado do **+** (ou em "Importar do mRemoteNG" na tela inicial) e escolha o `confCons.xml` (o padrão é `%APPDATA%\mRemoteNG\confCons.xml`).

- Só conexões SSH1/SSH2 entram; RDP, VNC etc. são ignoradas.
- As pastas viram grupos (`AWS / Produção`), e a herança de usuário e porta das pastas é respeitada.
- No Windows, se a conexão usa uma sessão PuTTY com chave (`.ppk`), a chave é encontrada pelo registro e usada automaticamente. Arquivos `.ppk` funcionam direto, com ou sem passphrase.
- Para as conexões sem chave você pode indicar uma chave padrão (ex.: o `.pem` da AWS); sem chave, elas pedem senha ao conectar.
- Conexões que já existem (mesmo host, porta e usuário) são puladas, e as de grupos/nomes com "prod" ganham a cor vermelha.
- Senhas não são importadas. Se o arquivo estiver todo criptografado, desmarque "Criptografar arquivo de conexões completo" nas opções do mRemoteNG.

## Importar da AWS (EC2) e SSM

No botão de importar, escolha **Instâncias EC2 (AWS)**. O FShell usa o **AWS CLI v2** já instalado e os perfis de `~/.aws` (inclusive SSO).

- Escolha o perfil e a região e clique em **Buscar**. As instâncias Linux aparecem com nome (tag `Name`), IP e estado, e as que já existem são marcadas.
- Conectar por **IP privado**, **IP público** ou **SSM Session Manager**.
- Agrupar por perfil/região ou por uma tag (ex.: `Env`, `Projeto`).
- Chave: se na pasta da chave escolhida existir `<nome-do-par>.pem` (ou `.ppk`), ela é usada para as instâncias daquele par de chaves.
- **SSM**: o SSH passa por `aws ssm start-session --document-name AWS-StartSSHSession`, então não precisa de IP acessível, VPN, bastion nem porta 22 aberta. Requer o [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html) instalado e o SSM Agent + IAM role `AmazonSSMManagedInstanceCore` na instância. A autenticação SSH continua sendo pela chave.
- Também dá para ligar o SSM em qualquer conexão em Editar conexão → "Bastion, SSM e túneis".
- Se a sessão SSO expirou, o app avisa para rodar `aws sso login --profile <perfil>`.

## Atalhos

| Windows | macOS | Ação |
|---|---|---|
| `Ctrl+Shift+K` | `⌘K` | Buscar / abrir conexão |
| `Ctrl+Shift+N` | `⌘N` | Nova conexão |
| `Ctrl+Shift+W` | `⌘W` | Fechar sessão |
| `Ctrl+Shift+D` | `⌘D` | Duplicar sessão |
| `Ctrl+Shift+R` | `⌘R` | Reconectar |
| `Ctrl+Shift+1…9` | `⌘1…9` | Ir para a aba |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | idem | Próxima / anterior |
| `Ctrl+Shift+B` | `⌘B` | Mostrar / ocultar barra lateral |
| `Ctrl+Shift+\` | `⌘\` | Split |
| `Ctrl+Shift+I` | `⌘I` | Broadcast (digitar em todos os painéis) |
| `Ctrl+Shift+J` | `⌘J` | Enviar snippet |
| `Ctrl+Shift+F` | `⌘F` | Buscar no terminal |
| `Ctrl+Shift+E` | `⌘E` | Painel de arquivos (SFTP) |
| `Ctrl+clique` na aba | `⌘+clique` | Pôr / tirar a aba do split |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | `⌘=` / `⌘-` / `⌘0` | Tamanho da fonte do terminal |
| `Ctrl+Shift+C` / `V` | `⌘C` / `⌘V` | Copiar / colar |

## Onde ficam os dados

`connections.json`, `known_hosts`, `snippets.json`, `settings.json`, `gates.json` e `gates-audit.jsonl` ficam no diretório de configuração do app:

- Windows: `%APPDATA%\dev.fshell.app\`
- macOS: `~/Library/Application Support/dev.fshell.app/`

## Rodar em desenvolvimento

Pré-requisitos: Node 20+, Rust (stable) e os [pré-requisitos do Tauri](https://v2.tauri.app/start/prerequisites/) (no Windows: Build Tools do Visual Studio com "Desenvolvimento para desktop com C++").

```bash
npm install
npm run tauri dev
```

## Gerar o executável

```bash
npm run tauri build
```

- Windows: instalador `.msi` / `.exe` em `src-tauri/target/release/bundle/`.
- macOS: `.app` / `.dmg` em `src-tauri/target/release/bundle/`.

Build portátil para Windows a partir do Linux/macOS (sem instalador; distribua o `fshell.exe` junto com o `WebView2Loader.dll`):

```bash
rustup target add x86_64-pc-windows-gnu   # precisa do mingw-w64
npx tauri build --target x86_64-pc-windows-gnu --no-bundle
```

## Releases para Windows

O workflow `.github/workflows/release.yml` gera o release do Windows x64 no GitHub, com o instalador (`.exe`), o `.msi` e um zip portátil (só o `fshell.exe`, sem instalar).

1. Suba a versão em `package.json`, `src-tauri/Cargo.toml` e `src-tauri/tauri.conf.json` (ex.: `0.8.0`) e faça o push para a `main`.
2. Dispare o release de um destes jeitos:
   - pelo GitHub: **Actions → release → Run workflow**, na branch `main`, com a tag `v0.8.0` (a tag é criada sozinha);
   - pelo git: `git tag v0.8.0 && git push origin v0.8.0`.

A tag precisa bater com a versão do `tauri.conf.json`, senão o workflow para logo no começo. O release fica como rascunho enquanto o build roda e é publicado quando todos os arquivos subiram.

## Estrutura

```
src/                 front-end (TypeScript)
  main.ts            sidebar, abas, conexões, atalhos, diálogos
  session.ts         uma sessão = um xterm.js + estado da conexão
  api.ts             chamadas ao backend
  snippets.ts        snippets e paleta
  importer.ts        importação do mRemoteNG
  ec2.ts             importação de instâncias EC2
  sftp.ts            painel de arquivos (SFTP)
  gates.ts           Gates: lista, edição, aprovação, atividade
src-tauri/src/
  lib.rs             comandos Tauri
  ssh.rs             conexão SSH (russh), autenticação, known_hosts, keepalive
  store.rs           persistência das conexões
  sessionlog.rs      gravação da sessão em arquivo (sem ANSI)
  import.rs          leitura do confCons.xml / chaves do PuTTY
  aws.rs             AWS CLI: listar EC2, perfis, SSH via SSM
  sftp.rs            painel de arquivos: listar, enviar, baixar, apagar
  gates.rs           Gates: políticas, allowlist de leitura, auditoria
  mcp.rs             `fshell mcp`: servidor MCP para agentes de IA
```

## Próximos passos possíveis

- Importar do `~/.ssh/config`

## Licença

Copyright 2026 Rafael (RafaelD-B). Distribuído sob a [Apache License 2.0](LICENSE).
