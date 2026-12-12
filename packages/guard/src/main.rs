#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::env;
use std::fs::OpenOptions;
use std::io::Write;
use std::net::{Ipv4Addr, SocketAddrV4, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread::sleep;
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

// Windows 下隐藏子进程控制台黑框标识
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// 子进程统一不弹黑框
fn silent(cmd: &mut Command) {
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
}

fn get_tachikoma_home() -> PathBuf {
    let home = env::var("USERPROFILE").or_else(|_| env::var("HOME")).unwrap_or_default();
    Path::new(&home).join(".tachikoma")
}

fn get_log_file() -> PathBuf {
    get_tachikoma_home().join("guard.log")
}

/// 读取 CLI 转录前写入的唤醒标记（Unix 毫秒时间戳），无标记/损坏返回 0
fn read_wake_millis() -> u128 {
    let path = get_tachikoma_home().join("asr-wake");
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| s.trim().parse::<u128>().ok())
        .unwrap_or(0)
}

fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

fn log(msg: &str) {
    let log_path = get_log_file();
    if let Some(parent) = log_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_path) {
        let now = chrono_lite();
        let _ = writeln!(file, "[{}] {}", now, msg);
    }
}

fn chrono_lite() -> String {
    // 极简时间戳，零第三方依赖
    let duration = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    format!("{}.{:03}s", duration.as_secs(), duration.subsec_millis())
}

fn run_sync(tachikoma_dir: &Path, ghost_raw_dir: &Path) {
    log("开始执行收藏夹增量对账同步...");

    let cli_path = tachikoma_dir.join("apps").join("cli").join("dist").join("cli.js");
    let mut cmd = Command::new("node");
    cmd.arg(&cli_path)
        .arg("sync")
        .arg("-o")
        .arg(ghost_raw_dir)
        .current_dir(tachikoma_dir);
    // 抖音对境外出口做风控：同步必须直连，清掉外网代理环境变量
    for key in [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ] {
        cmd.env_remove(key);
    }
    silent(&mut cmd);

    match cmd.status() {
        Ok(status) => {
            log(&format!("增量同步完成，退出状态: {}", status));
        }
        Err(err) => {
            log(&format!("执行同步子进程失败: {}", err));
        }
    }
}

/// 本地 ASR 服务守护器：随守护进程启动，异常退出即重启
///
/// 背景：语音转录依赖本地 faster-whisper 服务（services/asr），它是 Node 侧唯一可行的
/// 推理后端。此前要手动跑 start.ps1，忘了起就静默降级、故障不可见。
struct AsrSupervisor {
    server_dir: PathBuf,
    port: u16,
    child: Option<Child>,
    last_spawn: Option<Instant>,
    missing_logged: bool,
}

impl AsrSupervisor {
    fn new(tachikoma_dir: &Path) -> Self {
        let port = env::var("TACHIKOMA_ASR_PORT")
            .ok()
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(8000);
        AsrSupervisor {
            server_dir: tachikoma_dir.join("services").join("asr"),
            port,
            child: None,
            last_spawn: None,
            missing_logged: false,
        }
    }

    fn binary_path(&self) -> PathBuf {
        if let Ok(custom) = env::var("TACHIKOMA_ASR_BIN") {
            return PathBuf::from(custom);
        }
        #[cfg(windows)]
        {
            self.server_dir.join("bin").join("whisper-server.exe")
        }
        #[cfg(not(windows))]
        {
            self.server_dir.join("bin").join("whisper-server")
        }
    }

    fn model_path(&self) -> PathBuf {
        if let Ok(custom) = env::var("TACHIKOMA_ASR_MODEL_PATH") {
            return PathBuf::from(custom);
        }
        self.server_dir
            .join("models")
            .join("ggml-medium.bin")
    }

    /// TCP 探活，不引入 HTTP 依赖：端口能连上即视为服务在跑
    fn healthy(&self) -> bool {
        let addr = SocketAddrV4::new(Ipv4Addr::LOCALHOST, self.port);
        TcpStream::connect_timeout(&addr.into(), Duration::from_millis(600)).is_ok()
    }

