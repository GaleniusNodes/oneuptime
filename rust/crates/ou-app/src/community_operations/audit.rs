use std::sync::Arc;

use axum::{
    extract::{rejection::QueryRejection, Query, State},
    http::{header, HeaderMap, HeaderValue},
    response::{IntoResponse, Response},
};
use chrono::{DateTime, Days, NaiveDate, SecondsFormat, Utc};
use ou_db_ch::{ChParamType, ClickHouseClient, QuerySettings, Statement};
use serde::Deserialize;
use serde_json::{json, Value};

use super::{answer, canonical_uuid, read_timeout, Error, StateData, READ_TIMEOUT};

const COLUMNS: [&str; 9] = [
    "Time",
    "Project ID",
    "Resource type",
    "Resource ID",
    "Action",
    "User ID",
    "API key ID",
    "Workflow ID",
    "MCP grant ID",
];

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Params {
    start: Option<String>,
    end: Option<String>,
    project_id: Option<String>,
    resource_id: Option<String>,
    user_id: Option<String>,
    action: Option<String>,
    format: Option<String>,
    skip: Option<String>,
    limit: Option<String>,
}

struct AuditQuery {
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    ids: [Option<String>; 3],
    action: Option<String>,
    csv: bool,
    skip: usize,
    limit: usize,
}

const ID_FIELDS: [&str; 3] = ["projectId", "resourceId", "userId"];

impl AuditQuery {
    fn new(params: Params, now: DateTime<Utc>) -> Result<Self, Error> {
        let csv = params.format.as_deref() == Some("csv");
        let limit = match params.limit {
            None if csv => 1000,
            None => 250,
            Some(raw) => raw
                .bytes()
                .all(|byte| byte.is_ascii_digit())
                .then(|| raw.parse::<usize>().ok())
                .flatten()
                .filter(|value| (1..=1000).contains(value))
                .ok_or_else(|| Error::bad_data("limit must be an integer from 1 to 1000."))?,
        };
        let skip = params.skip.as_deref().unwrap_or_default().trim();
        let skip = if skip.is_empty() {
            0
        } else {
            skip.parse::<usize>()
                .ok()
                .filter(|value| *value <= 10_000)
                .ok_or_else(|| Error::bad_data("skip must be an integer from 0 to 10000."))?
        };
        let end = params
            .end
            .as_deref()
            .map(parse_date)
            .transpose()?
            .unwrap_or(now);
        let date_range_error = || Error::bad_data("Choose a date range of up to 31 days.");
        let start = match params.start.as_deref() {
            Some(raw) => parse_date(raw)?,
            None => end
                .checked_sub_days(Days::new(1))
                .ok_or_else(date_range_error)?,
        };
        if end < start || end - start > chrono::Duration::days(31) {
            return Err(date_range_error());
        }

        let mut ids = [None, None, None];
        let filters = [params.project_id, params.resource_id, params.user_id];
        for ((target, raw), field) in ids.iter_mut().zip(filters).zip(ID_FIELDS) {
            if let Some(raw) = raw {
                *target = Some(
                    canonical_uuid(&raw)
                        .ok_or_else(|| Error::bad_data(format!("{field} must be a UUID.")))?,
                );
            }
        }
        let action = params.action;
        if action
            .as_deref()
            .is_some_and(|action| action.trim().is_empty() || action.encode_utf16().count() > 64)
        {
            return Err(Error::bad_data("action must be a short string."));
        }

        Ok(Self {
            start,
            end,
            ids,
            action,
            csv,
            skip,
            limit,
        })
    }

    fn statement(&self) -> Statement {
        let mut query = Statement::from_sql(
            "SELECT toUnixTimestamp(createdAt) AS time, projectId, resourceType, resourceId, \
             action, userId, apiKeyId, workflowId, mcpOAuthGrantId FROM AuditLogV2 \
             WHERE createdAt >= fromUnixTimestamp64Milli(",
        );
        query
            .push_param(
                ChParamType::Int64,
                self.start.timestamp_millis().to_string(),
            )
            .push_sql(", 'UTC') AND createdAt <= fromUnixTimestamp64Milli(")
            .push_param(ChParamType::Int64, self.end.timestamp_millis().to_string())
            .push_sql(", 'UTC')");
        for (field, id) in ID_FIELDS.into_iter().zip(&self.ids) {
            if let Some(id) = id {
                query.push_sql(" AND ").push_sql(field).push_sql(" = ");
                query.push_param(ChParamType::String, id);
            }
        }
        if let Some(action) = &self.action {
            query
                .push_sql(" AND action = ")
                .push_param(ChParamType::String, action);
        }
        query
            .push_sql(" ORDER BY createdAt DESC, _id DESC LIMIT ")
            .push_param(ChParamType::UInt64, (self.limit + 1).to_string())
            .push_sql(" OFFSET ")
            .push_param(ChParamType::UInt64, self.skip.to_string());
        query
    }
}

fn parse_date(raw: &str) -> Result<DateTime<Utc>, Error> {
    DateTime::parse_from_rfc3339(raw)
        .map(|date| date.with_timezone(&Utc))
        .ok()
        .or_else(|| {
            NaiveDate::parse_from_str(raw, "%Y-%m-%d")
                .ok()
                .and_then(|date| date.and_hms_opt(0, 0, 0))
                .map(|date| date.and_utc())
        })
        .ok_or_else(|| Error::bad_data("Provide dates in ISO 8601 format."))
}

