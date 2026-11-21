//! 存档备份。
//!
//! 存在数据根 `<root>/backups/saves/<版本目录>/`，跟着便携目录走：
//!
//! ```text
//! _settings.json                 这个版本的备份设置
//! _blobs/<sha1>.gz | <sha1>.raw  按内容去重的文件块
//! <存档目录>/<快照 id>/manifest.json
//! ```
//!
//! 快照只记「存档内相对路径 → sha1」，同一个文件在多次备份里只存一份。
//! region 文件本身已经是 zlib，再压一次主要去掉 `.mca` 的扇区填充；
//! 压完反而变大就直接存原文件，不为了压缩把文件撑大。
//!
//! 定时/退出备份只在游戏关闭、且 `session.lock` 没被占用时执行；到点时
//! 游戏在跑就等下一次检查，启动器没开就等下次启动补。

use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use tracing::{debug, warn};
use xcl_core::AppError;

use crate::saves::safe_save_dir;
use crate::AppState;

const MANIFEST_SCHEMA: u32 = 1;
const SETTINGS_FILE: &str = "_settings.json";
const BLOBS_DIR: &str = "_blobs";
const SESSION_FILE: &str = "_session";
const LOCK_FILE: &str = "session.lock";
const MAX_NOTE_CHARS: usize = 200;
/// 启动补备份只认最近一天动过的存档，避免第一次打开备份页就把陈年世界全备一遍。
const RECENT_BASELINE_MS: u64 = 24 * 60 * 60 * 1000;

static BACKUP_LOCK: Mutex<()> = Mutex::new(());
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);
static ID_SEQ: AtomicU64 = AtomicU64::new(0);
static SCHEDULER_STARTED: AtomicBool = AtomicBool::new(false);

/// 备份范围。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum BackupScope {
    /// 整个存档目录（不含 `session.lock`）
    #[default]
    Full,
    /// 只备份地图相关：所有维度下的 region / entities / poi
    Map,
    /// 只备份这次会改到的 region 文件（写入前自动备份）
    Regions,
}

/// 为什么备份。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BackupReason {
    /// 手动创建
    Manual,
    /// 贴蓝图前
    Paste,
    /// 地形编辑前
    Terrain,
    /// 恢复前
    Restore,
    /// 定时
    Timed,
    /// 退出游戏后
    Exit,
    /// 启动时补做
    CatchUp,
}

/// 每个版本一份的备份设置。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BackupSettings {
    /// 写蓝图 / 编辑地形前先备份
    pub auto_enabled: bool,
    /// 退出游戏后备份（默认关；要的人自己去设置里开）
    pub backup_on_exit: bool,
    /// 定时备份间隔（分钟，0 = 关闭）
    pub timed_minutes: u32,
    /// 每个世界保留最近多少份自动备份
    pub keep_auto: u32,
    /// 恢复前再备份当前状态
    pub backup_before_restore: bool,
    /// 手动 / 定时备份的默认范围
    pub default_scope: BackupScope,
}

impl Default for BackupSettings {
    fn default() -> Self {
        Self {
            auto_enabled: true,
            backup_on_exit: false,
            timed_minutes: 0,
            keep_auto: 10,
            backup_before_restore: true,
            default_scope: BackupScope::Full,
        }
    }
}