    fn spawn(&mut self) {
        let binary = self.binary_path();
        if !binary.exists() {
            if !self.missing_logged {
                log(&format!(
                    "ASR 服务未就绪：缺少 whisper-server 二进制 {}；按 services/asr/README.md 下载官方 whisper.cpp 包",
                    binary.display()
                ));
                self.missing_logged = true;
            }
            return;
        }
        let model = self.model_path();
        if !model.exists() {
            if !self.missing_logged {
                log(&format!(
                    "ASR 服务未就绪：缺少模型权重 {}；按 services/asr/README.md 下载 ggml-medium.bin",
                    model.display()
                ));
                self.missing_logged = true;
            }
            return;
        }

        // 15 秒内不重复拉起，避免模型加载期被误判失败而反复重启
        if let Some(last) = self.last_spawn {
            if last.elapsed() < Duration::from_secs(15) {
                return;
            }
        }

        // whisper.cpp 原生支持 OpenAI 语音转写路径，无解释器、零胶水
        let mut cmd = Command::new(&binary);
        cmd.arg("--model")
            .arg(&model)
            .arg("--host")
            .arg("127.0.0.1")
            .arg("--port")
            .arg(self.port.to_string())
            .arg("--inference-path")
            .arg("/v1/audio/transcriptions")
            .arg("--language")
            .arg("auto")
            .arg("--no-timestamps")
            .arg("--processors")
            .arg("1")
            .current_dir(&self.server_dir)
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        silent(&mut cmd);

        match cmd.spawn() {
            Ok(child) => {
                log(&format!(
                    "ASR 服务已拉起 (pid {}，端口 {})",
                    child.id(),
                    self.port
                ));
                self.child = Some(child);
                self.last_spawn = Some(Instant::now());
                self.missing_logged = false;
            }
            Err(err) => log(&format!("拉起 ASR 服务失败: {}", err)),
        }
    }

    fn ensure(&mut self) {
        if env::var("TACHIKOMA_GUARD_ASR").map(|v| v == "0").unwrap_or(false) {
            return;
        }

        if let Some(child) = self.child.as_mut() {
            match child.try_wait() {
                Ok(Some(status)) => {
                    log(&format!("ASR 服务进程退出 ({})，准备重启", status));
                    self.child = None;
                }
                Ok(None) => return, // 仍存活
                Err(err) => {
                    log(&format!("探测 ASR 子进程失败: {}", err));
                    self.child = None;
                }
            }
        }

        // 端口已在监听 = 已有实例（本进程拉起的或外部残留的），不重复启动
        if self.healthy() {
            return;
        }
        self.spawn();
    }

    /// 停止由 Supervisor 托管的 ASR 服务并清理句柄
    fn stop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let pid = child.id();
            let _ = child.kill();
            let _ = child.wait();
            log(&format!("已主动停止 ASR 服务进程 (pid: {})", pid));
        }
    }
}

/// 获取当前本地时间的小时（0..23），零第三方外部 crate 依赖
fn current_local_hour() -> u32 {
    #[cfg(windows)]
    {
        #[repr(C)]
        struct SystemTime {
            w_year: u16,
            w_month: u16,
            w_day_of_week: u16,
            w_day: u16,
            w_hour: u16,
            w_minute: u16,
            w_second: u16,
            w_milliseconds: u16,
        }

        extern "system" {
            fn GetLocalTime(lp_system_time: *mut SystemTime);
        }

        let mut st = SystemTime {
            w_year: 0,
            w_month: 0,
            w_day_of_week: 0,
            w_day: 0,
            w_hour: 0,
            w_minute: 0,
            w_second: 0,
            w_milliseconds: 0,
        };
        unsafe {
            GetLocalTime(&mut st);
        }
        st.w_hour as u32
    }
    #[cfg(not(windows))]
    {
        let secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        // 简易东八区推算 (UTC+8)
        ((secs + 8 * 3600) % 86400 / 3600) as u32
    }
}

/// 判断当前小时是否在指定的窗口内 [start_hour, end_hour)
fn is_in_time_window(current_hour: u32, start: u32, end: u32) -> bool {
    if start <= end {
        current_hour >= start && current_hour < end
    } else {
        // 跨午夜场景，例如 22点到次日6点
        current_hour >= start || current_hour < end
    }
}

/// 按监听端口反查 PID 并终止残留 ASR 实例（stop() 丢失 child 句柄时的兜底）
/// Windows 用 netstat -ano 解析，零第三方依赖；仅终止本机 127.0.0.1 该端口的监听进程。
fn terminate_asr_by_port(port: u16) {
    #[cfg(windows)]
    {
        use std::process::Command;
        let mut cmd = Command::new("netstat");
        cmd.args(["-ano", "-p", "TCP"]);
        silent(&mut cmd);
        let output = match cmd.output() {
            Ok(o) => o,
            Err(e) => {
                log(&format!("netstat 反查 ASR 端口失败: {}", e));
                return;
            }
        };
        let text = String::from_utf8_lossy(&output.stdout);
        let needle = format!("127.0.0.1:{}", port);
        let mut killed = false;
        for line in text.lines() {
            if line.contains("LISTENING") && line.contains(&needle) {
                if let Some(pid) = line.split_whitespace().last() {
                    let mut taskkill = Command::new("taskkill");
                    taskkill.args(["/PID", pid, "/F", "/T"]);
                    silent(&mut taskkill);
                    match taskkill.output() {
                        Ok(o) if o.status.success() => {
                            log(&format!("已按端口 {} 终止残留 ASR 进程 PID {}", port, pid));
                            killed = true;
                        }
                        _ => log(&format!("终止残留 ASR 进程 PID {} 失败", pid)),
                    }
                }
            }
        }
        if !killed {
            log(&format!("端口 {} 探活为真但 netstat 未定位到 LISTENING PID，跳过兜底", port));
        }
    }
    #[cfg(not(windows))]
    {
        let _ = port;
    }
}

