# railway-vless-node

VLESS over WebSocket 节点，部署到 Railway。**零依赖**：只用 Node 内置 `http` / `net` / `crypto`，不需要 `npm install`，不需要 Dockerfile（Railway 的 Railpack 会自动识别 `package.json` 并用 `npm start` 启动）。

## 文件

| 文件 | 说明 |
| --- | --- |
| `server.js` | 全部逻辑：`GET /` 返回 `ok`；`/ws` 做 VLESS over WebSocket（自研最小 WebSocket 实现 + VLESS 头解析 + TCP 转发，仅支持 TCP CONNECT）；`GET /sub` 返回 base64 编码的两行 `vless://` 订阅 |
| `package.json` | `start` 脚本 `node server.js`，无依赖 |
| `POLICY.md` | Railway 试用政策调研（来源 + 日期 + 不确定项） |

## 环境变量

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `PORT` | 否 | 监听端口，Railway 自动注入；本地默认 `8080` |
| `UUID` | 强烈建议 | VLESS 用户 UUID。默认 `bec46da7-d08a-4f6c-94db-646188091954`（随机生成，仅作占位）。**部署后必须改成自己的，否则人人都能用你的节点** |
| `HOST_US` | 部署后 | 美国加利福尼亚机房的公开域名，如 `xxx.up.railway.app`。默认占位域名，部署后替换 |
| `HOST_SG` | 部署后 | 新加坡机房的公开域名。默认占位域名，部署后替换 |
| `HOST` + `REGION` | 可选 | 若设置 `HOST` 为当前服务的域名并配 `REGION=us` 或 `REGION=sg`，`/sub` 里对应机房的链接自动用当前域名 |

## 部署步骤（待用户在 Railway 上操作，本仓库不含任何账号操作）

1. GitHub 新建公开仓库，把本目录三个文件推上去。
2. Railway 注册账号（GitHub 登录，不绑卡），新建 Project → Deploy from GitHub repo，选该仓库。
3. 同一个仓库再部署第二个服务：Service → Settings → Region 分别选 **US West（加利福尼亚）**和 **Southeast Asia（新加坡）**；每个服务 Generate Domain（`*.up.railway.app`）。
4. 每个服务设置环境变量：`UUID`（两个服务用同一个）、`HOST_US` / `HOST_SG`（填两个服务的真实域名）。提交后 Railway 自动重新部署。
5. 验收：访问 `https://<域名>/` 应返回 `ok`；`curl https://<域名>/sub | base64 -d` 应为两行 `vless://` 链接；客户端导入后测出口 IP 与城市。

## 订阅格式

`GET /sub` 返回标准 base64（非 base64url、无换行分段），解码后是两行：

```
vless://<UUID>@<美国域名>:443?encryption=none&security=tls&sni=<美国域名>&type=ws&host=<美国域名>&path=%2Fws#美国加利福尼亚机房
vless://<UUID>@<新加坡域名>:443?encryption=none&security=tls&sni=<新加坡域名>&type=ws&host=<新加坡域名>&path=%2Fws#新加坡机房
```

## 本地验证（2026-12-14 已跑通）

```bash
PORT=8080 UUID=11111111-2222-4333-8444-555555555555 node server.js
curl http://127.0.0.1:8080/        # -> ok
curl http://127.0.0.1:8080/sub | base64 -d   # -> 两行 vless:// 链接
```

另用原始 TCP 客户端做过端到端测试：WebSocket 握手 + VLESS 头解析 + TCP 转发到本地回显服务器，收发正常（见 `POLICY.md` 末尾或验证日志）。

## 已知限制

- 仅支持 VLESS TCP（command=1），不支持 UDP、MUX。
- WebSocket 实现是最小版：支持分片重组、Ping/Pong、Close；不支持 `permessage-deflate` 等扩展（客户端默认不启用即可）。
- Free 计划服务 5–10 分钟无出站流量会休眠；Trial 期间不休眠（见 `POLICY.md`）。
