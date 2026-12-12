# AGENTS.md

DeepSeek Harness 是一个全插件式的 Cordis 智能体 harness（框架）。在修改 `packages/` 之前，请先阅读 [docs/architecture.md](docs/architecture.md)；撰写文档时遵循 [docs/AGENTS.md](docs/AGENTS.md)。

## 编码规范

**编写代码时，请阅读并遵循 [DSH 核心指南](docs/core-guidelines/README.md)。**

在修改包对外接口、远程服务、客户端组件或状态、会话（conversation）或 Session 行为，以及生命周期、并发、子进程和销毁（teardown）相关代码之前，请阅读 [docs/defensive-patterns/README.md](docs/defensive-patterns/README.md)。

## 稳定前 API 与已发布的 Session 数据

公开 API 尚未稳定（pre-stable），修改时必须更新所有调用方。遵循[版本/状态说明](docs/session-format-status.md)与[类型变更声明](docs/cookbook/reviewing-persistence-type-changes.md)。[相邻迁移](.agents/notes/implemented/architecture/2026-08-31-released-session-format-migrations.md)可以新增一个带版本名的后继者，但绝不能移动、覆盖或删除已提交的世代（generations）；前驱版本不意味着提供回退或降级支持。SQLite 使用单调递增的 `SCHEMA_VERSION`。

对[已声明的持久化类型变更](docs/cookbook/reviewing-persistence-type-changes.md)必须做出声明（acknowledge）。

每一项外部可感知的破坏性变更，都必须立即记录到[升级指南](.agents/skills/dsh-create-upgrade-guide/SKILL.md)中。

