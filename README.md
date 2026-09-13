# RizPlayer

MediaWiki 扩展：播放 Rizline 谱面
## 目录结构

```
RizPlayer/
├── extension.json          扩展注册清单
├── src/Hooks.php           <rizplayer> 标签解析与 HTML 输出
├── i18n/                   文案（en、zh-hans）
├── data/track_mapping.json 曲名映射缓存（145 条）
├── resources/
│   ├── js/                 player.js（播放核心）、exporter.js（导出）、sfx.js（打击音，base64 内联）
│   ├── css/style.css       样式 + @font-face
│   ├── fonts/rizline.ttf   8.3MB
│   ├── textures/           渲染贴图 5.9MB
│   ├── audio/              导出混音用的 hit/drag
│   └── test/               测试谱面与音频（LAIGN）
├── test/                   本地测试，线上部署不需要
│   ├── test.bat            启动器（双击即可）
│   ├── serve.js            静态服务器（零依赖）
│   └── test.html           测试页 / 导出复现页
└── static/                 可选：放本地 mp4-muxer（见「视频导出」）
```

## 本地测试

双击 `test/test.bat`。它会拉起静态服务器并打开浏览器。

```
test.bat [端口] [--no-open]     默认 8765
```

服务根目录是**仓库根**（不是 `test/`），入口 `/test/test.html`，`Ctrl+C` 停止。

`test.bat` 按顺序找运行时，用第一个找到的：

| | 运行时 | 命令 | 备注 |
|---|---|---|---|
| 1 | Node | `node test/serve.js` | 推荐：发 `no-store` + 支持 Range |
| 2 | PHP | `php -S 127.0.0.1:PORT -t .` | 不发 `no-store`，改完代码要 `Ctrl+F5` |
| 3 | Python | `py -3 -m http.server` | 同上 |

都没有时会提示安装。也可在仓库根手动启动，命令同上。

> 为什么不用 `python -m http.server`：它不发 `Cache-Control`，浏览器对 JS/CSS 会套用启发式缓存，改完代码按 F5 还是旧文件。`serve.js` 统一发 `no-store`，且支持 Range —— 播放器降级到 HTML5 Audio 时靠 Range 才能拖进度条。
## MediaWiki 安装

整个目录放进 `extensions/RizPlayer/`，然后 `LocalSettings.php`：

```php
wfLoadExtension( 'RizPlayer' );
```

类型 `parserhook`，注册 `<rizplayer>` 标签与资源模块 `ext.rizplayer.core`。

### 曲名映射

`data/track_mapping.json` 是服务器侧映射表：

```json
{ "Pastel Lines": { "id": "PastelLines.RekuMochizuki.0", "image": "…png", "music": "…acb" } }
```

`Hooks.php` 依次尝试：数据库里的 `Track_mapping.json` 页面 → HTTP 请求（可能被 CDN/WAF 拦）→ 结果写入 `data/track_mapping.json`。本地缓存 24 小时。
## 许可

MIT
