//! 导入格式校验与本机受保护管理传输，敏感内容仅在进程内存中保存
use crate::{
    ImportInfo, Job, Manager, Queue, account_email_matches, accounts_by_email, detail,
    host::{fault, now},
    import_notes_valid, recovery, require_idle, settings,
};
use gateway_plugin_sdk::{
    PluginFault,
    call::{management::ManagementRequest, middleware::MiddlewareHeader},
    client::{HostClient, TypedCall},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeSet, sync::Arc};

const MAX_PENDING_INPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_IMPORT_LINES: usize = 1000;
const MAX_IMPORT_TEXT_BYTES: usize = 2 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Submission {
    request_id: String,
    line: String,
    group_ids: Vec<String>,
    #[serde(default)]
    concurrency_limit: Option<u32>,
    #[serde(default)]
    weight: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LegacySubmission {
    request_id: String,
    email: String,
    notes: String,
    #[serde(default, rename = "proxyUrl")]
    _proxy_url: String,
    #[serde(default)]
    group_ids: Vec<String>,
}

struct Batch {
    request_id: String,
    entries: Vec<(usize, Input)>,
    group_ids: Vec<String>,
    concurrency_limit: u32,
    weight: u32,
    legacy: bool,
}

#[derive(Clone)]
pub struct Input {
    pub email: String,
    pub notes: String,
    pub refresh_token: Option<String>,
}

impl Input {
    fn bytes(&self) -> usize {
        self.email.len() + self.notes.len() + self.refresh_token.as_ref().map_or(0, String::len)
    }
}

pub fn parse(line: &str) -> Result<Input, PluginFault> {
    let fields: Vec<_> = line.trim().split("----").collect();
    if !matches!(fields.len(), 3..=6)
        || fields
            .iter()
            .any(|v| v.is_empty() || v.chars().any(char::is_control))
    {
        return Err(fault(
            "请输入 邮箱----密码----[邮箱密码----]2FA[----RT] 或 邮箱----密码----邮箱ID----邮箱RT----2FA[----RT]",
        ));
    }
    let email = fields[0].trim().to_owned();
    let note_fields = match fields.len() {
        3 => 3,
        6 if crate::totp_valid(fields[4]) => 5,
        6 => return Err(fault("未识别到有效 2FA 密钥，请核对六字段顺序")),
        5 if crate::totp_valid(fields[4]) => 5,
        5 if crate::totp_valid(fields[3]) => 4,
        5 => return Err(fault("未识别到有效 2FA 密钥，请核对五字段顺序")),
        4 if crate::totp_valid(fields[3]) => 4,
        4 if crate::totp_valid(fields[2]) => 3,
        4 => return Err(fault("未识别到有效 2FA 密钥，请核对字段顺序")),
        _ => unreachable!(),
    };
    let notes = fields[..note_fields].join("----");
    if email.len() > 254
        || email.chars().any(char::is_whitespace)
        || email.split('@').count() != 2
        || !email
            .split('@')
            .nth(1)
            .is_some_and(|host| host.contains('.'))
        || !import_notes_valid(&email, &notes)
        || fields
            .get(note_fields)
            .is_some_and(|v| v.len() > 32768 || v.chars().any(char::is_whitespace))
    {
        return Err(fault("导入格式或登录资料无效"));
    }
    Ok(Input {
        email,
        notes,
        refresh_token: fields.get(note_fields).map(|v| (*v).to_owned()),
    })
}

pub(crate) fn transport(
    call: &TypedCall<ManagementRequest>,
    base: &str,
) -> Result<Value, PluginFault> {
    let url = url::Url::parse(base).map_err(|_| fault("请先配置本机受保护管理入口"))?;
    if url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || url.port().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        return Err(fault("受保护管理入口必须是带端口的本机回环 HTTP 地址"));
    }
    let headers: Vec<MiddlewareHeader> = call
        .request
        .headers
        .iter()
        .filter(|h| {
            matches!(
                h.name.to_ascii_lowercase().as_str(),
                "cookie" | "authorization" | "x-api-key" | "origin" | "x-csrf-token"
            )
        })
        .cloned()
        .collect();
    if !headers.iter().any(|h| {
        matches!(
            h.name.to_ascii_lowercase().as_str(),
            "cookie" | "authorization" | "x-api-key"
        )
    }) {
        return Err(fault("导入需要原管理员会话认证"));
    }
    Ok(json!({"base":url.as_str().trim_end_matches('/'),"headers":headers}))
}

pub async fn request(
    host: &HostClient,
    transport: &Value,
    path: &str,
    body: Value,
) -> Result<Value, PluginFault> {
    match request_inner(host, transport, path, body, false).await? {
        ImportReply::Success(value) => Ok(value),
        ImportReply::InvalidRt(_) => Err(fault("当前操作不允许回退登录")),
        ImportReply::Pending => Err(fault("当前操作返回未完成回执，请核对原任务，未重放")),
    }
}

enum ImportReply {
    Success(Value),
    InvalidRt(String),
    Pending,
}

fn invalid_rt_reason(status: u16, result: &Value) -> Option<&str> {
    let diagnostic = &result["diagnostic"];
    if status != 422
        || diagnostic["code"] != "rt_rejected"
        || !matches!(diagnostic["upstreamStatus"].as_u64(), Some(400 | 401))
    {
        return None;
    }
    diagnostic["reason"].as_str().filter(|reason| {
        matches!(
            *reason,
            "invalid_token"
                | "refresh_token_invalid"
                | "invalid_refresh_token"
                | "refresh_token_expired"
                | "token_expired"
                | "refresh_token_reused"
                | "token_revoked"
                | "refresh_token_revoked"
                | "token_invalidated"
                | "invalid_client"
                | "unauthorized_client"
        )
    })
}

