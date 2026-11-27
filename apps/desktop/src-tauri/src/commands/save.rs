//! 存档、地图编辑、蓝图、备份与内容管理命令。

use super::*;

/// 当前版本的存档列表。只读扫描 `saves/`，并读每个世界的 `level.dat`。
#[tauri::command]
pub async fn save_list(
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<SaveListView, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || state.list_saves(&version_id))
        .await
        .map_err(|err| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "扫描存档失败",
                err.to_string(),
            )
        })?
}

/// 列出这个版本的全部存档备份（所有世界）。
#[tauri::command]
pub async fn save_backup_list(
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<Vec<BackupView>, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || state.list_save_backups(&version_id))
        .await
        .map_err(|err| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "读取备份列表失败",
                err.to_string(),
            )
        })?
}

/// 手动创建一份备份。
#[tauri::command]
pub async fn save_backup_create(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
    scope: BackupScope,
    note: String,
    job_id: String,
) -> Result<BackupResult, AppError> {
    let state = Arc::clone(state.inner());
    let sink: BackupProgressSink = Arc::new(move |progress| {
        let _ = app.emit(BACKUP_EVENT, &progress);
    });
    let progress = BackupProgressCtx { job_id, sink };
    tauri::async_runtime::spawn_blocking(move || {
        state.create_save_backup(
            &version_id,
            &folder_name,
            scope,
            &note,
            Some(progress),
        )
    })
    .await
    .map_err(|err| {
        AppError::new(
            xcl_core::ErrorCode::Unknown,
            "创建备份失败",
            err.to_string(),
        )
    })?
}

/// 恢复一份备份。恢复前会按设置再备份当前状态。
#[tauri::command]
pub async fn save_backup_restore(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
    backup_id: String,
) -> Result<RestoreResult, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state.restore_save_backup(&version_id, &folder_name, &backup_id)
    })
    .await
    .map_err(|err| {
        AppError::new(
            xcl_core::ErrorCode::Unknown,
            "恢复备份失败",
            err.to_string(),
        )
    })?
}

#[tauri::command]
pub async fn save_backup_delete(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
    backup_id: String,
) -> Result<(), AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state.delete_save_backup(&version_id, &folder_name, &backup_id)
    })
    .await
    .map_err(|err| {
        AppError::new(
            xcl_core::ErrorCode::Unknown,
            "删除备份失败",
            err.to_string(),
        )
    })?
}

#[tauri::command]
pub async fn save_backup_settings_get(
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<BackupSettings, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || state.backup_settings(&version_id))
        .await
        .map_err(|err| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "读取备份设置失败",
                err.to_string(),
            )
        })?
}

#[tauri::command]
pub async fn save_backup_settings_set(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    settings: BackupSettings,
) -> Result<BackupSettings, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state.save_backup_settings(&version_id, settings)
    })
    .await
    .map_err(|err| {
        AppError::new(
            xcl_core::ErrorCode::Unknown,
            "保存备份设置失败",
            err.to_string(),
        )
    })?
}

#[tauri::command]
pub async fn save_backup_clear(
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<(), AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || state.clear_save_backups(&version_id))
        .await
        .map_err(|err| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "清空备份失败",
                err.to_string(),
            )
        })?
}

#[tauri::command]
pub async fn save_backup_prune(
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<(), AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || state.prune_save_backups(&version_id))
        .await
        .map_err(|err| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "清理自动备份失败",
                err.to_string(),
            )
        })?
}

#[tauri::command]
pub fn save_backup_open_dir(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: Option<String>,
) -> Result<(), AppError> {
    state.open_save_backup_dir(&version_id, folder_name.as_deref())
}

/// 渲染存档地图的一张瓦片（128×128），返回 PNG 的 data URL。
/// 前端用 `L.TileLayer` 的子类逐张要，Leaflet 负责拼贴、淡入、缩放过渡。
#[tauri::command]
pub async fn save_map_tile(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
    dimension: String,
    zoom: u32,
    tile_x: i32,
    tile_z: i32,
) -> Result<xcl_service::map::MapTile, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state.render_save_tile(&version_id, &folder_name, &dimension, zoom, tile_x, tile_z)
    })
    .await
    .map_err(|err| {
        AppError::new(
            xcl_core::ErrorCode::Unknown,
            "渲染地图失败",
            err.to_string(),
        )
    })?
}

