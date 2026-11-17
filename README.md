# cortico-world-xiangqi-web

Coopanion / Cortico 扩展。在 [chess.z3web.cn](https://chess.z3web.cn/game/single/) 上和电脑下中国象棋。棋步在网页里算，不把棋盘送进聊天。

需要本机已安装的 Edge 或 Chrome。扩展自己开一个专用窗口，不动你日常用的浏览器。

## 安装

市场里搜「中国象棋」，或：

```bash
pnpm add cortico-world-xiangqi-web
```

装完把 `config.json` 的 `worlds.xiangqi-web.enabled` 改成 `true`，重启 Coopanion。

## 用法

对她说「陪我下一盘棋」或「开个象棋房间」。开局后棋由扩展自己走，她只负责在关键处看棋面和复盘。

| 工具 | 作用 |
| --- | --- |
| `xiangqi_start` | 开新局 / 创建房间 |
| `xiangqi_look` | 看当前棋面和轮到谁 |
| `xiangqi_move` | 程序没在下时手动接手走一步 |
| `xiangqi_review` | 复盘记下的棋谱，也能按时间或着法找旧对局 |

## 配置

| 键 | 说明 |
| --- | --- |
| `worlds.xiangqi-web.enabled` | 是否启用 |
| `worlds.xiangqi-web.level` | 网站上的难度，默认「中级」 |
| `worlds.xiangqi-web.ownerQq` | 可选。对手发来消息时用来停手的会话标识，空着就只认桌宠上的话 |
| `worlds.xiangqi-web.lessonsFile` | 记下的教训。空着就放在数据目录的 `xiangqi-lessons.txt` |
| `worlds.xiangqi-web.browserPath` | 浏览器路径。空着就在常见安装位置找 |

## 许可

MIT。