async fn request_inner(
    host: &HostClient,
    transport: &Value,
    path: &str,
    body: Value,
    allow_rt_fallback: bool,
) -> Result<ImportReply, PluginFault> {
    // 仅允许固定管理路径，导入内容不能指定任意 URL
    crate::executor::check(host).await?;
    if !matches!(
        path,
        "/_management/import-operation"
            | "/_management/onboarding/start"
            | "/_management/onboarding/prolite-check"
            | "/_management/onboarding/ipv6-check"
            | "/api/admin/accounts/import"
            | "/api/admin/accounts/oauth/complete"
            | "/api/admin/accounts/batch-update"
            | "/api/admin/accounts/update"
    ) {
        return Err(fault("导入管理路径无效"));
    }
    let headers: Vec<MiddlewareHeader> = serde_json::from_value(transport["headers"].clone())
        .map_err(|_| fault("导入认证上下文缺失"))?;
    let mut headers: Vec<_> = headers.into_iter().map(|h| (h.name, h.value)).collect();
    headers.push(("content-type".into(), b"application/json".to_vec()));
    let reply = host
        .http(
            gateway_plugin_sdk::call::host::HttpRequest {
                method: "POST".into(),
                url: format!(
                    "{}{}",
                    transport["base"]
                        .as_str()
                        .ok_or_else(|| fault("管理入口缺失"))?,
                    path
                ),
                headers,
            },
            serde_json::to_vec(&body).map_err(|_| fault("导入请求编码失败"))?,
        )
        .await
        .map_err(|error| {
            if error.code == gateway_plugin_sdk::ErrorCode::Timeout
                && path == "/_management/onboarding/start"
            {
                fault("启动接口请求超时")
            } else {
                fault("受保护导入请求结果未确认，请读取账号和任务，勿重复提交")
            }
        })?;
    let status = reply.status;
    let raw = reply
        .body
        .collect(2 * 1024 * 1024)
        .await
        .map_err(|_| fault("导入回执读取未确认，请核对账号，勿重复提交"))?;
    let result: Value = serde_json::from_slice(&raw)
        .map_err(|_| fault("导入回执格式未确认，请核对账号，勿重复提交"))?;
    if status == 202 && result["code"] == 200 && result["data"]["pending"] == true {
        return Ok(ImportReply::Pending);
    }
    if !(200..300).contains(&status) || result["code"] != 200 {
        if allow_rt_fallback
            && matches!(
                path,
                "/api/admin/accounts/import" | "/_management/import-operation"
            )
            && let Some(reason) = invalid_rt_reason(status, &result)
        {
            return Ok(ImportReply::InvalidRt(reason.to_owned()));
        }
        return Err(fault(&import_error(status, &result)));
    }
    result
        .get("data")
        .cloned()
        .map(ImportReply::Success)
        .ok_or_else(|| fault("导入回执缺少结果"))
}

fn import_error(status: u16, result: &Value) -> String {
    // Only finite, structured diagnostics become UI text. Raw upstream messages
    // may include passwords, tokens or proxy credentials and must never appear.
    let diagnostic = &result["diagnostic"];
    let code = diagnostic["code"].as_str().unwrap_or_default();
    let reason = match diagnostic["reason"].as_str().unwrap_or_default() {
        "invalid_grant" => {
            "上游返回 invalid_grant，所提供的授权凭据不可接受；未明确说明是否过期或撤销"
        }
        "invalid_token" | "refresh_token_invalid" | "invalid_refresh_token" => {
            "上游明确返回令牌无效"
        }
        "refresh_token_expired" | "token_expired" => "上游明确返回令牌已过期",
        "refresh_token_reused" => "上游明确返回刷新令牌已被使用，请提供最新 RT",
        "token_revoked" | "refresh_token_revoked" | "token_invalidated" => {
            "上游明确返回令牌已撤销或失效"
        }
        "account_deactivated" | "user_deactivated" => "上游明确返回账号已停用",
        "invalid_client" | "unauthorized_client" => "上游返回 OAuth 客户端不匹配或未获授权",
        "access_denied" => "上游明确拒绝访问",
        "invalid_request_error" => "上游返回请求无效，未明确给出令牌失效原因",
        "rate_limit_exceeded" | "too_many_requests" => "上游请求限流",
        _ => "上游未提供可安全展示的具体错误码，不能据此断言 RT 已过期",
    };
    let explanation = match code {
        "rt_rejected" => {
            let upstream = diagnostic["upstreamStatus"]
                .as_u64()
                .filter(|value| (400..=599).contains(value))
                .map(|value| format!("（上游 HTTP {value}）"))
                .unwrap_or_default();
            format!("RT 验证被上游拒绝{upstream}：{reason}")
        }
        "rt_transport_unconfirmed" => "RT 验证网络连接失败或超时，交换结果未确认".into(),
        "rt_result_unconfirmed" => "RT 验证响应缺失必要令牌或格式异常，交换结果未确认".into(),
        "identity_mismatch" => "RT 返回的邮箱、用户或工作区与待导入账号不一致，已阻止保存".into(),
        "identity_invalid" => "RT 返回的身份令牌无法解析，已阻止保存".into(),
        "account_conflict" => "目录存在冲突或重复账号，需要先核对原记录".into(),
        "account_busy" => "已有账号仍启用或存在在途请求，请先暂停并等待请求完成".into(),
        "proxy_unavailable" => "固定代理预留、归属或独立出口校验未通过".into(),
        "proxy_allocation_failed" => "固定 IPv6 代理预留失败".into(),
        "proxy_verification_failed" => "固定 IPv6 代理出口校验失败".into(),
        "oauth_flow_registration_failed" => "原生授权流程登记失败".into(),
        "flow_conflict" => "已有授权流程尚未完成或结果未确认，请先核对该流程".into(),
        _ => match status {
            401 | 403 => "导入管理身份验证或访问保护未通过".into(),
            409 => "导入保护校验冲突，可能存在未完成流程或账号状态冲突".into(),
            429 => "导入服务当前限流".into(),
            503 => "导入管理服务暂不可用，回执未记录具体原因".into(),
            _ => "导入服务未提供可安全展示的具体原因".into(),
        },
    };
    format!("{explanation}（管理接口 HTTP {status}）；请核对账号与任务，未自动重试或改用账密登录")
}

#[derive(Clone)]
pub struct Pending {
    request_id: String,
    nonce: String,
    previous_failed_start: Option<String>,
    input: Input,
    batch: Arc<BatchContext>,
    existing: Option<ExistingRt>,
}

struct BatchContext {
    prior_authorization_batches: BTreeSet<String>,
    group_ids: Vec<String>,
    transport: Value,
    concurrency_limit: u32,
    weight: u32,
}

#[derive(Clone)]
struct ExistingRt {
    account_id: String,
    revision: u64,
}

pub fn batch_id(request_id: &str) -> Result<String, PluginFault> {
    let submission_id = request_id
        .split_once(":import")
        .map_or(request_id, |(id, _)| id);
    uuid::Uuid::parse_str(submission_id)
        .map(|id| id.to_string())
        .map_err(|_| fault("导入批次标识无效"))
}