**应用启动。** 只有 `dsh` profile 可以启动受支持的 Node 应用；禁止使用包可执行文件（package bins）、演示程序以及公开 SDK 的 argv 逃逸（[规则](docs/architecture.md#application-launch)）。

## 仓库结构

```
vendor/      vendored（内嵌）的 Cordis（见 vendor/README.md）
packages/    @deepseek-ai/dsh-<pkg> 工作区，位于 packages/<group>/<pkg>/
  core/                 智能体/session API
  api/                  远端 BFF
  typert/               类型图
  llm/                  模型提供者
  shell/                命令执行
  subprocess/           子进程管理
  ssh/                  SSH 执行提供者
  terminal/             持久化终端
  ptc-runtime/          PTC 执行
  sandbox/              进程隔离
  deliverables/         回合交付物
  fs/                   文件系统访问
  lsp/                  语言服务器
  skill/                skill 加载
  web/                  搜索/抓取工具
  computer-use/         计算机交互
  browser-use/          浏览器交互
  compaction/           上下文压缩
  context/              请求上下文
  subagent/             委派智能体
  team/                 共享任务协调
  jobs/                 后台任务
  bundle/               profile 打包
  workflow/             工作流执行
  todo/                 todo_write 工具
  plan/                 有记录的规划
  goal/                 session 目标
  schedule/             定时后续任务
  preset/               智能体组合
  guard/                循环/工具守卫
  extensions/           运行时自我修改
  session/              持久化 session
  session-query/        浏览/搜索/导出
  attachment/           二进制附件
  spill/                输出溢出
  storage/              非 session 存储
  workspace/            工作区实体
  feedback/             人工反馈
  identity/             匿名身份
  settings/             用户设置
  credentials/          凭据/授权
  account/              DeepSeek 账户
  acp/                  仅限自动化的 ACP
  interaction/          人工交互
  boot/                 应用启动
  sdk/                  JSON-RPC SDK
  host/                 GUI 宿主
  client/               GUI 客户端
  mcp/                  外部工具
  experimental/         仅作评估的能力，不承诺产品支持
  test-support/         测试基础设施
  util/                 零依赖工具
python/      Python SDK/运行时（python/README.md）
native/      @deepseek-ai/node-addon-system 源码（native/README.md）
benchmarks/  性能门禁
.agents/     Agent 工作流/笔记
docs/        文档（docs/AGENTS.md）
scripts/     门禁与生成器
website/     VitePress 文档镜像
```

包分组见 [packages/README.md](packages/README.md)。[实验性状态](packages/experimental/README.md#status)与可选交付相互独立；非实验性包必须有产品使用场景，或有显式的[分类认定](scripts/product-package-policy.ts)。

## 命令

```sh
pnpm install            # node ^24.22.3 || >=26.13.1
pnpm run clean           # 移除构建产物以及已删除包残留的安全清理
pnpm run test           # 单元测试
pnpm run test:coverage  # CI 覆盖率门禁：packages/*/*/src 逐文件 100%
pnpm run test:e2e       # 真实 API 测试；无 DEEPSEEK_API_KEY 时自动跳过
pnpm run test:expected  # 仅限维护者本地的进程期望
pnpm run test:snapshot  # 无密钥录制会话回放，走随包发布的 profile；筛选：-t <name>
pnpm run test:snapshot:record  # 重新录制期望输出（需要密钥）
pnpm run typecheck
pnpm run lint
pnpm run duplication    # 跨文件 TypeScript 克隆检测
pnpm run build          # 并行执行 build:artifacts + build:check
pnpm run build:artifacts # 产物：tsc 产出 lib/types，tsdown 打包运行时与 Web
pnpm run build:check    # 针对当前 build:artifacts 产物对聚合测试/脚本做类型检查
pnpm run hygiene        # publint + 工作区/包/依赖检查 + NodeNext 消费方检查
pnpm run check:windows-wine  # 仅在诊断已知的 Windows 故障时运行（需要 wine）；该信号由 CI 负责
pnpm run doc-sync       # 文档门禁（scripts/run-gates.ts）
pnpm run test:docs      # 快速文档检查（不构建；doc-quick 聚合）
pnpm run website:build  # VitePress 构建（同时充当死链检查）
pnpm dsh --profile headless "task"  # 从源码执行单个任务（需要 DEEPSEEK_API_KEY）
pnpm run demo:ptc -- "task"  # 以无头 PTC 模式运行（需要密钥）
pnpm run dev:web | dev:desktop  # 先 build:artifacts 再启动；Web 还会在编辑时重建客户端包。start:web | start:desktop 跳过构建
make web|dev-web|desktop|dev-desktop|build  # 等价命令；ARGS='--no-open' 用于转发选项
```

### 宿主沙箱失败

如果必需的 `gh`、`pnpm`、构建、测试或生成命令因为沙箱阻断了凭据、网络、IPC、文件监听或嵌套的 `sandbox-exec` 而失败，请以最小范围的宿主权限提升原样重试。必须有沙箱证据；绝不能借此绕过测试失败或产品沙箱。

### 在本地运行相关检查

推送前遵循 [dsh-pre-push-checks](.agents/skills/dsh-pre-push-checks/SKILL.md)；只报告实际运行过的命令。执行 `gh stack sync` 后要立即验证；检查通过前不要合并。

- 证据要与变更层面匹配：聚焦的行为测试、模型/用户输出快照、文档用 `doc-sync`、已发布路径用构建冒烟测试、提供者用真实 API e2e。
- 提交或推送时绝不要默认跑全量套件，也不要重复已经通过的检查。穷尽式覆盖和平台矩阵由 CI 负责；只有在明确要求、为 CI 诊断，或变更确实无法局限于局部时，才在本地完整演练。
- CI 的覆盖率门禁是 `test:coverage`，而不是 `test`（[原因](docs/testing.md)）。
- 开发时使用 `build:artifacts`；在声称完成之前，于最后一次 `build:artifacts` 之后运行 `build:check`，或直接运行 `build`（[布局说明](docs/development.md#typescript-project-layout)）。
- **Web 浏览器自动化与 GIF 录制：** 使用 `pnpm dsh web --patch apps/web/tests/pin-browse-picker.overlay.yml` 启动，以采用[页面内目录选择器](apps/web/tests/pin-browse-picker.overlay.yml)；只有明确要测试原生选择器行为时才省略该覆盖。

## 密钥 / .env

Windows 打包/签名：[必读](apps/desktop/windows-signing/README.md)。

真实 API 测试/演示会读取 `DEEPSEEK_API_KEY`、可选的 `DEEPSEEK_BASE_URL` 以及根目录 `.env`。cordis.yml 在插件 `config` 和条目 `disabled` 下允许 `!!js`（绝不能用 `!js`）；其他元数据保持字面量，因此条件组合也要使用 overlay（[入门](docs/cordis-primer.md#loader-configuration)）。绝不要提交凭据。CI e2e 在没有密钥时会跳过；密钥策略由 [testing.md](docs/testing.md) 规定。

## 约定

- 包名使用 `@deepseek-ai/dsh-<name>`；vendor 包已[重设 scope](docs/rescope.md) 并发布。Harness 包在 `peerDependencies`/`devDependencies` 中声明 `@deepseek-ai/cordis`。工作区依赖段使用 DSH 的 `workspace:*`，vendor/native 使用 `workspace:~`（[规则](.agents/notes/implemented/process/2026-08-10-npm-release-sequences.md)）。
- 全面使用 ESM（`"type": "module"`）。跨包引用使用包名，本地相对导入使用 `.ts` 后缀。配置子进程在纯 Node 下运行构建后的 `lib/`；源码回归使用其声明的启动器（[测试策略](docs/testing.md#test-subprocess-launch-modes)）。`dsh` CLI 的源码启动走 tsx 的纯 ESM hook（`node --import tsx/esm`）；它所触及的模块必须保持 ESM（不能有仅限 CJS 的导出）（[源码启动契约](.agents/notes/implemented/architecture/2026-07-29-dsh-source-launch-tsx-esm.md)）。Raw/Web 的 `cordis.yml` 中裸插件名必须出现在其解析器清单的 `dependencies` 中；`verify-cordis-config` 会强制检查。
- **注册即 effect**：每一项贡献都要经过 `ctx.effect()` / `ctx.on()`；注册表的 `register()` 要么直接返回销毁函数，要么通过其文档化的注册句柄返回。
- **类型化事件使用声明合并**以及可合并扩展的映射。事件 JSDoc 需要 `@mode`，payload 需要 `@param`。公共服务方法要记录参数和非 void 返回值。`SessionEventMap` 成员在读取时是必需的，除非信封（envelope）带有 `ignorable: true`。只有当现有判别式无法防止不安全解释时才提升 `SESSION_FORMAT_VERSION`；同版本内的变更要求读取方行为安全（[评审](.agents/notes/implemented/process/2026-10-08-session-reader-compatibility-review.md)）。
- **基于判别标签（discriminant）进行 switch。** 闭合联合以 `assertNever` 结尾；可合并扩展的联合则落入一个有文档说明的默认分支。
- **瀑布式监听器必须调用 `next()`** 来传递；直接返回而不调用会短路整条链（[语义](docs/cordis-primer.md#cordis-waterfall-semantics)）。
- **模型可见 ⟺ 已记录**：任何进入模型请求的内容都必须能从 session 日志中重建；新增模型可见的输入必须有对应的 session 事件。
- **Session 投影：** 创建、扩展或审查 Session 投影，或把折叠辅助函数迁移为投影时，遵循 [dsh-session-projection](.agents/skills/dsh-session-projection/SKILL.md)。
- **用插件而非修改 loop**：新行为放在有文档说明的扩展点上；修改 `agent-loop` 必须同步更新 docs/architecture.md。
- **一个能力接缝（capability seam）包含服务定义 / 服务提供者 / 消费者三种角色。** 它必须是完整的，不能只做其中一种角色；只有当各角色独立演进时才拆分（[术语表](docs/glossary.md#capability-seam)）。
- **优先使用维护良好的依赖，而不是自己造轮子**，前提是这确实能删掉自有的代码和测试（[策略](.agents/notes/implemented/process/2026-07-26-dependencies-over-hand-rolling.md)）。
- **包边界上显式优于隐式**：默认值是在归属实现中一个明确的 `resolve(request): Spec` 步骤，绝不能是 `run()` 内部隐藏的 `?? default`（`dsh-shell` 的 request/spec 拆分是模板）。
- **插件中不要硬编码可调参数**：随部署变化的选择应是可校验的 `Config` 字段，可从 cordis.yml 更改；`DEFAULT_*` 常量或测试钩子不算可配置。协议常量、外部规范和安全不变量保持固定。
- **配置错误要显式失败（fail loud）**：能自包含判定的在加载时失败，否则在最早可解析处失败；绝不能静默跳过缺失的引用对象。
- **跨边界的不透明 ID 使用品牌类型**（`dsh-brand` 的 `Branded<B>`），绝不使用裸 `string`。
- **在同一进程内有类型约束的边界上信任 TypeScript。** 不要仅仅因为静态接口要求某个值，就为它添加运行时校验、回退行为或恶意输入测试；应在解析器/配置、队列、模型/工具 JSON、持久化/文件、worker、进程和网络边界上进行校验。
- **不要新增到 `unknown` 的断言**（`as unknown` 或 `<unknown>`）。保持或缩减既有基线；替换时使用带类型的值或校验（[规则](.agents/notes/implemented/process/2026-09-19-no-unknown-casts.md)）。
- **源码平面与产物平面绝不混用。** 静态门禁和测试通过 tsconfig 的 `paths` 把工作区导入解析到 `src`，并在干净的工作树上通过；消费构建产物 `lib/` 的门禁必须显式声明该依赖（[布局](docs/development.md#typescript-project-layout)）。
- **保持编译器视角（face）明确。** 同时具有 Host 和 Client 程序的包要暴露针对各自视角的叶子配置，以及仅作 solution 的根配置；仓库级程序应基于某个视角配置起步，绝不能基于根 solution（[布局](docs/development.md#typescript-project-layout)）。
- **错误处理：** 使用带类型的结构化失败，以及局部化、可操作的报告。带错误码的错误和预期的工具失败使用 `HarnessError`。要定义处理归属、隔离范围和失败保证；停止依赖它的工作，并显式报告不可信状态或不明结果。遵循 [dsh-error-handling](.agents/skills/dsh-error-handling/SKILL.md)。
- **空的 `catch` 要写明错误**及其原因；其 `try` 只保留一条语句（[检查器](scripts/verify-empty-catch.ts)）。
- **注释保持局部。** 不要复述代码、扩张无关注释，或在没有局部必要性的情况下解释远处的行为（[缘由](.agents/skills/dsh-prose-standard/SKILL.md)）。
- **禁用 `prove` + `nance`**（[规则](.agents/notes/implemented/process/2026-08-26-ban-ambiguous-origin-label.md)）。
- **并列的值优先保持对称**；无正当理由的不对称通常意味着漏掉了一次提取。
- **测试描述行为，而非正确性。** 变更过时行为时要连同其测试一起改；在 PR 中解释原因。
- **只在有持久决策依据时才创建 Agent Notes；** 机械性/局部改动豁免，包括局部 UI 改动（[范围](.agents/notes/README.md#when-to-write-one)）。已归档的笔记是冻结的：绝不能编辑，也不能当作当前权威（[归档策略](.agents/notes/README.md#archiving-and-deletion)）。
- **官方插件图标：** 官方及官方实验性插件图标使用 [dsh-official-plugin-artwork](.agents/skills/dsh-official-plugin-artwork/SKILL.md)；新增图形前需获得设计师批准。
- **客户端 UI 文案归 locale 所有。** 产品文本要经类型化字典以及 `t` 或本地化原始属性传递；`verify-client-ui-i18n` 会拒绝硬编码文案（[决策](.agents/notes/implemented/architecture/2026-08-23-locale-owned-client-ui-copy.md)）。英文文案（含插件标题）使用句式首字母大写（sentence case）（[规则](.agents/skills/dsh-prose-standard/SKILL.md#required-coverage-by-prose-location)）。
- **UI 改动：** 以 [dsh-client-ui-ux](.agents/skills/dsh-client-ui-ux/SKILL.md) 作为设计与评审入口；按需加载其参考资料。
- **PR 预览要展示变更：** 当 PR 改动了 Session 内容渲染（例如预览展示中缺少的消息类型或超长表格）时，要把该内容加入[其生成器](packages/experimental/webworker-runtime/tests/vfs-example-fixture.ts)和当前 fixture 文件。
- **测试策略** —— [docs/testing.md](docs/testing.md)。每一项非平凡的模型或产品用户可见变更都要更新一个无密钥录制会话快照；[快照归属](snapshots/AGENTS.md)把顶层目录保留给会话驱动用例，其他期望输出由各 owner 本地维护。Fixture 在 macOS/Linux 上回放；应修复 fixture，而不是修改归一化器（normalizer）。
- **提前设计好每个工具的 UI 呈现。** Host 的 presenter 保持纯粹；Web 卡片由原始事件和持久化的结果元数据派生（[cookbook](docs/cookbook/adding-a-tool.md)）。
- **为能力接缝、生命周期路径和转录输出规划单元、e2e 和快照覆盖**；若缺少快照测试框架支持，应在同一变更中补上。
- **两个 SDK 都要投射 loop。** Agent-loop、session 生命周期和 `SessionEventMap` 的变更，必须在同一 PR 中更新 TypeScript 和 Python SDK 的期望输出；`pnpm run test` 两者都不覆盖（[涉及范围](docs/testing.md#when-a-snapshot-test-is-required)）。
- **谨慎选择 PR 历史。** 拆分相互独立的变更，并在传播之前修复引入问题的那个 PR。用 `rerere.enabled` 做 rebase；只有在 PR 作者明确要求时才向前合并（merge-forward），并保留进行中的检查点。重写历史使用 `--force-with-lease`，遇到远端移动就中止，绝不使用裸 `--force`（[缘由](.agents/notes/implemented/process/2026-11-19-prefer-rebase-with-rerere.md)）。
- **标签：** 一个 PR 打一个 `kind/*`，所有实质相关的 `area/*`，以及原生 Issue 类型（[分类法](.agents/notes/implemented/process/2026-08-08-unified-github-label-taxonomy.md)）。
- **PR 描述：** 每个 PR 描述都要用 [dsh-pr-description](.agents/skills/dsh-pr-description/SKILL.md) 撰写和更新。
- TODO 标记：按紧急程度使用 `FIXME`/`TODO`/`XXX`（[语义](docs/development.md)）。
- 文件结尾必须恰好有一个换行符；pre-commit 和 CI 用 `git diff --check` 强制检查。

## 类型安全与文档

所有代码在 `strict: true` 和 `noImplicitAny` 下编译通过；每一处残留的 `any` 都要说明为何无法收窄。每个模块和导出都要有简洁的 JSDoc 描述其非显而易见的契约；类函数式导出要包含 `@param`/`@returns`，由 `verify-export-jsdoc` 强制检查。继承声明的成员、插件协议槽位和构造函数的文档保留在其声明处（Service Definition、协议或类上）。

注释和文档陈述完整的契约与上下文，而不是推理过程记录。使用直接、具体的措辞，不要使用比喻。在写下 `contract`、`boundary` 或 `shape` 之前，先问问是否有更精确的术语能命名该对象：用 `response fields`、`JSON validation`、`ESM exports`，而不要写 `response shape`、`validation boundary`、`module shape`。`contract` 只用于前置条件、后置条件、不变量、兼容性承诺，以及调用方、被调方、实现者、提供者、生产者或消费者所依赖的其他义务。`boundary` 只用于字面意义上的进程、网络（wire）、安全、事务或生命周期边界。不要叙述控制流或测试、保留评审历史，也不要复述代码。保留行为、失败、时序、归属和安全使用的事实；并链接到依据。措辞决策使用 [dsh-prose-standard](.agents/skills/dsh-prose-standard/SKILL.md)。将可机械校验的不变量接入实际执行的顶层门禁，并证明每一条改动的验收路径都会拒绝无效用例。使用范围狭窄、有正当理由的例外，而不是全局禁用某条规则。

每一次代码改动都要配套文档：同步更新受影响的 README 和 JSDoc 契约。常规双语工作遵循 [docs/AGENTS.md](docs/AGENTS.md)；只有用户显式调用时才可以运行 `dsh-translate-docs`。当前状态的表述、每段一行物理行、每个事实只有一个出处、字数预算等规定都在那里。

## 编辑这些指令

`CLAUDE.md` 在根目录和 `packages/` 下都是指向 `AGENTS.md` 的符号链接；请编辑真实文件。每条规则要保持自包含，同时链接到高层文档。在不损失清晰度的前提下精简；当必需内容需要更多空间时，提高 `verify-doc-budgets` 的上限。

## Vendoring 策略

`vendor/` 中的包是固定版本的源码副本（清单及上游 SHA 见 [vendor/README.md](vendor/README.md)）。按照那里的同步流程更新；重新应用或废弃已记录的本地修改；然后重跑 `pnpm run test && pnpm run build`。
