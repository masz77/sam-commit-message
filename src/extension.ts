import * as vscode from 'vscode';
import { spawn, ChildProcess } from 'child_process';
import * as http from 'http';
import * as crypto from 'crypto';

const BASE_PORT = 24192;

// Map of workspace path -> { port, process }
const servers = new Map<string, { port: number; process: ChildProcess }>();

function getPortForWorkspace(workspacePath: string): number {
  // Generate a consistent port based on workspace path hash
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
    'sam-commit-message.generateMessage',
    async () => {
      await generateCommitMessage();
    }
  );

  context.subscriptions.push(generateCommand);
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

  if (await isServerRunning(port)) {
    console.log(`OpenCode server already running on port ${port}`);
    return port;
  }

  console.log(`Starting OpenCode server on port ${port} for ${workspacePath}`);

  return new Promise((resolve, reject) => {
    const serverProcess = spawn(
      cliPath,
      ['serve', '--port', String(port)],
      {
        cwd: workspacePath, // Start server in the workspace directory!
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
      }
    );

    serverProcess.unref();

    servers.set(workspacePath, { port, process: serverProcess });

    let resolved = false;

    serverProcess.stderr?.on('data', (data: Buffer) => {
      const output = data.toString();
      console.log('Server stderr:', output);
      if (
        !resolved &&
        (output.includes('listening') || output.includes('started'))
      ) {
        resolved = true;
        resolve(port);
      }
    });

    serverProcess.stdout?.on('data', (data: Buffer) => {
      console.log('Server stdout:', data.toString());
    });

    serverProcess.on('error', (err: Error) => {
      servers.delete(workspacePath);
      if (!resolved) {
        resolved = true;
        reject(err);
      }
    });

    serverProcess.on('close', (code: number | null) => {
      console.log('Server closed with code:', code);
      servers.delete(workspacePath);
    });

    // Give the server time to start, then check if it's running
    setTimeout(async () => {
      if (!resolved) {
        if (await isServerRunning(port)) {
          resolved = true;
          resolve(port);
        } else {
          resolved = true;
          reject(new Error('Server failed to start within timeout'));
        }
      }
    }, 3000);
  });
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
  const config = vscode.workspace.getConfiguration('sam-commit-message');
  const cliPath = config.get<string>('cliPath', 'opencode');
  const modelShortName = config.get<string>('model', 'minimax');

  // Map short names to full provider/model format
  const modelMap: Record<string, string> = {
    minimax: 'opencode/minimax-m2.1-free',
    glm: 'opencode/glm-4.7-free',
    glx: 'opencode/grok-code',
  };
  const model = modelMap[modelShortName] || modelShortName;
  console.log('Config loaded:', { cliPath, model });

  // Show progress
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Generating commit message...',
      cancellable: false,
    },
    async (progress) => {
      try {
        // Ensure server is running in the workspace directory
        progress.report({ message: 'Starting server...' });
        const port = await startServer(cliPath, workspaceRoot);
        const serverUrl = `http://127.0.0.1:${port}`;

        // Call opencode CLI with --attach
        progress.report({ message: 'Generating...' });
        const message = await callOpencodeCLI(cliPath, model, serverUrl, diffStat, diffLines);
        console.log('Generated message:', message);

        if (message) {
          // Set the commit message in the SCM input box
          repo.inputBox.value = message;
          vscode.window.showInformationMessage('Commit message generated!');
        }
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        vscode.window.showErrorMessage(
          `Failed to generate commit message: ${errorMessage}`
        );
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

    // Use --attach to connect to running server
    // Pass prompt via stdin using '-' to avoid shell escaping issues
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

    console.log('Running:', cliPath, args);

    const child = spawn(cliPath, args, {
      env: process.env,
      shell: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Write prompt to stdin and close it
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

    // Timeout after 30 seconds (should be faster with server)
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error('Command timed out after 30 seconds'));
    }, 30000);

    child.on('close', (code) => {
      clearTimeout(timeout);
      console.log('OpenCode exit code:', code);
      console.log('OpenCode stdout length:', stdout.length);
      if (stderr) {
        console.log('OpenCode stderr:', stderr);
      }

      if (code !== 0) {
        reject(
          new Error(`Command exited with code ${code}: ${stderr || stdout}`)
        );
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
      console.log('Extracted commit message:', message);

      if (!message) {
        reject(new Error('No commit message generated'));
        return;
      }

      resolve(message);
    });

    child.on('error', (error) => {
      clearTimeout(timeout);
      if (error.message.includes('ENOENT')) {
        reject(
          new Error(
            'opencode CLI not found. Please install it or configure the path in settings.'
          )
        );
      } else {
        reject(error);
      }
    });
  });
}

export function deactivate() {
  // Clean up all server processes
  for (const [path, server] of servers) {
    console.log(`Stopping server for ${path}`);
    server.process.kill();
  }
  servers.clear();
}
