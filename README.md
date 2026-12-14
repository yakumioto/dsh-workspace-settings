# dsh-workspace-settings

给 DeepSeek Harness 的每个工作目录保存各自的设置，为后续更多按目录生效的功能留出位置。现在提供一项：默认模型。记录以目录为键，按目录树继承——设在上层目录，子目录自动跟随，不必逐个再设一遍；不是工作区的普通目录（`cwd` 起出来的会话、worktree、随便一个子目录）同样能单独设。

## 用法

1. 右键侧边栏里的工作区，选「工作区设置…」。弹窗里的「目录」默认就是那个工作区。
2. 在「默认模型」里选模型（有推理等级的模型再选一档），保存。第一项是「跟随…默认」：上层有记录就跟随那条，否则跟随全局默认。
3. 要让别的目录也单独有个默认模型，把「目录」改成那个绝对路径再选模型保存即可——它不必是侧边栏里的工作区。
4. 在这个目录里新建会话，对话窗口用的就是这里选的模型。

## 行为

- 只对还没开始对话的空白会话生效；已经在用的会话保留它自己的选择，不会被改写。
- 改完设置立刻生效：这个目录里已经打开、还没发消息的会话会马上跟着换成新的默认模型，不需要发一条消息或刷新页面。
- 用户自己在输入框里选过模型的会话，以用户的选择为准，不会被目录默认模型覆盖。唯一分不清的情况是用户选的模型恰好等于当时的默认模型——两者在会话里看起来完全一样。
- 删掉某个目录的记录（在弹窗里选「跟随…默认」），这个目录里已经打开的空白会话会退回它该跟随的默认（上层记录或全局默认）；输入框里的显示停在删除那一刻的值，发第一条消息时会再对齐一次。
- 子代理（subagent）不受影响，沿用发起它的会话。
- 一条记录管住整棵子树：目录自己没有记录时，按目录树向上取最近的那条记录，和侧边栏的嵌套一致；子目录自己的记录覆盖上层的。整棵树都没有记录时，才回退到 DSH 的全局默认模型。弹窗里会写明现在跟随的是哪个目录（是工作区就显示工作区名字）。
- 目录比较方式也跟侧边栏一致：按目录前缀比（`/work/ab` 不算 `/work/a` 的子目录）、大小写敏感、结尾斜杠和 Windows 反斜杠归一化。
- 插件重载后仍认得自己先前写给会话的模型：进程启动时的默认值会被当作自己的写入，之后的改动照常生效。
- 设置写进当前 profile 的 `cordis.patch.yml`，重启后保留。每个目录一条记录，后续设置作为同一条记录里的新字段加入：

```yaml
- id: workspace-settings
  name: "@yakumioto/dsh-workspace-settings"
  config:
    workspaces:
      - path: /home/mioto/workspace/me/torrentfs-go
        defaultModel:
          provider: deepseek
          model: deepseek-flash
          reasoningEffort: high
```

`deepseek-flash` 就是 DeepSeek-V4.1-Flash；没写 `reasoningEffort` 表示用模型的默认档。

早先的记录只写了 `workspaceId`：读取时仍按工作区解析成目录，继承照常；在弹窗里保存一次就迁移成 `path` 形式。

## 安装

在 DSH 的插件管理器里装，一步到位。也可以从 GitHub 直接装：

```bash
dsh plugin add github:yakumioto/dsh-workspace-settings
```

装完把包加进 profile 的 `dsh.profile.bundles`（插件管理器会自动做这一步）。

## 结构

- `lib/index.js`：Host 插件。监听 `agent/created`、`agent/inbox/claimed` 与 `loader/volatile-update`，按会话的 cwd 在目录树里找到管它的记录（不要求 cwd 是工作区），在会话还是空白时套用那条记录的默认模型；记住自己给每个会话写过什么，只覆盖自己写过的值；设置变更时刷新仍存活的空白会话。
- `client/client.js`：浏览器端。工作区右键菜单项与设置弹窗（目录可编辑），通过 settings 远程接口读写 `workspaces` 数组。
- `cordis.patch.yml`：bundle patch，挂载 Host 条目。条目 id `workspace-settings` 同时也是设置命名空间。

## License

MIT

## 开发

不需要构建：Host 是纯 ESM，客户端 bundle 直接提交。改完刷新页面就能看到。

```bash
npm ci
npm run check   # 语法检查 + 四组测试 + 类型检查
```

- `test/unit.mjs`：目录记录查找与继承（含非工作区目录、旧 `workspaceId` 记录）、「该不该套用默认模型」以及设置变更后刷新存活会话的 60 个分支。
- `test/client.mjs`：客户端 bundle 的装载与 `inject` 声明、槽注册、菜单动作，弹窗的保存、继承提示、改目录与旧记录迁移，以及模型目录读取失败时的报错。
- `test/manifest.mjs`：`package.json`、locale、图标、patch 与 bundle id 之间的一致性。
- `jsconfig.json` + JSDoc：`tsc --noEmit` 做类型检查，不产出文件。

Client 插件的 `inject` 必须列出它读的每个 Remote namespace（这里的 `remote.settings`、`remote.models`）；漏写时运行时会报 `cannot get property "remote.models" without inject`。模型目录自 DSH 0.2.3 起在 `models` namespace 上，旧接口 `remote.session.modelCatalog` 已移除。
