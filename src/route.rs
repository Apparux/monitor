use std::collections::BTreeMap;
use std::net::IpAddr;
use std::time::{Duration, Instant};

use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const CARRIERS: [&str; 3] = ["ct", "cu", "cm"];
pub const FAMILIES: [&str; 2] = ["v4", "v6"];
const LABELS: [&str; 9] = ["CN2 GIA", "CN2 GT", "163", "CTG", "9929", "4837", "CMIN2", "CMI", "unknown"];
pub const DEFAULT_REGION: &str = "福建";

// Fujian carrier resolvers (the probes send no DNS queries): https://www.51dns.com/dns/public
// The Fuzhou AS4837 interface appears at hop seven in the Taiwan trace and fifteen in the Tokyo trace.
// The nationwide Unicom IPv6 resolver can terminate in another province.
// https://blog.iks.moe/posts/google-cloud-asia-east1-network-2026/#9
// https://blog.iks.moe/posts/akamai-connected-cloud-linode-jp-tyo-3-nanode-2026/#13
// https://stat.ripe.net/data/network-info/data.json?resource=2408:8000:da01:1::b
const FUJIAN: [(&str, &str, &str); 6] = [
    ("ct", "v4", "218.85.152.99"),
    ("cu", "v4", "218.104.128.106"),
    ("cm", "v4", "211.138.151.161"),
    ("ct", "v6", "240e:14:6000::1"),
    ("cu", "v6", "2408:8000:da01:1::b"),
    ("cm", "v6", "2409:8034:2000::1"),
];

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct Target {
    pub carrier: String,
    pub family: String,
    pub host: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    pub region: String,
    pub interval_secs: u32,
    pub targets: [Target; 6],
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SettingOverrides<'a> {
    #[serde(default)]
    region: &'a str,
    #[serde(default = "default_interval_secs")]
    interval_secs: u32,
    #[serde(default)]
    targets: Vec<Target>,
}

fn default_interval_secs() -> u32 {
    43_200
}

impl Default for Config {
    fn default() -> Self {
        Self {
            region: DEFAULT_REGION.into(),
            interval_secs: default_interval_secs(),
            targets: FUJIAN.map(|(carrier, family, host)| Target {
                carrier: carrier.into(),
                family: family.into(),
                host: host.into(),
            }),
        }
    }
}

fn claim_target_slot(carrier: &str, family: &str, seen: &mut [bool; 6]) -> Result<usize> {
    let slot = FUJIAN
        .iter()
        .position(|&(c, f, _)| c == carrier && f == family)
        .context("运营商须为 ct、cu 或 cm，地址族须为 v4 或 v6")?;
    ensure!(!std::mem::replace(&mut seen[slot], true), "运营商和地址族重复");
    Ok(slot)
}

impl Config {
    pub fn from_setting(raw: &Value) -> Result<Self> {
        // The existing settings editor writes its JSON text field as a string.
        let text;
        let value = match raw {
            Value::Null => return Ok(Self::default()),
            Value::String(s) if s.trim().is_empty() => return Ok(Self::default()),
            Value::String(s) => {
                text = serde_json::from_str::<Value>(s).context("回程设置需要合法的 JSON")?;
                &text
            }
            other => other,
        };
        ensure!(value.is_object(), "回程设置需要 JSON 对象");
        let overrides = SettingOverrides::deserialize(value).context("回程设置格式错误")?;
        let region = overrides.region.trim();
        ensure!(
            region.chars().count() <= 32 && !region.chars().any(char::is_control),
            "地区名称最多 32 个字符，不能含控制字符"
        );
        ensure!(overrides.interval_secs > 0, "回程检测周期须为正数");
        let mut config = Self { interval_secs: overrides.interval_secs, ..Self::default() };
        if !region.is_empty() {
            config.region = region.to_owned();
        }
        // Complete configurations have always kept the order chosen by the caller.
        let complete = overrides.targets.len() == config.targets.len();
        let mut seen = [false; 6];
        for (index, target) in overrides.targets.into_iter().enumerate() {
            let slot = claim_target_slot(&target.carrier, &target.family, &mut seen)?;
            let t = &mut config.targets[if complete { index } else { slot }];
            *t = target;
            if let Ok(ip) = t.host.parse::<IpAddr>() {
                ensure!(ip.is_ipv6() == (t.family == "v6"), "目标地址与地址族不符");
                continue;
            }
            let host = t.host.strip_suffix('.').unwrap_or(&t.host);
            ensure!(
                host.len() <= 253
                    && host.split('.').all(|s| {
                        !s.is_empty()
                            && s.len() <= 63
                            && !s.starts_with('-')
                            && !s.ends_with('-')
                            && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                    }),
                "目标须为 IP 或域名"
            );
        }
        Ok(config)
    }