impl BackupSettings {
    fn normalized(mut self) -> Self {
        self.keep_auto = self.keep_auto.clamp(1, 100);
        self.timed_minutes = self.timed_minutes.min(7 * 24 * 60);
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupFile {
    /// 相对存档根目录，统一 `/` 分隔
    path: String,
    size: u64,
    sha1: String,
    /// 上次写入时间。用来在下一份备份里跳过没变过的文件。
    #[serde(default)]
    mtime_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackupManifest {
    schema: u32,
    id: String,
    created_at_ms: u64,
    version_id: String,
    save_folder: String,
    save_name: String,
    scope: BackupScope,
    reason: BackupReason,
    note: String,
    files: Vec<BackupFile>,
}

/// 列表里的一条备份。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupView {
    pub id: String,
    pub created_at_ms: u64,
    pub save_folder: String,
    pub save_name: String,
    pub scope: BackupScope,
    pub reason: BackupReason,
    pub note: String,
    /// 对应的存档目录现在还在不在。不在就只能删除 / 打开目录，不能恢复。
    pub save_exists: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupResult {
    pub id: String,
    pub created_at_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreResult {
    pub backup_id: String,
    pub files_written: usize,
}

/// 备份进度（按输入字节算；压缩慢的时候也能持续往前走）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupProgress {
    pub job_id: String,
    pub done_bytes: u64,
    pub total_bytes: u64,
}

pub type BackupProgressSink = Arc<dyn Fn(BackupProgress) + Send + Sync>;

pub struct BackupProgressCtx {
    pub job_id: String,
    pub sink: BackupProgressSink,
}

struct ProgressReporter<'a> {
    ctx: Option<&'a BackupProgressCtx>,
    total: u64,
    done: u64,
    last: Instant,
}

impl<'a> ProgressReporter<'a> {
    fn new(ctx: Option<&'a BackupProgressCtx>, total: u64) -> Self {
        let mut reporter = Self {
            ctx,
            total,
            done: 0,
            last: Instant::now(),
        };
        reporter.emit();
        reporter
    }

    fn add(&mut self, bytes: u64) {
        self.done = self.done.saturating_add(bytes).min(self.total);
        if self.last.elapsed() >= Duration::from_millis(100) {
            self.emit();
        }
    }

    fn finish(&mut self) {
        self.done = self.total;
        self.emit();
    }

    fn emit(&mut self) {
        let Some(ctx) = self.ctx else {
            return;
        };
        (ctx.sink)(BackupProgress {
            job_id: ctx.job_id.clone(),
            done_bytes: self.done,
            total_bytes: self.total,
        });
        self.last = Instant::now();
    }
}

/// 一个版本在 `backups/saves/` 下的目录。
#[derive(Debug, Clone)]
pub(crate) struct BackupStore {
    dir: PathBuf,
}

impl BackupStore {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn blobs_dir(&self) -> PathBuf {
        self.dir.join(BLOBS_DIR)
    }

    fn settings_path(&self) -> PathBuf {
        self.dir.join(SETTINGS_FILE)
    }

    fn session_path(&self) -> PathBuf {
        self.dir.join(SESSION_FILE)
    }

    /// 游戏启动时落一个标记：即使这次退出备份没跑成（启动器被关 / 崩溃），
    /// 下次启动也知道「有个会话没收尾」，可以补一份。
    ///
    /// 这里故意不等备份锁：启动游戏不能被一个正在压缩的大备份卡住。
    pub fn mark_session(&self) -> Result<(), AppError> {
        fs::create_dir_all(&self.dir).map_err(|err| AppError::io(&err, "创建备份目录失败"))?;
        fs::write(self.session_path(), now_ms().to_string())
            .map_err(|err| AppError::io(&err, "记录游戏会话失败"))
    }

    fn session_pending(&self) -> bool {
        self.session_path().is_file()
    }

    fn clear_session(&self) {
        let _guard = lock_backups();
        let _ = fs::remove_file(self.session_path());
    }

    pub fn settings(&self) -> BackupSettings {
        fs::read_to_string(self.settings_path())
            .ok()
            .and_then(|text| serde_json::from_str::<BackupSettings>(&text).ok())
            .unwrap_or_default()
            .normalized()
    }

    pub fn write_settings(&self, settings: BackupSettings) -> Result<BackupSettings, AppError> {
        let settings = settings.normalized();
        fs::create_dir_all(&self.dir).map_err(|err| AppError::io(&err, "创建备份目录失败"))?;
        write_json_atomic(&self.settings_path(), &settings)?;
        Ok(settings)
    }

    /// 创建一份快照。
    ///
    /// `explicit` 有值 = 只备份这些文件（写入前的自动备份）；否则按 `scope` 扫存档。
    /// `prune_keep` 有值 = 写完后按份数清理自动备份；手动备份不要传。
    pub fn create(
        &self,
        save_dir: &Path,
        save_folder: &str,
        save_name: &str,
        version_id: &str,
        scope: BackupScope,
        reason: BackupReason,
        note: &str,
        explicit: Option<Vec<(String, PathBuf)>>,
        prune_keep: Option<u32>,
    ) -> Result<BackupManifest, AppError> {
        self.create_inner(
            save_dir,
            save_folder,
            save_name,
            version_id,
            scope,
            reason,
            note,
            explicit,
            prune_keep,
            None,
        )
    }

    /// 手动备份带进度：按输入字节回报，压缩和读盘都会推进。
    #[allow(clippy::too_many_arguments)]
    pub fn create_with_progress(
        &self,
        save_dir: &Path,
        save_folder: &str,
        save_name: &str,
        version_id: &str,
        scope: BackupScope,
        reason: BackupReason,
        note: &str,
        explicit: Option<Vec<(String, PathBuf)>>,
        prune_keep: Option<u32>,
        progress: &BackupProgressCtx,
    ) -> Result<BackupManifest, AppError> {
        self.create_inner(
            save_dir,
            save_folder,
            save_name,
            version_id,
            scope,
            reason,
            note,
            explicit,
            prune_keep,
            Some(progress),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn create_inner(
        &self,
        save_dir: &Path,
        save_folder: &str,
        save_name: &str,
        version_id: &str,
        scope: BackupScope,
        reason: BackupReason,
        note: &str,
        explicit: Option<Vec<(String, PathBuf)>>,
        prune_keep: Option<u32>,
        progress: Option<&BackupProgressCtx>,
    ) -> Result<BackupManifest, AppError> {
        let _guard = lock_backups();
        self.create_unlocked(
            save_dir,
            save_folder,
            save_name,
            version_id,
            scope,
            reason,
            note,
            explicit,
            prune_keep,
            progress,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn create_unlocked(
        &self,
        save_dir: &Path,
        save_folder: &str,
        save_name: &str,
        version_id: &str,
        scope: BackupScope,
        reason: BackupReason,
        note: &str,
        explicit: Option<Vec<(String, PathBuf)>>,
        prune_keep: Option<u32>,
        progress: Option<&BackupProgressCtx>,
    ) -> Result<BackupManifest, AppError> {
        if !save_dir.is_dir() {
            return Err(AppError::not_found(
                "存档不存在",
                format!("找不到存档目录 {save_folder}"),
            ));
        }
        validate_component(save_folder)?;

        let files = match explicit {
            Some(list) => normalize_explicit(save_dir, list)?,
            None => collect_files(save_dir, scope)?,
        };
        if files.is_empty() {
            return Err(AppError::validation(
                "没有可备份的内容",
                "这个范围里没有文件，或者存档还是空的",
            ));
        }

        let blobs = self.blobs_dir();
        fs::create_dir_all(&blobs).map_err(|err| AppError::io(&err, "创建备份目录失败"))?;

        // 上一份清单里同路径、同大小、同 mtime 的文件直接复用 hash，
        // 不再读盘、不再哈希、不再压缩 —— 全量备份第二次开始只处理变过的文件。
        let previous: HashMap<String, BackupFile> = self
            .latest(save_folder)
            .map(|manifest| {
                manifest
                    .files
                    .into_iter()
                    .map(|file| (file.path.clone(), file))
                    .collect()
            })
            .unwrap_or_default();

        let mut planned = Vec::with_capacity(files.len());
        let mut total_bytes = 0u64;
        for (rel, path) in files {
            let meta = fs::metadata(&path).map_err(|err| AppError::io(&err, "读取备份文件失败"))?;
            let size = meta.len();
            total_bytes = total_bytes.saturating_add(size);
            planned.push((rel, path, size, modified_ms(&meta)));
        }
        let mut reporter = ProgressReporter::new(progress, total_bytes);

        let mut entries = Vec::with_capacity(planned.len());
        for (rel, path, size, mtime_ms) in planned {
            if let Some(prev) = previous.get(&rel) {
                if prev.mtime_ms != 0
                    && prev.mtime_ms == mtime_ms
                    && prev.size == size
                    && blob_exists(&blobs, &prev.sha1)
                {
                    entries.push(BackupFile {
                        path: rel,
                        size,
                        sha1: prev.sha1.clone(),
                        mtime_ms,
                    });
                    reporter.add(size);
                    continue;
                }
            }

            let bytes = fs::read(&path).map_err(|err| AppError::io(&err, "读取备份文件失败"))?;
            let (sha1, _) = store_blob(
                &blobs,
                &bytes,
                compression_for(&path, bytes.len()),
                &mut |done| reporter.add(done),
            )?;
            entries.push(BackupFile {
                path: rel,
                size: bytes.len() as u64,
                sha1,
                mtime_ms,
            });
        }
        reporter.finish();

        let created_at_ms = now_ms();
        let id = make_id(created_at_ms);
        let manifest = BackupManifest {
            schema: MANIFEST_SCHEMA,
            id: id.clone(),
            created_at_ms,
            version_id: version_id.to_string(),
            save_folder: save_folder.to_string(),
            save_name: save_name.to_string(),
            scope,
            reason,
            note: note.trim().chars().take(MAX_NOTE_CHARS).collect(),
            files: entries,
        };

        let snapshot = self.snapshot_dir(save_folder, &id)?;
        fs::create_dir_all(&snapshot).map_err(|err| AppError::io(&err, "创建备份目录失败"))?;
        write_json_atomic(&snapshot.join("manifest.json"), &manifest)?;

        if reason != BackupReason::Manual {
            if let Some(keep) = prune_keep {
                self.prune_unlocked(save_folder, keep)?;
                self.gc_unlocked()?;
            }
        }
        debug!(
            id = %manifest.id,
            files = manifest.files.len(),
            ?scope,
            ?reason,
            "已创建存档备份"
        );
        Ok(manifest)
    }

    pub fn list(&self, saves_dir: Option<&Path>) -> Vec<BackupView> {
        let mut out = Vec::new();
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return out;
        };
        for entry in entries.flatten() {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if !file_type.is_dir() {
                continue;
            }
            let folder = entry.file_name().to_string_lossy().to_string();
            if folder == BLOBS_DIR {
                continue;
            }
            let save_exists = saves_dir
                .map(|dir| dir.join(&folder).is_dir())
                .unwrap_or(false);
            for manifest in read_manifests(&entry.path()) {
                out.push(BackupView {
                    id: manifest.id,
                    created_at_ms: manifest.created_at_ms,
                    save_folder: manifest.save_folder.clone(),
                    save_name: manifest.save_name,
                    scope: manifest.scope,
                    reason: manifest.reason,
                    note: manifest.note,
                    save_exists,
                });
            }
        }
        out.sort_by(|a, b| {
            b.created_at_ms
                .cmp(&a.created_at_ms)
                .then_with(|| b.id.cmp(&a.id))
        });
        out
    }

    pub fn latest(&self, save_folder: &str) -> Option<BackupManifest> {
        let dir = self.dir.join(save_folder);
        read_manifests(&dir).into_iter().max_by(|a, b| {
            a.created_at_ms
                .cmp(&b.created_at_ms)
                .then_with(|| a.id.cmp(&b.id))
        })
    }

    pub fn latest_for_reason(
        &self,
        save_folder: &str,
        reason: BackupReason,
    ) -> Option<BackupManifest> {
        read_manifests(&self.dir.join(save_folder))
            .into_iter()
            .filter(|manifest| manifest.reason == reason)
            .max_by(|a, b| {
                a.created_at_ms
                    .cmp(&b.created_at_ms)
                    .then_with(|| a.id.cmp(&b.id))
            })
    }

    pub fn restore(
        &self,
        save_dir: &Path,
        save_folder: &str,
        backup_id: &str,
        settings: &BackupSettings,
    ) -> Result<RestoreResult, AppError> {
        let _guard = lock_backups();
        let manifest = self.read_manifest(save_folder, backup_id)?;
        let blobs = self.blobs_dir();

        // 先整份校验，避免写到一半才发现某个块坏了。
        for file in &manifest.files {
            let bytes = read_blob(&blobs, file)?;
            drop(bytes);
        }

        if settings.backup_before_restore {
            let mut current = Vec::new();
            for file in &manifest.files {
                let path = resolve_rel(save_dir, &file.path)?;
                if path.is_file() {
                    current.push((file.path.clone(), path));
                }
            }
            if !current.is_empty() {
                // 这里不清旧备份：万一目标快照本身会被保留策略清掉，不能在读它之前删块。
                self.create_unlocked(
                    save_dir,
                    save_folder,
                    &manifest.save_name,
                    &manifest.version_id,
                    BackupScope::Regions,
                    BackupReason::Restore,
                    "恢复前自动备份",
                    Some(current),
                    None,
                    None,
                )?;
            }
        }

        let mut files_written = 0usize;
        for file in &manifest.files {
            let bytes = read_blob(&blobs, file)?;
            let target = resolve_rel(save_dir, &file.path)?;
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|err| AppError::io(&err, "创建存档目录失败"))?;
            }
            write_atomic(&target, &bytes)?;
            files_written += 1;
        }

        Ok(RestoreResult {
            backup_id: manifest.id,
            files_written,
        })
    }

    pub fn delete(&self, save_folder: &str, backup_id: &str) -> Result<(), AppError> {
        let _guard = lock_backups();
        let snapshot = self.snapshot_dir(save_folder, backup_id)?;
        if snapshot.is_dir() {
            fs::remove_dir_all(&snapshot)
                .map_err(|err| AppError::io(&err, "删除备份失败"))?;
        }
        self.gc_unlocked()?;
        Ok(())
    }

    pub fn clear_all(&self) -> Result<(), AppError> {
        let _guard = lock_backups();
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return Ok(());
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name == SETTINGS_FILE {
                continue;
            }
            if name == BLOBS_DIR || entry.path().is_dir() {
                let result = if entry.path().is_dir() {
                    fs::remove_dir_all(entry.path())
                } else {
                    fs::remove_file(entry.path())
                };
                if let Err(err) = result {
                    warn!(path = %entry.path().display(), error = %err, "清理备份失败");
                }
            }
        }
        Ok(())
    }

    pub fn prune_all(&self, keep: u32) -> Result<(), AppError> {
        let _guard = lock_backups();
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return Ok(());
        };
        for entry in entries.flatten() {
            let folder = entry.file_name().to_string_lossy().to_string();
            if folder == BLOBS_DIR || !entry.path().is_dir() {
                continue;
            }
            self.prune_unlocked(&folder, keep)?;
        }
        self.gc_unlocked()?;
        Ok(())
    }

    fn prune_unlocked(&self, save_folder: &str, keep: u32) -> Result<(), AppError> {
        let keep = keep.clamp(1, 100) as usize;
        let dir = self.dir.join(save_folder);
        let mut autos: Vec<BackupManifest> = read_manifests(&dir)
            .into_iter()
            .filter(|manifest| manifest.reason != BackupReason::Manual)
            .collect();
        autos.sort_by(|a, b| {
            b.created_at_ms
                .cmp(&a.created_at_ms)
                .then_with(|| b.id.cmp(&a.id))
        });
        for manifest in autos.into_iter().skip(keep) {
            let snapshot = self.snapshot_dir(save_folder, &manifest.id)?;
            if let Err(err) = fs::remove_dir_all(&snapshot) {
                warn!(path = %snapshot.display(), error = %err, "清理旧备份失败");
            }
        }
        Ok(())
    }

    fn gc_unlocked(&self) -> Result<(), AppError> {
        let mut used = HashSet::new();
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return Ok(());
        };
        for entry in entries.flatten() {
            if !entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
                continue;
            }
            if entry.file_name().to_string_lossy() == BLOBS_DIR {
                continue;
            }
            for manifest in read_manifests(&entry.path()) {
                for file in manifest.files {
                    used.insert(file.sha1);
                }
            }
        }

