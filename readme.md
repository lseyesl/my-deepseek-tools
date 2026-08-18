# My DeepSeek Tools

本仓库用于存放与 DeepSeek Harness 相关的内容，包括工具、脚本、配置、实验和使用文档等。

## 内容

- `profiles/`：DeepSeek Harness Profiles
- `plugins/`：DeepSeek Harness Plugins
- 实验记录
- 相关文档

## 关联到 DeepSeek Harness

在仓库根目录执行以下命令，可将仓库中定义的 Profile 和 Plugin 分别软链接到 `~/.dsh`：

```bash
mkdir -p ~/.dsh/profiles ~/.dsh/plugins
ln -s "$PWD/profiles/codex-web" ~/.dsh/profiles/codex-web
ln -s "$PWD/plugins/llm-codex-subscription" ~/.dsh/plugins/llm-codex-subscription
```

如果目标位置已经存在同名文件或目录，请先备份或移走，再创建软链接。

## Codex ChatGPT 订阅

仓库内置以下内容：

- `plugins/llm-codex-subscription/`：通过本地 Codex 登录状态提供 Harness LLM 路由，支持模型和推理强度选择。
- `profiles/codex-web/`：已经启用该插件的 Web profile，默认模型为 `gpt-5.6-terra`。

完成上述软链接后，安装并启动：

```bash
cd ~/.dsh/profiles/codex-web
pnpm install
dsh --profile codex-web
```

> 仓库内容将随项目推进持续补充。