    pub fn frame(&self) -> String {
        json!({
            "method": "route.targets",
            "params": {"interval_secs": self.interval_secs, "targets": self.targets}
        })
        .to_string()
    }
}

#[derive(Debug, Deserialize, Serialize)]
pub struct Leg {
    pub carrier: String,
    pub family: String,
    pub route: Option<String>,
    pub inferred: bool,
    pub hops: Vec<String>,
    pub error: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct Batch {
    pub tested_at: i64,
    pub results: [Leg; 6],
}

impl Batch {
    pub fn parse(raw: &str) -> Result<Self> {
        ensure!(raw.trim_start().starts_with('{'), "route.result must be an object");
        let batch: Self = serde_json::from_str(raw)?;
        ensure!(batch.tested_at > 0, "invalid tested_at");
        let mut seen = [false; 6];
        for r in &batch.results {
            claim_target_slot(&r.carrier, &r.family, &mut seen)?;
            ensure!(r.route.as_deref().is_none_or(|v| LABELS.contains(&v)), "unknown route label");
            ensure!(r.route.is_some() || (r.error.is_some() && !r.inferred), "missing route or error");
            if r.error.as_deref() == Some("no_ipv6") {
                ensure!(r.family == "v6" && r.route.is_none() && r.hops.is_empty(), "invalid no_ipv6 result");
            }
            ensure!(r.error.as_ref().is_none_or(|e| e.len() <= 128), "route error too long");
            ensure!(
                r.hops.len() <= 30
                    && r.hops.iter().all(|h| {
                        h == "*" || h.parse::<IpAddr>().is_ok_and(|ip| ip.is_ipv6() == (r.family == "v6"))
                    }),
                "invalid route hops"
            );
        }
        Ok(batch)
    }
}

#[derive(Serialize)]
pub struct PublicLeg {
    pub route: Option<String>,
    pub inferred: bool,
}

#[derive(Default, Serialize)]
pub struct Summary {
    pub tested_at: i64,
    pub region: String,
    pub pending: bool,
    pub can_retest: bool,
    pub v4: Option<BTreeMap<String, PublicLeg>>,
    pub v6: Option<BTreeMap<String, PublicLeg>>,
}

pub fn can_run(last: i64, now: i64, admin: bool) -> bool {
    last == 0 || now.saturating_sub(last) >= if admin { 60 } else { 1_800 }
}

#[derive(Debug, Default)]
pub struct Run {
    pub queued: bool,
    pub requested: Option<Instant>,
}

impl Run {
    pub fn pending(&self) -> bool {
        // The agent finishes within 31s. A connected older agent may ignore route.run entirely.
        self.requested.is_some_and(|at| at.elapsed() < Duration::from_secs(60))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn partial_settings_fill_the_unspecified_fujian_targets() {
        let input = json!({"region": "", "targets": [
            {"carrier": "cm", "family": "v6", "host": "2001:db8::6"},
            {"carrier": "cu", "family": "v4", "host": "unicom.example.org"}
        ]});
        let mut expected = Config::default();
        expected.targets[5].host = "2001:db8::6".into();
        expected.targets[1].host = "unicom.example.org".into();
        for setting in [&input, &Value::String(input.to_string())] {
            let config = Config::from_setting(setting).unwrap();
            assert_eq!(config.region, "福建");
            assert_eq!(config.interval_secs, 43_200);
            assert_eq!(config.targets, expected.targets);
        }
        assert_eq!(Config::from_setting(&json!({"targets": []})).unwrap(), Config::default());
        let duplicate = json!({"targets": [input["targets"][0], input["targets"][0]]});
        assert!(Config::from_setting(&duplicate).is_err());
    }
}