/// 一个存档里有哪些维度可看（主世界 / 下界 / 末地）。
#[tauri::command]
pub fn save_map_dimensions(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
) -> Result<Vec<xcl_service::map::MapDimension>, AppError> {
    state.available_dimensions(&version_id, &folder_name)
}

/// 一个存档某个维度、指定方块范围内的实体（只生物 + 玩家）。
#[tauri::command]
pub async fn save_map_entities(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
    dimension: String,
    min_x: f64,
    min_z: f64,
    max_x: f64,
    max_z: f64,
) -> Result<Vec<xcl_service::entities::MapEntity>, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state.map_entities(&version_id, &folder_name, &dimension, min_x, min_z, max_x, max_z)
    })
    .await
    .map_err(|err| {
        AppError::new(
            xcl_core::ErrorCode::Unknown,
            "读取实体失败",
            err.to_string(),
        )
    })?
}

/// 单人存档的玩家当前位置（打开地图时标「你在这」）。
#[tauri::command]
pub fn save_map_player_pos(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
) -> Result<Option<(f64, f64)>, AppError> {
    state.map_player_pos(&version_id, &folder_name)
}

/// 解析一个 `.litematic` 蓝图文件，返回方块列表供地图预览。
#[tauri::command]
pub async fn blueprint_load(
    state: State<'_, Arc<AppState>>,
    path: String,
) -> Result<xcl_service::blueprint::Blueprint, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || state.load_blueprint(&path))
        .await
        .map_err(|err| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "解析蓝图失败",
                err.to_string(),
            )
        })?
}

/// 弹系统文件选择器选 `.litematic` 蓝图，选完直接解析。取消返回 `None`。
#[tauri::command]
pub async fn blueprint_pick(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<Option<xcl_service::blueprint::Blueprint>, AppError> {
    use tauri_plugin_dialog::DialogExt;

    let dialog = app.dialog().file().add_filter("蓝图", &["litematic"]);
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_file())
        .await
        .map_err(|err| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "打开文件选择器失败",
                err.to_string(),
            )
        })?;
    let Some(path) = picked else {
        return Ok(None);
    };

    let state = Arc::clone(state.inner());
    let source = path.to_string();
    tauri::async_runtime::spawn_blocking(move || state.load_blueprint(&source))
        .await
        .map_err(|err| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "解析蓝图失败",
                err.to_string(),
            )
        })?
        .map(Some)
}

/// 把蓝图方块写回存档（粘贴到指定锚点）。写前备份、游戏运行中拒绝、只写已有 chunk。
#[tauri::command]
pub async fn blueprint_paste(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
    dimension: String,
    anchor_x: i32,
    anchor_y: Option<i32>,
    anchor_z: i32,
    blocks: Vec<xcl_service::blueprint::BlueprintBlock>,
) -> Result<xcl_service::paste::PasteStats, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state.paste_blocks(
            &version_id,
            &folder_name,
            &dimension,
            anchor_x,
            anchor_y,
            anchor_z,
            &blocks,
        )
    })
    .await
    .map_err(|err| {
        AppError::new(
            xcl_core::ErrorCode::Unknown,
            "写回存档失败",
            err.to_string(),
        )
    })?
}

/// 读某个 chunk 的 16×16 高度表（每列最高非空气方块 Y），供地图悬停显示。
#[tauri::command]
pub async fn save_map_heights(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
    dimension: String,
    chunk_x: i32,
    chunk_z: i32,
) -> Result<Vec<Option<i32>>, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state.map_heights(&version_id, &folder_name, &dimension, chunk_x, chunk_z)
    })
    .await
    .map_err(|err| {
        AppError::new(xcl_core::ErrorCode::Unknown, "读取高度失败", err.to_string())
    })?
}

/// 读若干个 chunk 的地表壳方块，供编辑地图右侧的 3D 预览。
#[tauri::command]
pub async fn save_map_terrain(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
    dimension: String,
    chunks: Vec<(i32, i32)>,
    depth: u8,
) -> Result<Vec<xcl_service::terrain::TerrainChunk>, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state.read_terrain(&version_id, &folder_name, &dimension, &chunks, depth)
    })
    .await
    .map_err(|err| {
        AppError::new(xcl_core::ErrorCode::Unknown, "读取地形失败", err.to_string())
    })?
}

