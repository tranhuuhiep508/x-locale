export type Layout = 'flat' | 'modular';
export type Stage = 'draft' | 'public';

export interface Overrides {
  outputDir?: string;
  layout?: Layout;
  stage?: Stage;
  locales?: string;
}

export interface PushOptions {
  full?: boolean;
  dryRun?: boolean;
  force?: boolean;
  targetsOnly?: boolean;
  all?: boolean;
}

export interface Config {
  api_url: string;
  api_key: string;
  project: string;
  base_language: string;
  web_url: string;
  output_dir: string;
  locales: string[];
  stage: Stage;
  layout: Layout;
  manifest: boolean;
}

export type Strings = Record<string, string>;
export type LocaleMaps = Record<string, Strings>;
export type Catalog = Map<string, Strings>;
export type Values = Map<string, string>;

export interface SyncState {
  layout: Layout;
  stage: Stage;
  allow_duplicate_keys?: boolean;
  base_language: string;
  locales: string[];
  pending_remove: string[];
  tombstones: string[];
}

export interface Manifest {
  modules: string[];
  locales: string[];
  base_language: string;
  content_hash?: string;
}

export type CatalogExport =
  | { layout: 'flat'; maps: LocaleMaps }
  | {
      layout: 'modular';
      modules: Record<string, LocaleMaps>;
      unassigned: LocaleMaps;
      manifest: Manifest;
    };

export interface SourceVersion {
  string_id: string;
  source_revision: number;
}

export type ExpectedSources = Record<string, (SourceVersion & { source_hash: string }) | null>;

export interface Snapshot {
  data: CatalogExport;
  state: SyncState;
  locale?: string;
}

export type ImportPayload = { base_language: string } & (
  { strings: Strings } | { modules: Record<string, LocaleMaps> }
);

export type Change = 'create' | 'update' | 'orphan';
export interface ImportResult {
  created: number;
  updated: number;
  dry_run: boolean;
  total?: number;
  batch_id?: unknown;
  diff?: Partial<Record<Change, unknown[] | null> & Record<`${Change}_count`, number | null>> | null;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
