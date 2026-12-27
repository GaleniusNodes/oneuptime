//! Self-hosted Community SCIM at the original deployment URL.

mod config;
mod directory;
mod protocol;

#[cfg(test)]
mod tests;

pub(crate) use config::ConfigError;

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, FromRequest, Path, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Form, Json, Router};
use base64::{engine::general_purpose, Engine as _};
use chrono::Utc;
use ou_db_pg::{DbError, PgService};
use percent_encoding::percent_decode_str;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::edition::{is_enterprise_edition_requested, Edition, EditionSetting};
use config::{Connections, Target, ENV_KEY, TOKEN_LIFETIME_SECONDS};
use directory::{Directory, Mutation};
use protocol::{list_response, parse_uuid, render, Kind, ListQuery, Resource, CORE, MESSAGES};

const BASE: &str = "/api/community-scim/v2";
const MIME: &str = "application/scim+json";

#[derive(Debug, thiserror::Error)]
#[error("{detail}")]
struct Problem {
    status: StatusCode,
    detail: String,
    scim_type: Option<&'static str>,
}

impl Problem {
    fn new(status: StatusCode, detail: impl Into<String>) -> Self {
        Self {
            status,
            detail: detail.into(),
            scim_type: None,
        }
    }

    fn bad(detail: impl Into<String>, scim_type: &'static str) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            detail: detail.into(),
            scim_type: Some(scim_type),
        }
    }

    fn missing_resource() -> Self {
        Self::not_found("The resource was not found.")
    }

    fn not_found(detail: &'static str) -> Self {
        Self::new(StatusCode::NOT_FOUND, detail)
    }

    fn unavailable() -> Self {
        Self::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "The provisioning database is unavailable.",
        )
    }

    fn conflict(detail: &'static str) -> Self {
        Self::new(StatusCode::CONFLICT, detail)
    }

    fn unique(detail: &'static str) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            detail: detail.to_owned(),
            scim_type: Some("uniqueness"),
        }
    }

    fn internal() -> Self {
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "The provisioning request could not be completed.",
        )
    }
}

impl From<sqlx::Error> for Problem {
    fn from(error: sqlx::Error) -> Self {
        let code = error.as_database_error().and_then(|error| error.code());
        match code.as_deref() {
            Some("23505") => {
                Self::unique("A resource with that name or external ID already exists.")
            }
            Some("22001") => Self::bad(
                "A resource attribute exceeds its database size limit.",
                "invalidValue",
            ),
            Some("55P03" | "40P01" | "40001") => Self::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "Provisioning is busy. Retry this request.",
            ),
            _ if matches!(&error, sqlx::Error::PoolClosed | sqlx::Error::PoolTimedOut) => {
                Self::unavailable()
            }
            _ => {
                tracing::warn!(
                    sqlstate = code.as_deref().unwrap_or("unknown"),
                    "A Community SCIM database operation failed."
                );
                Self::internal()
            }
        }
    }
}

impl From<DbError> for Problem {
    fn from(error: DbError) -> Self {
        match error {
            DbError::TooManyRequests(_) | DbError::TooManyRequestsWithRetryAfter { .. } => {
                Self::new(
                    StatusCode::TOO_MANY_REQUESTS,
                    "The provisioning invitation limit was reached.",
                )
            }
            DbError::ServiceUnavailable(_) => Self::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "Provisioning is busy. Retry this request.",
            ),
            _ => {
                tracing::warn!("A Community SCIM model hook failed.");
                Self::internal()
            }
        }
    }
}

impl IntoResponse for Problem {
    fn into_response(self) -> Response {
        let mut body = json!({
            "schemas": [format!("{MESSAGES}Error")],
            "status": self.status.as_u16().to_string(),
            "detail": self.detail,
        });
        if let Some(scim_type) = self.scim_type {
            body["scimType"] = json!(scim_type);
        }
        let mut response = scim(self.status, body);
        if self.status == StatusCode::UNAUTHORIZED {
            response
                .headers_mut()
                .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
        }
        response
    }
}

fn no_store(response: &mut Response) {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
}