fn main() {
    log("Tachikoma Guard 无黑框原生守护进程已启动。");

    let home = env::var("USERPROFILE").or_else(|_| env::var("HOME")).unwrap_or_default();
    let tachikoma_dir = env::var("TACHIKOMA_HOME")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|_| Path::new(&home).join("Desktop").join("Tachikoma"));
    let ghost_raw_dir = env::var("GHOST_RAW_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|_| Path::new(&home).join("Desktop").join("Ghost").join("_raw"));

    // ASR 按需策略：CLI 转录前写 ~/.tachikoma/asr-wake 时间戳，守护见新鲜标记拉起，
    // 空闲超过阈值（默认 5 分钟）自动停服释放显存；彻底废弃固定时间窗口常驻。
    let idle_secs: u64 = env::var("TACHIKOMA_ASR_IDLE_SECS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(300);
    let wake_fresh_secs: u64 = env::var("TACHIKOMA_ASR_WAKE_FRESH_SECS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(120);

    // 定时同步窗口：仍按原窗口跑收藏夹同步（同步内部会按需拉起 ASR，不再常驻）
    let window_start: u32 = env::var("TACHIKOMA_SYNC_WINDOW_START")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(2);
    let window_end: u32 = env::var("TACHIKOMA_SYNC_WINDOW_END")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(8);
    let interval_secs: u64 = env::var("TACHIKOMA_SYNC_INTERVAL_SECS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(3600);

    let mut asr = AsrSupervisor::new(&tachikoma_dir);
    let mut last_sync_time: Option<Instant> = None;
    let mut logged_outside = false;
    let mut last_running = false;

    log(&format!(
        "守护策略配置完成：ASR 按需唤醒（空闲 {} 秒自停，标记新鲜窗 {} 秒）；同步窗口 [{:02}:00 ~ {:02}:00)，间隔 {} 秒",
        idle_secs, wake_fresh_secs, window_start, window_end, interval_secs
    ));

    // ASR 运行状态以端口探活为准（不依赖本进程 child 句柄，重启后残留实例也能识别）
    loop {
        // ---- 1. ASR 按需唤醒 / 空闲自停 ----
        let wake_ms = read_wake_millis();
        let now = now_millis();
        let fresh = wake_ms > 0 && now.saturating_sub(wake_ms) < (wake_fresh_secs as u128) * 1000;
        let idle_too_long = wake_ms > 0 && now.saturating_sub(wake_ms) > (idle_secs as u128) * 1000;
        let running = asr.healthy();

        if fresh && !running {
            log("检测到转录唤醒标记，拉起 ASR 服务（按需模式）");
            asr.ensure();
        } else if running && (idle_too_long || wake_ms == 0) {
            log("ASR 服务空闲超时，主动停止释放显存（按需模式）");
            asr.stop();
            // stop() 只杀本进程 child；若为外部残留实例（无句柄），按端口兜底终止
            if asr.healthy() {
                terminate_asr_by_port(asr.port);
            }
        }
        if running != last_running {
            log(&format!("ASR 运行状态切换: {} -> {}", last_running, running));
            last_running = running;
        }

        // ---- 2. 收藏夹定时同步（保留原窗口调度，与 ASR 生命周期解耦）----
        let current_hour = current_local_hour();
        let in_window = is_in_time_window(current_hour, window_start, window_end);

        if in_window {
            logged_outside = false;
            let should_sync = match last_sync_time {
                None => true,
                Some(last) => last.elapsed() >= Duration::from_secs(interval_secs),
            };
            if should_sync {
                log("窗口内触发收藏夹增量同步（ASR 将随同步任务按需唤醒）");
                run_sync(&tachikoma_dir, &ghost_raw_dir);
                last_sync_time = Some(Instant::now());
            }
        } else {
            if !logged_outside {
                log(&format!(
                    "当前时间 {:02}:xx 已离开同步窗口 [{:02}:00 ~ {:02}:00)，进入守候（ASR 仍按需响应转录）",
                    current_hour, window_start, window_end
                ));
                logged_outside = true;
            }
            last_sync_time = None;
        }

        // 轻量探针：15 秒一轮，兼顾唤醒响应与低开销
        sleep(Duration::from_secs(15));
    }
}