        let blobs = self.blobs_dir();
        let Ok(entries) = fs::read_dir(&blobs) else {
            return Ok(());
        };
        for entry in entries.flatten() {
            let Some(stem) = entry
                .path()
                .file_stem()
                .and_then(|name| name.to_str())
                .map(str::to_string)
            else {
                continue;
            };
            if !used.contains(&stem) {
                if let Err(err) = fs::remove_file(entry.path()) {
                    warn!(path = %entry.path().display(), error = %err, "清理备份块失败");
                }
            }
        }
        Ok(())
    }

    fn snapshot_dir(&self, save_folder: &str, backup_id: &str) -> Result<PathBuf, AppError> {
        validate_component(save_folder)?;
        validate_backup_id(backup_id)?;
        Ok(self.dir.join(save_folder).join(backup_id))
    }

    fn read_manifest(
        &self,
        save_folder: &str,
        backup_id: &str,
    ) -> Result<BackupManifest, AppError> {
        let snapshot = self.snapshot_dir(save_folder, backup_id)?;
        let text = fs::read_to_string(snapshot.join("manifest.json")).map_err(|_| {
            AppError::not_found("备份不存在", format!("找不到备份 {backup_id}"))
        })?;
        serde_json::from_str(&text)
            .map_err(|err| AppError::parse("备份清单损坏", err.to_string()))
    }
}