fn scim(status: StatusCode, body: Value) -> Response {
    let mut response = (status, Json(body)).into_response();
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(MIME));
    no_store(&mut response);
    response
}

struct ScimState {
    service: Arc<PgService>,
    connections: Connections,
    base_url: String,
}

/// Owns the /api/community-scim/v2 prefix.
pub(crate) fn router(
    env: &ou_config::EnvSource,
    edition: &Edition,
    base_url: &str,
    service: Arc<PgService>,
) -> Result<Router, ConfigError> {
    if crate::billing_enabled(env)
        || is_enterprise_edition_requested(env)
        || edition.setting() == EditionSetting::Enterprise
        || edition.is_enterprise()
    {
        return Ok(Router::new());
    }
    let connections = config::parse_config(env.get(ENV_KEY))?;
    if connections.is_empty() {
        return Ok(Router::new());
    }
    if config::uses_oauth(&connections)
        && ou_crypto::is_encryption_secret_insecure(Some(service.encryption_secret()))
    {
        return Err(ConfigError::InsecureSigningSecret);
    }
    Ok(routes(Arc::new(ScimState {
        service,
        connections,
        base_url: format!("{}{BASE}", base_url.trim_end_matches('/')),
    })))
}

fn routes(state: Arc<ScimState>) -> Router {
    let resources = Router::new()
        .route(
            &format!("{BASE}/{{connection}}/ServiceProviderConfig"),
            get(service_provider),
        )
        .route(
            &format!("{BASE}/{{connection}}/{{collection}}"),
            get(list).post(create),
        )
        .route(
            &format!("{BASE}/{{connection}}/{{collection}}/{{id}}"),
            get(read).put(replace).patch(patch).delete(remove),
        )
        .layer(DefaultBodyLimit::max(65536));
    resources
        .route(
            &format!("{BASE}/{{connection}}/oauth/token"),
            post(oauth).layer(DefaultBodyLimit::max(4096)),
        )
        .with_state(state)
}

impl ScimState {
    fn directory(&self, headers: &HeaderMap, key: &str) -> Result<Directory<'_>, Problem> {
        let auth = authorization(headers).ok().flatten();
        let connection = self
            .connections
            .get(key)
            .filter(|connection| {
                connection.accepts_bearer(
                    auth,
                    key,
                    self.service.encryption_secret(),
                    Utc::now().timestamp_millis(),
                )
            })
            .ok_or_else(|| {
                Problem::new(
                    StatusCode::UNAUTHORIZED,
                    "A valid provisioning bearer token is required.",
                )
            })?;
        Ok(Directory::new(&self.service, &connection.target, key))
    }

    fn location(&self, key: &str, path: &str) -> String {
        format!("{}/{key}/{path}", self.base_url)
    }

    fn render(&self, key: &str, resource: &Resource) -> Value {
        render(resource, &self.resource_location(key, resource))
    }

    fn resource_location(&self, key: &str, resource: &Resource) -> String {
        self.location(
            key,
            &format!("{}/{}", resource.kind.collection(), resource.id),
        )
    }

    fn kinds(&self, key: &str) -> &[Kind] {
        match self
            .connections
            .get(key)
            .map(|connection| &connection.target)
        {
            Some(Target::Project { .. }) => &[Kind::User, Kind::Group],
            _ => &[Kind::User],
        }
    }

    fn kind(&self, key: &str, collection: &str) -> Result<Kind, Problem> {
        Kind::from_collection(collection)
            .filter(|kind| self.kinds(key).contains(kind))
            .ok_or_else(|| {
                Problem::not_found("This resource type is unavailable for this connection.")
            })
    }
}

fn authorization(headers: &HeaderMap) -> Result<Option<&str>, ()> {
    let all = headers.get_all(header::AUTHORIZATION);
    let mut values = all.iter();
    let value = values
        .next()
        .map(|value| value.to_str().map_err(|_| ()))
        .transpose()?;
    if values.next().is_some() {
        Err(())
    } else {
        Ok(value)
    }
}

fn content_type(headers: &HeaderMap) -> &str {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .unwrap_or_default()
        .trim()
}

