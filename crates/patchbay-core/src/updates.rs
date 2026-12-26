//! Privacy-preserving check for the latest published GitHub release.
//!
//! Sends only a plain GET with static `Accept` and `User-Agent` headers — no user, project,
//! operating system, or current-version data leaves the machine. Nothing is downloaded or installed.
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::time::Duration;
use url::Url;

pub const LATEST_RELEASE_URL: &str =
    "https://api.github.com/repos/NickGittings/Patchbay/releases/latest";
pub const RELEASES_FALLBACK_URL: &str = "https://github.com/NickGittings/Patchbay/releases";
const ALLOWED_RELEASE_PATH_PREFIX: &str = "/NickGittings/Patchbay/releases/";
const API_HOST: &str = "api.github.com";
const TIMEOUT: Duration = Duration::from_secs(10);
const MAX_REDIRECTS: usize = 3;
const MAX_BODY_BYTES: usize = 512 * 1024;
const ACCEPT_HEADER: &str = "application/vnd.github+json";
const USER_AGENT_HEADER: &str = "Patchbay";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheck {
    pub current: String,
    pub latest: String,
    pub available: bool,
    pub notes_url: String,
    pub checked_ms: u64,
}

#[derive(Debug, Deserialize)]
struct ReleasePayload {
    tag_name: String,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
}

fn validate_notes_url(raw: &str) -> String {
    let Ok(url) = Url::parse(raw) else {
        return RELEASES_FALLBACK_URL.to_owned();
    };
    if url.scheme() == "https"
        && url.host_str() == Some("github.com")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path().starts_with(ALLOWED_RELEASE_PATH_PREFIX)
    {
        return url.into();
    }
    RELEASES_FALLBACK_URL.to_owned()
}

fn allowed_api_redirect(location: &str, base: &Url) -> Result<Url> {
    let next = base
        .join(location)
        .context("Invalid redirect URL from GitHub releases API")?;
    ensure!(
        next.scheme() == "https"
            && next.host_str() == Some(API_HOST)
            && next.port().is_none()
            && next.username().is_empty()
            && next.password().is_none(),
        "Refusing redirect outside https://{API_HOST}"
    );
    Ok(next)
}

fn privacy_headers() -> [(&'static str, &'static str); 2] {
    [("Accept", ACCEPT_HEADER), ("User-Agent", USER_AGENT_HEADER)]
}

fn agent() -> ureq::Agent {
    use ureq::tls::{RootCerts, TlsConfig};
    ureq::Agent::config_builder()
        .timeout_global(Some(TIMEOUT))
        .max_redirects(0)
        .max_redirects_will_error(false)
        .http_status_as_error(false)
        .user_agent(USER_AGENT_HEADER)
        .tls_config(
            TlsConfig::builder()
                .root_certs(RootCerts::PlatformVerifier)
                .build(),
        )
        .build()
        .into()
}

/// Parse GitHub's `/releases/latest` JSON response and compare it against `current`.
///
/// # Errors
/// Fails when JSON is malformed or either version string is not valid semver.
pub fn parse_release(current: &str, bytes: &[u8], now_ms: u64) -> Result<UpdateCheck> {
    let current_clean = current.trim().strip_prefix('v').unwrap_or(current.trim());
    let current_ver = semver::Version::parse(current_clean)
        .with_context(|| format!("Invalid current version: {current}"))?;
    let payload: ReleasePayload =
        serde_json::from_slice(bytes).context("Invalid GitHub release payload")?;
    let tag_clean = payload
        .tag_name
        .trim()
        .strip_prefix('v')
        .unwrap_or(payload.tag_name.trim());
    let latest_ver = semver::Version::parse(tag_clean)
        .with_context(|| format!("Invalid release tag version: {}", payload.tag_name))?;
    let available = !payload.draft && !payload.prerelease && latest_ver > current_ver;
    let notes_url = if payload.draft || payload.prerelease {
        RELEASES_FALLBACK_URL.to_owned()
    } else {
        validate_notes_url(&payload.html_url)
    };
    Ok(UpdateCheck {
        current: current_ver.to_string(),
        latest: latest_ver.to_string(),
        available,
        notes_url,
        checked_ms: now_ms,
    })
}

