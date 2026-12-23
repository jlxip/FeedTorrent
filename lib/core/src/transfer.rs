use serde::{Deserialize, Serialize};
#[derive(Clone, Default, Debug, Serialize, Deserialize)]
pub struct TorrentFile {
    pub name: String,
    pub length: u64,
    pub verified: u64,
    pub ready: bool,
}
#[derive(Clone, Default, Debug, Serialize, Deserialize)]
pub struct Transfer {
    pub is_private: bool,
    pub id: String,
    pub name: String,
    pub state: String,
    pub error: String,
    pub warning: String,
    pub active: bool,
    pub verified: u64,
    pub total: u64,
    pub progress: f64,
    pub down: u64,
    pub up: u64,
    pub peers: u32,
    pub files: Vec<TorrentFile>,
    pub save_path: String,
    pub held: bool,
    pub approval_size: Option<u64>,
    pub kind: String,
    pub post: Option<String>,
    pub pinned: bool,
    pub protected_by: Vec<String>,
    pub used_by: Vec<String>,
}