pub(super) async fn handle(
    State(state): State<StateData>,
    params: Result<Query<Params>, QueryRejection>,
    headers: HeaderMap,
) -> Response {
    match read(&state, params).await {
        Ok((query, mut rows)) => {
            let truncated = rows.len() > query.limit;
            rows.truncate(query.limit);
            if query.csv {
                return csv_response(&rows);
            }
            answer(
                &headers,
                Ok(json!({ "columns": COLUMNS, "rows": rows, "truncated": truncated })),
            )
        }
        Err(error) => error.answer(&headers),
    }
}

async fn read(
    state: &StateData,
    params: Result<Query<Params>, QueryRejection>,
) -> Result<(AuditQuery, Vec<Vec<Value>>), Error> {
    if !state.audit_enabled {
        return Err(Error::not_found("Community audit history is disabled."));
    }
    let Query(params) = params.map_err(|_| Error::bad_data("Provide valid audit filters."))?;
    let query = AuditQuery::new(params, Utc::now())?;
    let client = state
        .admin
        .clickhouse_client()
        .map(Arc::as_ref)
        .ok_or_else(|| Error::unavailable("Audit history could not be read."))?;
    let rows = read_timeout("Audit history", audit_rows(client, &query)).await??;
    Ok((query, rows))
}

async fn audit_rows(
    client: &ClickHouseClient,
    query: &AuditQuery,
) -> Result<Vec<Vec<Value>>, Error> {
    const FIELDS: [&str; 8] = [
        "projectId",
        "resourceType",
        "resourceId",
        "action",
        "userId",
        "apiKeyId",
        "workflowId",
        "mcpOAuthGrantId",
    ];
    let settings = QuerySettings {
        max_execution_time_secs: Some(READ_TIMEOUT.as_secs() as u32),
        ..QuerySettings::default()
    };
    let rows = client
        .reading_from_primary()
        .query_readonly_statement_json_values(&query.statement(), &settings)
        .await
        .map_err(|_| Error::unavailable("Audit history could not be read."))?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let time = row["time"]
                .as_i64()
                .or_else(|| row["time"].as_str()?.parse().ok())
                .and_then(|seconds| DateTime::<Utc>::from_timestamp(seconds, 0))
                .map(|date| date.to_rfc3339_opts(SecondsFormat::Millis, true));
            std::iter::once(json!(time))
                .chain(FIELDS.map(|field| row[field].clone()))
                .collect()
        })
        .collect())
}

fn csv_cell(value: &str) -> String {
    let escaped = value.replace('"', "\"\"");
    let formula = value
        .trim_start_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}')
        .starts_with(['=', '+', '@', '-']);
    let prefix = if formula { "'" } else { "" };
    format!("\"{prefix}{escaped}\"")
}

fn csv_response(rows: &[Vec<Value>]) -> Response {
    let heading = COLUMNS.map(csv_cell).join(",");
    let csv = std::iter::once(heading)
        .chain(rows.iter().map(|row| {
            row.iter()
                .map(|value| csv_cell(value.as_str().unwrap_or_default()))
                .collect::<Vec<_>>()
                .join(",")
        }))
        .collect::<Vec<_>>()
        .join("\r\n");
    (
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/csv; charset=utf-8"),
            ),
            (
                header::CONTENT_DISPOSITION,
                HeaderValue::from_static("attachment; filename=\"galenius-audit.csv\""),
            ),
        ],
        csv,
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn audit_filters_use_bound_parameters() -> Result<(), Error> {
        let params = Params {
            start: Some("2026-12-01T04:30:00+02:00".into()),
            end: Some("2026-12-02".into()),
            user_id: Some("09A596EF-2129-435F-A552-FBD7F8CC4A8A".into()),
            action: Some("'quoted'".into()),
            ..Params::default()
        };
        let query = AuditQuery::new(params, Utc::now())?.statement();
        assert!(query.sql.contains("ORDER BY createdAt DESC, _id DESC"));
        assert!(!query.sql.contains("'quoted'"));
        assert_eq!(query.params["p2"], "09a596ef-2129-435f-a552-fbd7f8cc4a8a");
        assert_eq!(query.params["p3"], "'quoted'");
        assert_eq!(query.params["p4"], "251");
        Ok(())
    }

    #[test]
    fn audit_filters_reject_excessive_ranges_and_invalid_limits() {
        let now = Utc::now();
        let params = Params {
            start: Some((now - chrono::Duration::days(32)).to_rfc3339()),
            ..Params::default()
        };
        assert!(AuditQuery::new(params, now).is_err());
        for limit in ["0", "1001", "+1", "1.5"] {
            let params = Params {
                limit: Some(limit.into()),
                ..Params::default()
            };
            assert!(AuditQuery::new(params, now).is_err());
        }
    }

    #[test]
    fn csv_escapes_quotes_and_neutralizes_formulas() {
        assert_eq!(csv_cell("Text, \"quoted\""), "\"Text, \"\"quoted\"\"\"");
        assert_eq!(csv_cell(" \t=1+1"), "\"' \t=1+1\"");
        assert_eq!(csv_cell("-text"), "\"'-text\"");
        assert_eq!(csv_cell(""), "\"\"");
    }
}
