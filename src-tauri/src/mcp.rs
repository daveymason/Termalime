use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

use futures_util::future::join_all;
use rmcp::{
    handler::client::ClientHandler,
    model::{
        CallToolRequestParams, ClientCapabilities, ClientConfig, Implementation, JsonObject, Tool,
    },
    service::{serve_client, Peer, RoleClient, RunningService},
    transport::child_process::TokioChildProcess,
};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, BufReader};
use tokio::sync::{Mutex, RwLock};

const MAX_STDERR_LINES: usize = 250;
const MAX_STDERR_LINE_BYTES: usize = 2048;
const MCP_START_TIMEOUT: Duration = Duration::from_secs(20);
const MCP_LIST_TOOLS_TIMEOUT: Duration = Duration::from_secs(10);
const MCP_TOOL_CALL_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_COMMAND_OUTPUT_BYTES: usize = 128 * 1024;
const MAX_READ_FILE_BYTES: u64 = 5 * 1024 * 1024;
const MAX_READ_RESPONSE_BYTES: usize = 256 * 1024;
const MAX_SEARCH_DEPTH: usize = 8;
const MAX_SEARCH_RESULTS: usize = 200;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpServerConfig {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub disabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct McpConfigFile {
    #[serde(rename = "mcpServers", default)]
    pub mcp_servers: HashMap<String, McpServerConfig>,
    #[serde(rename = "nativeDisabled", default)]
    pub native_disabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpServerInfo {
    pub id: String,
    pub command: String,
    pub args: Vec<String>,
    pub disabled: bool,
    pub status: String, // "running", "stopped", "error"
    pub error: Option<String>,
    pub tool_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpToolInfo {
    pub server_id: String,
    pub name: String,
    pub description: Option<String>,
    pub input_schema: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpCallResult {
    pub server_id: String,
    pub tool_name: String,
    pub is_error: bool,
    pub content: Vec<serde_json::Value>,
    pub duration_ms: u64,
}

pub struct TermalimeClientHandler;

impl ClientHandler for TermalimeClientHandler {
    fn get_info(&self) -> ClientConfig {
        ClientConfig::new(
            ClientCapabilities::default(),
            Implementation::new("termalime", env!("CARGO_PKG_VERSION")),
        )
    }
}

pub struct ActiveServer {
    pub config: McpServerConfig,
    pub peer: Option<Peer<RoleClient>>,
    pub _running_service: Option<RunningService<RoleClient, TermalimeClientHandler>>,
    pub status: String,
    pub error: Option<String>,
    pub tools: Vec<Tool>,
    pub logs: Arc<Mutex<VecDeque<String>>>,
}

#[derive(Clone, Default)]
pub struct McpManager {
    servers: Arc<RwLock<HashMap<String, ActiveServer>>>,
    op_locks: Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>,
    config_lock: Arc<Mutex<()>>,
}

pub fn validate_server_id(id: &str) -> Result<(), String> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Err("Server ID cannot be empty".to_string());
    }
    if trimmed != id {
        return Err("Server ID cannot have leading or trailing whitespace".to_string());
    }
    if trimmed.eq_ignore_ascii_case("termalime") || trimmed.eq_ignore_ascii_case("native") {
        return Err(format!("Server ID '{}' is reserved for the built-in server", id));
    }
    if trimmed.contains("__") {
        return Err("Server ID cannot contain '__' (reserved delimiter)".to_string());
    }
    if trimmed.chars().any(|c| c.is_control() || c == '/' || c == '\\') {
        return Err("Server ID contains invalid characters".to_string());
    }
    Ok(())
}

pub fn get_mcp_config_path() -> PathBuf {
    if let Ok(config_home) = std::env::var("XDG_CONFIG_HOME") {
        let trimmed = config_home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("termalime").join("mcp.json");
        }
    }
    #[cfg(target_os = "windows")]
    if let Ok(appdata) = std::env::var("APPDATA") {
        let trimmed = appdata.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("termalime").join("mcp.json");
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed)
                .join(".config")
                .join("termalime")
                .join("mcp.json");
        }
    }
    PathBuf::from("mcp.json")
}

pub fn load_mcp_config() -> Result<McpConfigFile, String> {
    let path = get_mcp_config_path();
    if !path.exists() {
        let default_config = McpConfigFile::default();
        let _ = save_mcp_config(&default_config);
        return Ok(default_config);
    }
    let data = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    serde_json::from_str(&data).map_err(|e| format!("Failed to parse {}: {}", path.display(), e))
}

pub fn save_mcp_config(config: &McpConfigFile) -> Result<(), String> {
    for id in config.mcp_servers.keys() {
        validate_server_id(id)?;
    }

    let path = get_mcp_config_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_string_pretty(config).map_err(|e| e.to_string())?;

    // Write atomically to a sibling temp file and rename to avoid partial reads.
    let tmp_name = format!(
        ".mcp.json.tmp.{}.{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    );
    let tmp_path = path
        .parent()
        .map(|p| p.join(&tmp_name))
        .unwrap_or_else(|| PathBuf::from(&tmp_name));

    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .mode(0o600)
            .open(&tmp_path)
            .map_err(|e| e.to_string())?;
        file.write_all(json.as_bytes()).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
    }
    #[cfg(not(unix))]
    {
        std::fs::write(&tmp_path, json.as_bytes()).map_err(|e| e.to_string())?;
    }

    std::fs::rename(&tmp_path, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp_path);
        e.to_string()
    })?;
    Ok(())
}

