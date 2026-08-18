# 仓库协作约定

## Planning 文件

使用 `planning-with-files-zh` 技能时，所有规划文件必须放在 `.planning/<plan-id>/` 目录中，不得放在仓库根目录。

`<plan-id>` 使用能说明任务内容的 kebab-case 名称，例如：

```text
.planning/codex-subscription/
```

每个规划目录使用以下固定文件名：

- `task_plan.md`：任务目标、阶段划分、状态、决策和错误记录。
- `findings.md`：调研结果、技术发现、参考资料和方案依据。
- `progress.md`：执行日志、文件变更、命令结果和测试结果。

目录结构示例：

```text
.planning/
└── codex-subscription/
    ├── task_plan.md
    ├── findings.md
    └── progress.md
```

同一任务持续更新原有三个文件；新的独立任务创建新的 `<plan-id>` 子目录，避免不同任务的规划记录相互覆盖。
