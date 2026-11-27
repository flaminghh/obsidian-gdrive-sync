# Obsidian Google Drive 双向与按需同步 (`drive-on-click`)

适用于 **Windows / macOS / Android / iPadOS** 的跨平台 Obsidian Google Drive 同步插件，零外部依赖、单文件运行，专为大附件知识库（数千篇笔记 + GB 级图片/PDF）设计。

## 核心特性

- **三端一键浏览器登录 Google 账号**：通过 `obsidian://drive-on-click` 协议 + GitHub Pages 静态回调页（`docs/oauth-callback.html`）+ PKCE 完成授权，Windows、Android、iPad 体验一致；同时保留电脑端桌面 OAuth 与跨设备凭证导入/导出。
- **Google Drive Changes API 秒级增量同步**：首次对齐后记录 `startPageToken`，日常同步仅拉取云端真实变更 + 本地 `mtime/size` 快速比对，千级文件库日常同步 1–2 秒完成。
- **手机 / iPad 轻量按需模式**：自动双向同步所有 `.md` / `.canvas` / `.base` 笔记（本地新建/修改照常上传），图片与 PDF 在侧边栏按需点开下载，不撑爆手机/iPad 空间。
- **长期安全保留策略**：
  - 默认**绝不自动删除**本地或云端文件；
  - 云端较新版本覆盖本地 `.md` 前，自动将本地旧版备份至 `<本地目录>/_history/`；
  - 两端同时修改时保留双版本（额外保存 `[Drive 冲突 xxxxxxxx]` 副本），触屏一键对比合并。

---

## 一、部署 GitHub 仓库与 Pages（只需配置一次）

1. 在 GitHub 上创建公开仓库 `https://github.com/flaminghh/obsidian-gdrive-sync`（**仓库内不含任何密钥**，`.gitignore` 已屏蔽 `data.json` 与所有密钥文件）。
2. 将本目录推送到 `main` 分支，并创建一个 Release（Tag 填 `3.0.0`），把根目录的 `main.js`、`manifest.json`、`styles.css` 三个文件作为 Release 附件上传（供 BRAT 自动下载）。
3. 打开仓库 **Settings → Pages**：
   - **Source**：`Deploy from a branch`
   - **Branch**：`main`，目录选 **`/docs`**，点击 Save。
   - 等待约 1 分钟，确认可访问：`https://flaminghh.github.io/obsidian-gdrive-sync/oauth-callback.html`。

---

## 二、配置 Google Cloud OAuth（只需配置一次）

1. 打开 [Google Cloud Console → APIs & Services → Credentials](https://console.cloud.google.com/apis/credentials)。
2. 启用 **Google Drive API**。
3. 在 **OAuth consent screen（OAuth 同意屏幕）** 中建议点击 **Publish App** 切到生产状态（个人自用无需提交审核，授权时点「继续」即可避免 Testing 模式每 7 天令牌过期）。
4. 创建一个 **Web application（Web 应用）** 类型的 OAuth 2.0 Client ID：
   - 在 **Authorized redirect URIs** 中添加：
     ```
     https://flaminghh.github.io/obsidian-gdrive-sync/oauth-callback.html
     ```
   - 保存后记录下你的 **Client ID** 和 **Client Secret**。

---

## 三、Android / iPad 免拷贝一键安装（通过 BRAT）

1. 在 Android 手机或 iPad 上打开 Obsidian，新建一个**本地仓库**（iPad 请选「我的 iPad」，不要放进 iCloud 避免双重同步冲突）。
2. 在 Obsidian **设置 → 社区插件** 中搜索并安装官方插件 **BRAT**（*Beta Reviewers Auto-update Tester*）。
3. 打开 BRAT 设置 → 点击 **Add Beta plugin** → 输入：
   ```
   flaminghh/obsidian-gdrive-sync
   ```
4. 启用 **Google Drive 双向与按需同步** 插件。
5. 打开插件设置页 → 填入你的 Google OAuth **Client ID** 与 **Client Secret**（回调地址已默认预填好）→ 点击 **「一键登录 Google 账号」**，系统浏览器授权后会自动跳回 Obsidian 完成登录！
   - *(或者也可以在电脑端点击「导出手机凭证」，在手机/iPad 点「粘贴同步凭证连接」，连 Client ID/Secret 都不用手填。)*
6. 在右侧 Google Drive 面板进入你在云端建好的目标目录（如 `Obsidian-Garten`）→ 点击 **「设为同步目录」** → 点击 **「双向全量同步」** 即可开始三端互通。
