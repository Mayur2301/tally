export interface Settings { api: string; host: string; port: number; pollSeconds: number; startWithWindows: boolean }
export interface ConnectorState { settings: Settings; deviceId?: string; authorisedCompanies: string[]; activity: string[]; cloud: string }
export interface LocalExport { company: string; from: string; to: string; voucherType: string }
export interface LocalArchive { company: string; collection: SourceCollection; period?: DateRange; refresh: boolean }
export interface ArchiveBatch { id: number; company: string; collection: string; period_from: string; period_to: string; record_count: number; current: number }
export interface ArchiveRecord { ordinal: number; sourceGuid: string | null; record: unknown }
export interface ArchivePage<T> { data: T[]; next: number | null }
export interface Connector {
  state(): Promise<ConnectorState>;
  settings(settings: Settings): Promise<ConnectorState>;
  pair(code: string): Promise<ConnectorState>;
  discover(): Promise<string[]>;
  authorise(names: string[]): Promise<void>;
  sync(): Promise<ConnectorState>;
  export(input: LocalExport): Promise<boolean>;
  archive(input: LocalArchive): Promise<void>;
  openArchive(): Promise<ArchivePage<ArchiveBatch> | null>;
  archiveBatches(after: number): Promise<ArchivePage<ArchiveBatch>>;
  archiveRecords(input: { snapshot: number; after: number; search: string }): Promise<ArchivePage<ArchiveRecord>>;
  logout(): Promise<ConnectorState>;
}
import type { DateRange, SourceCollection } from '../../../packages/types/src/index.ts';