pub fn parse_lines(text: &str) -> Result<Vec<(usize, Input)>, PluginFault> {
    if text.len() > MAX_IMPORT_TEXT_BYTES {
        return Err(fault("本批内容过长，请拆分提交"));
    }
    let mut entries = Vec::new();
    let mut emails = std::collections::BTreeSet::new();
    for (index, line) in text.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        if entries.len() >= MAX_IMPORT_LINES {
            return Err(fault("单批导入最多支持 1000 行，请拆分提交"));
        }
        let input = parse(line).map_err(|_| {
            fault(&format!(
                "第 {} 行格式无效，请核对邮箱、密码、可选邮箱密码、2FA 和可选 RT 的顺序",
                index + 1
            ))
        })?;
        if !emails.insert(input.email.to_ascii_lowercase()) {
            return Err(fault(&format!(
                "第 {} 行邮箱在本批次重复，未提交任何账号",
                index + 1
            )));
        }
        entries.push((index + 1, input));
    }
    if entries.is_empty() {
        return Err(fault("请至少输入一行账号"));
    }
    Ok(entries)
}

fn job(request_id: String, line: usize, email: &str) -> Job {
    Job {
        request_id,
        account_id: String::new(),
        status: "queued".into(),
        step: "queued".into(),
        message: format!("第 {line} 行等待导入"),
        started_at: None,
        finished_at: None,
        workspace_choices: vec![],
        force_workspace_id: None,
        free_fallback: false,
        automatic: false,
        expected_revision: None,
        logout_others: false,
        cleanup_started: false,
        new_account: false,
        implementation_version: None,
        import_info: Some(ImportInfo {
            line,
            email: email.into(),
            rt_update: None,
            native_start_id: None,
            rt_fallback_reason: None,
        }),
    }
}

pub(crate) fn queued_import_job(request_id: String, item: &crate::PendingImportItem) -> Job {
    let mut queued = job(request_id, item.line, &item.email);
    queued.started_at = item.started_at;
    if let Some(info) = queued.import_info.as_mut() {
        info.rt_update = item.rt_update;
        info.native_start_id = item.native_start_id.clone();
    }
    queued
}

pub fn prune(manager: &mut Manager, queue: &Queue) {
    manager.imports.retain(|p| {
        queue
            .jobs
            .iter()
            .any(|j| j.request_id == p.request_id && j.active())
            || queue.has_pending_import_request(&p.request_id)
    });
}

fn has_native_start(job: &Job) -> bool {
    job.import_info
        .as_ref()
        .is_some_and(|info| info.native_start_id.is_some())
        && job.account_id.is_empty()
}

fn finish_start_failure(job: &mut Job, reason: &str) {
    job.finish(
        "failed",
        &format!("原生 OAuth 启动失败，尚未提交账号写入 · {reason}"),
    );
    job.step = "import_start_failed".into();
}

pub(crate) fn finish_interrupted_import(job: &mut Job, restarted: bool) -> bool {
    if job.import_info.is_none() || job.status != "running" {
        return false;
    }
    let cause = if restarted { "插件进程重启" } else { "后台调用中断" };
    if has_native_start(job)
        && !job.new_account
        && matches!(job.step.as_str(), "preparing" | "rt_fallback")
    {
        finish_start_failure(job, &format!("{cause}，未取得启动结果"));
    } else {
        let stage = match job.step.as_str() {
            "saving" if !job.account_id.is_empty() => "已收到账号写入回执，保存后核验未完成",
            "saving" => "原生授权写入回执未取得，账号可能已入库",
            "verify_refresh" => "账号已入库，本次原生 RT 刷新或启停读回未确认",
            _ => "未确认原生授权或凭据写入结果",
        };
        job.finish("review", &format!("{cause}，{stage}，未自动重放"));
    }
    true
}

pub(crate) async fn record_saved_account(
    host: &HostClient,
    request_id: &str,
    id: &str,
) -> Result<u64, PluginFault> {
    let (mut queue, version) = crate::host::load(host).await?;
    let job = queue
        .jobs
        .iter_mut()
        .find(|job| {
            job.request_id == request_id && job.status == "running" && job.import_info.is_some()
        })
        .ok_or_else(|| fault("导入任务缺失"))?;
    if !job.account_id.is_empty() && job.account_id != id {
        return Err(fault("导入账号写入回执与原任务不一致"));
    }
    job.account_id = id.into();
    job.step = "saving".into();
    let started_at = job.started_at;
    crate::host::save(host, &queue, version).await?;
    started_at.ok_or_else(|| fault("导入开始时间缺失，账号保持暂停"))
}

pub fn waits_for_authorization_batch(manager: &Manager, queue: &Queue, job: &Job) -> bool {
    manager
        .imports
        .iter()
        .find(|pending| pending.request_id == job.request_id)
        .is_some_and(|pending| {
            queue.pending_batches.iter().any(|batch| {
                !batch.account_ids.is_empty()
                    && pending
                        .batch
                        .prior_authorization_batches
                        .contains(&batch.request_id)
            })
        })
}

fn recover_start_id(queue: &Queue, input: &Input) -> Option<String> {
    if input.refresh_token.is_some() {
        return None;
    }
    // Only the most recent attempt for this identity can authorize recovery.
    // Once a worker may have logged in, or RT import/complete may have run,
    // never use an older start receipt to replay the uncertain operation.
    let previous = queue.jobs.iter().rev().find(|job| {
        job.import_info
            .as_ref()
            .is_some_and(|info| info.email.eq_ignore_ascii_case(&input.email))
    })?;
    if !can_recover_native_start(previous)
        || previous.new_account
        || !previous.account_id.is_empty()
    {
        return None;
    }
    previous
        .import_info
        .as_ref()?
        .native_start_id
        .as_ref()
        .filter(|id| uuid::Uuid::parse_str(id).is_ok())
        .cloned()
}

fn can_recover_native_start(job: &Job) -> bool {
    matches!(job.status.as_str(), "review" | "interrupted" | "cancelled")
        || (job.status == "failed" && job.step == "import_start_failed")
}

fn failed_native_start_id(queue: &Queue, input: &Input) -> Option<String> {
    if input.refresh_token.is_some() {
        return None;
    }
    for (job, info) in queue.jobs.iter().rev().filter_map(|job| {
        let info = job.import_info.as_ref()?;
        info.email
            .eq_ignore_ascii_case(&input.email)
            .then_some((job, info))
    }) {
        if !job.account_id.is_empty() || info.rt_update == Some(true) {
            return None;
        }
        let start_id = info
            .native_start_id
            .as_ref()
            .filter(|id| uuid::Uuid::parse_str(id).is_ok())?;
        if job.new_account {
            return (job.status == "failed").then(|| start_id.clone());
        }
        if !can_recover_native_start(job) {
            return None;
        }
    }
    None
}

pub async fn submit(
    manager: &mut Manager,
    call: &TypedCall<ManagementRequest>,
) -> Result<Value, PluginFault> {
    let data: Submission =
        serde_json::from_slice(&call.payload).map_err(|_| fault("导入参数无效"))?;
    let batch = Batch {
        request_id: data.request_id,
        entries: parse_lines(&data.line)?,
        group_ids: data.group_ids,
        concurrency_limit: data.concurrency_limit.unwrap_or(3),
        weight: data.weight.unwrap_or(1),
        legacy: false,
    };
    enqueue(manager, call, batch).await
}