fn build_augmented_path() -> Option<std::ffi::OsString> {
    let current = std::env::var_os("PATH")?;
    let mut paths: Vec<PathBuf> = std::env::split_paths(&current).collect();
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Ok(home) = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")) {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed).join(".cargo").join("bin"));
            candidates.push(PathBuf::from(trimmed).join(".local").join("bin"));
        }
    }
    #[cfg(unix)]
    {
        candidates.push(PathBuf::from("/usr/local/bin"));
    }

    let mut prepended = Vec::new();
    for candidate in candidates {
        if candidate.exists() && !paths.contains(&candidate) {
            prepended.push(candidate);
        }
    }
    if prepended.is_empty() {
        return None;
    }
    prepended.extend(paths.drain(..));
    std::env::join_paths(prepended).ok()
}

fn truncate_str(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &s[..end])
}

pub fn normalize_arguments(arguments: serde_json::Value) -> serde_json::Value {
    match arguments {
        serde_json::Value::String(ref raw) => {
            serde_json::from_str::<serde_json::Value>(raw).unwrap_or(arguments)
        }
        other => other,
    }
}

fn resolve_workspace_root() -> PathBuf {
    if let Some(cwd) = crate::pty::PTY_REGISTRY.get_session_cwd(None) {
        let p = PathBuf::from(cwd);
        if p.is_dir() {
            return p;
        }
    }
    if let Ok(home) = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")) {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_dir() {
                return p;
            }
        }
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

