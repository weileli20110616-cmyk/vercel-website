# 逍遥工具站（Vercel 版）

从 Netlify 迁移到 **Vercel Hobby（免费）+ Upstash Redis（免费）** 的版本，
基于最后一次修改的代码。功能与 Netlify 版一致：邮箱验证码注册/登录、
QQ 邮箱验证码找回密码、设置云同步、公告、留言、外链收藏、
临时网盘（单文件 ≤2.5 MB、最多 50 个，支持外链分享）、小说目录/章节抓取。
旧用户数据不迁移，新站从空数据库开始，管理员账号会在首次访问时自动创建，
管理员邮箱和密码与原来相同。

## 部署步骤（约 10 分钟，只需做一次）

### 1. 建新 GitHub 仓库
在 GitHub 新建一个空仓库（不要勾选自动生成 README），
把本目录的全部文件上传到仓库根目录。注意 `index.html`、`api/`、
`lib/`、`package.json`、`vercel.json` 都要在根目录，不要多套一层文件夹。

### 2. 导入 Vercel
打开 vercel.com，用 GitHub 账号登录，点 **Add New -> Project**，
导入刚建的仓库。Framework Preset 选 **Other**，
Build Command、Install Command、Output Directory 都留空（用默认值），
直接点 Deploy。

### 3. 接入 Upstash Redis（存账号等数据）
部署完成后进入项目 **Storage**（或 Marketplace）-> 搜索
**Upstash Redis** -> 创建免费数据库并 Connect 到本项目。
这一步会自动注入 `UPSTASH_REDIS_REST_URL` 和
`UPSTASH_REDIS_REST_TOKEN` 环境变量，不用手动填。
**没做这一步，登录/注册接口会报错。**

### 4. 填 QQ 邮箱环境变量（注册和找回密码发验证码）
进入项目 **Settings -> Environment Variables**，添加：
- `QQ_MAIL_USER`：发验证码用的 QQ 邮箱
- `QQ_MAIL_PASS`：该 QQ 邮箱的 SMTP 授权码（不是 QQ 密码，
  在 QQ 邮箱设置 -> 账户 -> POP3/SMTP 服务里生成）

**没填这个，任何人都无法注册新账号**（管理员登录不受影响）。

### 5. 重新部署并测试
回到 **Deployments**，对最新部署点 **Redeploy**，让环境变量生效。
打开 Vercel 给的 `*.vercel.app` 域名，依次测试：
注册（收验证码）、登录、找回密码、网盘上传和外链分享、
外链收藏、小说抓取。

## 每个工作日更新内容

照旧更新 GitHub 仓库里的 `index.html`（网页上传或 git push 都可以），
Vercel 会自动重新部署，约 1 分钟生效。免费版每天最多部署 100 次，
工作日一天一次完全够用，不会像 Netlify 那样按部署扣额度。

## 免费额度（够测试版用）

- Vercel Hobby：100 GB 流量/月、100 万次函数调用/月，仅限非商业用途。
- Upstash Redis 免费版：250 MB 存储、50 万次命令/月。
  网盘文件也存在这里，50 个文件如果都接近 2.5 MB 上限会占掉大半空间，
  注意及时清理。

## 可选：绑定自己的域名

`*.vercel.app` 默认域名在国内访问可能不稳定。在 Vercel 项目
Settings -> Domains 里绑定自己的域名后会好很多。
