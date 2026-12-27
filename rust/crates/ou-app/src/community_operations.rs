//! Community edition's installation-wide diagnostics and governance API.

use std::{future::Future, sync::Arc, time::Duration};

use axum::{
    body::Bytes,
    extract::{rejection::QueryRejection, Path, Query, Request, State},
    http::{header, HeaderMap, HeaderValue},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Extension, Json, Router,
};
use ou_admin::{
    answers::{exception_answer, exception_answer_with_details, express_body, request_id},
    health_actions::SessionConfirmation,
    master_admin_auth::{master_admin_of, MasterAdminPrincipal},
    AdminState,
};
use ou_config::EnvSource;
use ou_db_pg::{PermissionRefreshRelay, PermissionRefresher};
use ou_model_hooks::{
    cache_generations::{bump_cache_generation, DEFAULT_GENERATION_TTL},
    custom_role_sync::API_KEY_PERMISSIONS_GENERATION_NAMESPACE,
    HookCache,
};
use ou_wire::ExceptionCode;
use serde::Deserialize;
use serde_json::Value;
use sqlx::PgPool;
use uuid::Uuid;

mod audit;
mod database_query;
mod diagnostics;

const READ_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone)]
struct StateData {
    admin: AdminState,
    sessions: Arc<dyn SessionConfirmation>,
    available: bool,
    audit_enabled: bool,
    permission_cache: (PermissionRefreshRelay, Arc<dyn HookCache>),
    database_query: Arc<database_query::Console>,
    diagnostics: Arc<diagnostics::Diagnostics>,
}

pub(crate) fn router(
    admin: AdminState,
    sessions: Arc<dyn SessionConfirmation>,
    env: &EnvSource,
    edition: &crate::edition::Edition,
    permission_cache: (PermissionRefreshRelay, Arc<dyn HookCache>),
) -> Router {
    let state = StateData {
        admin,
        sessions,
        available: !edition.is_enterprise() && !crate::billing_enabled(env),
        audit_enabled: crate::enterprise::audit::community_audit_history_enabled(
            env,
            edition.is_enterprise(),
        ),
        permission_cache,
        database_query: Arc::new(database_query::Console::from_env(env)),
        diagnostics: Arc::new(diagnostics::Diagnostics::default()),
    };

    Router::new()
        .route("/api/community-operations/health", get(health))
        .route("/api/community-operations/query", post(query))
        .route("/api/community-operations/audit", get(audit::handle))
        .route(
            "/api/community-operations/team-compliance/{team_id}",
            get(team_compliance),
        )
        .route(
            "/api/community-operations/roles/{project_id}/apply",
            post(apply_roles),
        )
        .route(
            "/api/community-operations/database-query",
            post(database_query),
        )
        .route_layer(middleware::from_fn_with_state(state.clone(), guard))
        .with_state(state)
}