async fn json_body(request: Request) -> Result<Value, Problem> {
    let content_type = content_type(request.headers());
    if !content_type.eq_ignore_ascii_case("application/json")
        && !content_type.eq_ignore_ascii_case(MIME)
    {
        return Err(Problem::bad(
            "Send a valid SCIM JSON body within the request size limit.",
            "invalidSyntax",
        ));
    }
    let bytes = Bytes::from_request(request, &())
        .await
        .map_err(|error| Problem {
            status: error.status(),
            detail: "Send a valid SCIM JSON body within the request size limit.".to_owned(),
            scim_type: Some("invalidSyntax"),
        })?;
    serde_json::from_slice(&bytes).map_err(|_| {
        Problem::bad(
            "Send a valid SCIM JSON body within the request size limit.",
            "invalidSyntax",
        )
    })
}

#[derive(Default, Deserialize)]
struct OAuthFields {
    client_id: Option<String>,
    client_secret: Option<String>,
    grant_type: Option<String>,
}

fn oauth_reply(status: StatusCode, body: Value) -> Response {
    let mut response = (status, Json(body)).into_response();
    if status == StatusCode::UNAUTHORIZED {
        response
            .headers_mut()
            .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Basic"));
    }
    response
        .headers_mut()
        .insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    no_store(&mut response);
    response
}

fn basic_credentials(header: &str) -> Option<(String, String)> {
    let (scheme, encoded) = header.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("Basic") || encoded.len() > 2048 {
        return None;
    }
    let decoded = general_purpose::STANDARD
        .decode(encoded)
        .or_else(|_| general_purpose::STANDARD_NO_PAD.decode(encoded))
        .ok()?;
    let (id, secret) = std::str::from_utf8(&decoded).ok()?.split_once(':')?;
    if id.is_empty() {
        return None;
    }
    Some((decode_component(id)?, decode_component(secret)?))
}

fn decode_component(input: &str) -> Option<String> {
    // percent_decode_str leaves malformed percent sequences alone. Basic credentials use
    // decodeURIComponent semantics and refuse an invalid escape.
    let bytes = input.as_bytes();
    if bytes.iter().enumerate().any(|(index, byte)| {
        *byte == b'%'
            && !bytes
                .get(index + 1..index + 3)
                .is_some_and(|escape| escape.iter().all(u8::is_ascii_hexdigit))
    }) {
        return None;
    }
    percent_decode_str(input)
        .decode_utf8()
        .ok()
        .map(|decoded| decoded.into_owned())
}

async fn oauth(
    State(state): State<Arc<ScimState>>,
    Path(key): Path<String>,
    request: Request,
) -> Response {
    let invalid = || oauth_reply(StatusCode::UNAUTHORIZED, json!({"error":"invalid_client"}));
    let Some(connection) = state.connections.get(&key) else {
        return invalid();
    };
    let basic = match authorization(request.headers()) {
        Ok(Some(auth)) => match basic_credentials(auth) {
            Some(credentials) => Some(credentials),
            None => return invalid(),
        },
        Ok(None) => None,
        Err(()) => return invalid(),
    };
    let mime = content_type(request.headers());
    let fields = if mime.eq_ignore_ascii_case("application/json") || mime.eq_ignore_ascii_case(MIME)
    {
        match json_body(request).await {
            Ok(body) => OAuthFields {
                client_id: body["client_id"].as_str().map(str::to_owned),
                client_secret: body["client_secret"].as_str().map(str::to_owned),
                grant_type: body["grant_type"].as_str().map(str::to_owned),
            },
            Err(error) => return oauth_reply(error.status, json!({"error":"invalid_request"})),
        }
    } else if mime.eq_ignore_ascii_case("application/x-www-form-urlencoded") {
        match Form::<OAuthFields>::from_request(request, &()).await {
            Ok(Form(fields)) => fields,
            Err(error) => return oauth_reply(error.status(), json!({"error":"invalid_request"})),
        }
    } else {
        OAuthFields::default()
    };
    let credentials = basic.or_else(|| fields.client_id.zip(fields.client_secret));
    let Some((id, secret)) = credentials else {
        return invalid();
    };
    if !connection.accepts_client_secret(&id, &secret) {
        return invalid();
    }
    if fields.grant_type.as_deref() != Some("client_credentials") {
        return oauth_reply(
            StatusCode::BAD_REQUEST,
            json!({"error":"unsupported_grant_type"}),
        );
    }
    let Some(token) = connection.issue_token(
        &key,
        state.service.encryption_secret(),
        Utc::now().timestamp_millis(),
    ) else {
        return invalid();
    };
    oauth_reply(
        StatusCode::OK,
        json!({
            "access_token": token,
            "token_type": "Bearer",
            "expires_in": TOKEN_LIFETIME_SECONDS,
        }),
    )
}

