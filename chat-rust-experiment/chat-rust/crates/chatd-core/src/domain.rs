use serde::{Deserialize, Serialize};
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct UserId(pub i64);
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChatSchema {
    Chat,
    PublicLegacy,
}
impl ChatSchema {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Chat => "chat",
            Self::PublicLegacy => "public",
        }
    }
    pub fn qualified_table(self, table: &'static str) -> String {
        assert!(!table.is_empty() && table.bytes().all(|c| c.is_ascii_lowercase() || c == b'_'));
        format!("{}.{table}", self.as_str())
    }
}
