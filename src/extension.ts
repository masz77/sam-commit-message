import * as vscode from 'vscode';
import { spawn, ChildProcess } from 'child_process';
import * as http from 'http';
import * as crypto from 'crypto';

const BASE_PORT = 24192;
const MAX_RESTART_ATTEMPTS = 3;
const RESTART_DELAY_MS = 1000;

interface ServerInfo {
  port: number;
  process: ChildProcess;
  workspacePath: string;
  cliPath: string;
  restartCount: number;
}

// Map of workspace path -> ServerInfo
const servers = new Map<string, ServerInfo>();

function getPortForWorkspace(workspacePath: string): number {
  const hash = crypto.createHash('md5').update(workspacePath).digest('hex');
  const offset = parseInt(hash.substring(0, 4), 16) % 1000;
  return BASE_PORT + offset;
}

function runGitCommand(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    
    child.stdout.on('data', (data) => { stdout += data.toString(); });
    child.stderr.on('data', (data) => { stderr += data.toString(); });
    
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`git ${args[0]} failed: ${stderr}`));
      } else {
        resolve(stdout);
      }
    });
    
    child.on('error', (err) => reject(err));
  });
}

export function activate(context: vscode.ExtensionContext) {
  const generateCommand = vscode.commands.registerCommand(
    'commit-message.generate',
    async () => {
      await generateCommitMessage();
    }
  );

  context.subscriptions.push(generateCommand);

  // Start server on activation to save time later
  startServerOnActivation();
}

async function startServerOnActivation(): Promise<void> {
  const gitExtension = vscode.extensions.getExtension('vscode.git');
  if (!gitExtension) {
    return;
  }

  const git = gitExtension.exports.getAPI(1);
  if (!git?.repositories?.[0]) {
    return;
  }

  const workspaceRoot = git.repositories[0].rootUri.fsPath;
  const config = vscode.workspace.getConfiguration('commit-message');
  const cliPath = config.get<string>('cliPath', 'opencode');

  try {
    await startServer(cliPath, workspaceRoot);
  } catch {
    // Silently fail - server will be started when needed
  }
}

async function isServerRunning(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/',
        method: 'GET',
        timeout: 1000,
      },
      () => resolve(true)
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

async function startServer(
  cliPath: string,
  workspacePath: string
): Promise<number> {
  const port = getPortForWorkspace(workspacePath);

  // Check if server is already running (either ours or external)
  if (await isServerRunning(port)) {
    return port;
  }

  // Kill any stale server entry
  const existing = servers.get(workspacePath);
  if (existing) {
    try {
      existing.process.kill();
    } catch {
      // ignore
    }
    servers.delete(workspacePath);
  }

  return new Promise((resolve, reject) => {
    const serverProcess = spawn(
      cliPath,
      ['serve', '--port', String(port)],
      {
        cwd: workspacePath,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
      }
    );

    serverProcess.unref();

    const serverInfo: ServerInfo = {
      port,
      process: serverProcess,
      workspacePath,
      cliPath,
      restartCount: 0,
    };
    servers.set(workspacePath, serverInfo);

    let resolved = false;

    serverProcess.stderr?.on('data', (data: Buffer) => {
      const output = data.toString();
      if (
        !resolved &&
        (output.includes('listening') || output.includes('started'))
      ) {
        resolved = true;
        resolve(port);
      }
    });

    serverProcess.on('error', (err: Error) => {
      servers.delete(workspacePath);
      if (!resolved) {
        resolved = true;
        if (err.message.includes('ENOENT')) {
          reject(new Error('OpenCode CLI not found. Install it or set the path in settings.'));
        } else {
          reject(new Error(`Server error: ${err.message}`));
        }
      }
    });

    serverProcess.on('close', (code) => {
      servers.delete(workspacePath);
      
      // Auto-restart on unexpected crash (not during initial startup)
      if (resolved && code !== 0 && serverInfo.restartCount < MAX_RESTART_ATTEMPTS) {
        serverInfo.restartCount++;
        setTimeout(() => {
          startServer(cliPath, workspacePath).catch(() => {
            // Silent fail on auto-restart
          });
        }, RESTART_DELAY_MS);
      }
    });

    // Timeout for initial startup
    setTimeout(async () => {
      if (!resolved) {
        if (await isServerRunning(port)) {
          resolved = true;
          resolve(port);
        } else {
          servers.delete(workspacePath);
          try {
            serverProcess.kill();
          } catch {
            // ignore
          }
          resolved = true;
          reject(new Error('Server failed to start. Check if OpenCode CLI is installed correctly.'));
        }
      }
    }, 5000);
  });
}

async function ensureServer(cliPath: string, workspacePath: string): Promise<number> {
  const port = getPortForWorkspace(workspacePath);
  
  // Quick health check
  if (await isServerRunning(port)) {
    return port;
  }
  
  // Server not running, start it
  return startServer(cliPath, workspacePath);
}

function stopServer(workspacePath: string): void {
  const server = servers.get(workspacePath);
  if (server) {
    try {
      server.process.kill();
    } catch {
      // ignore
    }
    servers.delete(workspacePath);
  }
}

