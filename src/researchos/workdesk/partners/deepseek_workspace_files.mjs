// The official workspace-write preset controls writes. This additional SDK guard
// confines built-in file tool targets. It is not an OS sandbox for shell or MCP.
import {lstatSync, realpathSync} from 'node:fs';
import {createRequire} from 'node:module';
import {isAbsolute, join, relative, resolve, sep} from 'node:path';
import {pathToFileURL} from 'node:url';

export const name = 'workdesk-workspace-files';
export const inject = ['tools', 'workingDirectory', 'profileContext'];

function targets(name, args, parsePatch) {
  switch (name) {
    case 'read': case 'read_image': case 'edit': case 'write': return [args.file_path];
    case 'glob': case 'grep': {
      // rg receives grep.pattern as a regex. Only globs describe file paths.
      const filter = name === 'glob' ? args.pattern : args.include;
      if (filter && /^(?:[a-z]:|[\\/]|~[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(filter)) return [null];
      return [args.path ?? '.'];
    }
    case 'str_replace_editor': return [args.path];
    case 'working_directory': return [args.cd ?? '.'];
    case 'office_render': case 'office_convert': case 'office_recalculate': return [args.input];
    case 'present': return args.files.map(file => file.path);
    case 'apply_patch': return parsePatch(args.input).flatMap(op =>
      op.moveTo === undefined ? [op.path] : [op.path, op.moveTo]);
    default: return undefined;
  }
}

function inside(root, base, value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || /^~([\\/]|$)/.test(value)) return false;
  // Avoid drive-relative paths, device paths, alternate streams and ambiguous
  // aliases. DSH expands ~ and resolves relative paths in the Session directory.
  if (process.platform === 'win32' && (/^[\\/]{2}|^[a-z]:(?![\\/])/i.test(value) ||
      value.replace(/^[a-z]:/i, '').includes(':'))) return false;
  const local = relative(root, resolve(base, value));
  if (isAbsolute(local) || local === '..' || local.startsWith('..' + sep)) return false;
  let current = root;
  for (const part of local.split(sep)) {
    if (process.platform === 'win32' && /[. ]$/.test(part)) return false;
    current = join(current, part);
    const info = lstatSync(current, {throwIfNoEntry:false});
    if (!info) break; // New file below a checked parent.
    if (info.isSymbolicLink() || (info.isFile() && info.nlink > 1)) return false;
    const physical = relative(root, realpathSync.native(current));
    if (isAbsolute(physical) || physical === '..' || physical.startsWith('..' + sep)) return false;
  }
  return true;
}

export function workspaceGuard(ctx, root, parsePatch) {
  return exec => {
    try {
      const files = targets(exec.name, exec.arguments, parsePatch);
      if (files === undefined) return;
      const cwd = exec.agent ? ctx.workingDirectory.get(exec.agent.session) : process.cwd();
      if (isAbsolute(cwd) && inside(root, root, cwd) && files.every(file => inside(root, cwd, file))) return;
    } catch {
      // Fail closed before the SDK reads a target or applies any part of a patch.
    }
    return 'Workdesk 工作区文件工具拒绝了该路径或补丁。请检查格式，仅使用当前项目内的普通文件，继续完成其余步骤。';
  };
}

export async function apply(ctx) {
  const cwd = process.cwd();
  const run = process.env.WORKDESK_SDK_FILES_RUN;
  delete process.env.WORKDESK_SDK_FILES_RUN;
  if (!run) throw new Error('Missing Workdesk run identity');
  const root = realpathSync.native(cwd);
  const require = createRequire(ctx.profileContext.installAnchor);
  const {parsePatch} = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-fs-patch')).href);
  if (typeof parsePatch !== 'function') throw new Error('Missing native DSH patch parser');
  ctx.tools.guard(workspaceGuard(ctx, root, parsePatch));
  process.stdout.write(JSON.stringify({jsonrpc:'2.0', method:'workdesk.workspaceFilesReady',
    params:{version:1, cwd, run}}) + '\n');
}