pub async fn submit_legacy(
    manager: &mut Manager,
    call: &TypedCall<ManagementRequest>,
) -> Result<Value, PluginFault> {
    let data: LegacySubmission =
        serde_json::from_slice(&call.payload).map_err(|_| fault("新增账号参数无效"))?;
    if data.email.trim().is_empty()
        || data.email.len() > 320
        || data.email.split('@').count() != 2
        || data
            .email
            .chars()
            .any(|character| character.is_control() || character.is_whitespace())
        || !import_notes_valid(&data.email, &data.notes)
        || data.group_ids.len() > 16
    {
        return Err(fault("新增账号参数或登录备注无效"));
    }
    let batch = Batch {
        request_id: data.request_id,
        entries: vec![(
            1,
            Input {
                email: data.email,
                notes: data.notes,
                refresh_token: None,
            },
        )],
        group_ids: data.group_ids,
        concurrency_limit: 3,
        weight: 1,
        legacy: true,
    };
    enqueue(manager, call, batch).await
}

async fn enqueue(
    manager: &mut Manager,
    call: &TypedCall<ManagementRequest>,
    batch: Batch,
) -> Result<Value, PluginFault> {
    let Batch {
        request_id,
        entries,
        group_ids,
        concurrency_limit,
        weight,
        legacy,
    } = batch;
    if !(1..=1000).contains(&concurrency_limit) || !(1..=100).contains(&weight) {
        return Err(fault("新增账号并发或权重超出允许范围"));
    }
    if uuid::Uuid::parse_str(&request_id).is_err()
        || group_ids.len() > 20
        || group_ids.iter().any(|v| {
            v.is_empty()
                || v.len() > 128
                || !v
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
        })
        || group_ids.iter().collect::<BTreeSet<_>>().len() != group_ids.len()
    {
        return Err(fault("导入请求或分组无效"));
    }
    let (mut queue, version) = crate::host::load(&call.host).await?;
    let prefix = if legacy {
        request_id
    } else {
        format!("{request_id}:import")
    };
    let row_prefix = format!("{prefix}:");
    if queue
        .jobs
        .iter()
        .any(|job| job.request_id == prefix || !legacy && job.request_id.starts_with(&row_prefix))
        || queue.pending_imports.iter().any(|batch| batch.prefix == prefix)
    {
        return Ok(json!({"jobs":queue.visible_jobs()}));
    }
    let waiting_bytes = manager
        .imports
        .iter()
        .map(|pending| pending.input.bytes())
        .sum::<usize>();
    let submitted_bytes = entries
        .iter()
        .map(|(_, input)| input.bytes())
        .sum::<usize>();
    if waiting_bytes + submitted_bytes > MAX_PENDING_INPUT_BYTES {
        return Err(fault("待导入资料已达队列容量，本批未提交，请稍后再提交"));
    }
    let queued_emails = queue
        .jobs
        .iter()
        .filter(|job| job.active())
        .filter_map(|job| job.import_info.as_ref())
        .map(|info| info.email.to_ascii_lowercase())
        .chain(queue.pending_imports.iter().flat_map(|batch| {
            batch
                .items
                .iter()
                .map(|item| item.email.to_ascii_lowercase())
        }))
        .collect::<BTreeSet<_>>();
    for (line, input) in &entries {
        if queued_emails.contains(&input.email.to_ascii_lowercase()) {
            return Err(fault(&format!(
                "第 {line} 行邮箱已有导入排队或处理中，本批未提交"
            )));
        }
    }
    let transport = transport(call, &manager.protected_management_url)?;
    let mut targets = Vec::with_capacity(entries.len());
    // 批量导入（>5 行）一次拉取账号目录建本地邮箱索引，避免 1000 行串行 1000 次 HTTP 搜索超时
    let directory_by_email: Option<std::collections::HashMap<String, Vec<Value>>> =
        if entries.len() > 5 {
            let directory = manager.directory_cache.get(&call.host).await?;
            let mut index: std::collections::HashMap<String, Vec<Value>> =
                std::collections::HashMap::with_capacity(directory.len());
            for account in directory.iter() {
                if !legacy && account["provider"] != "openai" {
                    continue;
                }
                if let Some(email) = account["email"].as_str() {
                    index
                        .entry(email.to_ascii_lowercase())
                        .or_default()
                        .push(account.clone());
                }
            }
            Some(index)
        } else {
            None
        };
    for (line, input) in &entries {
        let lowered = input.email.to_ascii_lowercase();
        let rows_owned;
        let rows: &[Value] = if let Some(index) = &directory_by_email {
            index.get(&lowered).map(Vec::as_slice).unwrap_or(&[])
        } else {
            rows_owned = accounts_by_email(&call.host, &input.email).await?;
            &rows_owned
        };
        let mut matches = rows.iter().filter(|a| {
            (legacy || a["provider"] == "openai") && account_email_matches(a, &input.email)
        });
        let Some(row) = matches.next() else {
            targets.push(None);
            continue;
        };
        if matches.next().is_some() {
            return Err(fault(&format!("第 {line} 行邮箱对应多个账号，本批未提交")));
        }
        if input.refresh_token.is_none() {
            return Err(fault(&format!(
                "第 {line} 行账号已存在，重复导入必须提供 RT，本批未提交"
            )));
        }
        let id = row["id"].as_str().unwrap_or_default();
        let account = detail(&call.host, id).await?;
        validate_rt_target(&account, &input.email)
            .map_err(|error| fault(&format!("第 {line} 行：{}，本批未提交", error.message)))?;
        targets.push(Some(ExistingRt {
            account_id: id.to_owned(),
            revision: account["_credentialRevision"]
                .as_u64()
                .filter(|revision| *revision > 0)
                .ok_or_else(|| fault("现有账号凭据版本未确认，本批未提交"))?,
        }));
    }
    let nonces: Vec<_> = entries
        .iter()
        .map(|(_, input)| {
            if legacy {
                return (prefix.clone(), None, None);
            }
            let previous_failed_start = failed_native_start_id(&queue, input);
            let recovered = recover_start_id(&queue, input)
                .filter(|id| Some(id) != previous_failed_start.as_ref());
            let started = recovered.as_ref().and_then(|id| {
                queue
                    .jobs
                    .iter()
                    .rev()
                    .find(|job| {
                        job.import_info
                            .as_ref()
                            .and_then(|info| info.native_start_id.as_ref())
                            == Some(id)
                    })
                    .and_then(|job| job.started_at)
            });
            (
                recovered.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
                started,
                previous_failed_start,
            )
        })
        .collect();
    // 整批校验通过后一次持久化非敏感意图，敏感输入仅留在当前进程内存
    let single = entries.len() == 1;
    let mut pending = Vec::new();
    let mut completed = queue.jobs.iter().filter(|job| !job.active()).count();
    queue.jobs.retain(|job| {
        if !job.active() && completed > 100 {
            completed -= 1;
            false
        } else {
            true
        }
    });
    let context = Arc::new(BatchContext {
        prior_authorization_batches: queue
            .pending_batches
            .iter()
            .filter(|batch| !batch.account_ids.is_empty())
            .map(|batch| batch.request_id.clone())
            .collect(),
        group_ids,
        transport,
        concurrency_limit,
        weight,
    });
    let mut compact_items = std::collections::VecDeque::with_capacity(entries.len());
    for (((line, input), (nonce, started, previous_failed_start)), existing) in
        entries.into_iter().zip(nonces).zip(targets)
    {
        let request_id = if single {
            prefix.clone()
        } else {
            format!("{prefix}:{line}")
        };
        compact_items.push_back(crate::PendingImportItem {
            line,
            email: input.email.clone(),
            rt_update: existing.is_some().then_some(true),
            native_start_id: input.refresh_token.is_none().then(|| nonce.clone()),
            started_at: started,
        });
        pending.push(Pending {
            request_id,
            nonce,
            previous_failed_start,
            input,
            batch: Arc::clone(&context),
            existing,
        });
    }
    queue.pending_imports.push(crate::PendingImportBatch {
        prefix,
        single,
        items: compact_items,
    });
    crate::host::save_with_limit(&call.host, &queue, version, 240 * 1024).await?;
    manager.directory_cache.invalidate();
    prune(manager, &queue);
    manager.imports.extend(pending);
    Ok(json!({"jobs":queue.visible_jobs()}))
}

