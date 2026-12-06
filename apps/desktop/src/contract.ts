export interface Settings { api: string; host: string; port: number; pollSeconds: number; startWithWindows: boolean }
export interface ConnectorState { settings: Settings; deviceId?: string; authorisedCompanies: string[]; activity: string[]; cloud: string }
export interface LocalExport { company: string; from: string; to: string; voucherType: string }
export interface Connector {
  state(): Promise<ConnectorState>;
  settings(settings: Settings): Promise<ConnectorState>;
  pair(code: string): Promise<ConnectorState>;
  discover(): Promise<string[]>;
  authorise(names: string[]): Promise<void>;
  sync(): Promise<ConnectorState>;
  export(input: LocalExport): Promise<boolean>;
  logout(): Promise<ConnectorState>;
}