// ---------- 文件与路径 ----------

fn collect_files(save_dir: &Path, scope: BackupScope) -> Result<Vec<(String, PathBuf)>, AppError> {
    let mut out = Vec::new();
    walk_dir(save_dir, save_dir, scope, &mut out)?;
    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(out)
}

fn walk_dir(
    root: &Path,
    dir: &Path,
    scope: BackupScope,
    out: &mut Vec<(String, PathBuf)>,
) -> Result<(), AppError> {
    let entries = fs::read_dir(dir).map_err(|err| AppError::io(&err, "读取存档目录失败"))?;
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let path = entry.path();
        if file_type.is_dir() {
            walk_dir(root, &path, scope, out)?;
            continue;
        }
        if !file_type.is_file() {
            continue;
        }
        if entry.file_name().to_string_lossy() == LOCK_FILE {
            continue;
        }
        let Ok(rel) = path.strip_prefix(root) else {
            continue;
        };
        let rel = rel.to_string_lossy().replace('\\', "/");
        if scope == BackupScope::Map && !is_map_file(&rel) {
            continue;
        }
        out.push((rel, path));
    }
    Ok(())
}

fn is_map_file(rel: &str) -> bool {
    let Some((parent, _)) = rel.rsplit_once('/') else {
        return false;
    };
    parent
        .split('/')
        .any(|part| part == "region" || part == "entities" || part == "poi")
}

fn normalize_explicit(
    save_dir: &Path,
    list: Vec<(String, PathBuf)>,
) -> Result<Vec<(String, PathBuf)>, AppError> {
    let mut out = Vec::with_capacity(list.len());
    for (rel, path) in list {
        resolve_rel(save_dir, &rel)?;
        if !path.is_file() {
            return Err(AppError::not_found(
                "备份文件不存在",
                format!("找不到 {rel}"),
            ));
        }
        out.push((rel.replace('\\', "/"), path));
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(out)
}

fn resolve_rel(base: &Path, rel: &str) -> Result<PathBuf, AppError> {
    let path = Path::new(rel);
    if rel.is_empty() {
        return Err(AppError::validation("备份路径无效", "路径不能为空"));
    }
    for component in path.components() {
        if !matches!(component, Component::Normal(_)) {
            return Err(AppError::validation(
                "备份路径无效",
                format!("`{rel}` 不是存档内的相对路径"),
            ));
        }
    }
    Ok(base.join(path))
}

fn validate_component(name: &str) -> Result<(), AppError> {
    let invalid = name.is_empty()
        || name == "."
        || name == ".."
        || name.contains(['/', '\\', ':', '\0'])
        || name.chars().any(char::is_control);
    if invalid {
        return Err(AppError::validation(
            "备份路径无效",
            format!("`{name}` 不能作为备份目录名"),
        ));
    }
    Ok(())
}

fn validate_backup_id(id: &str) -> Result<(), AppError> {
    let ok = !id.is_empty()
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_');
    if ok {
        Ok(())
    } else {
        Err(AppError::validation("备份编号无效", id.to_string()))
    }
}

// ---------- 压缩与内容寻址 ----------

fn sha1_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha1::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

fn modified_ms(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn blob_exists(blobs: &Path, sha1: &str) -> bool {
    blobs.join(format!("{sha1}.gz")).is_file() || blobs.join(format!("{sha1}.raw")).is_file()
}

/// region 文件本身已经是 zlib，最高级别只会拖时间；用快速档去掉扇区填充就够了。
/// 普通文件（level.dat、dat 等）用 6 档，兼顾体积和速度。
fn compression_for(path: &Path, size: usize) -> Compression {
    let region = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("mca"))
        .unwrap_or(false);
    if region || size > 32 * 1024 * 1024 {
        Compression::fast()
    } else {
        Compression::new(6)
    }
}

/// 返回 `(sha1, 实际落盘字节数)`。同一个内容只存一份。
fn store_blob(
    blobs: &Path,
    bytes: &[u8],
    level: Compression,
    progress: &mut dyn FnMut(u64),
) -> Result<(String, u64), AppError> {
    let sha1 = sha1_hex(bytes);
    let gz = blobs.join(format!("{sha1}.gz"));
    let raw = blobs.join(format!("{sha1}.raw"));
    if gz.is_file() {
        let size = fs::metadata(&gz).map(|meta| meta.len()).unwrap_or(0);
        progress(bytes.len() as u64);
        return Ok((sha1, size));
    }
    if raw.is_file() {
        progress(bytes.len() as u64);
        return Ok((sha1, bytes.len() as u64));
    }

    let mut encoder = GzEncoder::new(Vec::new(), level);
    for chunk in bytes.chunks(256 * 1024) {
        encoder
            .write_all(chunk)
            .map_err(|err| AppError::io(&err, "压缩备份文件失败"))?;
        progress(chunk.len() as u64);
    }
    let packed = encoder
        .finish()
        .map_err(|err| AppError::io(&err, "压缩备份文件失败"))?;
    // 已经压过的文件再 gzip 只会更大，这种情况直接存原文件。
    if packed.len() < bytes.len() {
        write_atomic(&gz, &packed)?;
        Ok((sha1, packed.len() as u64))
    } else {
        write_atomic(&raw, bytes)?;
        Ok((sha1, bytes.len() as u64))
    }
}

fn read_blob(blobs: &Path, file: &BackupFile) -> Result<Vec<u8>, AppError> {
    let gz = blobs.join(format!("{}.gz", file.sha1));
    let raw = blobs.join(format!("{}.raw", file.sha1));
    let bytes = if gz.is_file() {
        let packed = fs::read(&gz).map_err(|err| AppError::io(&err, "读取备份文件失败"))?;
        let mut decoder = GzDecoder::new(&packed[..]);
        let mut out = Vec::with_capacity(file.size as usize);
        decoder
            .read_to_end(&mut out)
            .map_err(|err| AppError::io(&err, "解压备份文件失败"))?;
        out
    } else if raw.is_file() {
        fs::read(&raw).map_err(|err| AppError::io(&err, "读取备份文件失败"))?
    } else {
        return Err(AppError::not_found(
            "备份文件缺失",
            format!("找不到 {}", file.path),
        ));
    };

    if bytes.len() as u64 != file.size || sha1_hex(&bytes) != file.sha1 {
        return Err(AppError::parse(
            "备份文件损坏",
            format!("{} 的内容和清单不一致", file.path),
        ));
    }
    Ok(bytes)
}

// ---------- 读写小工具 ----------

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn make_id(now: u64) -> String {
    let seq = ID_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{now}-{seq}")
}

fn read_manifests(dir: &Path) -> Vec<BackupManifest> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_dir() {
            continue;
        }
        let path = entry.path().join("manifest.json");
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        match serde_json::from_str::<BackupManifest>(&text) {
            Ok(manifest) => {
                if manifest.schema <= MANIFEST_SCHEMA {
                    out.push(manifest);
                }
            }
            Err(err) => warn!(path = %path.display(), error = %err, "备份清单无法解析"),
        }
    }
    out
}

