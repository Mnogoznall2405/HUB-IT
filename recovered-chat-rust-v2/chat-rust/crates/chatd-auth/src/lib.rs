#![forbid(unsafe_code)]

use chatd_core::domain::UserId;
use chatd_store::{ChatStore, StoreError};
use jsonwebtoken::{decode, Algorithm, DecodingKey, Validation};
use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthPrincipal {
    pub user_id: UserId,
    pub username: String,
    pub role: String,
    pub session_id: String,
    pub jti: Option<String>,
    pub device_id: Option<String>,
}

#[derive(Debug, Error)]
pub enum AuthError {
    #[error("could not validate credentials")]
    InvalidCredentials,
    #[error("user is not active")]
    UserInactive,
    #[error("chat.read permission denied")]
    PermissionDenied,
    #[error(transparent)]
    Store(#[from] StoreError),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct AccessClaims {
    sub: Option<String>,
    user_id: Option<i64>,
    role: Option<String>,
    session_id: Option<String>,
    jti: Option<String>,
    device_id: Option<String>,
    token_type: Option<String>,
    exp: Option<usize>,
}

#[derive(Clone)]
pub struct AccessTokenValidator {
    secret_keys: Vec<String>,
}

impl AccessTokenValidator {
    pub fn new(secret_keys: Vec<String>) -> Option<Self> {
        let keys = secret_keys
            .into_iter()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .collect::<Vec<_>>();
        if keys.is_empty() {
            None
        } else {
            Some(Self { secret_keys: keys })
        }
    }

    pub(crate) fn decode_access(&self, token: &str) -> Option<AccessClaims> {
        let normalized = token.trim();
        if normalized.is_empty() {
            return None;
        }
        let mut validation = Validation::new(Algorithm::HS256);
        validation.validate_exp = true;
        validation.required_spec_claims.remove("exp");
        for key in &self.secret_keys {
            let decoding_key = DecodingKey::from_secret(key.as_bytes());
            if let Ok(data) = decode::<AccessClaims>(normalized, &decoding_key, &validation) {
                let claims = data.claims;
                let token_type = claims
                    .token_type
                    .as_deref()
                    .unwrap_or("access")
                    .trim()
                    .to_ascii_lowercase();
                if token_type != "access" {
                    return None;
                }
                if claims
                    .sub
                    .as_deref()
                    .map(str::trim)
                    .unwrap_or("")
                    .is_empty()
                    || claims
                        .session_id
                        .as_deref()
                        .map(str::trim)
                        .unwrap_or("")
                        .is_empty()
                    || claims.user_id.unwrap_or(0) <= 0
                {
                    return None;
                }
                return Some(claims);
            }
        }
        None
    }

    pub async fn authenticate(
        &self,
        token: &str,
        store: &ChatStore,
    ) -> Result<AuthPrincipal, AuthError> {
        let claims = self
            .decode_access(token)
            .ok_or(AuthError::InvalidCredentials)?;
        let user_id = claims.user_id.unwrap_or(0);
        let session_id = claims.session_id.unwrap_or_default();
        let persisted = store
            .load_persisted_auth_state(
                user_id,
                claims.sub.as_deref().unwrap_or(""),
                session_id.trim(),
                claims.jti.as_deref(),
                claims.device_id.as_deref(),
            )
            .await?;
        if !persisted.user_exists {
            return Err(AuthError::InvalidCredentials);
        }
        if !persisted.user_active {
            return Err(AuthError::UserInactive);
        }
        if !persisted.session_exists || !persisted.session_owner_matches {
            return Err(AuthError::InvalidCredentials);
        }
        if !persisted.session_active || persisted.jti_revoked || !persisted.token_device_valid {
            return Err(AuthError::InvalidCredentials);
        }
        let touch_store = store.clone();
        let touch_session_id = session_id.clone();
        tokio::spawn(async move {
            if let Err(error) = touch_store
                .touch_session_activity(touch_session_id.trim())
                .await
            {
                tracing::warn!(error = %error, "session activity touch failed");
            }
        });
        Ok(AuthPrincipal {
            user_id: UserId(user_id),
            username: persisted.username,
            role: persisted.role,
            session_id,
            jti: claims.jti,
            device_id: claims.device_id,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use jsonwebtoken::{encode, EncodingKey, Header};

    fn token(secret: &str, token_type: &str, session_id: Option<&str>) -> String {
        let mut claims = AccessClaims {
            sub: Some("alice".into()),
            user_id: Some(1),
            role: Some("viewer".into()),
            session_id: session_id.map(str::to_string),
            jti: Some("jti-1".into()),
            device_id: None,
            token_type: Some(token_type.into()),
            exp: Some(4_102_444_800),
        };
        claims.exp = Some(4_102_444_800);
        encode(
            &Header::new(Algorithm::HS256),
            &claims,
            &EncodingKey::from_secret(secret.as_bytes()),
        )
        .unwrap()
    }

    #[test]
    fn valid_access_token_decodes_with_rotation_key() {
        let validator = AccessTokenValidator::new(vec!["current".into(), "old".into()]).unwrap();
        let jwt = token("old", "access", Some("session-1"));
        let claims = validator
            .decode_access(&jwt)
            .expect("rotation key accepted");
        assert_eq!(claims.user_id, Some(1));
    }

    #[test]
    fn ws_ticket_is_not_accepted_as_access_token() {
        let validator = AccessTokenValidator::new(vec!["secret".into()]).unwrap();
        let jwt = token("secret", "ws_auth", Some("session-1"));
        assert!(validator.decode_access(&jwt).is_none());
    }

    #[test]
    fn access_token_requires_session_id() {
        let validator = AccessTokenValidator::new(vec!["secret".into()]).unwrap();
        let jwt = token("secret", "access", None);
        assert!(validator.decode_access(&jwt).is_none());
    }
}
