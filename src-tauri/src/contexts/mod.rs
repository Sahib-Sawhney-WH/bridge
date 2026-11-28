pub mod az;
pub mod kube;
pub mod pac;
pub mod store;

use std::sync::Mutex;

use serde::Serialize;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "state", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AzState {
    Missing,
    SignedOut,
    SignedIn { tenant_id: String, tenant_name: Option<String>, subscription_id: String, subscription_name: String, user: String },
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "state", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum PacState {
    Missing,
    SignedOut,
    SignedIn { profile_name: Option<String>, user: String, environment_name: Option<String>, environment_url: Option<String> },
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "state", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum KubeState {
    Missing,
    NoContext,
    Active { context: String, cluster: Option<String>, namespace: Option<String> },
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KubeContext {
    pub name: String,
    pub cluster: Option<String>,
    pub namespace: Option<String>,
    pub current: bool,
}

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppContext {
    pub az: AzState,
    pub pac: PacState,
    pub kube: KubeState,
    /// True when an organization policy production rule elevates the active context to production.
    #[serde(default, skip_serializing_if = "is_false")]
    pub policy_production: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Subscription {
    pub id: String,
    pub name: String,
    pub tenant_id: String,
    pub is_default: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PacProfile {
    pub index: u32,
    pub active: bool,
    pub name: Option<String>,
    pub user: String,
    pub cloud: Option<String>,
    pub environment_name: Option<String>,
    pub environment_url: Option<String>,
}

/// Remembers the last context the UI saw, so history rows can say where a command ran.
#[derive(Default)]
pub struct Contexts {
    last: Mutex<Option<AppContext>>,
}

impl Contexts {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn remember(&self, ctx: &AppContext) {
        if let Ok(mut l) = self.last.lock() {
            *l = Some(ctx.clone());
        }
    }

    /// Drops what the UI last saw, after a switch: until it reads the new context, history rows
    /// name no tenant rather than the previous one.
    pub fn forget(&self) {
        if let Ok(mut l) = self.last.lock() {
            *l = None;
        }
    }

    /// Returns the last context the UI saw, if any (used for synchronous policy production checks).
    pub fn last_state(&self) -> Option<AppContext> {
        self.last.lock().ok().and_then(|l| l.clone())
    }

    pub fn snapshot(&self) -> serde_json::Value {
        let Ok(l) = self.last.lock() else { return serde_json::json!({}) };
        let Some(ctx) = l.as_ref() else { return serde_json::json!({}) };
        let mut out = serde_json::Map::new();
        if let AzState::SignedIn { tenant_name, tenant_id, subscription_name, .. } = &ctx.az {
            out.insert("tenant".into(), tenant_name.clone().unwrap_or_else(|| tenant_id.clone()).into());
            out.insert("subscription".into(), subscription_name.clone().into());
        }
        if let PacState::SignedIn { environment_name: Some(env), .. } = &ctx.pac {
            out.insert("environment".into(), env.clone().into());
        }
        if let KubeState::Active { context, .. } = &ctx.kube {
            out.insert("kubeContext".into(), context.clone().into());
        }
        serde_json::Value::Object(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_to_the_shape_the_ui_expects() {
        let ctx = AppContext {
            az: AzState::SignedIn {
                tenant_id: "t".into(),
                tenant_name: None,
                subscription_id: "s".into(),
                subscription_name: "Sub".into(),
                user: "u".into(),
            },
            pac: PacState::SignedOut,
            kube: KubeState::Active { context: "aks-prod".into(), cluster: Some("c1".into()), namespace: None },
            policy_production: false,
        };
        let v = serde_json::to_value(&ctx).unwrap();
        assert_eq!(v["az"]["state"], "signedIn");
        assert_eq!(v["az"]["subscriptionName"], "Sub");
        assert!(v["az"]["tenantName"].is_null());
        assert_eq!(v["pac"]["state"], "signedOut");
        assert_eq!(v["kube"]["state"], "active");
        assert_eq!(v["kube"]["context"], "aks-prod");
    }

    #[test]
    fn snapshot_names_where_commands_run() {
        let c = Contexts::new();
        assert_eq!(c.snapshot(), serde_json::json!({}));
        c.remember(&AppContext {
            az: AzState::SignedIn {
                tenant_id: "t".into(),
                tenant_name: Some("Northwind".into()),
                subscription_id: "s".into(),
                subscription_name: "Sub".into(),
                user: "u".into(),
            },
            pac: PacState::SignedIn { profile_name: None, user: "u".into(), environment_name: Some("Dev".into()), environment_url: None },
            kube: KubeState::Active { context: "aks-prod".into(), cluster: None, namespace: None },
            policy_production: false,
        });
        let s = c.snapshot();
        assert_eq!(s["tenant"], "Northwind");
        assert_eq!(s["subscription"], "Sub");
        assert_eq!(s["environment"], "Dev");
        assert_eq!(s["kubeContext"], "aks-prod");
        // After a switch the old tenant must not be recorded against the next run.
        c.forget();
        assert_eq!(c.snapshot(), serde_json::json!({}));
    }
}
