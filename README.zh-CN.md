# dsh-task2docker-studio

[English](README.md) · **简体中文**

[DeepSeek Harness](https://github.com/deepseek-ai) 的「任务转容器」插件：把计算从性能较弱或安全受限的控制器卸载到**你自己拥有的服务器**。控制器只负责注册 runner、下发任务和跟进结果。

**不绑定任何厂家。** runner 就是能用 SSH 访问的任意机器：云服务器、GPU 机器、集群登录节点。后端不依赖厂家 SDK 或第三方 API key。

主要场景：

- 本机放不下模型、构建太慢或批处理太大，把任务转移到能力更强的服务器。
- 用 runner 上的加固容器把试验性代码与控制器隔离；需要宿主机权限时再显式选择原生模式。

指定镜像时以**分离式加固容器**运行，否则以**远程宿主机后台进程**运行。

## 默认安全策略

- 所有模型可见的 `t2d_*` 调用都必须得到用户单次审批；拒绝、取消或审批不可用都会停止操作。
- SSH 主机密钥默认严格校验，未知密钥直接拒绝。
- 密码认证只能使用部署侧配置的 `secretRef` 别名，别名绑定 SSH 主机白名单；模型不能提供环境变量名或文件路径。
- SSH/SCP 响应取消并等待子进程退出；每个输出流最多捕获 4 MiB。
- runner/job 状态使用原子、仅所有者可写的文件；原始任务命令不落盘。
- 容器默认只读根文件系统、限制 `/tmp`、删除 capabilities、禁止提权、使用非 root 用户、默认断网，并限制 PID、内存和 CPU。
- 原生任务使用随机所有者私有日志目录、独立进程组，并记录真实退出码。

## Agent 能力

| 工具 | 作用 |
|---|---|
| `t2d_register_runner` | 注册 runner，使用公钥认证或部署侧 `secretRef` |
| `t2d_list_runners` | 列出 runner 和秘密别名 |
| `t2d_remove_runner` | 删除 runner 配置 |
| `t2d_copy_to` | 通过 `scp` 上传本地文件或目录 |
| `t2d_copy_from` | 通过 `scp` 拉回产物 |
| `t2d_run` | 下发命令并创建受跟踪的容器或原生 job |
| `t2d_status` | 查询状态和退出码 |
| `t2d_logs` | 读取末尾日志或在限时窗口内跟随 |
| `t2d_stop` | 停止任务并删除容器或私有原生日志 |

内置 `task2docker-studio` Skill 会指导 list → register → copy_to → run → status → logs → copy_from → stop 流程。

## 安装（DeepSeek Harness）

```sh
dsh plugin --profile web add https://github.com/CarryChang/dsh-task2docker-studio
```

### 从本地源码安装

先克隆并构建插件：

```sh
git clone https://github.com/CarryChang/dsh-task2docker-studio.git
cd dsh-task2docker-studio
pnpm install
pnpm run build
```

在 DSH 源码根目录执行，将 `<path>` 替换为插件目录的路径：

```sh
pnpm dsh plugin --profile web add <path>
```

已安装 DSH CLI 时，也可以使用 `dsh plugin --profile web add <path>`。本地安装会链接该目录；修改源码后，重新运行 `pnpm run build` 即可。

DSH 插件需要 `approval` 服务。没有审批应答通道时，所有工具调用都会失败关闭。

## 配置

可在对话中登记公钥认证 runner：

```text
> 我有一台 203.0.113.10，root 公钥免密，登记成 gpu-box。
```

也可在 `cordis.yml` 中预置 runner 和可信秘密来源：

```yaml
- id: task2docker
  name: dsh-task2docker-studio
  config:
    stateDir: ''                 # 默认 ~/.dsh-task2docker
    sshTimeoutSec: 60
    sshHostKeyPolicy: strict     # strict 或 accept-new
    secrets:
      isolated-pw:
        env: ISOLATED_PW         # env 与 file 二选一
        # file: /run/secrets/isolated_pw
        hosts: [203.0.113.20]    # 必需的主机白名单
    docker:
      network: none              # none 或 bridge
      pidsLimit: 256
      memory: 2g
      cpus: 2
      user: '65534:65534'
      tmpfsSize: 256m
    runners:
      - name: gpu-box
        host: 203.0.113.10
        user: root
        auth: key
        defaultImage: pytorch:2.4
      - name: isolated
        host: 203.0.113.20
        auth: sshpass
        secretRef: isolated-pw
```

### 凭据

- **公钥 / agent 认证**不保存秘密，是推荐方式。
- **密码认证**只保存别名。别名在调用时解析为环境变量或所有者私有普通文件；主机不在白名单时拒绝使用。
- 控制器进行密码认证时需要安装 `sshpass`。密码通过临时 `0600` 文件传递，SSH/SCP 进程退出后删除。
- 严格主机密钥校验要求 runner 密钥已存在于控制器的 `known_hosts`。先通过正常 SSH 流程建立信任。

## 容器策略

容器运行始终包含：

```text
--read-only
--cap-drop=ALL
--security-opt=no-new-privileges
--init
--tmpfs /tmp:rw,noexec,nosuid,size=<configured>
--user <非 root 数字 UID[:GID]>
--entrypoint bash
--network <none|bridge>
--pids-limit <configured>
--memory <configured>
--cpus <configured>
```

挂载默认只读。确实需要写入暂存目录时才设置 `readonly: false`。Docker socket、根目录、`/dev`、`/proc`、`/sys`、`/run` 和 `/var/run` 宿主机挂载被禁止。runner 启动前还会用 `realpath` 解析源路径，拒绝 `.`/`//` 等价路径和指向被禁控制路径的符号链接。

这是更强的隔离，但不是专门的敌意代码沙箱：容器仍共享 runner 内核，`bridge` 网络也允许外联。原生模式拥有远程宿主机完整用户权限，只在确有必要时使用。

## 示例

```text
> 把 ./src 上传到 gpu-box 的 /data/src，只读挂载，用 pytorch:2.4 跑 python /workspace/train.py。
> 查看状态，并实时跟 60 秒日志。
> 完成后把 /data/out 拉回 ./out。
```

文件流程：

1. `t2d_copy_to` 把代码或数据暂存到 runner。
2. `t2d_run` 把暂存路径挂进容器。
3. `t2d_status` 和 `t2d_logs` 观察任务。
4. `t2d_copy_from` 拉回产物。

## 状态与失败行为

- `runners.json` 和 `jobs.json` 保存在 `stateDir`，POSIX 上以所有者权限原子写入；Windows 上会移除继承 ACL，只授予当前用户访问权。
- `jobs.json` 只保存非敏感启动摘要，不保存原始命令。
- 原生 job 记录 PID、私有日志路径和退出码文件；非零退出为 `FAILED`，缺少退出记录为 `UNKNOWN`。
- 停止原生任务会终止进程组并删除私有日志目录；停止容器会删除容器。
- 取消 SSH/SCP 调用后，工具会等待拥有的子进程退出才结束。
- 旧 `passwordEnv` / `passwordFile` runner 记录会被拒绝，需要改用配置的 `secretRef` 重新登记。

## 作为独立 Agent Skill 使用

开放格式 Skill 位于 [`skills/dsh-task2docker-studio/`](skills/dsh-task2docker-studio)，附带纯标准库 CLI，可脱离 DSH 使用：

```sh
cd skills/dsh-task2docker-studio
node scripts/t2d.mjs register --name gpu-box --host 203.0.113.10 --user root --image pytorch:2.4
node scripts/t2d.mjs run --runner gpu-box --command "python train.py"
node scripts/t2d.mjs status --job <id>
node scripts/t2d.mjs logs --job <id> --tail 80 --follow 60
node scripts/t2d.mjs stop --job <id>
```

独立 CLI **只支持公钥 / agent 认证**。密码认证必须使用 DSH 的部署侧秘密配置。独立 CLI 没有 DSH 审批服务，只应在可信本地 Agent 环境中使用。

可移植运行时由 `scripts/build-portable.mjs` 从无 DSH 依赖的后端生成，`src/backend/*.ts` 始终是事实来源。

## 架构

```text
src/
  index.ts             插件入口：Config + 审批 + Skill + 9 个工具
  skill.ts             内置任务下发方法论
  backend/
    types.ts           Runner、SecretSource、JobRecord、SshClient、DockerOptions
    permissions.ts     POSIX 所有者权限和 Windows ACL 替换
    ssh.ts             SSH/SCP argv、Docker/原生命令、取消和输出上限
    registry.ts        输入校验、秘密别名和原子状态存储
    engine.ts          register / copy / run / status / logs / stop
scripts/
  clean.mjs            每次构建前删除生成产物
  smoke.ts             确定性离线安全冒烟
  build-portable.mjs   生成独立运行时并拒绝裸包导入
```

## 限制

- runner 必须能从控制器通过 SSH 访问。
- 容器模式要求 runner 安装 Docker、镜像包含 `bash`，且 runner 提供 `realpath` 用于挂载预检；原生模式要求远程 POSIX shell，并依赖 `setsid`、`mktemp`、`nohup`，跟随日志还需要 `timeout`。
- 控制器进行密码认证时需要 `sshpass`。
- 未暴露 GPU 或设备映射参数。需要 GPU 时，应使用预配置的 runner 镜像和部署侧 Docker 配置。
- 返回日志是任务原始输出，可能包含秘密；应视为敏感的模型可见数据。

## 出处与许可

MIT 许可。v0.1 面向 OpenBayes / HyperAI GraphQL，v0.2 去除厂家耦合。v0.6 从构建和发布包中清除旧 GraphQL 产物，并加入上述安全默认值。与 DeepSeek、Docker 或任何云厂商无隶属或背书关系。

## 开发

```sh
pnpm run clean
pnpm run build   # clean -> tsc -> portable runtime
pnpm run test    # 确定性离线安全冒烟
pnpm run check   # clean -> typecheck -> smoke -> portable runtime -> CLI smoke
```