async fn service_provider(
    State(state): State<Arc<ScimState>>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Result<Response, Problem> {
    state.directory(&headers, &key)?.validate_target().await?;
    Ok(scim(
        StatusCode::OK,
        json!({
            "schemas": [format!("{CORE}ServiceProviderConfig")],
            "patch": {"supported": true},
            "bulk": {"supported": false, "maxOperations": 0, "maxPayloadSize": 0},
            "filter": {"supported": true, "maxResults": 200},
            "changePassword": {"supported": false},
            "sort": {"supported": false},
            "etag": {"supported": false},
            "authenticationSchemes": [{
                "type": "oauthbearertoken",
                "name": "Bearer token",
                "description": "An operator-configured token for this provisioning connection.",
                "specUri": "https://www.rfc-editor.org/rfc/rfc6750",
                "primary": true,
            }],
        }),
    ))
}

fn attribute(name: &str, kind: &str, required: bool, multivalued: bool, mutability: &str) -> Value {
    json!({"name": name, "type": kind, "required": required, "multiValued": multivalued, "mutability": mutability})
}

fn catalog(state: &ScimState, key: &str, collection: &str) -> Option<Vec<Value>> {
    let mut rows = Vec::new();
    for &kind in state.kinds(key) {
        let name = kind.name();
        let schema = format!("{CORE}{name}");
        rows.push(match collection {
            "ResourceTypes" => json!({
                "schemas": [format!("{CORE}ResourceType")],
                "id": name, "name": name, "endpoint": format!("/{}", kind.collection()), "schema": schema,
                "meta": {"resourceType": "ResourceType", "location": state.location(key, &format!("ResourceTypes/{name}"))},
            }),
            "Schemas" => {
                let attributes = match kind {
                    Kind::User => vec![
                        attribute("userName", "string", true, false, "readWrite"),
                        attribute("active", "boolean", false, false, "readWrite"),
                        attribute("displayName", "string", false, false, "readWrite"),
                        attribute("name", "complex", false, false, "readWrite"),
                        attribute("emails", "complex", false, true, "immutable"),
                    ],
                    Kind::Group => vec![
                        attribute("displayName", "string", true, false, "readWrite"),
                        attribute("members", "complex", false, true, "readWrite"),
                    ],
                };
                json!({
                    "schemas": [format!("{CORE}Schema")], "id": schema, "name": name, "attributes": attributes,
                    "meta": {"resourceType": "Schema", "location": state.location(key, &format!("Schemas/{schema}"))},
                })
            }
            _ => return None,
        });
    }
    Some(rows)
}

async fn list(
    State(state): State<Arc<ScimState>>,
    Path((key, collection)): Path<(String, String)>,
    headers: HeaderMap,
    query: Result<Query<ListQuery>, axum::extract::rejection::QueryRejection>,
) -> Result<Response, Problem> {
    let directory = state.directory(&headers, &key)?;
    if let Some(rows) = catalog(&state, &key, &collection) {
        directory.validate_target().await?;
        let total = rows.len() as i64;
        return Ok(scim(StatusCode::OK, list_response(rows, total, 1)));
    }
    let kind = state.kind(&key, &collection)?;
    let Query(query) = query.map_err(|_| {
        Problem::bad(
            "The query parameter must be a short string.",
            "invalidValue",
        )
    })?;
    let (start, count) = query.pagination()?;
    let (rows, total) = directory
        .list(kind, start, count, query.filter(kind)?.as_ref())
        .await?;
    let rows = rows
        .iter()
        .map(|resource| state.render(&key, resource))
        .collect();
    Ok(scim(StatusCode::OK, list_response(rows, total, start)))
}

async fn read(
    State(state): State<Arc<ScimState>>,
    Path((key, collection, id)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Result<Response, Problem> {
    let directory = state.directory(&headers, &key)?;
    if let Some(rows) = catalog(&state, &key, &collection) {
        directory.validate_target().await?;
        let item = rows
            .into_iter()
            .find(|row| row["id"].as_str() == Some(id.as_str()))
            .ok_or_else(|| Problem::not_found("The catalog resource was not found."))?;
        return Ok(scim(StatusCode::OK, item));
    }
    let kind = state.kind(&key, &collection)?;
    let id = parse_uuid(&id).ok_or_else(Problem::missing_resource)?;
    let resource = directory.read(kind, id).await?;
    Ok(scim(StatusCode::OK, state.render(&key, &resource)))
}

async fn create(
    State(state): State<Arc<ScimState>>,
    Path((key, collection)): Path<(String, String)>,
    request: Request,
) -> Result<Response, Problem> {
    write(state, key, collection, None, ItemMethod::Create, request).await
}

async fn replace(
    State(state): State<Arc<ScimState>>,
    Path((key, collection, id)): Path<(String, String, String)>,
    request: Request,
) -> Result<Response, Problem> {
    write(
        state,
        key,
        collection,
        Some(id),
        ItemMethod::Replace,
        request,
    )
    .await
}

async fn patch(
    State(state): State<Arc<ScimState>>,
    Path((key, collection, id)): Path<(String, String, String)>,
    request: Request,
) -> Result<Response, Problem> {
    write(state, key, collection, Some(id), ItemMethod::Patch, request).await
}

async fn remove(
    State(state): State<Arc<ScimState>>,
    Path((key, collection, id)): Path<(String, String, String)>,
    request: Request,
) -> Result<Response, Problem> {
    write(
        state,
        key,
        collection,
        Some(id),
        ItemMethod::Delete,
        request,
    )
    .await
}

enum ItemMethod {
    Create,
    Replace,
    Patch,
    Delete,
}

async fn write(
    state: Arc<ScimState>,
    key: String,
    collection: String,
    id: Option<String>,
    method: ItemMethod,
    request: Request,
) -> Result<Response, Problem> {
    state.directory(request.headers(), &key)?;
    let kind = state.kind(&key, &collection)?;
    let id = || {
        id.as_deref()
            .and_then(parse_uuid)
            .ok_or_else(Problem::missing_resource)
    };
    let action = match method {
        ItemMethod::Create => Mutation::Create,
        ItemMethod::Replace => Mutation::Replace(id()?),
        ItemMethod::Patch => Mutation::Patch(id()?),
        ItemMethod::Delete => Mutation::Delete(id()?),
    };
    let body = if matches!(action, Mutation::Delete(_)) {
        Value::Null
    } else {
        json_body(request).await?
    };
    // Finish after-commit cache invalidation and cleanup even if the client disconnects.
    ou_runtime::requests::spawn(async move {
        let connection = state.connections.get(&key).ok_or_else(Problem::internal)?;
        let directory = Directory::new(&state.service, &connection.target, &key);
        let Some(resource) = directory.mutate(kind, action, body).await? else {
            let mut response = StatusCode::NO_CONTENT.into_response();
            no_store(&mut response);
            return Ok(response);
        };
        let status = if matches!(action, Mutation::Create) {
            StatusCode::CREATED
        } else {
            StatusCode::OK
        };
        let mut response = scim(status, state.render(&key, &resource));
        if status == StatusCode::CREATED {
            if let Ok(location) = HeaderValue::from_str(&state.resource_location(&key, &resource)) {
                response.headers_mut().insert(header::LOCATION, location);
            }
        }
        Ok(response)
    })
    .await
    .map_err(|_| Problem::internal())?
}
