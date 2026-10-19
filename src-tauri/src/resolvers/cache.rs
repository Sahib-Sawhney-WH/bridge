//! Option lists in memory, per (context, resolver), for five minutes. Never persisted or logged.
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use super::ResolverOption;

pub const TTL: Duration = Duration::from_secs(5 * 60);

type Key = (String, String);

#[derive(Default)]
pub struct ResolverCache {
    entries: Mutex<HashMap<Key, (Instant, Vec<ResolverOption>)>>,
}

impl ResolverCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&self, context_id: &str, resolver_id: &str) -> Option<Vec<ResolverOption>> {
        self.get_at(context_id, resolver_id, Instant::now())
    }

    pub fn get_at(&self, context_id: &str, resolver_id: &str, now: Instant) -> Option<Vec<ResolverOption>> {
        let entries = self.entries.lock().ok()?;
        let (at, options) = entries.get(&(context_id.to_string(), resolver_id.to_string()))?;
        (now.saturating_duration_since(*at) < TTL).then(|| options.clone())
    }

    pub fn put(&self, context_id: &str, resolver_id: &str, options: Vec<ResolverOption>) {
        self.put_at(context_id, resolver_id, options, Instant::now());
    }

    pub fn put_at(&self, context_id: &str, resolver_id: &str, options: Vec<ResolverOption>, at: Instant) {
        if let Ok(mut entries) = self.entries.lock() {
            entries.insert((context_id.to_string(), resolver_id.to_string()), (at, options));
        }
    }

    /// Called on every context switch.
    pub fn clear(&self) {
        if let Ok(mut entries) = self.entries.lock() {
            entries.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opts() -> Vec<ResolverOption> {
        vec![ResolverOption { value: "rg-a".into(), label: None }]
    }

    #[test]
    fn entries_live_five_minutes_per_context() {
        let cache = ResolverCache::new();
        let t0 = Instant::now();
        cache.put_at("c1", "resource-group", opts(), t0);
        assert_eq!(cache.get_at("c1", "resource-group", t0 + Duration::from_secs(299)), Some(opts()));
        assert_eq!(cache.get_at("c1", "resource-group", t0 + Duration::from_secs(301)), None);
        assert_eq!(cache.get_at("c2", "resource-group", t0), None, "another context never sees it");
        assert_eq!(cache.get_at("c1", "location", t0), None);
    }

    #[test]
    fn clear_drops_everything() {
        let cache = ResolverCache::new();
        cache.put("c1", "resource-group", opts());
        assert!(cache.get("c1", "resource-group").is_some());
        cache.clear();
        assert!(cache.get("c1", "resource-group").is_none());
    }
}
