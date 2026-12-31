import type { PublishingState } from './publishing.js';
export interface OrganizationNode {
  key: string;
  parent: string | null;
  archived: boolean;
}
export interface ImagePreferences {
  automatic: boolean;
  posts: Record<string, 'always' | 'ask'>;
}
export interface Settings {
  browser_gateways?: string[];
  browser_dht_mode?: 'automatic' | 'manual';
  dht_bridge?: 'disabled' | 'read_only' | 'read_write';
  dht_gateway: { enabled: boolean; listen: string; allow_publish: boolean };
  download_dir: string;
  peer_port: number;
  seed_by_default: boolean;
  webtorrent_trackers: string[];
  webtorrent_stun_server: string;
}
export interface TorrentFile {
  name: string;
  length: number;
  verified: number;
  ready: boolean;
}
export interface Peer {
  address: string;
  port: number;
  connected: boolean;
  down: number;
  up: number;
  country: string | null;
}
export interface PeersData {
  id: string;
  peers: Peer[];
}
export interface Transfer {
  is_private?: boolean;
  id: string;
  name: string;
  state: string;
  error: string;
  warning: string;
  active: boolean;
  verified: number;
  total: number;
  progress: number;
  down: number;
  up: number;
  peers: number;
  files: TorrentFile[];
  save_path: string;
  held: boolean;
  can_resume?: boolean;
  approval_size: number | null;
  kind: string;
  post: string | null;
  pinned: boolean;
  protected_by: string[];
  used_by: string[];
}
export type InspectedSource =
  | { ok: true; kind: 'post'; magnet: string; id: string }
  | { ok: true; kind: 'torrent'; uri: string; id: string };
export type SourceOrigin =
  | { kind: 'own'; id: string; instance?: string }
  | { kind: 'catalog'; parent: string; index?: number };
export interface PostOrigin {
  subscription?: string;
  instance?: string;
}
export type RemovalTarget =
  | { kind: 'post'; post_kind: 'own' | 'followed'; id: string }
  | { kind: 'unpin'; id: string }
  | { kind: 'torrent'; id: string; delete_files: boolean };
export interface RemovalPreview {
  revision: string;
  target: RemovalTarget;
  deleting: string[];
  shared: string[];
  protected: string[];
  bytes: number;
  names: string[];
  shared_names: string[];
  protected_names: string[];
  used_by?: string[];
}
export interface Cleanup {
  id: number;
  target: RemovalTarget | { kind: 'mirror'; id: string };
  detached: boolean;
  remaining: string[];
  error: string;
}
export interface LibraryPost {
  post_kind: 'own' | 'followed';
  id: string;
  name: string;
  representative: string | null;
  catalog_ids: string[];
  state: string;
  error: string;
}
export interface PostVersion {
  id: string;
  name: string;
  total: number;
  created_at: number | null;
  updated_at: number | null;
  state: string;
  error: string;
  ready: boolean;
  pinned: boolean;
}
export interface PostHistoryData {
  post_kind: 'own' | 'followed';
  id: string;
  versions: PostVersion[];
}
export interface Capabilities {
  mirror: boolean;
  private_torrents: boolean;
  external_files: boolean;
  file_action: 'reveal' | 'download';
  full_backup: boolean;
  seed_setting: boolean;
  peer_port: boolean;
  download_directory: boolean;
  gateway_server: boolean;
  gateway_client: boolean;
  application_update: boolean;
}
export interface Snapshot {
  snapshot_epoch?: string;
  subscriptions?: Record<string, string>;
  snapshot_serial?: number;
  initial_post?: string | null;
  editable_posts?: string[];
  application_version: string;
  capabilities: Capabilities;
  dht_gateway?: { running: boolean; listen: string; error: string };
  library_posts: LibraryPost[];
  image_preferences: ImagePreferences;
  publisher_names: Record<string, string>;
  cleanup: Cleanup[];
  publishing: PublishingState;
  organization: { revision: string; nodes: OrganizationNode[]; error: string };
  engine: string;
  transfers: Transfer[];
  settings: Settings;
  storage_progress?: string;
  dht_nodes: number;
  listen_port: number;
  warning: string;
  ready: boolean;
  posts: Post[];
  post_error: string;
  post_time_ms: number;
  news_unread: number;
  news_revision: string;
}
export interface ContentFile extends TorrentFile {
  index: number;
}
export interface ContentData {
  is_private?: boolean;
  created_at?: number | null;
  updated_at?: number | null;
  id: string;
  name?: string;
  total: number | null;
  kind: string;
  files: ContentFile[];
  entries: PostEntry[];
  count: number;
  offset: number;
  body: import('./markdown.js').MarkdownNode | null;
  body_state: 'metadata' | 'absent' | 'pending' | 'ready' | 'error';
  body_error: string;
  error: string;
  source?: number[];
  source_uri?: string;
  source_index?: number;
  catalog_magnet?: string | null;
  previous?: string | null;
  archive?: string | null;
}
export type HistoryPointer = 'previous' | 'archive';
export type Command =
  | { type: 'read_catalog_entry'; id: string; path: string }
  | { type: 'read_link_targets'; id: string; post?: string; paths: string[] }
  | { type: 'set_publisher_name'; key: string; name: string }
  | { type: 'recover_profile' }
  | { type: 'prepare_post_edit'; id: string; instance?: string }
  | { type: 'take_initial_post' }
  | { type: 'read_post_version'; post: string; catalog: string; sequence?: string | null }
  | { type: 'read_post_history'; post_kind: 'own' | 'followed'; id: string }
  | { type: 'read_peers'; id: string }
  | {
      type: 'set_image_preferences';
      include_settings?: boolean;
      instance?: string;
      subscription?: string;
      expected?: { policy: 'always' | 'ask' | null; owned: boolean };
      update:
        | { scope: 'global'; automatic: boolean }
        | { scope: 'post'; id: string; policy: 'always' | 'ask' | null };
    }
  | ({ type: 'preview_removal'; target: RemovalTarget } & PostOrigin)
  | (PostOrigin & {
      type: 'delete_post';
      post_kind: 'own' | 'followed';
      id: string;
      revision: string;
    })
  | { type: 'set_pin'; id: string; pinned: boolean; revision?: string }
  | { type: 'retry_cleanup'; id: number }
  | PostCommand
  | {
      type: 'read_content';
      id: string;
      parent?: string;
      index?: number;
      pointer?: HistoryPointer;
      offset: number;
    }
  | {
      type: 'add_magnet';
      uri: string;
      origin?: SourceOrigin;
    }
  | {
      type: 'add_torrent';
      data: number[];
      origin?: SourceOrigin;
    }
  | {
      type: 'organize_post';
      revision: string;
      key: string;
      action: 'move' | 'archive' | 'restore';
      parent: string | null;
      before: string | null;
    }
  | {
      type: 'pause' | 'resume';
      id: string;
    }
  | {
      type: 'remove';
      id: string;
      delete_files: boolean;
      revision?: string;
    }
  | {
      type: 'reveal';
      id: string;
      file: number | null;
    }
  | { type: 'storage_list' }
  | { type: 'storage_plan'; path: string }
  | { type: 'storage_recover'; id: string; data?: number[] }
  | { type: 'storage_open' | 'storage_delete'; id: string }
  | {
      type: 'configure';
      include_settings?: boolean;
      settings: Settings;
      expected?: Settings;
      move_existing?: boolean;
      move_revision?: string;
    };