pub fn glob_matches(pattern: &str, text: &str) -> bool {
    let pat = pattern.to_lowercase();
    let txt = text.to_lowercase();
    if !pat.contains('*') && !pat.contains('?') {
        return txt.contains(&pat);
    }

    let p: Vec<char> = pat.chars().collect();
    let t: Vec<char> = txt.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_idx, mut match_idx) = (None, 0usize);

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_idx = Some(pi);
            match_idx = ti;
            pi += 1;
        } else if let Some(si) = star_idx {
            pi = si + 1;
            match_idx += 1;
            ti = match_idx;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

async fn read_capped<R: AsyncRead + Unpin>(
    mut reader: R,
    max_bytes: usize,
) -> std::io::Result<(String, bool)> {
    let mut buf = Vec::new();
    let mut limited = (&mut reader).take((max_bytes + 1) as u64);
    limited.read_to_end(&mut buf).await?;
    let truncated = buf.len() > max_bytes;
    if truncated {
        buf.truncate(max_bytes);
        // Drain remaining output to sink so the child process does not die with SIGPIPE.
        let _ = tokio::io::copy(&mut reader, &mut tokio::io::sink()).await;
    }
    let mut text = String::from_utf8_lossy(&buf).to_string();
    if truncated {
        text.push_str("\n...[output truncated]");
    }
    Ok((text, truncated))
}

#[cfg(unix)]
fn kill_process_group(pid: u32) {
    let _ = std::process::Command::new("kill")
        .args(["-KILL", &format!("-{pid}")])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
}

impl McpManager {
    async fn server_op_lock(&self, id: &str) -> Arc<Mutex<()>> {
        let mut locks = self.op_locks.lock().await;
        locks
            .entry(id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    async fn load_config_async(&self) -> Result<McpConfigFile, String> {
        let _cfg_guard = self.config_lock.lock().await;
        tokio::task::spawn_blocking(load_mcp_config)
            .await
            .map_err(|e| format!("Failed to load MCP config: {}", e))?
    }

    pub async fn save_config_async(&self, config: McpConfigFile) -> Result<(), String> {
        let _cfg_guard = self.config_lock.lock().await;
        tokio::task::spawn_blocking(move || save_mcp_config(&config))
            .await
            .map_err(|e| format!("Failed to save MCP config: {}", e))?
    }

    pub async fn init_from_disk(&self) {
        if let Ok(config) = self.load_config_async().await {
            let mut start_futures = Vec::new();
            for (id, server_cfg) in config.mcp_servers {
                if validate_server_id(&id).is_err() {
                    continue;
                }
                if !server_cfg.disabled {
                    let mgr = self.clone();
                    start_futures.push(async move {
                        let _ = mgr.start_server(&id, server_cfg).await;
                    });
                } else {
                    let mut guard = self.servers.write().await;
                    guard.insert(
                        id,
                        ActiveServer {
                            config: server_cfg,
                            peer: None,
                            _running_service: None,
                            status: "stopped".to_string(),
                            error: None,
                            tools: Vec::new(),
                            logs: Arc::new(Mutex::new(VecDeque::new())),
                        },
                    );
                }
            }
            join_all(start_futures).await;
        }
    }

    async fn stop_server_unlocked(&self, id: &str) {
        let running_service = {
            let mut guard = self.servers.write().await;
            if let Some(server) = guard.get_mut(id) {
                server.peer = None;
                server.status = "stopped".to_string();
                server.tools.clear();
                server._running_service.take()
            } else {
                None
            }
        };
        // Drop/shutdown outside the RwLock write guard.
        drop(running_service);
    }

    async fn start_server_unlocked(&self, id: &str, config: McpServerConfig) -> Result<(), String> {
        self.stop_server_unlocked(id).await;

        #[cfg(target_os = "windows")]
        let resolved_command = match config.command.as_str() {
            "npx" => "npx.cmd",
            "npm" => "npm.cmd",
            "pnpm" => "pnpm.cmd",
            other => other,
        };
        #[cfg(not(target_os = "windows"))]
        let resolved_command = config.command.as_str();

        let mut cmd = tokio::process::Command::new(resolved_command);
        cmd.args(&config.args);
        cmd.kill_on_drop(true);

        if let Some(augmented) = build_augmented_path() {
            cmd.env("PATH", augmented);
        }
        for (k, v) in &config.env {
            cmd.env(k, v);
        }

        let builder = TokioChildProcess::builder(cmd).stderr(std::process::Stdio::piped());
        let (transport, stderr_opt) = match builder.spawn() {
            Ok(p) => p,
            Err(e) => {
                let err_msg = format!("Failed to spawn {}: {}", config.command, e);
                eprintln!("[MCP] {}", err_msg);
                let mut logs = VecDeque::new();
                logs.push_back(err_msg.clone());
                let mut guard = self.servers.write().await;
                guard.insert(
                    id.to_string(),
                    ActiveServer {
                        config,
                        peer: None,
                        _running_service: None,
                        status: "error".to_string(),
                        error: Some(err_msg.clone()),
                        tools: Vec::new(),
                        logs: Arc::new(Mutex::new(logs)),
                    },
                );
                return Err(err_msg);
            }
        };

        let logs_arc = Arc::new(Mutex::new(VecDeque::new()));
        if let Some(stderr) = stderr_opt {
            let logs_clone = logs_arc.clone();
            tokio::spawn(async move {
                let reader = BufReader::new(stderr);
                let mut lines = reader.lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let mut guard = logs_clone.lock().await;
                    if guard.len() >= MAX_STDERR_LINES {
                        guard.pop_front();
                    }
                    guard.push_back(truncate_str(&line, MAX_STDERR_LINE_BYTES));
                }
            });
        }

        let running_service = match tokio::time::timeout(
            MCP_START_TIMEOUT,
            serve_client(TermalimeClientHandler, transport),
        )
        .await
        {
            Ok(Ok(s)) => s,
            Ok(Err(e)) => {
                let err_msg = format!("MCP initialization error for {}: {}", id, e);
                eprintln!("[MCP] {}", err_msg);
                let mut guard = self.servers.write().await;
                guard.insert(
                    id.to_string(),
                    ActiveServer {
                        config,
                        peer: None,
                        _running_service: None,
                        status: "error".to_string(),
                        error: Some(err_msg.clone()),
                        tools: Vec::new(),
                        logs: logs_arc,
                    },
                );
                return Err(err_msg);
            }
            Err(_) => {
                let err_msg = format!(
                    "MCP server '{}' timed out during startup ({}s)",
                    id,
                    MCP_START_TIMEOUT.as_secs()
                );
                eprintln!("[MCP] {}", err_msg);
                let mut guard = self.servers.write().await;
                guard.insert(
                    id.to_string(),
                    ActiveServer {
                        config,
                        peer: None,
                        _running_service: None,
                        status: "error".to_string(),
                        error: Some(err_msg.clone()),
                        tools: Vec::new(),
                        logs: logs_arc,
                    },
                );
                return Err(err_msg);
            }
        };

        let peer = running_service.peer().clone();

        let tools = match tokio::time::timeout(MCP_LIST_TOOLS_TIMEOUT, peer.list_all_tools()).await
        {
            Ok(Ok(tools)) => tools,
            Ok(Err(e)) => {
                let err_msg = format!("Failed to list tools for '{}': {}", id, e);
                eprintln!("[MCP] {}", err_msg);
                drop(running_service);
                let mut guard = self.servers.write().await;
                guard.insert(
                    id.to_string(),
                    ActiveServer {
                        config,
                        peer: None,
                        _running_service: None,
                        status: "error".to_string(),
                        error: Some(err_msg.clone()),
                        tools: Vec::new(),
                        logs: logs_arc,
                    },
                );
                return Err(err_msg);
            }
            Err(_) => {
                let err_msg = format!(
                    "Timed out listing tools for '{}' ({}s)",
                    id,
                    MCP_LIST_TOOLS_TIMEOUT.as_secs()
                );
                eprintln!("[MCP] {}", err_msg);
                drop(running_service);
                let mut guard = self.servers.write().await;
                guard.insert(
                    id.to_string(),
                    ActiveServer {
                        config,
                        peer: None,
                        _running_service: None,
                        status: "error".to_string(),
                        error: Some(err_msg.clone()),
                        tools: Vec::new(),
                        logs: logs_arc,
                    },
                );
                return Err(err_msg);
            }
        };

        let mut guard = self.servers.write().await;
        guard.insert(
            id.to_string(),
            ActiveServer {
                config,
                peer: Some(peer),
                _running_service: Some(running_service),
                status: "running".to_string(),
                error: None,
                tools,
                logs: logs_arc,
            },
        );

        Ok(())
    }

    pub async fn start_server(&self, id: &str, config: McpServerConfig) -> Result<(), String> {
        validate_server_id(id)?;
        let op_lock = self.server_op_lock(id).await;
        let _op_guard = op_lock.lock().await;
        self.start_server_unlocked(id, config).await
    }

    pub async fn stop_server(&self, id: &str) {
        let op_lock = self.server_op_lock(id).await;
        let _op_guard = op_lock.lock().await;
        self.stop_server_unlocked(id).await;
    }

    pub async fn remove_server(&self, id: &str) -> Result<(), String> {
        validate_server_id(id)?;
        let op_lock = self.server_op_lock(id).await;
        let _op_guard = op_lock.lock().await;

        self.stop_server_unlocked(id).await;
        {
            let mut guard = self.servers.write().await;
            guard.remove(id);
        }
        let _cfg_guard = self.config_lock.lock().await;
        let id_owned = id.to_string();
        tokio::task::spawn_blocking(move || {
            let mut config = load_mcp_config()?;
            if config.mcp_servers.remove(&id_owned).is_some() {
                save_mcp_config(&config)?;
            }
            Ok::<(), String>(())
        })
        .await
        .map_err(|e| e.to_string())??;
        Ok(())
    }

    pub async fn toggle_server(&self, id: &str, disabled: bool) -> Result<McpServerInfo, String> {
        if id == "termalime" {
            let _cfg_guard = self.config_lock.lock().await;
            tokio::task::spawn_blocking(move || {
                let mut config = load_mcp_config()?;
                config.native_disabled = disabled;
                save_mcp_config(&config)
            })
            .await
            .map_err(|e| e.to_string())??;
            let native_tools = get_native_tools();
            return Ok(McpServerInfo {
                id: "termalime".to_string(),
                command: "builtin (in-process rust)".to_string(),
                args: vec![
                    "terminal_run_command".to_string(),
                    "workspace_search".to_string(),
                    "workspace_read_file".to_string(),
                ],
                disabled,
                status: if disabled {
                    "stopped".to_string()
                } else {
                    "running".to_string()
                },
                error: None,
                tool_count: if disabled { 0 } else { native_tools.len() },
            });
        }

        validate_server_id(id)?;
        let op_lock = self.server_op_lock(id).await;
        let _op_guard = op_lock.lock().await;

        let srv_clone = {
            let _cfg_guard = self.config_lock.lock().await;
            let id_owned = id.to_string();
            tokio::task::spawn_blocking(move || {
                let mut config = load_mcp_config()?;
                let server_cfg = config
                    .mcp_servers
                    .get_mut(&id_owned)
                    .ok_or_else(|| format!("Server {} not found in configuration", id_owned))?;
                server_cfg.disabled = disabled;
                let cloned = server_cfg.clone();
                save_mcp_config(&config)?;
                Ok::<McpServerConfig, String>(cloned)
            })
            .await
            .map_err(|e| e.to_string())??
        };

        if disabled {
            self.stop_server_unlocked(id).await;
            let mut guard = self.servers.write().await;
            if let Some(s) = guard.get_mut(id) {
                s.config.disabled = true;
                s.status = "stopped".to_string();
                s.tools.clear();
                s.error = None;
            } else {
                guard.insert(
                    id.to_string(),
                    ActiveServer {
                        config: srv_clone.clone(),
                        peer: None,
                        _running_service: None,
                        status: "stopped".to_string(),
                        error: None,
                        tools: Vec::new(),
                        logs: Arc::new(Mutex::new(VecDeque::new())),
                    },
                );
            }
            Ok(McpServerInfo {
                id: id.to_string(),
                command: srv_clone.command,
                args: srv_clone.args,
                disabled: true,
                status: "stopped".to_string(),
                error: None,
                tool_count: 0,
            })
        } else {
            let start_res = self.start_server_unlocked(id, srv_clone.clone()).await;
            let guard = self.servers.read().await;
            if let Some(s) = guard.get(id) {
                Ok(McpServerInfo {
                    id: id.to_string(),
                    command: s.config.command.clone(),
                    args: s.config.args.clone(),
                    disabled: false,
                    status: s.status.clone(),
                    error: s.error.clone(),
                    tool_count: s.tools.len(),
                })
            } else {
                Ok(McpServerInfo {
                    id: id.to_string(),
                    command: srv_clone.command,
                    args: srv_clone.args,
                    disabled: false,
                    status: "error".to_string(),
                    error: start_res.err().or_else(|| {
                        Some("Server state unavailable after start attempt".to_string())
                    }),
                    tool_count: 0,
                })
            }
        }
    }

    pub async fn restart_server(&self, id: &str) -> Result<McpServerInfo, String> {
        if id == "termalime" {
            let config = self.load_config_async().await.unwrap_or_default();
            let native_tools = get_native_tools();
            return Ok(McpServerInfo {
                id: "termalime".to_string(),
                command: "builtin (in-process rust)".to_string(),
                args: vec![
                    "terminal_run_command".to_string(),
                    "workspace_search".to_string(),
                    "workspace_read_file".to_string(),
                ],
                disabled: config.native_disabled,
                status: if config.native_disabled {
                    "stopped".to_string()
                } else {
                    "running".to_string()
                },
                error: None,
                tool_count: if config.native_disabled {
                    0
                } else {
                    native_tools.len()
                },
            });
        }

        validate_server_id(id)?;
        let op_lock = self.server_op_lock(id).await;
        let _op_guard = op_lock.lock().await;

        let file = self.load_config_async().await?;
        let config = match file.mcp_servers.get(id).cloned() {
            Some(c) => c,
            None => {
                self.stop_server_unlocked(id).await;
                let mut guard = self.servers.write().await;
                guard.remove(id);
                return Err(format!("Server {} not found in configuration", id));
            }
        };

        self.stop_server_unlocked(id).await;
        if !config.disabled {
            let _ = self.start_server_unlocked(id, config.clone()).await;
        } else {
            let mut guard = self.servers.write().await;
            if let Some(s) = guard.get_mut(id) {
                s.config = config.clone();
                s.status = "stopped".to_string();
                s.tools.clear();
                s.error = None;
            } else {
                guard.insert(
                    id.to_string(),
                    ActiveServer {
                        config: config.clone(),
                        peer: None,
                        _running_service: None,
                        status: "stopped".to_string(),
                        error: None,
                        tools: Vec::new(),
                        logs: Arc::new(Mutex::new(VecDeque::new())),
                    },
                );
            }
        }

        let guard = self.servers.read().await;
        if let Some(s) = guard.get(id) {
            Ok(McpServerInfo {
                id: id.to_string(),
                command: s.config.command.clone(),
                args: s.config.args.clone(),
                disabled: s.config.disabled,
                status: s.status.clone(),
                error: s.error.clone(),
                tool_count: s.tools.len(),
            })
        } else {
            Ok(McpServerInfo {
                id: id.to_string(),
                command: config.command,
                args: config.args,
                disabled: config.disabled,
                status: if config.disabled {
                    "stopped".to_string()
                } else {
                    "error".to_string()
                },
                error: None,
                tool_count: 0,
            })
        }
    }

    pub async fn get_servers_status(&self) -> Vec<McpServerInfo> {
        let config_res = self.load_config_async().await;

        // Only reconcile/purge orphaned in-memory servers when mcp.json parsed cleanly.
        let (config_opt, native_disabled) = match config_res {
            Ok(cfg) => {
                let orphaned_ids: Vec<String> = {
                    let guard = self.servers.read().await;
                    guard
                        .keys()
                        .filter(|id| !cfg.mcp_servers.contains_key(*id))
                        .cloned()
                        .collect()
                };
                for id in orphaned_ids {
                    let op_lock = self.server_op_lock(&id).await;
                    let _op_guard = op_lock.lock().await;
                    self.stop_server_unlocked(&id).await;
                    let mut guard = self.servers.write().await;
                    guard.remove(&id);
                }
                let nd = cfg.native_disabled;
                (Some(cfg), nd)
            }
            Err(err) => {
                eprintln!("[MCP] Skipping reconciliation due to config error: {}", err);
                (None, false)
            }
        };

        let guard = self.servers.read().await;
        let mut result = Vec::new();

        // Built-in Native Rust Server (Zero-Dependency)
        let native_tools = get_native_tools();
        result.push(McpServerInfo {
            id: "termalime".to_string(),
            command: "builtin (in-process rust)".to_string(),
            args: vec![
                "terminal_run_command".to_string(),
                "workspace_search".to_string(),
                "workspace_read_file".to_string(),
            ],
            disabled: native_disabled,
            status: if native_disabled {
                "stopped".to_string()
            } else {
                "running".to_string()
            },
            error: None,
            tool_count: if native_disabled {
                0
            } else {
                native_tools.len()
            },
        });

        if let Some(config_file) = config_opt {
            for (id, cfg) in config_file.mcp_servers {
                if validate_server_id(&id).is_err() {
                    continue;
                }
                if let Some(s) = guard.get(&id) {
                    result.push(McpServerInfo {
                        id: id.clone(),
                        command: cfg.command.clone(),
                        args: cfg.args.clone(),
                        disabled: cfg.disabled,
                        status: if cfg.disabled {
                            "stopped".to_string()
                        } else {
                            s.status.clone()
                        },
                        error: if cfg.disabled { None } else { s.error.clone() },
                        tool_count: if cfg.disabled { 0 } else { s.tools.len() },
                    });
                } else {
                    result.push(McpServerInfo {
                        id: id.clone(),
                        command: cfg.command.clone(),
                        args: cfg.args.clone(),
                        disabled: cfg.disabled,
                        status: if cfg.disabled {
                            "stopped".to_string()
                        } else {
                            "starting".to_string()
                        },
                        error: None,
                        tool_count: 0,
                    });
                }
            }
        } else {
            for (id, s) in guard.iter() {
                result.push(McpServerInfo {
                    id: id.clone(),
                    command: s.config.command.clone(),
                    args: s.config.args.clone(),
                    disabled: s.config.disabled,
                    status: s.status.clone(),
                    error: s.error.clone(),
                    tool_count: s.tools.len(),
                });
            }
        }

        result.sort_by(|a, b| {
            if a.id == "termalime" {
                std::cmp::Ordering::Less
            } else if b.id == "termalime" {
                std::cmp::Ordering::Greater
            } else {
                a.id.cmp(&b.id)
            }
        });
        result
    }

    pub async fn list_tools(&self) -> Vec<McpToolInfo> {
        let native_disabled = self
            .load_config_async()
            .await
            .map(|c| c.native_disabled)
            .unwrap_or(false);
        let mut result = if native_disabled {
            Vec::new()
        } else {
            get_native_tools()
        };
        let guard = self.servers.read().await;
        for (server_id, server) in guard.iter() {
            if server.status != "running" || server.config.disabled {
                continue;
            }
            for tool in &server.tools {
                let schema_val = serde_json::to_value(&tool.input_schema).unwrap_or(
                    serde_json::json!({
                        "type": "object"
                    }),
                );
                result.push(McpToolInfo {
                    server_id: server_id.clone(),
                    name: tool.name.to_string(),
                    description: tool.description.as_ref().map(|d| d.to_string()),
                    input_schema: schema_val,
                });
            }
        }
        result
    }

    pub async fn get_server_tools(&self, id: &str) -> Vec<McpToolInfo> {
        if id == "termalime" {
            let native_disabled = self
                .load_config_async()
                .await
                .map(|c| c.native_disabled)
                .unwrap_or(false);
            if native_disabled {
                return Vec::new();
            }
            return get_native_tools();
        }
        let guard = self.servers.read().await;
        if let Some(server) = guard.get(id) {
            return server
                .tools
                .iter()
                .map(|tool| {
                    let schema_val = serde_json::to_value(&tool.input_schema).unwrap_or(
                        serde_json::json!({
                            "type": "object"
                        }),
                    );
                    McpToolInfo {
                        server_id: id.to_string(),
                        name: tool.name.to_string(),
                        description: tool.description.as_ref().map(|d| d.to_string()),
                        input_schema: schema_val,
                    }
                })
                .collect();
        }
        Vec::new()
    }

    pub async fn get_server_logs(&self, id: &str) -> Vec<String> {
        if id == "termalime" {
            return vec![
                "[Native Engine] In-process Termalime MCP core initialized.".to_string(),
                "[Native Engine] Direct Rust execution environment: active.".to_string(),
                "[Native Engine] Registered tools: terminal_run_command, workspace_search, workspace_read_file.".to_string(),
                "[Native Engine] Status: Healthy (Zero Node.js dependency).".to_string(),
            ];
        }
        let guard = self.servers.read().await;
        if let Some(s) = guard.get(id) {
            let logs = s.logs.lock().await;
            if logs.is_empty() {
                if let Some(ref err) = s.error {
                    return vec![format!("[Error] {}", err)];
                }
                return vec![format!(
                    "[Server {}] Status: {}. No stderr logs captured yet.",
                    id, s.status
                )];
            }
            return logs.iter().cloned().collect();
        }
        vec![format!("[Server {}] Not found or not running.", id)]
    }

    pub async fn get_ollama_tools_schema(&self) -> Vec<serde_json::Value> {
        let tools = self.list_tools().await;
        tools
            .into_iter()
            .map(|t| {
                serde_json::json!({
                    "type": "function",
                    "function": {
                        "name": format!("{}__{}", t.server_id, t.name),
                        "description": t.description.unwrap_or_default(),
                        "parameters": t.input_schema
                    }
                })
            })
            .collect()
    }

    pub async fn call_tool(
        &self,
        server_id: &str,
        tool_name: &str,
        arguments: serde_json::Value,
    ) -> Result<McpCallResult, String> {
        let normalized_args = normalize_arguments(arguments);
        if server_id == "termalime" || server_id == "native" {
            let native_disabled = self
                .load_config_async()
                .await
                .map(|c| c.native_disabled)
                .unwrap_or(false);
            if native_disabled {
                return Err("Built-in termalime MCP server is currently disabled.".to_string());
            }
            return self.call_native_tool(tool_name, normalized_args).await;
        }

        let start = Instant::now();
        let peer = {
            let guard = self.servers.read().await;
            let server = guard
                .get(server_id)
                .ok_or_else(|| format!("Server {} not found", server_id))?;
            server
                .peer
                .clone()
                .ok_or_else(|| format!("Server {} is not running", server_id))?
        };

        let json_obj = match normalized_args {
            serde_json::Value::Object(map) => Some(JsonObject::from_iter(map)),
            _ => None,
        };

        let mut params = CallToolRequestParams::new(tool_name.to_string());
        if let Some(args) = json_obj {
            params = params.with_arguments(args);
        }

        let response = tokio::time::timeout(MCP_TOOL_CALL_TIMEOUT, peer.call_tool(params))
            .await
            .map_err(|_| {
                format!(
                    "MCP tool call timed out after {} seconds",
                    MCP_TOOL_CALL_TIMEOUT.as_secs()
                )
            })?
            .map_err(|e| format!("Tool call error: {}", e))?;

        let duration_ms = start.elapsed().as_millis() as u64;

        let content_vals: Vec<serde_json::Value> = response
            .content
            .into_iter()
            .map(|c| serde_json::to_value(c).unwrap_or_default())
            .collect();

        Ok(McpCallResult {
            server_id: server_id.to_string(),
            tool_name: tool_name.to_string(),
            is_error: response.is_error.unwrap_or(false),
            content: content_vals,
            duration_ms,
        })
    }

    async fn call_native_tool(
        &self,
        tool_name: &str,
        arguments: serde_json::Value,
    ) -> Result<McpCallResult, String> {
        let start = Instant::now();
        match tool_name {
            "terminal_run_command" => {
                let cmd_str = arguments
                    .get("command")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "Missing required parameter 'command'".to_string())?
                    .to_string();

                let timeout_secs = arguments
                    .get("timeout_seconds")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(15)
                    .clamp(1, 60);

                let workspace_root =
                    tokio::task::spawn_blocking(resolve_workspace_root)
                        .await
                        .unwrap_or_else(|_| PathBuf::from("."));

                #[cfg(unix)]
                let mut cmd = {
                    let mut c = tokio::process::Command::new("bash");
                    c.arg("-c").arg(&cmd_str);
                    c.process_group(0);
                    c
                };
                #[cfg(target_os = "windows")]
                let mut cmd = {
                    let mut c = tokio::process::Command::new("cmd");
                    c.arg("/C").arg(&cmd_str);
                    c
                };

                cmd.current_dir(&workspace_root);
                cmd.kill_on_drop(true);
                cmd.stdin(std::process::Stdio::null());
                cmd.stdout(std::process::Stdio::piped());
                cmd.stderr(std::process::Stdio::piped());

                let mut child = cmd
                    .spawn()
                    .map_err(|e| format!("Failed to spawn command: {}", e))?;
                #[cfg(unix)]
                let child_pid = child.id();

                let stdout_pipe = child.stdout.take();
                let stderr_pipe = child.stderr.take();

                let stdout_task = tokio::spawn(async move {
                    match stdout_pipe {
                        Some(r) => read_capped(r, MAX_COMMAND_OUTPUT_BYTES)
                            .await
                            .map(|(s, _)| s)
                            .unwrap_or_default(),
                        None => String::new(),
                    }
                });
                let stderr_task = tokio::spawn(async move {
                    match stderr_pipe {
                        Some(r) => read_capped(r, MAX_COMMAND_OUTPUT_BYTES)
                            .await
                            .map(|(s, _)| s)
                            .unwrap_or_default(),
                        None => String::new(),
                    }
                });

                let status = match tokio::time::timeout(
                    Duration::from_secs(timeout_secs),
                    child.wait(),
                )
                .await
                {
                    Ok(Ok(status)) => status,
                    Ok(Err(e)) => {
                        stdout_task.abort();
                        stderr_task.abort();
                        return Err(format!("Failed while waiting for command: {}", e));
                    }
                    Err(_) => {
                        #[cfg(unix)]
                        if let Some(pid) = child_pid {
                            kill_process_group(pid);
                        }
                        let _ = child.kill().await;
                        let _ = child.wait().await;
                        stdout_task.abort();
                        stderr_task.abort();
                        return Err(format!("Command timed out after {} seconds", timeout_secs));
                    }
                };

                let stdout = stdout_task.await.unwrap_or_default();
                let stderr = stderr_task.await.unwrap_or_default();
                let exit_code = status.code().unwrap_or(-1);
                let is_error = !status.success();

                let duration_ms = start.elapsed().as_millis() as u64;
                Ok(McpCallResult {
                    server_id: "termalime".to_string(),
                    tool_name: tool_name.to_string(),
                    is_error,
                    content: vec![serde_json::json!({
                        "command": cmd_str,
                        "cwd": workspace_root.display().to_string(),
                        "exit_code": exit_code,
                        "stdout": stdout,
                        "stderr": stderr,
                        "success": status.success()
                    })],
                    duration_ms,
                })
            }
            "workspace_search" => {
                let query = arguments
                    .get("query")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "Missing required parameter 'query'".to_string())?
                    .trim()
                    .to_string();

                if query.is_empty() {
                    return Err("Parameter 'query' cannot be empty".to_string());
                }

                let max_results = (arguments
                    .get("max_results")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(25) as usize)
                    .clamp(1, MAX_SEARCH_RESULTS);

                let query_clone = query.clone();
                let (root_display, matches) = tokio::task::spawn_blocking(move || {
                    let root = resolve_workspace_root();
                    let mut matches = Vec::new();

                    fn walk_dir(
                        dir: &Path,
                        query: &str,
                        matches: &mut Vec<String>,
                        max: usize,
                        depth: usize,
                    ) {
                        if matches.len() >= max || depth > MAX_SEARCH_DEPTH {
                            return;
                        }
                        if let Ok(entries) = std::fs::read_dir(dir) {
                            for entry in entries.flatten() {
                                if matches.len() >= max {
                                    break;
                                }
                                let file_name = entry.file_name().to_string_lossy().to_string();
                                if file_name.starts_with('.')
                                    || file_name == "node_modules"
                                    || file_name == "target"
                                    || file_name == "dist"
                                    || file_name == "build"
                                    || file_name == "venv"
                                    || file_name == "__pycache__"
                                {
                                    continue;
                                }
                                let path = entry.path();
                                if glob_matches(query, &file_name) {
                                    matches.push(path.display().to_string());
                                }
                                // Use entry.file_type() so symlinks are never followed recursively.
                                if let Ok(ft) = entry.file_type() {
                                    if ft.is_dir() && depth < MAX_SEARCH_DEPTH {
                                        walk_dir(&path, query, matches, max, depth + 1);
                                    }
                                }
                            }
                        }
                    }

                    walk_dir(&root, &query_clone, &mut matches, max_results, 0);
                    (root.display().to_string(), matches)
                })
                .await
                .map_err(|e| format!("Workspace search task failed: {}", e))?;

                let duration_ms = start.elapsed().as_millis() as u64;

                Ok(McpCallResult {
                    server_id: "termalime".to_string(),
                    tool_name: tool_name.to_string(),
                    is_error: false,
                    content: vec![serde_json::json!({
                        "root": root_display,
                        "query": query,
                        "count": matches.len(),
                        "results": matches
                    })],
                    duration_ms,
                })
            }
            "workspace_read_file" => {
                let file_path = arguments
                    .get("path")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "Missing required parameter 'path'".to_string())?
                    .trim()
                    .to_string();

                let max_lines = (arguments
                    .get("max_lines")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(250) as usize)
                    .clamp(1, 1000);

                let workspace_root =
                    tokio::task::spawn_blocking(resolve_workspace_root)
                        .await
                        .unwrap_or_else(|_| PathBuf::from("."));

                let canonical_target =
                    resolve_confined_file_path(&workspace_root, Path::new(&file_path)).await?;

                let meta = tokio::fs::metadata(&canonical_target)
                    .await
                    .map_err(|e| format!("Failed to inspect '{}': {}", file_path, e))?;
                if !meta.is_file() {
                    return Err(format!("'{}' is not a regular file", file_path));
                }
                if meta.len() > MAX_READ_FILE_BYTES {
                    return Err(format!(
                        "File '{}' exceeds the {} MB safety limit",
                        file_path,
                        MAX_READ_FILE_BYTES / (1024 * 1024)
                    ));
                }

                let file = tokio::fs::File::open(&canonical_target)
                    .await
                    .map_err(|e| format!("Failed to open '{}': {}", file_path, e))?;
                let mut reader = BufReader::new(file);
                let mut lines: Vec<String> = Vec::new();
                let mut total_bytes: usize = 0;
                let mut truncated = false;
                let mut line_buf = String::new();

                loop {
                    line_buf.clear();
                    let bytes_read = reader
                        .read_line(&mut line_buf)
                        .await
                        .map_err(|e| format!("Failed to read '{}': {}", file_path, e))?;
                    if bytes_read == 0 {
                        break;
                    }
                    if lines.len() >= max_lines {
                        truncated = true;
                        break;
                    }
                    let trimmed_line = line_buf.trim_end_matches(['\r', '\n']);
                    if total_bytes + trimmed_line.len() > MAX_READ_RESPONSE_BYTES {
                        let remaining = MAX_READ_RESPONSE_BYTES.saturating_sub(total_bytes);
                        if remaining > 0 {
                            lines.push(truncate_str(trimmed_line, remaining));
                        }
                        truncated = true;
                        break;
                    }
                    total_bytes += trimmed_line.len() + 1;
                    lines.push(trimmed_line.to_string());
                }

                let duration_ms = start.elapsed().as_millis() as u64;

                Ok(McpCallResult {
                    server_id: "termalime".to_string(),
                    tool_name: tool_name.to_string(),
                    is_error: false,
                    content: vec![serde_json::json!({
                        "path": canonical_target.display().to_string(),
                        "lines_read": lines.len(),
                        "truncated": truncated,
                        "content": lines.join("\n")
                    })],
                    duration_ms,
                })
            }
            _ => Err(format!("Unknown native tool: {}", tool_name)),
        }
    }
}

