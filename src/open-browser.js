// Opens a web address in the person's default browser. The address is always our own http://127.0.0.1:port/.
import { spawn } from 'node:child_process';

export function openBrowser(url) {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/$/.test(url)) return false; // never open anything else
  const [command, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '""', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true, windowsVerbatimArguments: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