async function generateCommitMessage(): Promise<void> {
  // Get the Git extension
  const gitExtension = vscode.extensions.getExtension('vscode.git');
  if (!gitExtension) {
    vscode.window.showErrorMessage('Git extension not found');
    return;
  }

  const git = gitExtension.exports.getAPI(1);
  if (!git) {
    vscode.window.showErrorMessage('Git API not available');
    return;
  }

  // Get the first repository (or the active one)
  const repo = git.repositories[0];
  if (!repo) {
    vscode.window.showErrorMessage('No Git repository found');
    return;
  }

  const workspaceRoot = repo.rootUri.fsPath;

  // Check if there are staged changes
  const stagedChanges = repo.state.indexChanges;
  if (!stagedChanges || stagedChanges.length === 0) {
    vscode.window.showWarningMessage(
      'No staged changes. Stage some changes first.'
    );
    return;
  }

  // Get git diff content from the extension (since the model cannot run git commands)
  const diffStat = await runGitCommand(workspaceRoot, ['diff', '--cached', '--stat']);
  const diffContent = await runGitCommand(workspaceRoot, ['diff', '--cached', '-U2']);
  
  // Truncate diff content if too long (keep first ~100 lines worth)
  const diffLines = diffContent.split('\n').slice(0, 100).join('\n');

  // Get configuration
  const config = vscode.workspace.getConfiguration('commit-message');
  const cliPath = config.get<string>('cliPath', 'opencode');
  const modelShortName = config.get<string>('model', 'minimax');

  // Map short names to full provider/model format
  const modelMap: Record<string, string> = {
    minimax: 'opencode/minimax-m2.1-free',
    glm: 'opencode/glm-4.7-free',
    glx: 'opencode/grok-code',
  };
  const model = modelMap[modelShortName] || modelShortName;

  // Show progress
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Generating commit message...',
      cancellable: false,
    },
    async (progress) => {
      try {
        // Ensure server is running
        progress.report({ message: 'Connecting to server...' });
        const port = await ensureServer(cliPath, workspaceRoot);
        const serverUrl = `http://127.0.0.1:${port}`;

        // Generate commit message
        progress.report({ message: 'Generating...' });
        const message = await callOpencodeCLI(cliPath, model, serverUrl, diffStat, diffLines);

        if (message) {
          repo.inputBox.value = message;
        }
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        
        // Provide helpful error messages
        let userMessage = errorMessage;
        if (errorMessage.includes('ENOENT') || errorMessage.includes('not found')) {
          userMessage = 'OpenCode CLI not found. Please install it or configure the path in settings.';
        } else if (errorMessage.includes('timed out')) {
          userMessage = 'Request timed out. The server may be overloaded, please try again.';
        } else if (errorMessage.includes('Server failed')) {
          userMessage = 'Failed to start OpenCode server. Check that the CLI is installed correctly.';
        }
        
        vscode.window.showErrorMessage(`Commit message: ${userMessage}`);
      }
    }
  );
}

function callOpencodeCLI(
  cliPath: string,
  model: string,
  serverUrl: string,
  diffStat: string,
  diffContent: string
): Promise<string> {
  return new Promise((resolve, reject) => {
    const prompt = `You are a commit message generator. Your ONLY job is to output a single commit message line.

Here is the git diff --cached --stat:
${diffStat}

Here is the git diff --cached -U2 (truncated):
${diffContent}

Output a conventional commit message in this exact format:
<type>(<scope>): <short description>

Types: feat, fix, refactor, style, docs, test, chore
Scope: infer from files (ui, api, db, auth, extension, config, etc.)

Rules:
- Lowercase, no period at end
- Imperative mood ("add" not "added")  
- Max 72 characters total
- DO NOT add any explanation
- DO NOT use markdown or quotes
- Output ONLY the single commit message line, nothing else`;

    const args = [
      'run',
      '--attach',
      serverUrl,
      '--format',
      'json',
      '--model',
      model,
      '-',
    ];

    const child = spawn(cliPath, args, {
      env: process.env,
      shell: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    child.stdin?.write(prompt);
    child.stdin?.end();

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (data) => {
      stdout += data.toString();
    });

    child.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error('Request timed out after 30 seconds'));
    }, 30000);

    child.on('close', (code) => {
      clearTimeout(timeout);

      if (code !== 0) {
        // Check for connection errors
        if (stderr.includes('ECONNREFUSED') || stderr.includes('connect')) {
          reject(new Error('Server connection lost. Please try again.'));
          return;
        }
        reject(new Error(stderr || stdout || `Exit code ${code}`));
        return;
      }

      // Parse JSON lines and extract text parts
      const textParts: string[] = [];
      const lines = stdout.trim().split('\n');

      for (const line of lines) {
        try {
          const event = JSON.parse(line);
          if (event.type === 'text' && event.part?.text) {
            textParts.push(event.part.text);
          }
        } catch {
          // Skip non-JSON lines
        }
      }

      const message = textParts.join('').trim();

      if (!message) {
        reject(new Error('No response from model'));
        return;
      }

      resolve(message);
    });

    child.on('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

export function deactivate() {
  for (const [workspacePath] of servers) {
    stopServer(workspacePath);
  }
}
