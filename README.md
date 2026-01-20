# Commit Message

One-click AI commit message generation for VS Code using the [OpenCode CLI](https://github.com/opencodeco/opencode).

## Features

- **SCM Button**: A sparkle button appears in the Source Control view title bar
- **One-click generation**: Click the button to generate a commit message from staged changes
- **Multiple models**: Choose between MiniMax 2.1, GLM, or GLX models

## Requirements

- [OpenCode CLI](https://github.com/opencodeco/opencode) must be installed and available in your PATH
- Git extension must be enabled in VS Code

## Usage

1. Stage your changes in Git
2. Click the sparkle button in the Source Control view
3. The generated commit message appears in the commit input box

## Configuration

| Setting | Default | Description |
|---------|---------|-------------|
| `commit-message.model` | `minimax` | AI model to use (`minimax`, `glm`, `glx`) |
| `commit-message.cliPath` | `opencode` | Path to the opencode CLI executable |

## Installation

### From VSIX

```bash
code --install-extension commit-message-0.1.0.vsix
```

### Development

```bash
npm install
npm run compile
# Press F5 in VS Code to launch Extension Development Host
```

## License

MIT - see [LICENSE](LICENSE) for details.
