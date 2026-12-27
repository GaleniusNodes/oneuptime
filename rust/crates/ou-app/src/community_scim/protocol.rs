use std::collections::HashSet;

use chrono::{DateTime, SecondsFormat, Utc};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use uuid::Uuid;

use super::Problem;

pub(super) const CORE: &str = "urn:ietf:params:scim:schemas:core:2.0:";
pub(super) const MESSAGES: &str = "urn:ietf:params:scim:api:messages:2.0:";
pub(super) const MAX_GROUP_MEMBERS: usize = 500;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    User,
    Group,
}

impl Kind {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::User => "User",
            Self::Group => "Group",
        }
    }

    pub(super) fn collection(self) -> &'static str {
        match self {
            Self::User => "Users",
            Self::Group => "Groups",
        }
    }

    pub(super) fn from_collection(value: &str) -> Option<Self> {
        match value {
            "Users" => Some(Self::User),
            "Groups" => Some(Self::Group),
            _ => None,
        }
    }

    pub(super) fn read(self, input: &Value) -> Result<ResourceData, Problem> {
        match self {
            Self::User => read_user(input),
            Self::Group => read_group(input),
        }
    }
}

pub(super) struct Resource {
    pub(super) id: Uuid,
    pub(super) kind: Kind,
    pub(super) subject_id: Option<Uuid>,
    pub(super) data: ResourceData,
    pub(super) created_at: DateTime<Utc>,
    pub(super) updated_at: DateTime<Utc>,
}

pub(super) struct ResourceData {
    pub(super) name: String,
    pub(super) external_id: Option<String>,
    pub(super) attributes: Map<String, Value>,
}

pub(super) fn parse_uuid(value: &str) -> Option<Uuid> {
    (value.len() == 36 && value.as_bytes().get(8) == Some(&b'-'))
        .then(|| Uuid::try_parse(value).ok())
        .flatten()
}

fn object(value: &Value) -> Result<&Map<String, Value>, Problem> {
    value
        .as_object()
        .ok_or_else(|| Problem::bad("Send a JSON resource object.", "invalidSyntax"))
}

fn required_text(value: &Value, max: usize, attribute: &str) -> Result<String, Problem> {
    value
        .as_str()
        .map(ou_config::js::trim)
        .filter(|text| {
            !text.is_empty() && text.encode_utf16().count() <= max && !text.contains('\0')
        })
        .map(str::to_owned)
        .ok_or_else(|| {
            Problem::bad(
                format!("{attribute} must be a nonempty string of up to {max} characters."),
                "invalidValue",
            )
        })
}

fn external_id(value: &Value) -> Result<Option<String>, Problem> {
    if value.is_null() {
        Ok(None)
    } else {
        required_text(value, 255, "externalId").map(Some)
    }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => false,
        Value::String(value) => !value.is_empty(),
        Value::Number(value) => value.as_f64() != Some(0.0),
        _ => true,
    }
}

pub(super) fn email_of(data: &Map<String, Value>) -> Result<String, Problem> {
    let get = |key| data.get(key).unwrap_or(&Value::Null);
    let entries = get("emails")
        .as_array()
        .into_iter()
        .flatten()
        .map(object)
        .collect::<Result<Vec<_>, _>>()?;
    let selected = entries
        .iter()
        .find(|entry| entry.get("primary") == Some(&Value::Bool(true)))
        .or_else(|| {
            entries
                .iter()
                .find(|entry| entry.get("type").and_then(Value::as_str) == Some("work"))
        })
        .or_else(|| entries.first());
    let email = selected
        .and_then(|entry| entry.get("value"))
        .filter(|value| truthy(value))
        .unwrap_or_else(|| get("userName"));
    let email = required_text(email, 320, "email")?.to_lowercase();
    if !ou_config::js::is_valid_email(&email) {
        return Err(Problem::bad(
            "Provide a valid email address.",
            "invalidValue",
        ));
    }
    Ok(email)
}