fn write_json_atomic(path: &Path, value: &impl Serialize) -> Result<(), AppError> {
    let bytes = serde_json::to_vec(value)
        .map_err(|err| AppError::parse("序列化备份清单失败", err.to_string()))?;
    write_atomic(path, &bytes)
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), AppError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| AppError::io(&err, "创建目录失败"))?;
    }
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("backup");
    let tmp = path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(format!(".{name}.tmp-{seq}"));
    fs::write(&tmp, bytes).map_err(|err| AppError::io(&err, "写备份文件失败"))?;
    match fs::rename(&tmp, path) {
        Ok(()) => Ok(()),
        Err(_) if path.exists() => {
            // Windows 不能直接覆盖已存在的文件。
            fs::remove_file(path).map_err(|err| AppError::io(&err, "替换备份文件失败"))?;
            fs::rename(&tmp, path).map_err(|err| AppError::io(&err, "替换备份文件失败"))
        }
        Err(err) => Err(AppError::io(&err, "替换备份文件失败")),
    }
}

fn lock_backups() -> std::sync::MutexGuard<'static, ()> {
    BACKUP_LOCK.lock().unwrap_or_else(|err| err.into_inner())
}

/// 游戏开着时 `session.lock` 会被独占。备份前问一句，避免拷到半截数据。
fn world_locked(save_dir: &Path) -> bool {
    let lock = save_dir.join(LOCK_FILE);
    if !lock.exists() {
        return false;
    }
    match OpenOptions::new().write(true).open(&lock) {
        Ok(_) => false,
        Err(err) => err.kind() == std::io::ErrorKind::PermissionDenied,
    }
}

fn newest_mtime(dir: &Path) -> u64 {
    fn walk(dir: &Path, max: &mut u64) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_symlink() {
                continue;
            }
            if file_type.is_dir() {
                walk(&entry.path(), max);
                continue;
            }
            if !file_type.is_file() || entry.file_name().to_string_lossy() == LOCK_FILE {
                continue;
            }
            let Ok(modified) = entry.metadata().and_then(|meta| meta.modified()) else {
                continue;
            };
            if let Ok(duration) = modified.duration_since(UNIX_EPOCH) {
                *max = (*max).max(duration.as_millis() as u64);
            }
        }
    }
    let mut max = 0;
    walk(dir, &mut max);
    max
}

// ---------- AppState ----------

impl AppState {
    fn backup_store(&self, version_id: &str) -> Result<BackupStore, AppError> {
        validate_component(version_id)?;
        Ok(BackupStore::new(
            self.layout
                .root()
                .join("backups")
                .join("saves")
                .join(version_id),
        ))
    }

    fn backup_saves_dir(&self, version_id: &str) -> Result<PathBuf, AppError> {
        let config = self.config();
        let resolution = crate::isolation::resolution_for(&self.layout, &config, version_id)?;
        Ok(resolution.game_dir.join("saves"))
    }

    pub fn backup_settings(&self, version_id: &str) -> Result<BackupSettings, AppError> {
        Ok(self.backup_store(version_id)?.settings())
    }

    /// 游戏启动时落一个会话标记，退出备份没跑成时下次启动补。
    pub fn note_backup_session(&self, version_id: &str) {
        let Ok(store) = self.backup_store(version_id) else {
            return;
        };
        let settings = store.settings();
        if !settings.backup_on_exit && settings.timed_minutes == 0 {
            return;
        }
        if let Err(err) = store.mark_session() {
            warn!(version = %version_id, error = %err, "记录备份会话失败");
        }
    }

    pub fn save_backup_settings(
        &self,
        version_id: &str,
        settings: BackupSettings,
    ) -> Result<BackupSettings, AppError> {
        self.backup_store(version_id)?.write_settings(settings)
    }

    pub fn list_save_backups(&self, version_id: &str) -> Result<Vec<BackupView>, AppError> {
        let store = self.backup_store(version_id)?;
        let saves = self.backup_saves_dir(version_id).ok();
        Ok(store.list(saves.as_deref()))
    }

    pub fn create_save_backup(
        &self,
        version_id: &str,
        folder_name: &str,
        scope: BackupScope,
        note: &str,
        progress: Option<BackupProgressCtx>,
    ) -> Result<BackupResult, AppError> {
        if self.launches.active_for(version_id) {
            return Err(AppError::validation(
                "游戏正在运行",
                "先关闭游戏再创建备份",
            ));
        }
        let (_, save_dir) = self.backup_save(version_id, folder_name)?;
        if world_locked(&save_dir) {
            return Err(AppError::validation(
                "存档正在被游戏使用",
                "先关闭游戏；运行中的存档可能只写了一半",
            ));
        }
        let store = self.backup_store(version_id)?;
        let manifest = match progress.as_ref() {
            Some(ctx) => store.create_with_progress(
                &save_dir,
                folder_name,
                folder_name,
                version_id,
                scope,
                BackupReason::Manual,
                note,
                None,
                None,
                ctx,
            )?,
            None => store.create(
                &save_dir,
                folder_name,
                folder_name,
                version_id,
                scope,
                BackupReason::Manual,
                note,
                None,
                None,
            )?,
        };
        Ok(BackupResult {
            id: manifest.id,
            created_at_ms: manifest.created_at_ms,
        })
    }

