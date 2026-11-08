import { Channel, invoke } from "@tauri-apps/api/core";

export type AuthMethod = "key" | "password" | "agent";

export interface Connection {
  id: string;
  name: string;
  group: string;
  host: string;
  port: number;
  user: string;
  auth: AuthMethod;
  keyPath?: string | null;
  color?: string | null;
  /** Conexão salva usada como bastion */
  jumpId?: string | null;
  forwards?: Forward[];
  /** Instância EC2 (importada da AWS) */
  instanceId?: string | null;
  awsProfile?: string | null;
  awsRegion?: string | null;
  /** Conectar pelo SSM Session Manager */
  viaSsm?: boolean;
}

export interface AwsProfile {
  name: string;
  region: string | null;
}

export interface Ec2Instance {
  id: string;
  name: string;
  state: string;
  privateIp: string | null;
  publicIp: string | null;
  keyName: string | null;
  platform: string;
  az: string;
  tags: Record<string, string>;
}

export interface Forward {
  id: string;
  name: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
  auto: boolean;
}

export type SessionEvent =
  | { type: "status"; status: "connecting" | "authenticating" | "connected" }
  | { type: "info"; message: string }
  | { type: "needSecret"; kind: "password" | "passphrase" }
  | { type: "error"; message: string; code: string | null }
  | { type: "closed"; reason: string; dropped: boolean }
  | { type: "log"; path: string | null }
  | { type: "tunnel"; id: string; active: boolean; error: string | null }
  | { type: "hostKey"; host: string; port: number; algorithm: string; fingerprint: string; mismatch: boolean };

export const api = {
  listConnections: () => invoke<Connection[]>("list_connections"),
  saveConnection: (conn: Connection) => invoke<Connection>("save_connection", { conn }),
  deleteConnection: (id: string) => invoke<void>("delete_connection", { id }),
  forgetHostKey: (host: string, port: number) => invoke<void>("forget_host_key", { host, port }),

  connect(
    sessionId: string,
    connId: string,
    secret: string | null,
    trusted: string[],
    cols: number,
    rows: number,
    log: boolean,
    onData: (data: Uint8Array) => void,
    onEvent: (ev: SessionEvent) => void,
  ) {
    const dataCh = new Channel<ArrayBuffer>();
    dataCh.onmessage = (buf) => onData(new Uint8Array(buf));
    const evCh = new Channel<SessionEvent>();
    evCh.onmessage = onEvent;
    return invoke<void>("ssh_connect", {
      sessionId,
      connId,
      secret,
      trusted,
      cols,
      rows,
      log,
      onData: dataCh,
      onEvent: evCh,
    });
  },

  // Bytes crus no corpo da requisição: nada de JSON a cada tecla
  write: (sessionId: string, data: Uint8Array) =>
    invoke<void>("ssh_write", data, { headers: { "session-id": sessionId } }),
  resize: (sessionId: string, cols: number, rows: number) =>
    invoke<void>("ssh_resize", { sessionId, cols, rows }),
  setLog: (sessionId: string, on: boolean) => invoke<void>("ssh_set_log", { sessionId, on }),
  tunnel: (sessionId: string, forward: Forward, on: boolean) => invoke<void>("ssh_tunnel", { sessionId, forward, on }),
  awsProfiles: () => invoke<AwsProfile[]>("aws_profiles"),
  ec2List: (profile: string, region: string) => invoke<Ec2Instance[]>("aws_ec2_list", { profile, region }),
  filesExist: (paths: string[]) => invoke<boolean[]>("files_exist", { paths }),
  logsDir: () => invoke<string>("open_logs_dir"),
  close: (sessionId: string) => invoke<void>("ssh_close", { sessionId }),
};
