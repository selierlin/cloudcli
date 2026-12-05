# 加密与主密钥

本文说明 CloudCLI 数据库里哪些字段是加密存储的、主密钥怎么生成、升级时按什么顺序操作，以及密钥丢失后的恢复路径。

## 哪些数据是加密的

使用 AES-256-GCM 加密，密文带 `enc:v1:` 版本前缀，每条密文使用独立随机 IV。

| 表 | 字段 | 内容 |
|---|---|---|
| `app_config` | `value` | JWT 签名密钥、应用配置 |
| `user_credentials` | `credential_value` | GitLab/GitHub 等访问令牌 |
| `api_keys` | `api_key` | API key（密文；校验走 `api_key_hash`） |
| `vapid_keys` | `private_key` | Web Push VAPID 私钥 |
| `shared_transcripts` | `token` | 分享链接令牌（查询走 `token_hash`） |
| `mcp_servers` | `server_config` | MCP 服务器配置（可能含密钥） |
| `push_subscriptions` | `keys_p256dh`、`keys_auth` | 推送订阅密钥 |
| `notification_channel_endpoints` | `endpoint_id`、`metadata_json` | Bark 设备 key、Webhook URL 与签名 secret |

需要按值查找的字段（API key、分享令牌、通知端点）另存一列 SHA-256 哈希用于查询，哈希列不参与加密。

密码使用 bcrypt 哈希，不属于本机制。

## 主密钥从哪来

进程启动时按以下顺序读取 32 字节（64 位十六进制）主密钥：

1. 环境变量 `CLOUDCLI_MASTER_KEY`
2. 文件 `CLOUDCLI_MASTER_KEY_FILE`（若设置）
3. 默认文件 `~/.cloudcli/master.key`

读不到密钥、或密钥格式不是 64 位十六进制，启动会**直接失败**，不会以明文或空密钥继续运行。

## 升级步骤（自托管）

> 从明文存储升级到加密存储只需做一次。全新安装也建议先建密钥，避免首次写入后无法迁移。

```bash title=升级步骤
# 1. 停服务
# 2. 备份数据库（加密迁移会原地改写凭据列）
npm run backup:db

# 3. 生成主密钥（已存在时拒绝覆盖）
npm run init:master-key

# 4. 启动服务，迁移自动执行
npm start
```

迁移在单个 SQLite 事务内完成：失败会整体回滚并中止启动，不会留下半加密的数据库。成功后再启动不会重复加密（密文前缀会被跳过）。

确认生效：

```bash title=确认加密生效
sqlite3 ~/.cloudcli/auth.db \
  "SELECT substr(credential_value,1,10) FROM user_credentials LIMIT 5;"
```

输出应以 `enc:v1:` 开头。

## 容器 / 多实例

容器内没有持久化的 home 目录时，用环境变量注入同一个密钥：

```bash title=容器注入主密钥
CLOUDCLI_MASTER_KEY=$(cat /run/secrets/cloudcli_master_key)
```

**同一份数据库的所有实例必须使用同一把密钥。** 更换密钥后旧密文无法解密，表现为登录或读取凭据时报错。

## 备份与恢复

- 备份文件默认在 `~/.cloudcli/backups/auth-<UTC 时间>.db`
- 备份**不包含**主密钥文件，两者要分开保存
- 恢复：停服务 → 把备份覆盖回 `DATABASE_PATH` → 确保对应主密钥可用 → 启动

## 密钥丢失

主密钥丢失后，加密字段无法恢复。只能：

1. 停止服务
2. 从加密迁移前的备份恢复数据库，或用 `--force` 重新生成密钥
3. 重新录入所有 provider 凭据、API key、Webhook secret 与推送订阅

因此**备份数据库和备份主密钥是两件必须同时做的事**。