pub async fn advance(
    manager: &mut Manager,
    host: &HostClient,
    queue: &mut Queue,
    version: Option<u64>,
    position: usize,
) -> Result<bool, PluginFault> {
    let job = &mut queue.jobs[position];
    if job.import_info.is_none() || !job.account_id.is_empty() {
        return Ok(false);
    }
    let Some(index) = manager
        .imports
        .iter()
        .position(|p| p.request_id == job.request_id)
    else {
        job.finish(
            "interrupted",
            "待导入资料已不在内存，请核对账号后重新提交，未自动重放",
        );
        crate::host::save(host, queue, version).await?;
        return Ok(true);
    };
    let pending = manager
        .imports
        .remove(index)
        .ok_or_else(|| fault("待导入任务状态冲突"))?;
    if let Some(existing) = &pending.existing
        && manager
            .workers
            .iter()
            .any(|worker| worker.account_id == existing.account_id)
    {
        manager.imports.push_back(pending);
        return Ok(false);
    }
    job.status = "running".into();
    job.step = "preparing".into();
    job.message = if let Some(existing) = &pending.existing {
        job.account_id = existing.account_id.clone();
        "正在通过 RS 原生接口验证并更新原账号 RT".into()
    } else {
        "正在检查运行环境、固定代理与原生 OAuth 流程".into()
    };
    job.started_at.get_or_insert_with(now);
    job.implementation_version = Some(env!("CARGO_PKG_VERSION").into());
    crate::host::save(host, queue, version).await?;
    // 每行只执行一次，结果不确定时只标记本行核对，其他账号沿各自身份继续串行处理
    if let Err(error) = execute(
        manager,
        host,
        &pending.batch.transport,
        &pending,
        &pending.input,
        &pending.request_id,
    )
    .await
    {
        let (mut queue, version) = crate::host::load(host).await?;
        if let Some(job) = queue
            .jobs
            .iter_mut()
            .find(|j| j.request_id == pending.request_id)
        {
            if has_native_start(job) {
                finish_start_failure(job, &error.message);
            } else {
                job.finish("review", &error.message);
            }
        }
        crate::host::save(host, &queue, version).await?;
    }
    Ok(true)
}

