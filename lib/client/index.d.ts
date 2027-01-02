export const MAX_RANGE_BYTES: 1048576;
export interface Identity {
  key: string;
  salt?: string;
}
export interface Sources {
  trackers: string[];
}
export interface SignedRecord {
  key: string;
  salt: string;
  sequence: string;
  signature: string;
  value: string;
  infoHash: string;
}
export interface ClientError extends Error {
  code: string;
  retryable?: boolean;
  verifiedConflict?: boolean;
}
export interface Range {
  offset: number;
  length: number;
}
export interface FileEntry {
  readonly id: string;
  readonly path: readonly string[];
  readonly size: number;
  readonly infoHash: string;
  readonly offset: number;
}
export interface Protocol {
  call(value: object): any;
  verify(key: Uint8Array, payload: Uint8Array, signature: Uint8Array): boolean;
}
export interface BridgeObservation {
  provider: string;
  record: Omit<SignedRecord, 'infoHash'>;
  final?: boolean;
}
export interface Transport {
  call(
    op: string,
    args?: object,
    signal?: AbortSignal,
    onRecord?: (value: BridgeObservation) => void,
  ): Promise<any>;
  close(): void;
}
export interface Storage {
  metadata(hash: string, value?: Uint8Array): Promise<Uint8Array | undefined>;
  openDatabase(): Promise<IDBDatabase>;
  clearCache(hash?: string): Promise<void>;
  PieceStore: new (...args: any[]) => any;
  recordKey(key: string, salt: string): string;
  channel: string;
}
export interface Snapshot {
  readonly infoHash: string;
  readonly record: SignedRecord | null;
  entries(options?: { signal?: AbortSignal }): Promise<readonly FileEntry[]>;
  readRange(
    id: string,
    options: Range & { signal?: AbortSignal },
  ): Promise<Uint8Array<ArrayBuffer>>;
  prefetch(id: string, ranges: Range[], options?: { signal?: AbortSignal }): Promise<void>;
  watch(
    callback: (record: SignedRecord) => void,
    options?: { onError?: (error: ClientError) => void },
  ): () => void;
  close(): Promise<void>;
}
export interface PublicationStatus {
  active: boolean;
  state: string;
  sequence?: string;
  magnet?: string;
  catalogMagnet?: string;
  replicas: ReplicaStatus;
  acknowledged: boolean;
  verified: boolean;
  seedError?: { code: string; message: string };
  error?: { code: string; message: string };
}
export interface ReplicaStatus {
  complete: number;
  fraction: number;
  connected: number;
  unavailable: number;
  label: string;
}
export interface PublicationJob {
  status(): PublicationStatus;
  replicas(): ReplicaStatus;
  announce(): Promise<PublicationStatus>;
  close(): Promise<void>;
}
export type PublishEntry =
  | { path: string[]; name?: string; data: Blob; metadata?: never }
  | { path: string[]; metadata: Uint8Array; data?: never };
export interface PublishOptions {
  name?: string;
  entries: PublishEntry[];
  expected?: SignedRecord;
  previous?: PublicationJob;
  signer: (infoHash: Uint8Array, sequence: string) => SignedRecord;
  onStatus?: (value: PublicationStatus) => void;
  signal?: AbortSignal;
}
export interface PreparedPublication {
  readonly infoHash: string;
  readonly parts: readonly PreparedPart[];
}
export interface Client {
  prepare(options: {
    name?: string;
    entries: PublishEntry[];
    signal?: AbortSignal;
  }): Promise<PreparedPublication>;
  openPublication(options?: {
    infoHash?: string;
    signal?: AbortSignal;
    waitForFinal?: boolean;
    onDiscovery?: (value: object) => void;
  }): Promise<Snapshot>;
  watch(
    callback: (record: SignedRecord) => void,
    options?: { onError?: (error: ClientError) => void },
  ): () => void;
  publish(options: PublishOptions): Promise<PublicationJob>;
  close(): Promise<void>;
}
export function createClient(options: {
  port?: MessagePort;
  io?: Transport;
  identity?: Identity;
  sources: Sources;
  storage?: Storage;
  protocol?: Protocol;
  onProgress?: (session: string, value: object) => void;
}): Promise<Client>;
export function createStorage(options?: {
  name?: string;
  indexedDB?: IDBFactory;
  legacySalt?: string;
}): Storage;
export function loadProtocol(url?: URL | string, signal?: AbortSignal): Promise<Protocol>;
export class TorrentPort implements Transport {
  constructor(
    port: MessagePort,
    onProgress?: (session: string, value: object) => void,
    onClose?: () => void,
  );
  call(
    op: string,
    args?: object,
    signal?: AbortSignal,
    onRecord?: (value: BridgeObservation) => void,
  ): Promise<any>;
  close(): void;
}

export type SignatureVerifier = (
  key: Uint8Array,
  payload: Uint8Array,
  signature: Uint8Array,
) => boolean;
export type PreparedPart = { readonly metadata: Uint8Array; readonly kind: string } & (
  | { readonly blob: Blob; readonly infoHash?: string }
  | { readonly blob?: never; readonly infoHash: string }
);
export interface RecordState {
  record: SignedRecord | null;
  proof: SignedRecord[] | null;
  blocked: boolean;
}
export interface RecordService {
  cachedRecord(): Promise<SignedRecord | null>;
  observeRecord(record: SignedRecord): Promise<SignedRecord>;
  resolveRecord(
    sources: Sources,
    options?: {
      signal?: AbortSignal;
      io?: Transport;
      timeout?: number;
      onRecord?: (record: SignedRecord) => void | Promise<void>;
      onStatus?: (value: object) => void;
    },
  ): Promise<SignedRecord | null>;
  watchRecord(
    onChange: (state: RecordState) => void,
    onError?: (error: ClientError) => void,
  ): () => void;
  boundedBytes(response: Response, limit: number): Promise<Uint8Array>;
  rowState(value: unknown): RecordState;
  verifyRecord(value: unknown): SignedRecord;
}
export interface PublisherJob {
  readonly session: string;
  target: string;
  readonly active: boolean;
  start(
    snapshot: PreparedPublication,
    signal?: AbortSignal,
    options?: { previous?: PublisherJob; expected?: SignedRecord },
  ): Promise<PublicationStatus>;
  current(): PublicationStatus;
  announce(signal?: AbortSignal, reconcile?: boolean): Promise<PublicationStatus>;
  replication(value: ReplicaStatus): void;
  seedingError(error: ClientError): void;
  suspend(): Promise<void>;
  resume(): void;
  stop(): Promise<void>;
}
export interface PublisherEngine {
  reservePublication(options: {
    publicKey: string;
    infoHash: string;
    known?: SignedRecord;
    verify: SignatureVerifier;
    sign: (hash: Uint8Array, sequence: string) => SignedRecord;
    now?: number;
    expected?: SignedRecord;
  }): Promise<SignedRecord>;
  PublicationJob: new (options: {
    io: Transport;
    sources: Sources;
    publicKey: string;
    verify: SignatureVerifier;
    sign: (hash: Uint8Array, sequence: string) => SignedRecord;
    onStatus?: (value: PublicationStatus) => void;
  }) => PublisherJob;
}
export function createRecords(options: {
  io?: Transport;
  storage: Storage;
  identity: Required<Identity>;
  verify: SignatureVerifier;
}): RecordService;
export function createPublisher(options: {
  storage: Storage;
  identity: Required<Identity>;
  verify: SignatureVerifier;
  records: RecordService;
}): PublisherEngine;