fn read_user(input: &Value) -> Result<ResourceData, Problem> {
    let data = object(input)?;
    let user_name = required_text(&input["userName"], 320, "userName")?;
    let email = email_of(data)?;
    let active = match &input["active"] {
        Value::Null => true,
        Value::Bool(active) => *active,
        _ => {
            return Err(Problem::bad(
                "active must be true or false.",
                "invalidValue",
            ));
        }
    };
    let mut name = Map::new();
    if truthy(&input["name"]) {
        for (key, value) in object(&input["name"])? {
            if matches!(key.as_str(), "givenName" | "familyName" | "formatted")
                && value.as_str() != Some("")
            {
                name.insert(key.clone(), Value::String(required_text(value, 255, key)?));
            }
        }
    }
    let mut attributes = Map::from_iter([
        ("userName".to_owned(), json!(user_name)),
        ("active".to_owned(), json!(active)),
        (
            "emails".to_owned(),
            json!([{ "value": email, "type": "work", "primary": true }]),
        ),
        ("name".to_owned(), Value::Object(name)),
    ]);
    if truthy(&input["displayName"]) {
        attributes.insert(
            "displayName".into(),
            json!(required_text(&input["displayName"], 255, "displayName")?),
        );
    }
    Ok(ResourceData {
        name: user_name.to_lowercase(),
        external_id: external_id(&input["externalId"])?,
        attributes,
    })
}

fn read_members(value: &Value) -> Result<Vec<Uuid>, Problem> {
    if value.is_null() {
        return Ok(Vec::new());
    }
    let members = value
        .as_array()
        .filter(|items| items.len() <= MAX_GROUP_MEMBERS)
        .ok_or_else(|| {
            Problem::bad(
                format!("Provide up to {MAX_GROUP_MEMBERS} group members."),
                "invalidValue",
            )
        })?;
    let mut seen = HashSet::new();
    let mut ids = Vec::new();
    for member in members {
        object(member)?;
        let id = member["value"]
            .as_str()
            .and_then(parse_uuid)
            .ok_or_else(|| {
                Problem::bad(
                    "Each group member must identify a provisioned user.",
                    "invalidValue",
                )
            })?;
        if seen.insert(id) {
            ids.push(id);
        }
    }
    Ok(ids)
}

fn read_group(input: &Value) -> Result<ResourceData, Problem> {
    object(input)?;
    let display_name = required_text(&input["displayName"], 255, "displayName")?;
    let members = read_members(&input["members"])?;
    Ok(ResourceData {
        name: display_name.to_lowercase(),
        external_id: external_id(&input["externalId"])?,
        attributes: Map::from_iter([
            ("displayName".to_owned(), json!(display_name)),
            ("members".to_owned(), json!(members)),
        ]),
    })
}

pub(super) fn render(resource: &Resource, location: &str) -> Value {
    let mut attributes = resource.data.attributes.clone();
    if resource.kind == Kind::Group {
        let members: Vec<Value> = attributes
            .get("members")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(|value| json!({"value": value}))
            .collect();
        attributes.insert("members".to_owned(), json!(members));
    }
    if let Some(external_id) = &resource.data.external_id {
        attributes.insert("externalId".to_owned(), json!(external_id));
    }
    let kind = resource.kind.name();
    attributes.extend([
        ("schemas".into(), json!([format!("{CORE}{kind}")])),
        ("id".into(), json!(resource.id)),
        (
            "meta".into(),
            json!({
                "resourceType": kind,
                "location": location,
                "created": resource.created_at.to_rfc3339_opts(SecondsFormat::Millis, true),
                "lastModified": resource.updated_at.to_rfc3339_opts(SecondsFormat::Millis, true),
            }),
        ),
    ]);
    Value::Object(attributes)
}