fn is_sensitive_path(path: &Path) -> bool {
    const BLOCKED_DIRS: &[&str] = &[".ssh", ".aws", ".gnupg", ".kube", ".docker"];
    const BLOCKED_FILES: &[&str] = &[
        ".git-credentials",
        ".netrc",
        ".npmrc",
        ".pypirc",
        "id_rsa",
        "id_ed25519",
        "id_ecdsa",
        "mcp.json",
    ];

    for component in path.components() {
        let name = component.as_os_str().to_string_lossy();
        let lower = name.to_ascii_lowercase();
        if BLOCKED_DIRS.contains(&lower.as_str()) {
            return true;
        }
    }
    if let Some(file_name) = path.file_name().and_then(|n| n.to_str()) {
        let lower = file_name.to_ascii_lowercase();
        if BLOCKED_FILES.contains(&lower.as_str())
            || lower == ".env"
            || lower.starts_with(".env.")
        {
            return true;
        }
    }
    false
}

pub async fn resolve_confined_file_path(
    workspace_root: &Path,
    requested: &Path,
) -> Result<PathBuf, String> {
    let canonical_root = tokio::fs::canonicalize(workspace_root)
        .await
        .map_err(|e| format!("Failed to resolve workspace root: {}", e))?;

    let candidate = if requested.is_absolute() {
        requested.to_path_buf()
    } else {
        canonical_root.join(requested)
    };

    let canonical_target = tokio::fs::canonicalize(&candidate)
        .await
        .map_err(|_| format!("File '{}' not found", requested.display()))?;

    if !canonical_target.starts_with(&canonical_root) {
        return Err(format!(
            "Access denied: '{}' resolves outside the active workspace ({})",
            requested.display(),
            canonical_root.display()
        ));
    }

    if is_sensitive_path(&canonical_target) {
        return Err(format!(
            "Access denied: '{}' is a protected credential or secret file",
            requested.display()
        ));
    }

    Ok(canonical_target)
}

