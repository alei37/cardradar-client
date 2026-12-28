# cardradar-client

CardRadar 的本地客户端。给 Switch 和 Switch 2 玩家用，跑在自己电脑上，Windows、Linux、macOS 都行。

线上查价站是 <https://cardradar.cc>。这个仓库只有客户端，不放主站，也不放云端。

## 能做什么

拼多多登录走本机浏览器。程序找到你已经装好的 Chrome 或 Edge，用无头模式起一个，不额外弹窗口，二维码直接显示在工作台页面里，手机扫一下就行。登录状态只留在本机。

网页上的免费券可以自动领，但频率压得很低。任务排队串行跑，两次之间随机等一会儿，每天有次数上限。程序只点明确写着「领取」的免费券按钮，看到支付、下单、加购、积分兑换这些字样的按钮一律跳过。今天领了哪些券、哪张没领到，工作台里有记录。

券包可以同步真实的，也可以自己手动录几张自定义券。每张卡带的个人到手参考价在本地算，断网也能出结果。

价格数据库是本机 SQLite，位置在 `~/.cardradar/cardradar.db`。最新的公开卡带价从 `https://cardradar.cc/api/snapshot` 拉，这个接口只读。拉下来的数据并进本地库，原来的记录不会被冲掉。

心愿单盯着目标价。后台按设定的间隔检查一次，命中就发桌面通知，也可以推到 Bark、飞书或钉钉的 Webhook。

实体卡带的收藏和回血账本也在里面。记购入价、卖出价，估一下二手能卖多少，能生成一张卡带战报图。数据可以一键导出成本机 JSON 备份，也能导回来恢复。

## 哪些代码开源，哪些不开源

这个仓库用 MIT 协议开源。所有会碰你本机浏览器、拼多多登录状态和个人券包的代码都在这里：

```
packages/pdd-core    登录、领券、会话状态机、到手价估算
packages/local-db    本地 SQLite 读写
packages/shared      公共类型和价格计算
apps/desktop         本地服务与启动入口
apps/client-web      工作台前端
```

这些代码你可以逐行看，也可以自己改。

不在这个仓库里的有三块：<https://cardradar.cc> 的主站网页、云端服务端，以及作者自己用来采价格的脚本（包括安卓平板上的采集工具）。这几块要接云端的采集凭据，公开出来也没法直接用，作者不打算放开。

## 三条底线

**第一，不做交易动作。** 不下单，不支付，不加购，不自动兑换会员积分。这些限制写在 `packages/pdd-core/src/contracts.ts` 里，类型层面锁死，多一个这样的方法编译就过不去。页面上还有一层按钮白名单，文案里带支付、下单、积分兑换的直接拒绝点击。

**第二，个人数据只在本机。** 登录状态、Cookie、券包、心愿单、收藏都放在 `~/.cardradar/`，目录权限 0700，文件 0600。不上传任何服务器。导出 JSON 备份时会先把凭据剔掉，备份文件里没有 Token，也没有 Cookie。

**第三，遇到验证就停。** 拼多多弹滑块或者安全验证，程序立刻停下，把会话标成需要人工处理，然后等你自己去拼多多里点完。不自动破解，不绕过，也不反复重试。

本地服务只监听 `127.0.0.1`。所有 `/api/local/*` 接口都会检查 Host、Origin，还要一个启动时随机生成的 Token。Token 只放在工作台地址的 `#` 后面，不会跟着请求发到外部。

## 跑起来

需要 Node.js 22.12 或更新版本，装好 pnpm，本机有 Chrome 或 Edge。

```bash
pnpm install
pnpm build
pnpm desktop -- --sync --open
```

第一次启动会在 `~/.cardradar/` 下建目录和数据库。控制台会打印工作台地址，地址里带着这次启动的 Token。`--sync` 表示启动时先拉一次公开价格，`--open` 表示顺手打开浏览器。

### 常用参数

| 参数 | 作用 |
| --- | --- |
| `--port <端口>` | 本地服务端口，默认 18787 |
| `--sync` | 启动时先同步一次公开价格 |
| `--open` | 启动后自动打开工作台 |
| `--data-dir <目录>` | 换一个数据目录，默认 `~/.cardradar` |
| `--cloud <地址>` | 换公开价格接口，默认 `https://cardradar.cc` |

环境变量：

- `PDD_CHROME_PATH`：指定 Chrome 或 Edge 的可执行文件路径。不设的话程序自己找常见安装位置，也认 `CHROME_PATH`。

### 目录

```
apps/desktop        本地服务和启动入口
apps/client-web     工作台前端
packages/pdd-core   登录、领券、会话状态机、到手价估算
packages/local-db   本地 SQLite 读写
packages/shared     公共类型和价格计算
tests/              离线测试
```

## 测试

```bash
pnpm test
```

测试不联网，也不开浏览器。覆盖会话状态机的状态流转、领券任务的串行与上限、到手价估算、本地备份导入导出，以及本地接口对 Host、Origin、Token 的校验和备份文件里不出现凭据。

## 想审计的话，从这里看

- `packages/pdd-core/src/contracts.ts`：类型约定和禁用方法名，编译期断言在文件末尾。
- `packages/pdd-core/src/claim-orchestrator.ts`：领券怎么排队、间隔怎么随机、什么时候熔断。
- `packages/pdd-core/src/session-machine.ts`：登录会话怎么流转，什么情况下必须停下来。
- `apps/desktop/src/pdd-browser-adapter.ts`：浏览器怎么找、二维码和验证页怎么识别、按钮白名单怎么拦。
- `apps/desktop/src/cli.ts`：启动参数、只监听 `127.0.0.1`、工作台 Token 从哪来。
- `apps/desktop/src/` 下的本地接口代码：Host、Origin、Token 校验，文件权限和备份导出。

## 许可

MIT，见 [LICENSE](LICENSE)。

这个项目和拼多多、任天堂都没有隶属关系，也不代表他们。价格和券是页面上读到的参考值，实际到手多少以拼多多结算页为准。领券频率别调太高，账号被限流就得不偿失。