fn allowed(kind: Kind) -> &'static [&'static str] {
    match kind {
        Kind::User => &[
            "userName",
            "active",
            "emails",
            "displayName",
            "name",
            "externalId",
        ],
        Kind::Group => &["displayName", "members", "externalId"],
    }
}

fn canonical(names: &[&'static str], path: &str) -> Option<&'static str> {
    names
        .iter()
        .copied()
        .find(|name| name.eq_ignore_ascii_case(path))
}

fn equality(raw: &str) -> Option<(&str, &str)> {
    let (attribute, rest) = raw.split_at(raw.find(char::is_whitespace)?);
    let rest = rest.trim_start();
    let (operator, literal) = rest.split_at(rest.find(char::is_whitespace)?);
    let literal = literal.trim_start();
    (operator.eq_ignore_ascii_case("eq") && literal.starts_with('"') && literal.ends_with('"'))
        .then_some((attribute, literal))
}

fn member_target(path: &str) -> Option<Uuid> {
    let (prefix, rest) = path.split_once('[')?;
    if !prefix.eq_ignore_ascii_case("members") {
        return None;
    }
    let (attribute, literal) = equality(rest.strip_suffix(']')?)?;
    if !attribute.eq_ignore_ascii_case("value") {
        return None;
    }
    parse_uuid(literal.strip_prefix('"')?.strip_suffix('"')?)
}

fn apply_members(
    result: &mut Map<String, Value>,
    path: &str,
    verb: &str,
    value: &Value,
) -> Result<bool, Problem> {
    let target = if path.eq_ignore_ascii_case("members") {
        None
    } else if let Some(id) = member_target(path) {
        Some(id)
    } else {
        return Ok(false);
    };
    let mut current = read_members(result.get("members").unwrap_or(&Value::Null))?;
    let targets = match target {
        Some(id) => vec![id],
        None => read_members(value)?,
    };
    match verb {
        "remove" => current.retain(|id| !targets.is_empty() && !targets.contains(id)),
        "add" => {
            let mut seen: HashSet<Uuid> = current.iter().copied().collect();
            current.extend(targets.into_iter().filter(|id| seen.insert(*id)));
        }
        _ => current = targets,
    }
    let members: Vec<Value> = current.into_iter().map(|id| json!({"value": id})).collect();
    result.insert("members".to_owned(), json!(members));
    Ok(true)
}

pub(super) fn apply_patch(resource: &Resource, body: &Value) -> Result<Value, Problem> {
    object(body)?;
    let operations = body["Operations"]
        .as_array()
        .filter(|items| (1..=50).contains(&items.len()))
        .ok_or_else(|| {
            Problem::bad(
                "Provide between 1 and 50 patch operations.",
                "invalidSyntax",
            )
        })?;
    let Value::Object(mut result) = render(resource, "") else {
        return Err(Problem::internal());
    };
    let allowed = allowed(resource.kind);
    for operation in operations {
        object(operation)?;
        let verb = operation["op"]
            .as_str()
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !matches!(verb.as_str(), "add" | "remove" | "replace") {
            return Err(Problem::bad(
                "Use add, remove or replace for a patch operation.",
                "invalidSyntax",
            ));
        }
        let value = &operation["value"];
        if !truthy(&operation["path"]) && verb != "remove" {
            for (key, property) in object(value)? {
                if let Some(key) = canonical(allowed, key) {
                    result.insert(key.to_owned(), property.clone());
                }
            }
            continue;
        }
        let path = operation["path"]
            .as_str()
            .ok_or_else(|| Problem::bad("Provide a patch attribute path.", "invalidPath"))?;
        if resource.kind == Kind::Group && apply_members(&mut result, path, &verb, value)? {
            continue;
        }
        if let Some(field) = path
            .split_once('.')
            .filter(|(prefix, _)| {
                resource.kind == Kind::User && prefix.eq_ignore_ascii_case("name")
            })
            .and_then(|(_, suffix)| canonical(&["givenName", "familyName", "formatted"], suffix))
        {
            let name = result
                .get_mut("name")
                .and_then(Value::as_object_mut)
                .ok_or_else(|| Problem::bad("Send a JSON resource object.", "invalidSyntax"))?;
            if verb == "remove" {
                name.remove(field);
            } else {
                name.insert(field.to_owned(), json!(required_text(value, 255, path)?));
            }
            continue;
        }
        let key = canonical(allowed, path)
            .ok_or_else(|| Problem::bad("This attribute path is not supported.", "invalidPath"))?;
        if verb == "remove" {
            result.remove(key);
        } else {
            result.insert(key.to_owned(), value.clone());
        }
    }
    Ok(Value::Object(result))
}

pub(super) fn list_response(rows: Vec<Value>, total: i64, start_index: i64) -> Value {
    json!({
        "schemas": [format!("{MESSAGES}ListResponse")],
        "totalResults": total,
        "startIndex": start_index,
        "itemsPerPage": rows.len(),
        "Resources": rows,
    })
}

#[derive(Clone, Copy)]
pub(super) enum FilterAttribute {
    Name,
    Email,
    ExternalId,
}

pub(super) struct Filter {
    pub(super) attribute: FilterAttribute,
    pub(super) value: String,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ListQuery {
    start_index: Option<String>,
    count: Option<String>,
    filter: Option<String>,
}

impl ListQuery {
    pub(super) fn pagination(&self) -> Result<(i64, i64), Problem> {
        Ok((
            page(self.start_index.as_deref(), 1, 1, 9_007_199_254_740_991)?,
            page(self.count.as_deref(), 100, 0, 200)?,
        ))
    }

    pub(super) fn filter(&self, kind: Kind) -> Result<Option<Filter>, Problem> {
        let Some(raw) = short_query(self.filter.as_deref())?.filter(|raw| !raw.is_empty()) else {
            return Ok(None);
        };
        let invalid = || {
            Problem::bad(
                "Use equality filters on the resource name, externalId, or user email.",
                "invalidFilter",
            )
        };
        let (attribute, literal) = equality(ou_config::js::trim(raw)).ok_or_else(invalid)?;
        let attribute = match (kind, attribute.to_ascii_lowercase().as_str()) {
            (Kind::User, "username") | (Kind::Group, "displayname") => FilterAttribute::Name,
            (Kind::User, "emails.value") => FilterAttribute::Email,
            (_, "externalid") => FilterAttribute::ExternalId,
            _ => return Err(invalid()),
        };
        let value: String = serde_json::from_str(literal).map_err(|_| {
            Problem::bad(
                "The filter contains an invalid string literal.",
                "invalidFilter",
            )
        })?;
        let value = if matches!(attribute, FilterAttribute::ExternalId) {
            value
        } else {
            value.to_lowercase()
        };
        if value.contains('\0') {
            return Err(Problem::bad(
                "The filter contains an invalid string literal.",
                "invalidFilter",
            ));
        }
        Ok(Some(Filter { attribute, value }))
    }
}

fn short_query(value: Option<&str>) -> Result<Option<&str>, Problem> {
    if value.is_some_and(|text| text.encode_utf16().count() > 1000) {
        return Err(Problem::bad(
            "The query parameter must be a short string.",
            "invalidValue",
        ));
    }
    Ok(value)
}

fn page(value: Option<&str>, default: i64, min: i64, max: i64) -> Result<i64, Problem> {
    let Some(value) = short_query(value)? else {
        return Ok(default);
    };
    let digits = value.strip_prefix('-').unwrap_or(value);
    if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(Problem::bad(
            "Pagination parameters must be integers.",
            "invalidValue",
        ));
    }
    let magnitude = digits.bytes().fold(0_i64, |sum, digit| {
        sum.saturating_mul(10)
            .saturating_add(i64::from(digit - b'0'))
    });
    let signed = if value.starts_with('-') {
        -magnitude
    } else {
        magnitude
    };
    Ok(signed.clamp(min, max))
}
