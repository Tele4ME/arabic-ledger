import fs from 'node:fs';
import path from 'node:path';

export type TargetProblem = 'empty' | 'drive_missing' | 'not_writable';
export interface TargetCheck { ok: boolean; problem?: TargetProblem; removable: boolean; message: string }

/** Mount points of removable media on POSIX systems: /Volumes/X (macOS), /media/u/X and /run/media/u/X (Linux), /mnt/X. */
const POSIX_MOUNT = [/^(\/Volumes\/[^/]+)/, /^(\/run\/media\/[^/]+\/[^/]+)/, /^(\/media\/[^/]+\/[^/]+)/, /^(\/media\/[^/]+)/, /^(\/mnt\/[^/]+)/];

/**
 * Is the backup folder usable RIGHT NOW? The classic failure: the USB stick is unplugged, the folder is `E:\Backups` (or /Volumes/USB/Backups) and a
 * naive `mkdir -p` either fails late or — on macOS/Linux — quietly creates the folder on the system disk and the "backup" is never off the computer.
 * So: the drive / mount point must exist before anything is created, and the folder must accept a test file.
 */
export function checkBackupTarget(dir: string, platform: NodeJS.Platform = process.platform, systemDrive = process.env.SystemDrive ?? 'C:'): TargetCheck {
  if (!dir?.trim()) return { ok: false, problem: 'empty', removable: false, message: 'No backup folder is set.' };
  const win = platform === 'win32';
  const p = win ? path.win32 : path.posix;
  let removable = false;
  if (win) {
    const root = p.parse(dir).root;                                // 'E:\\' or '\\\\server\\share\\'
    removable = !!root && root.slice(0, 2).toUpperCase() !== systemDrive.toUpperCase();
    if (!root || !fs.existsSync(root)) return { ok: false, problem: 'drive_missing', removable: true, message: `Drive ${root || dir} is not connected. Plug the backup drive in and try again.` };
  } else {
    for (const re of POSIX_MOUNT) {
      const m = re.exec(dir);
      if (!m) continue;
      removable = true;
      if (!fs.existsSync(m[1]!)) return { ok: false, problem: 'drive_missing', removable, message: `The backup drive (${m[1]}) is not connected. Plug it in and try again.` };
      break;
    }
  }
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.write-test-${process.pid}-${Date.now()}`);
    fs.writeFileSync(probe, 'x'); fs.rmSync(probe, { force: true });
  } catch (e) {
    return { ok: false, problem: 'not_writable', removable, message: `The backup folder cannot be written to (${(e as NodeJS.ErrnoException).code ?? 'error'}).` };
  }
  return { ok: true, removable, message: 'OK' };
}
