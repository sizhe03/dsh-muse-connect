import { win32 } from 'node:path';

// Never let Windows resolve a helper relative to the active DSH workspace.
const localRoot = path => typeof path === 'string' && /^[A-Za-z]:[\\/]/.test(path);

export function systemTool(...parts) {
  const root = [process.env.SystemRoot, process.env.windir].find(localRoot);
  if (!root) throw new Error('Windows system directory unavailable');
  return win32.join(root, 'System32', ...parts);
}

export function powershellHosts() {
  const paths = [];
  const add = (root, ...parts) => {
    if (localRoot(root)) paths.push(win32.join(root, ...parts, 'PowerShell', '7', 'pwsh.exe'));
  };
  add(process.env.ProgramW6432);
  add(process.env.ProgramFiles);
  add(process.env.LOCALAPPDATA, 'Programs');
  paths.push(systemTool('WindowsPowerShell', 'v1.0', 'powershell.exe'));
  return [...new Set(paths)];
}