async fn guard(State(state): State<StateData>, mut request: Request, next: Next) -> Response {
    let result = authorize(&state, request.headers()).await;
    let mut response = match result {
        Ok(principal) => {
            request.extensions_mut().insert(principal);
            next.run(request).await
        }
        Err(response) => response,
    };
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn authorize(
    state: &StateData,
    headers: &HeaderMap,
) -> Result<MasterAdminPrincipal, Response> {
    let (Some(resolver), Some(pool)) = (state.admin.auth_resolver(), state.admin.postgres_pool())
    else {
        return Err(exception_answer(
            ExceptionCode::NotAuthenticatedException,
            "Unauthorized: Access token is required.",
            &request_id(headers),
        ));
    };
    let principal = master_admin_of(resolver.as_ref(), Some(pool), headers, false).await?;
    if !state.available {
        return Err(Error::not_found("Community operations are unavailable.").answer(headers));
    }
    Ok(principal)
}

#[derive(Clone, Debug)]
struct Error {
    code: ExceptionCode,
    message: String,
}

impl Error {
    fn new(code: ExceptionCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    fn bad_data(message: impl Into<String>) -> Self {
        Self::new(ExceptionCode::BadDataException, message)
    }

    fn not_found(message: impl Into<String>) -> Self {
        Self::new(ExceptionCode::NotFoundException, message)
    }

    fn unavailable(message: impl Into<String>) -> Self {
        Self::new(ExceptionCode::ServiceUnavailableException, message)
    }

    fn answer(self, headers: &HeaderMap) -> Response {
        exception_answer(self.code, &self.message, &request_id(headers))
    }
}

fn answer(headers: &HeaderMap, result: Result<Value, Error>) -> Response {
    match result {
        Ok(value) => Json(value).into_response(),
        Err(error) => error.answer(headers),
    }
}

async fn read_timeout<T>(label: &str, read: impl Future<Output = T>) -> Result<T, Error> {
    tokio::time::timeout(READ_TIMEOUT, read)
        .await
        .map_err(|_| Error::unavailable(format!("{label} did not answer within 10000\u{a0}ms.")))
}

fn canonical_uuid(value: &str) -> Option<String> {
    let id = Uuid::try_parse(value).ok()?;
    // The legacy API takes the standard hyphenated representation in either case.
    let canonical = id.to_string();
    canonical.eq_ignore_ascii_case(value).then_some(canonical)
}

fn pool(state: &StateData) -> Result<&PgPool, Error> {
    state
        .admin
        .postgres_pool()
        .ok_or_else(|| Error::unavailable("PostgreSQL is unavailable."))
}

async fn health(State(state): State<StateData>) -> Json<Value> {
    Json(state.diagnostics.health(&state.admin).await)
}

async fn query(State(state): State<StateData>, headers: HeaderMap, raw: Bytes) -> Response {
    let body = match express_body(&headers, &raw, &request_id(&headers)) {
        Ok(body) => body,
        Err(response) => return response,
    };
    answer(
        &headers,
        state.diagnostics.run(&state.admin, &body["id"]).await,
    )
}

async fn database_query(
    State(state): State<StateData>,
    headers: HeaderMap,
    raw: Bytes,
) -> Response {
    let body = match express_body(&headers, &raw, &request_id(&headers)) {
        Ok(body) => body,
        Err(response) => return response,
    };
    answer(&headers, state.database_query.run(&body).await)
}

#[derive(Default, Deserialize)]
struct TeamQuery {
    offset: Option<String>,
}

fn team_args(
    team_id: &str,
    query: Result<Query<TeamQuery>, QueryRejection>,
) -> Result<(String, i64), Error> {
    const MESSAGE: &str = "Provide a team UUID and a valid offset.";
    let id = canonical_uuid(team_id).ok_or_else(|| Error::bad_data(MESSAGE))?;
    let Query(query) = query.map_err(|_| Error::bad_data(MESSAGE))?;
    let offset = query.offset.as_deref().unwrap_or_default().trim();
    let offset = if offset.is_empty() {
        0
    } else {
        offset
            .parse::<i64>()
            .ok()
            .filter(|value| (0..=9_007_199_254_740_991).contains(value))
            .ok_or_else(|| Error::bad_data(MESSAGE))?
    };
    Ok((id, offset))
}

async fn team_compliance(
    State(state): State<StateData>,
    Path(team_id): Path<String>,
    query: Result<Query<TeamQuery>, QueryRejection>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let (team_id, offset) = team_args(&team_id, query)?;
        read_timeout(
            "Team compliance",
            crate::community_governance::team_compliance_page(pool(&state)?, &team_id, offset),
        )
        .await?
        .map_err(governance_error)
    }
    .await;
    answer(&headers, result)
}

async fn apply_roles(
    State(state): State<StateData>,
    Extension(principal): Extension<MasterAdminPrincipal>,
    Path(project_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let Some(project_id) = canonical_uuid(&project_id) else {
        return Error::bad_data("Provide a project UUID.").answer(&headers);
    };
    if let Err(refusal) = state
        .sessions
        .assert_confirmed(
            principal.user_id.as_deref(),
            principal.session_id.as_deref(),
        )
        .await
    {
        return exception_answer_with_details(
            refusal.code,
            &refusal.message,
            &refusal.details,
            &request_id(&headers),
        );
    }
    let Some(actor_id) = principal.user_id else {
        return Error::not_found("The master admin session is unavailable.").answer(&headers);
    };
    let pool = match pool(&state) {
        Ok(pool) => pool.clone(),
        Err(error) => return error.answer(&headers),
    };

    // An HTTP disconnect must not interrupt permission invalidation after commit.
    let work = ou_runtime::requests::spawn(async move {
        let result = crate::community_governance::apply_role_policy(
            &pool,
            &project_id,
            &Value::Null,
            &actor_id,
        )
        .await
        .map_err(governance_error)?;
        if ["created", "removed"]
            .iter()
            .any(|key| result[*key].as_u64().is_some_and(|count| count > 0))
        {
            let (permissions, cache) = state.permission_cache;
            tokio::join!(
                permissions.forget_permissions_of_everyone_in(&project_id),
                bump_cache_generation(
                    cache.as_ref(),
                    API_KEY_PERMISSIONS_GENERATION_NAMESPACE,
                    &project_id,
                    DEFAULT_GENERATION_TTL,
                ),
            );
        }
        Ok(result)
    });
    let result = work
        .await
        .unwrap_or_else(|_| Err(Error::unavailable("The role policy could not be applied.")));
    answer(&headers, result)
}

fn governance_error(message: String) -> Error {
    // Governance only returns messages that are safe to send to the caller.
    match message.as_str() {
        "Team not found."
        | "Project not found."
        | "Team compliance policies are disabled."
        | "Community role policies are disabled."
        | "There is no policy for this team."
        | "There is no role policy for this project."
        | "The master admin session is unavailable." => Error::not_found(message),
        "The team compliance database operation failed."
        | "The role policy database operation failed." => Error::unavailable(message),
        _ => Error::bad_data(message),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::Body,
        http::{Method, Request as HttpRequest, StatusCode},
    };
    use ou_admin::{
        certificates::EncryptionSecrets, health_actions::SessionRefusal, AdminServices,
        AdminSettings,
    };
    use ou_base_api::{InMemoryAuthResolver, UserSessionClaims};
    use ou_cache::LocalCacheBackend;
    use ou_security::{ClientIpResolver, ClusterKeyAuthorization};
    use sqlx::postgres::PgPoolOptions;
    use tower::ServiceExt;

    struct NoSession;

    #[async_trait::async_trait]
    impl SessionConfirmation for NoSession {
        async fn assert_confirmed(
            &self,
            _: Option<&str>,
            _: Option<&str>,
        ) -> Result<(), SessionRefusal> {
            Err(SessionRefusal {
                code: ExceptionCode::NotAuthorizedException,
                message: String::new(),
                details: serde_json::Map::new(),
            })
        }
    }

    #[tokio::test]
    async fn every_route_requires_a_master_admin_session_before_using_its_input(
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let env = EnvSource::new();
        let edition = crate::edition::decide(&env, None)?;
        let auth = Arc::new(InMemoryAuthResolver::default());
        let user_id = Uuid::new_v4().to_string();
        let api_key = Uuid::new_v4();
        auth.set_master_api_key(api_key, Some(user_id.clone()));
        let token = auth.sign_user_jwt(&UserSessionClaims {
            user_id,
            session_id: Some(Uuid::new_v4().to_string()),
            is_master_admin: false,
            exp: None,
        })?;
        let pool = PgPoolOptions::new().connect_lazy("postgres://unused@127.0.0.1:1/unused")?;
        let admin = AdminState::new(
            pool,
            AdminSettings {
                host: "localhost".to_owned(),
                encryption: EncryptionSecrets::new("test", None),
            },
            AdminServices {
                cluster_key: ClusterKeyAuthorization::in_memory(None, "test"),
                rate_limit_store: None,
                client_ip: ClientIpResolver::default(),
                installation_health: None,
            },
        )
        .with_auth_resolver(auth);
        let routes = router(
            admin,
            Arc::new(NoSession),
            &env,
            &edition,
            (
                PermissionRefreshRelay::new(),
                Arc::new(LocalCacheBackend::new(10)),
            ),
        );
        for (method, path) in [
            (Method::GET, "health"),
            (Method::POST, "query"),
            (Method::GET, "audit"),
            (Method::GET, "team-compliance/invalid"),
            (Method::POST, "roles/invalid/apply"),
            (Method::POST, "database-query"),
        ] {
            let uri = format!("/api/community-operations/{path}");
            let key_only = HttpRequest::builder()
                .uri(uri.as_str())
                .method(method.clone())
                .header("apikey", api_key.to_string())
                .header("content-type", "application/json")
                .body(Body::from("invalid JSON"))?;
            let response = routes.clone().oneshot(key_only).await?;
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{path}");
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");

            let ordinary_user = HttpRequest::builder()
                .uri(uri.as_str())
                .method(method)
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())?;
            let response = routes.clone().oneshot(ordinary_user).await?;
            assert_eq!(
                response.status(),
                StatusCode::UNPROCESSABLE_ENTITY,
                "{path}"
            );
        }
        Ok(())
    }

    #[test]
    fn ids_match_the_original_hyphenated_uuid_contract() {
        assert_eq!(
            canonical_uuid("09A596EF-2129-435F-A552-FBD7F8CC4A8A").as_deref(),
            Some("09a596ef-2129-435f-a552-fbd7f8cc4a8a")
        );
        assert!(canonical_uuid("09a596ef2129435fa552fbd7f8cc4a8a").is_none());
    }

    #[test]
    fn team_offset_must_be_nonnegative_and_safe_for_the_client() {
        let team_id = "09a596ef-2129-435f-a552-fbd7f8cc4a8a";
        for bad in ["-1", "1.5", "9007199254740992"] {
            assert!(team_args(
                team_id,
                Ok(Query(TeamQuery {
                    offset: Some(bad.into())
                }))
            )
            .is_err());
        }
        assert_eq!(
            team_args(
                team_id,
                Ok(Query(TeamQuery {
                    offset: Some("100".into())
                }))
            )
            .map(|(_, offset)| offset)
            .ok(),
            Some(100)
        );
    }
}