pub fn get_native_tools() -> Vec<McpToolInfo> {
    vec![
        McpToolInfo {
            server_id: "termalime".to_string(),
            name: "terminal_run_command".to_string(),
            description: Some("Executes a shell command in the active workspace (requires user confirmation) and returns exit code, stdout, and stderr. Fast, native, and zero-dependency.".to_string()),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "command": {
                        "type": "string",
                        "description": "The shell command to execute"
                    },
                    "timeout_seconds": {
                        "type": "number",
                        "description": "Execution timeout limit in seconds (default: 15, range: 1-60)"
                    }
                },
                "required": ["command"]
            }),
        },
        McpToolInfo {
            server_id: "termalime".to_string(),
            name: "workspace_search".to_string(),
            description: Some("Searches for file paths matching a query substring or glob (*, ?) in the active workspace directory.".to_string()),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "File name substring or glob pattern (e.g. '*.rs', 'settings')"
                    },
                    "max_results": {
                        "type": "number",
                        "description": "Maximum number of search results to return (default: 25, max: 200)"
                    }
                },
                "required": ["query"]
            }),
        },
        McpToolInfo {
            server_id: "termalime".to_string(),
            name: "workspace_read_file".to_string(),
            description: Some("Reads the contents of a text file inside the active workspace.".to_string()),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Relative or workspace-contained path to the file to read"
                    },
                    "max_lines": {
                        "type": "number",
                        "description": "Maximum lines to read from the file (default: 250, max: 1000)"
                    }
                },
                "required": ["path"]
            }),
        },
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_server_ids() {
        assert!(validate_server_id("filesystem").is_ok());
        assert!(validate_server_id("my-server_1").is_ok());
        assert!(validate_server_id("").is_err());
        assert!(validate_server_id("  ").is_err());
        assert!(validate_server_id("termalime").is_err());
        assert!(validate_server_id("native").is_err());
        assert!(validate_server_id("foo__bar").is_err());
        assert!(validate_server_id("foo/bar").is_err());
    }

    #[test]
    fn matches_globs_and_substrings() {
        assert!(glob_matches("settings", "SettingsPanel.tsx"));
        assert!(glob_matches("*.rs", "mcp.rs"));
        assert!(!glob_matches("*.rs", "mcp.tsx"));
        assert!(glob_matches("lib.?s", "lib.rs"));
        assert!(glob_matches("*Panel*.tsx", "SettingsPanel.tsx"));
    }

    #[test]
    fn parses_stringified_json_arguments() {
        let raw = serde_json::Value::String(r#"{"query":"*.rs","max_results":5}"#.to_string());
        let normalized = normalize_arguments(raw);
        assert_eq!(normalized.get("query").and_then(|v| v.as_str()), Some("*.rs"));
        assert_eq!(normalized.get("max_results").and_then(|v| v.as_u64()), Some(5));
    }

    #[tokio::test]
    async fn rejects_path_traversal_outside_workspace() {
        let base = std::env::temp_dir().join(format!("termalime-test-{}", uuid::Uuid::new_v4()));
        let inside = base.join("allowed.txt");
        let outside = std::env::temp_dir().join(format!("termalime-outside-{}.txt", uuid::Uuid::new_v4()));

        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(&inside, "hello").unwrap();
        std::fs::write(&outside, "secret").unwrap();

        let ok = resolve_confined_file_path(&base, Path::new("allowed.txt")).await;
        assert!(ok.is_ok());

        let escaped = resolve_confined_file_path(&base, &outside).await;
        assert!(escaped.is_err());

        let rel_escaped = resolve_confined_file_path(
            &base,
            Path::new(&format!("../{}", outside.file_name().unwrap().to_string_lossy())),
        )
        .await;
        assert!(rel_escaped.is_err());

        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::remove_file(&outside);
    }
}