    /// 贴蓝图 / 地形编辑写前自动备份。关掉自动备份时返回 `None`。
    pub fn backup_before_write(
        &self,
        version_id: &str,
        folder_name: &str,
        world_dir: &Path,
        files: Vec<(String, PathBuf)>,
        reason: BackupReason,
    ) -> Result<Option<BackupResult>, AppError> {
        let settings = self.backup_settings(version_id)?;
        if !settings.auto_enabled || files.is_empty() {
            return Ok(None);
        }
        let manifest = self.backup_store(version_id)?.create(
            world_dir,
            folder_name,
            folder_name,
            version_id,
            BackupScope::Regions,
            reason,
            "",
            Some(files),
            Some(settings.keep_auto),
        )?;
        Ok(Some(BackupResult {
            id: manifest.id,
            created_at_ms: manifest.created_at_ms,
        }))
    }

    pub fn restore_save_backup(
        &self,
        version_id: &str,
        folder_name: &str,
        backup_id: &str,
    ) -> Result<RestoreResult, AppError> {
        if self.launches.active_for(version_id) {
            return Err(AppError::validation(
                "游戏正在运行",
                "先关闭游戏再恢复备份",
            ));
        }
        let (_, save_dir) = self.backup_save(version_id, folder_name)?;
        if world_locked(&save_dir) {
            return Err(AppError::validation(
                "存档正在被游戏使用",
                "先关闭游戏再恢复备份",
            ));
        }
        let store = self.backup_store(version_id)?;
        let settings = store.settings();
        let result = store.restore(&save_dir, folder_name, backup_id, &settings)?;
        self.invalidate_map_cache();
        Ok(result)
    }

    pub fn delete_save_backup(
        &self,
        version_id: &str,
        folder_name: &str,
        backup_id: &str,
    ) -> Result<(), AppError> {
        self.backup_store(version_id)?.delete(folder_name, backup_id)
    }

    pub fn clear_save_backups(&self, version_id: &str) -> Result<(), AppError> {
        self.backup_store(version_id)?.clear_all()
    }

    pub fn prune_save_backups(&self, version_id: &str) -> Result<(), AppError> {
        let store = self.backup_store(version_id)?;
        let keep = store.settings().keep_auto;
        store.prune_all(keep)
    }

    pub fn open_save_backup_dir(
        &self,
        version_id: &str,
        folder_name: Option<&str>,
    ) -> Result<(), AppError> {
        let store = self.backup_store(version_id)?;
        let path = match folder_name {
            Some(folder) => {
                validate_component(folder)?;
                store.dir().join(folder)
            }
            None => store.dir().to_path_buf(),
        };
        fs::create_dir_all(&path).map_err(|err| AppError::io(&err, "创建备份目录失败"))?;
        crate::folders::open_in_file_manager(&path)
    }

    fn backup_save(
        &self,
        version_id: &str,
        folder_name: &str,
    ) -> Result<(PathBuf, PathBuf), AppError> {
        let saves_dir = self.backup_saves_dir(version_id)?;
        let save_dir = safe_save_dir(&saves_dir, folder_name)?;
        if !save_dir.is_dir() {
            return Err(AppError::not_found(
                "存档不存在",
                format!("找不到存档目录 {folder_name}"),
            ));
        }
        Ok((saves_dir, save_dir))
    }

    /// 启动器启动后挂一个后台循环：到点 / 补备份。
    ///
    /// 这里用普通线程而不是 `tokio::spawn`：Tauri 的 setup 阶段不在 Tokio
    /// 运行时上下文里，直接 spawn 会 panic；而循环里本来就是阻塞 IO + 压缩，
    /// 放独立线程也更合适。
    pub fn start_backup_scheduler(self: &Arc<Self>) {
        if SCHEDULER_STARTED.swap(true, Ordering::SeqCst) {
            return;
        }
        let state = Arc::clone(self);
        let spawned = std::thread::Builder::new()
            .name("xcl-backup".to_string())
            .spawn(move || {
                // 让启动时的扫描、窗口恢复先跑完，别抢磁盘。
                std::thread::sleep(Duration::from_secs(3));
                let mut first = true;
                loop {
                    state.backup_tick(first);
                    first = false;
                    // 游戏退出有专门的即时触发；这里只做启动补备份和定时档，
                    // 5 分钟扫一次足够，别每分钟把每个存档的文件树走一遍。
                    std::thread::sleep(Duration::from_secs(300));
                }
            });
        if let Err(err) = spawned {
            SCHEDULER_STARTED.store(false, Ordering::SeqCst);
            warn!(error = %err, "启动备份检查线程失败");
        }
    }