/// Fetch the latest published GitHub release without sending any user or project information.
///
/// # Errors
/// Fails on network, redirect, HTTP status, size limit, or JSON/semver parsing errors.
pub fn check_latest_release(current: &str, now_ms: u64) -> Result<UpdateCheck> {
    let agent = agent();
    let mut url = Url::parse(LATEST_RELEASE_URL)?;
    for _ in 0..=MAX_REDIRECTS {
        let mut request = ureq::http::Request::builder()
            .method("GET")
            .uri(url.as_str());
        for (name, value) in privacy_headers() {
            request = request.header(name, value);
        }
        let response = agent
            .run(request.body(())?)
            .context("Could not reach GitHub releases")?;
        let status = response.status();
        if status.is_redirection() {
            let location = response
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .context("GitHub redirect lacked a Location header")?;
            url = allowed_api_redirect(location, &url)?;
            continue;
        }
        ensure!(
            status.is_success(),
            "GitHub release check returned HTTP {}",
            status.as_u16()
        );
        let mut body = Vec::new();
        let limit = u64::try_from(MAX_BODY_BYTES + 1).unwrap_or(u64::MAX);
        response
            .into_body()
            .into_reader()
            .take(limit)
            .read_to_end(&mut body)
            .context("Could not read GitHub release response")?;
        ensure!(
            body.len() <= MAX_BODY_BYTES,
            "GitHub release response exceeded size limit"
        );
        return parse_release(current, &body, now_ms);
    }
    bail!("GitHub release check redirected too many times")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_release_compares_semver_with_optional_v_prefix() {
        let body = br#"{
            "tag_name": "v0.2.0",
            "html_url": "https://github.com/NickGittings/Patchbay/releases/tag/v0.2.0",
            "draft": false,
            "prerelease": false
        }"#;
        let newer = parse_release("0.1.0", body, 123).unwrap();
        assert!(newer.available);
        assert_eq!(newer.current, "0.1.0");
        assert_eq!(newer.latest, "0.2.0");
        assert_eq!(
            newer.notes_url,
            "https://github.com/NickGittings/Patchbay/releases/tag/v0.2.0"
        );
        assert_eq!(newer.checked_ms, 123);

        let same = parse_release("0.2.0", body, 456).unwrap();
        assert!(!same.available);
        let ahead = parse_release("1.0.0", body, 789).unwrap();
        assert!(!ahead.available);

        let patch_newer = parse_release("0.1.9", body, 10).unwrap();
        assert!(patch_newer.available);
    }

    #[test]
    fn parse_release_ignores_drafts_and_prereleases() {
        let draft = br#"{"tag_name":"v2.0.0","html_url":"https://github.com/NickGittings/Patchbay/releases/tag/v2.0.0","draft":true,"prerelease":false}"#;
        let pre = br#"{"tag_name":"v2.0.0","html_url":"https://github.com/NickGittings/Patchbay/releases/tag/v2.0.0","draft":false,"prerelease":true}"#;
        assert!(!parse_release("0.1.0", draft, 1).unwrap().available);
        assert!(!parse_release("0.1.0", pre, 1).unwrap().available);
    }

    #[test]
    fn parse_release_validates_notes_url_and_falls_back() {
        for bad in [
            "https://evil.example/NickGittings/Patchbay/releases/tag/v1.0.0",
            "http://github.com/NickGittings/Patchbay/releases/tag/v1.0.0",
            "https://user:pass@github.com/NickGittings/Patchbay/releases/tag/v1.0.0",
            "https://github.com/Other/Repo/releases/tag/v1.0.0",
            "javascript:alert(1)",
        ] {
            let body = serde_json::json!({
                "tag_name": "v1.0.0",
                "html_url": bad,
                "draft": false,
                "prerelease": false,
            });
            let parsed = parse_release("0.1.0", body.to_string().as_bytes(), 1).unwrap();
            assert_eq!(parsed.notes_url, RELEASES_FALLBACK_URL, "{bad}");
        }
    }

    #[test]
    fn redirects_and_headers_stay_strict_and_private() {
        let base = Url::parse(LATEST_RELEASE_URL).unwrap();
        assert!(
            allowed_api_redirect(
                "https://api.github.com/repositories/1/releases/latest",
                &base
            )
            .is_ok()
        );
        assert!(allowed_api_redirect("https://api.github.com:8080/x", &base).is_err());
        assert_eq!(
            validate_notes_url("https://github.com:8080/NickGittings/Patchbay/releases/tag/v1"),
            RELEASES_FALLBACK_URL
        );
        assert!(allowed_api_redirect("https://evil.example/x", &base).is_err());
        assert!(allowed_api_redirect("http://api.github.com/x", &base).is_err());
        let headers = privacy_headers();
        assert_eq!(headers.len(), 2);
        assert_eq!(headers[0], ("Accept", ACCEPT_HEADER));
        assert_eq!(headers[1], ("User-Agent", "Patchbay"));
    }
}
