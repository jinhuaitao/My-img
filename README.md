<div align="center">

# 图床 Worker

**Cloudflare Workers + R2 的零构建图床控制台**

[![Version](https://img.shields.io/badge/version-10.0.0-4f46e5?style=flat-square)](docs/v10.0-改造说明.md)
[![Workers](https://img.shields.io/badge/Cloudflare-Workers-f38020?style=flat-square&logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![R2](https://img.shields.io/badge/Storage-R2-0ea5e9?style=flat-square)](https://developers.cloudflare.com/r2/)
[![Zero Build](https://img.shields.io/badge/build-none-10b981?style=flat-square)](#)

自动创建并绑定 R2 · 应用内配置 Turnstile · 深浅色主题 · 移动端适配

</div>

---

## 亮点

- **部署零配置**：绑定不写 `bucket_name`，首次部署自动建桶并绑定 `env.BUCKET`
- **零构建**：单文件后端 + 单文件前端，改完即部署
- **完整图床体验**：拖拽 / 粘贴上传、批量管理、重命名、下载、6 种链接格式
- **安全默认**：会话 token、加盐口令、登录限流、文件头校验、SVG 沙箱、CSP、Turnstile
- **不怕配错**：Turnstile 密钥配错或 Cloudflare 故障时自动放行并告警，不会把管理员锁在门外

## 功能

| 模块 | 能力 |
| --- | --- |
| 上传 | 点击 / 拖拽 / 粘贴 · 3 路并发 · 失败重试 · 可取消 · 总进度条 · 单张 20 MB |
| 图库 | 网格 / 列表双视图 · 搜索 · 6 种排序 · 游标分页 · 触屏常驻操作 |
| 批量 | 全选 / 反选 / 批量复制直链 / 批量删除 |
| 详情 | 缩放 · 旋转 · 方向键翻页 · 格式与像素尺寸 · 6 种链接 · 下载 · 重命名 |
| 仪表盘 | 图片数 · 占用空间 · 24 小时新增 · 存储用量 · 格式分布 |
| 体验 | 深浅色主题 · 快捷键（按 `?`）· 复制反馈 · 图片加载兜底 · 移动端适配 |

## 项目结构

```text
cf-image-hosting/
├─ workers.js              路由 · API · 鉴权 · 安全 · 人机验证
├─ ui.js                   整页 HTML：设计系统 · 图标精灵 · Vue 应用
├─ wrangler.jsonc          部署配置（R2 绑定故意不写 bucket_name）
├─ package.json / .gitignore
└─ docs/
   └─ v10.0-改造说明.md     问题诊断 · 改动清单 · 验证记录
```

## 快速部署

### 1. 先开通 R2

> 新账号第一次使用 R2 必须先手动开通：控制台 → **R2** → 同意条款（需绑定支付方式，有免费额度）。
> 没开通就自动建桶，构建会失败——这是「一键部署」最常见的翻车点。

### 2. 连接 GitHub 自动部署（推荐）

把仓库推上 GitHub，然后 **Workers & Pages → Create → Workers → Connect to Git**：

| 配置项 | 填写 |
| --- | --- |
| Project name | `cf-image-hosting`（**必须与 `wrangler.jsonc` 的 `name` 一致**） |
| Build command | `npm install` |
| Deploy command | `npx wrangler deploy`（默认值，保持不动） |

> **API token 不用自己建**：Workers Builds 默认生成的 token 已包含 `Workers R2 Storage (edit)`，足以创建桶。

构建完成后访问 `https://cf-image-hosting.<你的子域>.workers.dev`，首次进入设置管理员账号密码即可使用。

<details>
<summary>首次构建发生了什么？</summary>

```text
push 到 main
  └─ Workers Builds 触发
       ├─ npm install
       └─ npx wrangler deploy
            ├─ 读取 wrangler.jsonc
            ├─ 发现 BUCKET 绑定没有 bucket_name
            ├─ 自动创建 R2 bucket（以 Worker 名为前缀）
            ├─ 建立绑定 env.BUCKET
            └─ 上传 Worker → 上线
```

构建成功后，**Worker → Settings → Bindings** 应出现 `BUCKET → R2 bucket`，**R2 → Overview** 可看到自动创建的桶。

</details>

### 3. 本地开发（可选）

```bash
npm install
npx wrangler login
npx wrangler dev      # 本地持久化 R2，不消耗线上资源
npx wrangler deploy   # 部署到线上
```

## ⚠️ 两个必知的坑

| 坑 | 说明 | 规避 |
| --- | --- | --- |
| Dashboard 不写回资源 ID | GitHub 部署创建的桶不会写回 `wrangler.jsonc`。之后改用本地 `wrangler deploy` 会**再建一套新桶**，旧图看似「消失」 | 切到 CLI 前，把控制台里的桶名写进 `bucket_name` |
| 未开通 R2 | 自动建桶失败，报错较晦涩 | 先完成「快速部署」第 1 步 |

```jsonc
// 切到本地 CLI 前改成手动绑定
"r2_buckets": [
  { "binding": "BUCKET", "bucket_name": "<控制台里看到的桶名>" }
]
```

## 人机验证（Turnstile）

密钥直接填在应用内 **系统设置 → 人机验证**，保存即生效，无需重新部署。环境变量仍兼容，但优先级更低。

1. **创建 widget**：控制台 → Turnstile → Add widget，模式选 **Managed**，得到 Site Key 与 Secret Key。
2. **填进应用**：两把密钥成对填写，容错模式选 **严格**（宽松仅用于调试）。
3. **加域名**：widget → **Hostname Management** 显式添加 `cf-image-hosting.<你的子域>.workers.dev`。
   `*.workers.dev` 不会自动匹配，漏了会报 `110200`。
4. **出问题先自检**：设置页「自检」，或登录页「登录不了？运行人机验证自检」（无需登录）。

> **为什么密钥配错也不会被锁在门外？**
> 服务端先用探针 token 判断密钥本身是否有效：密钥坏 / Cloudflare 故障 → 放行 + 告警；密钥正常但访问者没验证 → 照常拦截。
> 客户端上报的错误码只写日志，绝不参与放行判断。

<details>
<summary>破窗开关：强制关闭人机验证</summary>

在 **R2 → 你的 bucket → 添加对象**：对象名 `.sys_turnstile_off`，内容填 `1`。删除该对象即恢复。
开关与密钥分开存储，修改容错模式或重新保存密钥都不会误清它。

</details>

## 常见报错速查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `env.BUCKET is undefined` | 绑定名不是 `BUCKET`，或配置未生效 | 核对 `wrangler.jsonc` 的 `binding` 与代码里的 `env.BUCKET` |
| 构建失败，无法创建 bucket | 账号未开通 R2 | 控制台 → R2 → 开通 |
| 构建失败，权限不足 | 自定义 token 缺 R2 权限 | 用默认 token，或补 `Workers R2 Storage (edit)` |
| 部署成功但访问 404 | Project name 与 `name` 不一致 | 让两者完全一致 |
| 登录页没有验证框 | 没配密钥或 Site Key 为空 | 设置页补全密钥，或运行自检 |
| 验证框报 `110200` | 域名未加入 Hostname Management | 显式添加 `*.workers.dev` 完整域名 |
| 报 `400020` | Site Key 与 Secret Key 填反 | 两把密钥对调 |
| 验证通过仍登录失败 | 两把密钥来自不同 widget | 从同一个 widget 重新复制 |
| 密钥配错被锁在门外 | —— | 已内置失败放行，**不会发生** |
| 上传报「文件内容不是有效的 … 图片」 | 扩展名 / MIME 与真实内容不符 | 使用真实图片；v10.0 会校验文件头 |
| 重命名报「不支持的图片扩展名」 | 新名字带了非图片扩展名 | 改用常见图片扩展名，或省略以沿用原扩展名 |
| 提示「无法从 CDN 获取 Vue」 | unpkg / jsdelivr / cdnjs 全部不可达 | 检查网络或拦截插件；也可自行托管 Vue |

## 已知边界

- 图片直链对所有人公开（`/file/<key>` 无需鉴权）；私密图片需另加签名 URL。
- 单桶扁平存储，无文件夹与回收站，删除即物理删除。
- 重命名只改展示名（`customMetadata.name`），key 与直链不变；重命名时需读写对象内容（≤ 20 MB）。
- 图库前端一次拉取全部对象（上限 2 万条）以支持本地搜索排序；更大规模需改服务端搜索。
- 密钥保存在 R2 中，R2 的值**没有静态加密**；对加密有要求时改用环境变量配置（应用内留空即自动回退）。
- Turnstile 只保护登录接口；同一 Worker 的所有访问者共享一份密钥配置。
- 页面 CSP 允许从 unpkg / jsdelivr / cdnjs 加载 Vue，需要完全离线可自行托管。

## 版本

当前 **v10.0.0**。完整问题诊断、改动清单与验证记录见 [`docs/v10.0-改造说明.md`](docs/v10.0-改造说明.md)。

- **后端**：文件头校验 · 随机 key · 重命名（直链不变）· 附件下载 · CSP 安全头 · 429 `Retry-After`
- **前端**：修复上传无反应与批量勾选态 · 格式分布 · 尺寸信息 · 快捷键帮助 · 复制反馈 · CDN 回退

<details>
<summary>历史版本（v9.x）</summary>

- **v9.1**：Turnstile 移入应用内设置 · 探针式失败放行 · 错误码中文指引 · 自检入口 · 独立破窗开关
- **v9.0**：会话 token 鉴权 · 加盐口令 · 登录限流 · 上传白名单与大小校验 · 游标分页 · 自建设计系统

</details>