async fn execute(
    manager: &mut Manager,
    host: &HostClient,
    transport: &Value,
    data: &Pending,
    input: &Input,
    request_id: &str,
) -> Result<(), PluginFault> {
    if let Some(existing) = &data.existing {
        return update_existing_rt(host, existing, input, request_id).await;
    }
    let config = json!({"name":input.email,"enabled":false,"concurrencyLimit":data.batch.concurrency_limit,"weight":data.batch.weight,"groupIds":data.batch.group_ids,"notes":input.notes,"modelAccess":{"mode":"all","models":[]}});
    if let Some(rt) = &input.refresh_token {
        let batch_id = batch_id(request_id)?;
        let result = match request_inner(host, transport, "/_management/import-operation", json!({"requestId":data.nonce,"request":{"provider":"openai","batchId":batch_id,"data":{"email":input.email,"refreshToken":rt},"settings":config}}), true).await? {
            ImportReply::Success(result) => result,
            ImportReply::Pending => {
                let (mut queue, version) = crate::host::load(host).await?;
                let job = queue.jobs.iter_mut().find(|job| job.request_id == request_id)
                    .ok_or_else(|| fault("导入任务缺失"))?;
                job.status = "queued".into();
                job.step = "waiting_import".into();
                job.message = "受保护管理服务正在完成原生导入，正在查询同一任务结果，不重复提交".into();
                crate::host::save(host, &queue, version).await?;
                manager.imports.push_front(data.clone());
                return Ok(());
            }
            ImportReply::InvalidRt(reason) => {
                // A definite rejection cannot have persisted tokens. Still read
                // the entire directory again to protect concurrent imports.
                if !accounts_by_email(host, &input.email).await?.is_empty() {
                    return Err(fault("RT 失效后复查发现账号已存在，已停止三字段回退，请核对原记录"));
                }
                let (mut queue, version) = crate::host::load(host).await?;
                let job = queue.jobs.iter_mut().find(|job| job.request_id == request_id)
                    .ok_or_else(|| fault("导入任务缺失"))?;
                let info = job.import_info.as_mut().ok_or_else(|| fault("导入回退记录缺失"))?;
                if info.rt_fallback_reason.is_some() {
                    return Err(fault("本任务已尝试三字段回退，不会重复登录"));
                }
                info.rt_fallback_reason = Some(match reason.as_str() {
                    "refresh_token_expired" | "token_expired" => "expired",
                    "refresh_token_reused" => "reused",
                    "token_revoked" | "refresh_token_revoked" | "token_invalidated" => "revoked",
                    "invalid_client" | "unauthorized_client" => "client_rejected",
                    _ => "invalid",
                }.into());
                info.native_start_id = Some(data.nonce.clone());
                job.step = "rt_fallback".into();
                job.message = "提供的 RT 已被上游明确拒绝，正在使用三字段进行一次 RS 原生 OAuth 授权".into();
                crate::host::save(host, &queue, version).await?;
                return start_native(manager, host, transport, data, input, request_id, config).await;
            }
        };
        let ids = result["accountIds"]
            .as_array()
            .filter(|v| v.len() == 1)
            .ok_or_else(|| fault("RT 导入账号回执未确认，请核对目录"))?;
        let id = ids[0]
            .as_str()
        .filter(|id| !id.is_empty())
            .ok_or_else(|| fault("RT 导入账号 ID 无效"))?;
        let import_started_at = record_saved_account(host, request_id, id).await?;
        let a = detail(host, id).await?;
        if !a["email"]
            .as_str()
            .is_some_and(|v| v.eq_ignore_ascii_case(&input.email))
            || a["notes"] != input.notes
            || a["enabled"] != false
        {
            return Err(fault("RT 导入身份或备注读回不一致，账号保持暂停"));
        }
        require_idle(&a)?;
        let credential = recovery::credential(host, id).await?;
        recovery::validate_binding(&recovery::tokens(&credential), &settings(&a))?;
        if credential.credential_revision != a["_credentialRevision"].as_u64().unwrap_or_default() {
            return Err(fault("RT 导入凭据版本变化，账号保持暂停"));
        }
        let expected = crate::import_profile::apply(
            host,
            transport,
            id,
            &settings(&a),
            credential.credential_revision,
            import_started_at,
            &batch_id,
        )
        .await?;
        match a["planType"]
            .as_str()
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str()
        {
            "team"
            | "business"
            | "self_serve_business_prolite"
            | "plus"
            | "pro"
            | "prolite"
            | "promax"
            | "go" => {
                recovery::validate(
                    &json!({"event":"same_workspace","workspaceId":a["accountId"],"originalWorkspaceId":a["accountId"],"tokens":recovery::tokens(&credential)}),
                    &settings(&a),
                ).map_err(|_| fault("RT 已保存，但工作区或套餐声明未确认，账号保持暂停，请核对"))?;
                crate::native::restore(host, id, &expected, credential.credential_revision, true)
                    .await?;
                let (mut queue, version) = crate::host::load(host).await?;
                queue
                    .jobs
                    .iter_mut()
                    .find(|j| j.request_id == request_id)
                    .ok_or_else(|| fault("导入任务缺失"))?
                    .finish(
                        "success",
                        "提供的付费账号 RT 已验证并保存，分组已读回确认，已启用，未发起账密登录",
                    );
                crate::host::save(host, &queue, version).await?;
            }
            "free" => {
                if crate::import_profile::free_default_profile(&expected).is_some()
                    || expected["groups"]
                        .as_array()
                        .is_some_and(|groups| !groups.is_empty())
                {
                    recovery::validate(
                        &json!({"event":"same_workspace","workspaceId":a["accountId"],"originalWorkspaceId":a["accountId"],"tokens":recovery::tokens(&credential)}),
                        &settings(&a),
                    )
                    .map_err(|_| fault("Free RT 已保存，但工作区声明未确认，账号保持暂停，请核对"))?;
                    crate::native::restore(host, id, &expected, credential.credential_revision, true)
                        .await?;
                    let (mut queue, version) = crate::host::load(host).await?;
                    queue
                        .jobs
                        .iter_mut()
                        .find(|j| j.request_id == request_id)
                        .ok_or_else(|| fault("导入任务缺失"))?
                        .finish(
                            "success",
                            "提供的 Free 账号 RT 已验证并保存，默认分组已读回确认，已启用",
                        );
                    crate::host::save(host, &queue, version).await?;
                } else {
                    // 复用普通手动原生 OAuth 执行器，保持同一账号和固定代理
                    let (mut queue, version) = crate::host::load(host).await?;
                    let j = queue
                        .jobs
                        .iter_mut()
                        .find(|j| j.request_id == request_id)
                        .ok_or_else(|| fault("导入任务缺失"))?;
                    j.expected_revision = a["_credentialRevision"].as_u64();
                    j.status = "queued".into();
                    j.step = "queued".into();
                    j.message = "提供的 RT 为 Free，已保存原账号，等待插件重新授权".into();
                    crate::host::save(host, &queue, version).await?;
                }
            }
            _ => {
                return Err(fault(
                    "提供的 RT 套餐不在当前支持范围内，已保留暂停，请核对",
                ));
            }
        }
        return Ok(());
    }
    start_native(manager, host, transport, data, input, request_id, config).await
}

fn validate_rt_target(account: &Value, email: &str) -> Result<(), PluginFault> {
    if !account["email"]
        .as_str()
        .is_some_and(|current| current.eq_ignore_ascii_case(email))
    {
        return Err(fault("原账号邮箱不匹配，未更新 RT"));
    }
    require_idle(account)
}

async fn update_existing_rt(
    host: &HostClient,
    target: &ExistingRt,
    input: &Input,
    request_id: &str,
) -> Result<(), PluginFault> {
    let id = &target.account_id;
    let before = detail(host, id).await?;
    validate_rt_target(&before, &input.email)?;
    if before["_credentialRevision"].as_u64() != Some(target.revision) {
        return Err(fault("原账号凭据版本已变化，未更新 RT"));
    }
    let rt = input
        .refresh_token
        .as_deref()
        .ok_or_else(|| fault("重复导入缺少 RT"))?;
    crate::native::replace_rt(
        host,
        &before,
        target.revision,
        rt,
        crate::native::RtReplacementMode::Import,
    )
    .await?;
    let (mut queue, version) = crate::host::load(host).await?;
    queue
        .jobs
        .iter_mut()
        .find(|job| job.request_id == request_id)
        .ok_or_else(|| fault("RT 更新任务缺失，请核对原账号"))?
        .finish("success", "原账号 RT 已验证并更新，保留原启停状态");
    crate::host::save(host, &queue, version).await
}