    fn backup_tick(&self, allow_baseline: bool) {
        let root = self.layout.root().join("backups").join("saves");
        let Ok(entries) = fs::read_dir(&root) else {
            return;
        };
        for entry in entries.flatten() {
            if !entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
                continue;
            }
            let Some(version_id) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if self.launches.active_for(&version_id) {
                continue;
            }
            let Ok(store) = self.backup_store(&version_id) else {
                continue;
            };
            let settings = store.settings();
            if settings.timed_minutes == 0 && !settings.backup_on_exit {
                store.clear_session();
                continue;
            }
            let Ok(saves_dir) = self.backup_saves_dir(&version_id) else {
                continue;
            };
            let Ok(saves) = fs::read_dir(&saves_dir) else {
                continue;
            };
            let mut had_error = false;
            for save in saves.flatten() {
                if !save.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
                    continue;
                }
                let Some(folder) = save.file_name().to_str().map(str::to_string) else {
                    continue;
                };
                let save_dir = save.path();
                if world_locked(&save_dir) {
                    had_error = true;
                    continue;
                }
                if let Err(err) = self.backup_one_tick(
                    &store,
                    &version_id,
                    &folder,
                    &save_dir,
                    &settings,
                    allow_baseline,
                ) {
                    had_error = true;
                    warn!(version = %version_id, save = %folder, error = %err, "定时备份检查失败");
                }
            }
            // 会话标记是版本级的：所有世界都处理完、没有失败才清。
            if !had_error {
                store.clear_session();
            }
        }
    }

    fn backup_one_tick(
        &self,
        store: &BackupStore,
        version_id: &str,
        folder: &str,
        save_dir: &Path,
        settings: &BackupSettings,
        allow_baseline: bool,
    ) -> Result<(), AppError> {
        let newest = newest_mtime(save_dir);
        if newest == 0 {
            return Ok(());
        }
        let now = now_ms();
        let pending = store.session_pending();
        let due = settings.timed_minutes > 0
            && store
                .latest_for_reason(folder, BackupReason::Timed)
                .map(|manifest| {
                    now.saturating_sub(manifest.created_at_ms)
                        >= settings.timed_minutes as u64 * 60_000
                })
                .unwrap_or(true);

        match store.latest(folder) {
            None => {
                if settings.timed_minutes > 0 {
                    self.create_auto_backup(store, version_id, folder, save_dir, settings, BackupReason::Timed)?;
                } else if settings.backup_on_exit
                    && (pending || (allow_baseline && now.saturating_sub(newest) <= RECENT_BASELINE_MS))
                {
                    // 启动器关着的时候游戏退了，退出备份没跑成；这里补第一份。
                    self.create_auto_backup(store, version_id, folder, save_dir, settings, BackupReason::CatchUp)?;
                }
            }
            Some(latest) => {
                if newest <= latest.created_at_ms.saturating_add(1000) {
                    return Ok(());
                }
                if settings.timed_minutes > 0 && due {
                    self.create_auto_backup(store, version_id, folder, save_dir, settings, BackupReason::Timed)?;
                } else if settings.backup_on_exit {
                    // 启动器当时没开、错过了退出那一次，这里补上。
                    self.create_auto_backup(store, version_id, folder, save_dir, settings, BackupReason::CatchUp)?;
                }
            }
        }
        Ok(())
    }

    fn create_auto_backup(
        &self,
        store: &BackupStore,
        version_id: &str,
        folder: &str,
        save_dir: &Path,
        settings: &BackupSettings,
        reason: BackupReason,
    ) -> Result<(), AppError> {
        store.create(
            save_dir,
            folder,
            folder,
            version_id,
            settings.default_scope,
            reason,
            "",
            None,
            Some(settings.keep_auto),
        )?;
        Ok(())
    }

    /// 游戏进程退出后调用：等文件落盘，再补一次退出备份。
    pub async fn backup_after_game_exit(self: Arc<Self>, version_id: String) {
        let _ = tokio::task::spawn_blocking(move || {
            std::thread::sleep(Duration::from_millis(1500));
            self.backup_after_exit(&version_id);
        })
        .await;
    }

    fn backup_after_exit(&self, version_id: &str) {
        if self.launches.active_for(version_id) {
            return;
        }
        let Ok(store) = self.backup_store(version_id) else {
            return;
        };
        let settings = store.settings();
        if !settings.backup_on_exit && settings.timed_minutes == 0 {
            store.clear_session();
            return;
        }
        let Ok(saves_dir) = self.backup_saves_dir(version_id) else {
            return;
        };
        let Ok(saves) = fs::read_dir(&saves_dir) else {
            return;
        };
        let now = now_ms();
        for save in saves.flatten() {
            if !save.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
                continue;
            }
            let Some(folder) = save.file_name().to_str().map(str::to_string) else {
                continue;
            };
            let save_dir = save.path();
            if world_locked(&save_dir) {
                continue;
            }
            let newest = newest_mtime(&save_dir);
            if newest == 0 {
                continue;
            }
            if let Some(latest) = store.latest(&folder) {
                if newest <= latest.created_at_ms.saturating_add(1500) {
                    continue;
                }
            }
            let timed_due = settings.timed_minutes > 0
                && store
                    .latest_for_reason(&folder, BackupReason::Timed)
                    .map(|manifest| {
                        now.saturating_sub(manifest.created_at_ms)
                            >= settings.timed_minutes as u64 * 60_000
                    })
                    .unwrap_or(true);
            let reason = if settings.backup_on_exit {
                BackupReason::Exit
            } else if timed_due {
                BackupReason::Timed
            } else {
                continue;
            };
            if let Err(err) = self.create_auto_backup(&store, version_id, &folder, &save_dir, &settings, reason)
            {
                warn!(version = %version_id, save = %folder, error = %err, "退出游戏后备份失败");
            }
        }
        // 会话标记留给下一次后台检查清：它确认过存档没变化再清，
        // 不会把刚开的新一局标记顺手删掉。
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "xcl-backups-{tag}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_save(root: &Path, folder: &str) -> PathBuf {
        let save = root.join("saves").join(folder);
        fs::create_dir_all(save.join("region")).unwrap();
        fs::create_dir_all(save.join("data")).unwrap();
        fs::write(save.join("region/r.0.0.mca"), b"region-bytes").unwrap();
        fs::write(save.join("region/r.0.1.mca"), b"region-bytes-2").unwrap();
        fs::write(save.join("level.dat"), b"level-bytes").unwrap();
        fs::write(save.join("data/raids.dat"), b"data-bytes").unwrap();
        fs::write(save.join("session.lock"), b"lock").unwrap();
        save
    }

    #[test]
    fn settings_default_and_clamp() {
        let settings = BackupSettings::default();
        assert!(settings.auto_enabled);
        assert!(!settings.backup_on_exit);
        assert_eq!(settings.keep_auto, 10);
        assert_eq!(settings.default_scope, BackupScope::Full);

        let clamped = BackupSettings {
            keep_auto: 999,
            timed_minutes: 999_999,
            ..BackupSettings::default()
        }
        .normalized();
        assert_eq!(clamped.keep_auto, 100);
        assert_eq!(clamped.timed_minutes, 7 * 24 * 60);
    }

    #[test]
    fn settings_round_trip_and_ignore_missing_fields() {
        let root = temp_dir("settings");
        let store = BackupStore::new(root.join("v1"));
        let mut settings = store.settings();
        assert!(settings.auto_enabled);
        settings.keep_auto = 3;
        settings.timed_minutes = 60;
        let saved = store.write_settings(settings).unwrap();
        assert_eq!(saved.keep_auto, 3);
        assert_eq!(store.settings().timed_minutes, 60);

        fs::write(store.settings_path(), "{\"keepAuto\":7}").unwrap();
        let partial = store.settings();
        assert_eq!(partial.keep_auto, 7);
        assert!(partial.auto_enabled);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn full_snapshot_skips_session_lock_and_restores() {
        let root = temp_dir("full");
        let save = make_save(&root, "world");
        let store = BackupStore::new(root.join("v1"));
        let manifest = store
            .create(
                &save,
                "world",
                "world",
                "v1",
                BackupScope::Full,
                BackupReason::Manual,
                "test",
                None,
                None,
            )
            .unwrap();
        assert!(manifest.files.iter().any(|file| file.path == "level.dat"));
        assert!(!manifest.files.iter().any(|file| file.path == "session.lock"));

        fs::write(save.join("region/r.0.0.mca"), b"changed").unwrap();
        fs::write(save.join("level.dat"), b"changed-level").unwrap();
        let result = store
            .restore(&save, "world", &manifest.id, &BackupSettings::default())
            .unwrap();
        assert_eq!(result.files_written, manifest.files.len());
        assert_eq!(fs::read(save.join("region/r.0.0.mca")).unwrap(), b"region-bytes");
        assert_eq!(fs::read(save.join("level.dat")).unwrap(), b"level-bytes");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn map_scope_only_includes_region_entities_poi() {
        let root = temp_dir("map");
        let save = make_save(&root, "world");
        fs::create_dir_all(save.join("entities")).unwrap();
        fs::write(save.join("entities/r.0.0.mca"), b"entities").unwrap();
        fs::create_dir_all(save.join("DIM-1/region")).unwrap();
        fs::write(save.join("DIM-1/region/r.0.0.mca"), b"nether").unwrap();
        let store = BackupStore::new(root.join("v1"));
        let manifest = store
            .create(
                &save,
                "world",
                "world",
                "v1",
                BackupScope::Map,
                BackupReason::Manual,
                "",
                None,
                None,
            )
            .unwrap();
        let paths: Vec<&str> = manifest.files.iter().map(|file| file.path.as_str()).collect();
        assert!(paths.contains(&"region/r.0.0.mca"));
        assert!(paths.contains(&"entities/r.0.0.mca"));
        assert!(paths.contains(&"DIM-1/region/r.0.0.mca"));
        assert!(!paths.contains(&"level.dat"));
        assert!(!paths.contains(&"data/raids.dat"));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn identical_files_are_stored_once() {
        let root = temp_dir("dedupe");
        let save = make_save(&root, "world");
        let store = BackupStore::new(root.join("v1"));
        for _ in 0..2 {
            store
                .create(
                    &save,
                    "world",
                    "world",
                    "v1",
                    BackupScope::Full,
                    BackupReason::Timed,
                    "",
                    None,
                    None,
                )
                .unwrap();
        }
        let blobs = fs::read_dir(store.blobs_dir()).unwrap().count();
        // level.dat / 两个 region / data 共 4 种内容，session.lock 不备份
        assert_eq!(blobs, 4);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn prune_keeps_latest_auto_and_all_manual() {
        let root = temp_dir("prune");
        let save = make_save(&root, "world");
        let store = BackupStore::new(root.join("v1"));
        for _ in 0..4 {
            store
                .create(
                    &save,
                    "world",
                    "world",
                    "v1",
                    BackupScope::Full,
                    BackupReason::Timed,
                    "",
                    None,
                    Some(2),
                )
                .unwrap();
        }
        store
            .create(
                &save,
                "world",
                "world",
                "v1",
                BackupScope::Full,
                BackupReason::Manual,
                "manual",
                None,
                None,
            )
            .unwrap();
        let views = store.list(Some(&save));
        let autos = views
            .iter()
            .filter(|view| view.reason != BackupReason::Manual)
            .count();
        let manuals = views
            .iter()
            .filter(|view| view.reason == BackupReason::Manual)
            .count();
        assert_eq!(autos, 2);
        assert_eq!(manuals, 1);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn delete_removes_snapshot_and_gc_blobs() {
        let root = temp_dir("delete");
        let save = make_save(&root, "world");
        let store = BackupStore::new(root.join("v1"));
        let manifest = store
            .create(
                &save,
                "world",
                "world",
                "v1",
                BackupScope::Full,
                BackupReason::Manual,
                "",
                None,
                None,
            )
            .unwrap();
        store.delete("world", &manifest.id).unwrap();
        assert!(store.list(Some(&save)).is_empty());
        let blobs = fs::read_dir(store.blobs_dir()).map(|items| items.count()).unwrap_or(0);
        assert_eq!(blobs, 0);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn rejects_path_traversal_and_bad_ids() {
        let root = temp_dir("safe");
        assert!(validate_component("../x").is_err());
        assert!(validate_component("a/b").is_err());
        assert!(validate_backup_id("..").is_err());
        assert!(validate_backup_id("ok-1_2").is_ok());
        assert!(resolve_rel(&root, "../escape").is_err());
        assert!(resolve_rel(&root, "region/r.0.0.mca").is_ok());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn session_marker_roundtrip() {
        let root = temp_dir("session");
        let store = BackupStore::new(root.join("v1"));
        assert!(!store.session_pending());
        store.mark_session().unwrap();
        assert!(store.session_pending());
        store.clear_session();
        assert!(!store.session_pending());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn progress_reaches_total() {
        let root = temp_dir("progress");
        let save = make_save(&root, "world");
        let store = BackupStore::new(root.join("v1"));
        let events = Arc::new(Mutex::new(Vec::<BackupProgress>::new()));
        let sink: BackupProgressSink = {
            let events = Arc::clone(&events);
            Arc::new(move |progress| events.lock().unwrap().push(progress))
        };
        let ctx = BackupProgressCtx {
            job_id: "job-1".to_string(),
            sink,
        };
        store
            .create_with_progress(
                &save,
                "world",
                "world",
                "v1",
                BackupScope::Full,
                BackupReason::Manual,
                "",
                None,
                None,
                &ctx,
            )
            .unwrap();
        let events = events.lock().unwrap();
        assert!(!events.is_empty());
        assert!(events.iter().all(|event| event.job_id == "job-1"));
        let last = events.last().unwrap();
        assert!(last.total_bytes > 0);
        assert_eq!(last.done_bytes, last.total_bytes);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn missing_manifest_and_blob_are_reported() {
        let root = temp_dir("missing");
        let save = make_save(&root, "world");
        let store = BackupStore::new(root.join("v1"));
        let manifest = store
            .create(
                &save,
                "world",
                "world",
                "v1",
                BackupScope::Full,
                BackupReason::Manual,
                "",
                None,
                None,
            )
            .unwrap();
        let blob = store.blobs_dir().join(format!("{}.gz", manifest.files[0].sha1));
        let raw = store.blobs_dir().join(format!("{}.raw", manifest.files[0].sha1));
        let _ = fs::remove_file(blob);
        let _ = fs::remove_file(raw);
        assert!(store
            .restore(&save, "world", &manifest.id, &BackupSettings::default())
            .is_err());
        let _ = fs::remove_dir_all(root);
    }
}