export type PostMode =
  'current_catalog' | 'mirror_catalogs' | 'latest_recursive_mirror' | 'mirror_all';
export interface PostConfig {
  name: string;
  mode: PostMode;
  automatic_limit: number | null;
}
export interface Catalog {
  id: string;
  name: string;
  total: number;
  state: string;
  error: string;
  ready: boolean;
  previous: string | null;
  archive: string | null;
  foreign_post: string | null;
  count: number;
  indexed: number;
}
export interface Post {
  local_name: string;
  id: string;
  name: string;
  magnet: string;
  mode: PostMode;
  automatic_limit: number | null;
  sequence: string | null;
  head_sequence?: string;
  head: string | null;
  available: string | null;
  state: string;
  error: string;
  update_peers: number;
  last_checked_ms: number | null;
  catalogs: Catalog[];
  mirror_status: string;
}
export interface PostEntry {
  index: number;
  source_name: string;
  name: string;
  length: number;
  kind: string;
  infohash: string | null;
  total: number | null;
  state: string;
  error: string;
  post_magnet: string | null;
  files: { name: string; length: number }[];
}
export interface CatalogPage {
  created_at?: number | null;
  updated_at?: number | null;
  catalog: Catalog;
  entries: PostEntry[];
  offset: number;
  total: number;
}
export type PostCommand =
  | { type: 'news_page'; offset: number; anchor: string | null; hide_read?: boolean }
  | {
      type: 'mark_catalog_read';
      post: string;
      catalog: string;
      sequence: string | null;
      through?: string;
    }
  | { type: 'read_catalog_body'; post: string; catalog: string }
  | {
      type: 'inspect_source';
      uri: string;
    }
  | {
      type: 'follow_post';
      uri: string;
      config: PostConfig;
    }
  | {
      type: 'configure_post';
      subscription?: string;
      expected?: Partial<PostConfig>;
      id: string;
      config: PostConfig;
    }
  | {
      type: 'unfollow_post' | 'refresh_post';
      id: string;
    }
  | {
      type: 'open_catalog';
      post: string;
      id: string;
    }
  | {
      type: 'download_entry';
      post: string;
      catalog: string;
      index: number;
    }
  | {
      type: 'approve_transfer';
      id: string;
    }
  | {
      type: 'reveal_entry';
      catalog: string;
      index: number;
    }
  | {
      type: 'catalog_page';
      post: string;
      catalog: string;
      offset: number;
    };

export interface NewsEntry {
  post: string;
  sequence: string;
  catalog: string;
  post_name: string;
  name: string;
  detected_ms: number | null;
  read: boolean;
  ready: boolean;
  state: string;
  error: string;
}
export interface NewsPage {
  entries: NewsEntry[];
  offset: number;
  total: number;
  anchor: string;
}