async fn start_native(
    manager: &mut Manager,
    host: &HostClient,
    transport: &Value,
    data: &Pending,
    input: &Input,
    request_id: &str,
    config: Value,
) -> Result<(), PluginFault> {
    manager.runtime.prepare().await?;
    let mut start_request = json!({"email":input.email,"requestId":data.nonce});
    if let Some(previous) = &data.previous_failed_start
        && previous != &data.nonce
    {
        start_request["previousFailedRequestId"] = json!(previous);
    }
    let start = request(
        host,
        transport,
        "/_management/onboarding/start",
        start_request,
    )
    .await?;
    let flow = start["flowId"]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| fault("受保护 OAuth 流程缺失"))?
        .to_owned();
    let proxy = start["outboundProxyUrl"]
        .as_str()
        .filter(|v| crate::import_proxy_valid(v))
        .ok_or_else(|| fault("受保护固定代理缺失，未启动登录"))?;
    let expires = start["expiresAt"]
        .as_str()
        .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
        .map(|value| value.timestamp_millis());
    if !expires.is_some_and(|expiry| expiry > now() as i64 + 30_000) {
        return Err(fault(
            "原生开始回执已过期或有效期不足，未登录、未分配新代理；请核对该精确流程后恢复",
        ));
    }
    let (mut queue, version) = crate::host::load(host).await?;
    let job = queue
        .jobs
        .iter_mut()
        .find(|j| j.request_id == request_id)
        .ok_or_else(|| fault("导入任务缺失"))?;
    job.new_account = true;
    let import_started_at = job
        .started_at
        .ok_or_else(|| fault("导入开始时间缺失，未启动登录"))?;
    crate::host::save(host, &queue, version).await?;
    let worker_input = json!({"notes":input.notes,"email":input.email,"proxy":proxy,"authorizationUrl":start["authorizationUrl"],"accountId":"","userId":"","planType":"team","automatic":false,"newAccount":true,"allowFreeNew":true,"mailcomKey":manager.mailcom_key.clone()});
    let snapshot = json!({"newAccount":true,"flowId":flow,"proxy":proxy,"email":input.email,"settings":config,"protectedTransport":transport,"allowFreeNew":true,"importStartedAt":import_started_at});
    manager.workers.push(
        manager
            .runtime
            .start(
                worker_input,
                flow,
                snapshot,
                request_id.into(),
                String::new(),
                true,
                std::sync::Arc::clone(&manager.worker_notify),
            )
            .await?,
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_definitive_token_rejection_allows_native_fallback() {
        for reason in [
            "refresh_token_expired",
            "refresh_token_reused",
            "token_revoked",
            "invalid_token",
            "refresh_token_invalid",
            "invalid_refresh_token",
            "token_expired",
            "refresh_token_revoked",
            "token_invalidated",
            "invalid_client",
            "unauthorized_client",
        ] {
            let result =
                json!({"diagnostic":{"code":"rt_rejected","upstreamStatus":400,"reason":reason}});
            assert_eq!(invalid_rt_reason(422, &result), Some(reason));
            assert_eq!(invalid_rt_reason(502, &result), None);
        }
        for reason in [
            "invalid_grant",
            "account_deactivated",
            "access_denied",
            "rate_limit_exceeded",
            "invalid_request_error",
            "unknown",
        ] {
            assert_eq!(
                invalid_rt_reason(
                    422,
                    &json!({"diagnostic":{
                "code":"rt_rejected","upstreamStatus":400,"reason":reason}})
                ),
                None
            );
        }
        for code in [
            "identity_mismatch",
            "rt_transport_unconfirmed",
            "rt_result_unconfirmed",
        ] {
            assert_eq!(
                invalid_rt_reason(
                    422,
                    &json!({"diagnostic":{
                "code":code,"upstreamStatus":400,"reason":"token_expired"}})
                ),
                None
            );
        }
        assert_eq!(
            invalid_rt_reason(
                422,
                &json!({"diagnostic":{
            "code":"rt_rejected","upstreamStatus":429,"reason":"token_expired"}})
            ),
            None
        );
    }

    #[test]
    fn import_error_reports_only_safe_structured_causes() {
        let value = json!({"message":"secret-rt", "diagnostic":{
            "code":"rt_rejected", "upstreamStatus":400, "reason":"refresh_token_reused",
            "description":"secret-password"}});
        let text = import_error(422, &value);
        assert!(text.contains("上游 HTTP 400") && text.contains("已被使用"));
        assert!(text.contains("管理接口 HTTP 422"));
        assert!(!text.contains("secret"));
        let unknown = import_error(
            422,
            &json!({"message":"secret", "diagnostic":{
            "code":"rt_rejected", "reason":"secret-rt", "upstreamStatus":"secret"}}),
        );
        assert!(unknown.contains("不能据此断言"));
        assert!(!unknown.contains("secret"));
        for code in [
            "rt_transport_unconfirmed",
            "rt_result_unconfirmed",
            "identity_mismatch",
            "identity_invalid",
            "account_conflict",
            "account_busy",
            "proxy_unavailable",
            "flow_conflict",
        ] {
            let text = import_error(409, &json!({"diagnostic":{"code":code}}));
            assert!(!text.contains("未提供可安全展示"));
        }
    }

    #[test]
    fn resumes_only_latest_unconsumed_native_start() {
        let input = parse("fixture@example.com----fixture-password----JBSWY3DPEHPK3PXP").unwrap();
        let nonce = uuid::Uuid::new_v4().to_string();
        let mut old = job("old:import".into(), 1, "FIXTURE@example.com");
        old.import_info.as_mut().unwrap().native_start_id = Some(nonce.clone());
        old.finish("review", "start response lost");
        let mut queue = Queue::default();
        queue.jobs.push(old.clone());
        assert_eq!(recover_start_id(&queue, &input), Some(nonce));
        queue.jobs[0].new_account = true;
        assert_eq!(recover_start_id(&queue, &input), None);
        queue.jobs[0] = old;
        let rt = parse("fixture@example.com----fixture-password----JBSWY3DPEHPK3PXP----fixture-rt")
            .unwrap();
        assert_eq!(recover_start_id(&queue, &rt), None);
        let mut latest = job("later:import".into(), 1, &input.email);
        latest.finish("review", "RT import uncertain");
        queue.jobs.push(latest);
        assert_eq!(recover_start_id(&queue, &input), None);
        queue.jobs.pop();
        queue.jobs[0].account_id = "saved".into();
        assert_eq!(recover_start_id(&queue, &input), None);
    }

    #[test]
    fn a_pre_login_review_does_not_hide_a_definite_failed_native_login() {
        let input = parse("fixture@example.com----fixture-password----JBSWY3DPEHPK3PXP").unwrap();
        let nonce = uuid::Uuid::new_v4().to_string();
        let mut failed = job("failed:import".into(), 1, "FIXTURE@example.com");
        failed.import_info.as_mut().unwrap().native_start_id = Some(nonce.clone());
        failed.new_account = true;
        failed.finish("failed", "no authorization callback");
        let mut queue = Queue::default();
        queue.jobs.push(failed);
        assert_eq!(failed_native_start_id(&queue, &input), Some(nonce.clone()));
        assert_eq!(recover_start_id(&queue, &input), None);

        let mut latest = job("later:import".into(), 1, &input.email);
        latest.import_info.as_mut().unwrap().native_start_id =
            Some(uuid::Uuid::new_v4().to_string());
        latest.finish("review", "start conflict");
        queue.jobs.push(latest.clone());
        assert_eq!(failed_native_start_id(&queue, &input), Some(nonce));

        latest.new_account = true;
        queue.jobs[1] = latest.clone();
        assert_eq!(failed_native_start_id(&queue, &input), None);
        latest.new_account = false;
        latest.import_info.as_mut().unwrap().native_start_id = None;
        queue.jobs[1] = latest;
        assert_eq!(failed_native_start_id(&queue, &input), None);
        queue.jobs.pop();
        queue.jobs[0].account_id = "saved-account".into();
        assert_eq!(failed_native_start_id(&queue, &input), None);
    }

    #[test]
    fn import_request_accepts_explicit_scheduling_without_changing_legacy_inputs() {
        let line = "fixture@example.com----fixture-password----JBSWY3DPEHPK3PXP";
        let base =
            json!({"requestId":"12345678-1234-4234-9234-123456789012","line":line,"groupIds":[]});
        let legacy: Submission = serde_json::from_value(base.clone()).unwrap();
        assert_eq!(legacy.concurrency_limit.unwrap_or(3), 3);
        assert_eq!(legacy.weight.unwrap_or(1), 1);
        let mut explicit = base;
        explicit["concurrencyLimit"] = json!(20);
        explicit["weight"] = json!(2);
        let request: Submission = serde_json::from_value(explicit.clone()).unwrap();
        assert_eq!(request.concurrency_limit, Some(20));
        assert_eq!(request.weight, Some(2));
        explicit["concurrencyLimit"] = json!(-1);
        assert!(serde_json::from_value::<Submission>(explicit).is_err());
    }
    #[test]
    fn accepts_all_formats_preserving_optional_mailbox_password_but_never_rt() {
        for mailbox in [None, Some("mail-Päss!"), Some("ABCDEFGHIJKLMN23")] {
            let notes = format!(
                "fixture@example.com----fixture-password----{}JBSWY3DPEHPK3PXP",
                mailbox
                    .map(|value| format!("{value}----"))
                    .unwrap_or_default()
            );
            for token in [
                None,
                Some("fixture-rt"),
                Some("v1.fixture-variable-length-refresh-token"),
            ] {
                let line = format!(
                    "{notes}{}",
                    token
                        .map(|value| format!("----{value}"))
                        .unwrap_or_default()
                );
                let parsed = parse(&line).unwrap();
                assert_eq!(parsed.notes, notes);
                assert_eq!(parsed.refresh_token.as_deref(), token);
                assert!(crate::import_notes_valid(
                    "fixture@example.com",
                    &parsed.notes
                ));
                assert!(crate::notes_valid(
                    &json!({"email":"fixture@example.com","notes":parsed.notes})
                ));
            }
        }
        for invalid in [
            "fixture@example.com----pass----123456",
            "fixture@example.com----pass----mail-pass----123456",
            "fixture@example.com----pass----mail-pass----JBSWY3DPEHPK3PXP----bad rt",
        ] {
            assert!(parse(invalid).is_err());
        }
    }
    #[test]
    fn mixed_multiline_preserves_physical_line_numbers_and_rejects_duplicates() {
        let first = "first@example.com----fixture-password----JBSWY3DPEHPK3PXP";
        let second = "second@example.com----fixture-password----JBSWY3DPEHPK3PXP----fixture-rt";
        let entries = parse_lines(&format!("\r\n{first}\r\n\r\n{second}\r\n")).unwrap();
        assert_eq!(entries.iter().map(|e| e.0).collect::<Vec<_>>(), vec![2, 4]);
        assert!(entries[0].1.refresh_token.is_none());
        assert_eq!(entries[1].1.refresh_token.as_deref(), Some("fixture-rt"));
        assert!(parse_lines(&format!("{first}\n{}", first.to_uppercase())).is_err());
        assert!(parse_lines("\r\n \n").is_err());
        assert!(
            parse_lines(&format!("{first}\ninvalid-private-input"))
                .err()
                .unwrap()
                .message
                .contains("第 2 行")
        );
    }
    #[test]
    fn large_batches_preserve_all_rows_and_validate_the_tail() {
        let text = (0..1000)
            .map(|n| format!("row{n}@example.com----fixture-password----JBSWY3DPEHPK3PXP"))
            .collect::<Vec<_>>()
            .join("\n");
        let entries = parse_lines(&text).unwrap();
        assert_eq!(entries.len(), 1000);
        assert_eq!(entries.last().unwrap().0, 1000);
        assert!(
            parse_lines(&format!("{text}\nrow1000@example.com----fixture-password----JBSWY3DPEHPK3PXP"))
                .err()
                .unwrap()
                .message
                .contains("1000")
        );
        let text500 = (0..500)
            .map(|n| format!("row{n}@example.com----fixture-password----JBSWY3DPEHPK3PXP"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            parse_lines(&format!(
                "{text500}\nROW0@example.com----fixture-password----JBSWY3DPEHPK3PXP"
            ))
            .err()
            .unwrap()
            .message
            .contains("重复")
        );
        assert!(parse_lines(&" ".repeat(MAX_IMPORT_TEXT_BYTES + 1)).is_err());

        // Verify 1000-row compact PendingImportBatch fits comfortably inside 240 KiB SDK state budget
        let mut queue = Queue::default();
        let items = (1..=1000)
            .map(|line| crate::PendingImportItem {
                line,
                email: format!("user{line:04}@example.com"),
                rt_update: None,
                native_start_id: Some(uuid::Uuid::new_v4().to_string()),
                started_at: None,
            })
            .collect();
        queue.pending_imports.push(crate::PendingImportBatch {
            prefix: format!("{}:import", uuid::Uuid::new_v4()),
            single: false,
            items,
        });
        let encoded = crate::host::queue_value(&queue, 240 * 1024).expect("1000 pending imports fit in 240 KiB");
        let bytes = serde_json::to_vec(&encoded).unwrap().len();
        assert!(bytes < 240 * 1024, "encoded bytes={bytes}");
        assert_eq!(queue.visible_jobs().len(), 1000);
    }
    #[test]
    fn rejects_partial_multiline_and_ambiguous_input_without_echoing_it() {
        for text in [
            "fixture@example.com----secret",
            "fixture@example.com----secret----bad!",
            "fixture@example.com----secret----JBSWY3DPEHPK3PXP----",
            "fixture@example.com----secret----JBSWY3DPEHPK3PXP----rt----extra",
            "fixture@example.com----secret\nsecret----JBSWY3DPEHPK3PXP",
        ] {
            let error = parse(text).err().expect("invalid input");
            assert!(!error.message.contains("secret"));
        }
    }
}