/// 当前版本的全部方块清单（名字 + 中文名），给编辑面板的「添加方块」用。
///
/// 来源是本地中文本地化表，不扫存档（扫 region 会卡到没法用）。
#[tauri::command]
pub async fn save_block_catalog(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<xcl_service::block_textures::BlockEntry>, AppError> {
    let state = Arc::clone(state.inner());
    let list = tauri::async_runtime::spawn_blocking(move || state.block_catalog())
        .await
        .map_err(|err| {
            AppError::new(xcl_core::ErrorCode::Unknown, "读取方块清单失败", err.to_string())
        })?;
    Ok(list)
}

/// 按世界坐标矩形范围批量填充 / 铲除方块（`block` 传 `minecraft:air` 就是铲除）。
#[tauri::command]
pub async fn save_edit_fill(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
    dimension: String,
    min: [i32; 3],
    max: [i32; 3],
    block: String,
) -> Result<xcl_service::edit::FillStats, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state.fill_region(&version_id, &folder_name, &dimension, min, max, &block)
    })
    .await
    .map_err(|err| {
        AppError::new(xcl_core::ErrorCode::Unknown, "批量编辑失败", err.to_string())
    })?
}

/// 批量取方块贴图 + 中文名（从本地客户端 jar 读，不联网）。
#[tauri::command]
pub async fn save_block_textures(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    names: Vec<String>,
) -> Result<Vec<xcl_service::block_textures::BlockTexture>, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || state.block_textures(&version_id, &names))
        .await
        .map_err(|err| {
            AppError::new(xcl_core::ErrorCode::Unknown, "读取方块贴图失败", err.to_string())
        })?
}

/// 用系统文件管理器打开某个存档目录。
#[tauri::command]
pub fn save_open_folder(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
) -> Result<(), AppError> {
    state.open_save_folder(&version_id, &folder_name)
}

/// 删除一个存档：移到版本目录的 `XCL/trash/saves/`，可恢复。
#[tauri::command]
pub async fn save_delete(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
) -> Result<SaveListView, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || state.delete_save(&version_id, &folder_name))
        .await
        .map_err(|err| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "删除存档失败",
                err.to_string(),
            )
        })?
}

/// 当前版本的本地内容列表（Mod / 资源包 / 光影 / 材质包）。只读扫描，不联网。
#[tauri::command]
pub async fn content_list(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    kind: ContentKind,
) -> Result<ContentListView, AppError> {
    let label = kind.label();
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || state.list_contents(&version_id, kind))
        .await
        .map_err(|err| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                format!("扫描{label}失败"),
                err.to_string(),
            )
        })?
}

/// 启用 / 禁用：只改文件名后缀，不动内容。
#[tauri::command]
pub async fn content_toggle(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    kind: ContentKind,
    file_name: String,
) -> Result<ContentToggleView, AppError> {
    let label = kind.label();
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state.toggle_content(&version_id, kind, &file_name)
    })
    .await
    .map_err(|err| {
        AppError::new(
            xcl_core::ErrorCode::Unknown,
            format!("切换{label}状态失败"),
            err.to_string(),
        )
    })?
}

/// 删除：移到版本目录的 `XCL/trash/<类型>/`，可恢复。
#[tauri::command]
pub async fn content_delete(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    kind: ContentKind,
    file_name: String,
) -> Result<ContentListView, AppError> {
    let label = kind.label();
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state.delete_content(&version_id, kind, &file_name)
    })
    .await
    .map_err(|err| {
        AppError::new(
            xcl_core::ErrorCode::Unknown,
            format!("删除{label}失败"),
            err.to_string(),
        )
    })?
}

/// 从本地文件安装一条内容。取消返回 `None`。
#[tauri::command]
pub async fn content_install_local(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    version_id: String,
    kind: ContentKind,
) -> Result<Option<ContentListView>, AppError> {
    use tauri_plugin_dialog::DialogExt;

    let label = kind.label();
    let dialog = app
        .dialog()
        .file()
        .add_filter(label, kind.extensions());
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_file())
        .await
        .map_err(|err| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "打开文件选择器失败",
                err.to_string(),
            )
        })?;
    let Some(path) = picked else {
        return Ok(None);
    };

    let state = Arc::clone(state.inner());
    let source = std::path::PathBuf::from(path.to_string());
    tauri::async_runtime::spawn_blocking(move || {
        state.install_content_file(&version_id, kind, &source)
    })
    .await
    .map_err(|err| {
        AppError::new(
            xcl_core::ErrorCode::Unknown,
            format!("安装{label}失败"),
            err.to_string(),
        )
    })?
    .map(Some)
}
